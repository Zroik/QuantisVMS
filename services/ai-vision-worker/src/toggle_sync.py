"""Redis Class Toggle Synchronizer & In-Memory State Cache (Spec §6.2, §8.2, Gates G2.3, G2.4)."""

import json
import logging
import math
import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any

import redis

from src.classes import DEFAULT_ACTIVE_CLASS_IDS

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class CameraClassState:
    """Thread-safe snapshot of camera active classes and confidence threshold."""

    camera_id: int
    active_classes: list[int]
    confidence_threshold: float
    rev: int


class ToggleSynchronizer:
    """
    Maintains thread-safe in-memory cache of active YOLO class IDs and confidence
    thresholds per camera. Listens to Redis pub/sub channel 'ai:toggle' with
    monotonic revision filtering, and periodically reconciles from Redis keys (Spec §6.2).
    """

    def __init__(self, default_confidence: float = 0.35) -> None:
        self._states: dict[int, CameraClassState] = {}
        self._lock = threading.Lock()
        self.default_confidence: float = float(default_confidence)

    def set_default_confidence(self, confidence: float) -> None:
        """Dynamically update default confidence threshold across un-overridden camera states."""
        conf = max(0.01, min(1.0, float(confidence)))
        with self._lock:
            self.default_confidence = conf
            for cid, state in list(self._states.items()):
                if state.rev == 0:
                    self._states[cid] = CameraClassState(
                        camera_id=cid,
                        active_classes=list(state.active_classes),
                        confidence_threshold=conf,
                        rev=state.rev,
                    )

    def get_state(self, camera_id: int) -> CameraClassState:
        """Get current class toggle state for a camera (initializes default if unseen)."""
        with self._lock:
            state = self._states.get(camera_id)
            if state is None:
                state = CameraClassState(
                    camera_id=camera_id,
                    active_classes=list(DEFAULT_ACTIVE_CLASS_IDS),
                    confidence_threshold=self.default_confidence,
                    rev=0,
                )
                self._states[camera_id] = state
            return state

    def update_from_message(self, payload: dict[str, Any]) -> bool:
        """
        Process an incoming 'ai:toggle' message.
        Enforces monotonic revision tracking (ignores messages with rev <= current).
        """
        if not isinstance(payload, dict):
            logger.warning("Invalid ai:toggle message payload (expected dict): %s", payload)
            return False

        try:
            for field in ("camera_id", "rev", "resolved_active_ids", "confidence_threshold"):
                if field not in payload:
                    raise KeyError(f"missing required field '{field}'")

            camera_id = payload["camera_id"]
            if isinstance(camera_id, bool) or not isinstance(camera_id, int) or camera_id <= 0:
                raise ValueError(f"invalid camera_id: {camera_id!r}")

            rev = payload["rev"]
            if isinstance(rev, bool) or not isinstance(rev, int) or rev < 0:
                raise ValueError(f"invalid rev: {rev!r}")

            raw_classes = payload["resolved_active_ids"]
            if not isinstance(raw_classes, list):
                raise TypeError(
                    f"resolved_active_ids must be a list, got {type(raw_classes).__name__}"
                )
            active_classes: list[int] = []
            for cid in raw_classes:
                if isinstance(cid, bool) or not isinstance(cid, int):
                    raise TypeError(f"invalid class id element: {cid!r}")
                if 0 <= cid <= 79:
                    active_classes.append(cid)
            active_classes.sort()

            raw_conf = payload["confidence_threshold"]
            if isinstance(raw_conf, bool):
                raise TypeError("confidence_threshold must not be bool")
            confidence = float(raw_conf)
            if not math.isfinite(confidence) or not (0.01 <= confidence <= 1.0):
                raise ValueError(f"confidence_threshold out of range [0.01, 1.0]: {confidence!r}")
        except (KeyError, ValueError, TypeError) as exc:
            logger.warning("Invalid ai:toggle message payload: %s (error: %s)", payload, exc)
            return False

        with self._lock:
            current = self._states.get(camera_id)
            if current is not None and rev <= current.rev:
                logger.debug(
                    "Discarding stale ai:toggle message for camera %d (msg rev %d <= cur rev %d)",
                    camera_id,
                    rev,
                    current.rev,
                )
                return False

            self._states[camera_id] = CameraClassState(
                camera_id=camera_id,
                active_classes=active_classes,
                confidence_threshold=confidence,
                rev=rev,
            )
            logger.info(
                "Applied ai:toggle for camera %d (rev %d, %d classes, conf %.2f)",
                camera_id,
                rev,
                len(active_classes),
                confidence,
            )
            return True

    def _apply_reconciled_values(
        self,
        camera_id: int,
        raw_classes: Any,
        raw_conf: Any,
        raw_rev: Any,
    ) -> bool:
        """Parse and apply reconciled Redis keys for one camera under lock."""
        if raw_classes is None and raw_conf is None and raw_rev is None:
            return False

        try:
            redis_rev: int | None = None
            if raw_rev is not None:
                if isinstance(raw_rev, bytes):
                    raw_rev = raw_rev.decode("utf-8")
                redis_rev = int(raw_rev)

            with self._lock:
                current = self._states.get(camera_id)
                if current is not None and redis_rev is not None:
                    if redis_rev < current.rev:
                        return False
                    if redis_rev > 0 and redis_rev == current.rev:
                        return False

                cur_classes = (
                    list(current.active_classes) if current else list(DEFAULT_ACTIVE_CLASS_IDS)
                )
                cur_conf = current.confidence_threshold if current else self.default_confidence
                cur_rev = current.rev if current else 0

                if raw_classes is not None:
                    if isinstance(raw_classes, bytes):
                        raw_classes = raw_classes.decode("utf-8")
                    parsed_classes = json.loads(raw_classes)
                    cur_classes = sorted([int(c) for c in parsed_classes if 0 <= int(c) <= 79])

                if raw_conf is not None:
                    if isinstance(raw_conf, bytes):
                        raw_conf = raw_conf.decode("utf-8")
                    cur_conf = float(raw_conf)
                    if not math.isfinite(cur_conf):
                        raise ValueError(f"non-finite confidence_threshold: {cur_conf!r}")

                next_rev = redis_rev if redis_rev is not None else cur_rev
                if (
                    current is not None
                    and cur_classes == current.active_classes
                    and abs(cur_conf - current.confidence_threshold) <= 1e-9
                    and next_rev == current.rev
                ):
                    return False

                self._states[camera_id] = CameraClassState(
                    camera_id=camera_id,
                    active_classes=cur_classes,
                    confidence_threshold=cur_conf,
                    rev=next_rev,
                )
            return True
        except (json.JSONDecodeError, ValueError, KeyError, TypeError) as exc:
            logger.error("Failed to reconcile camera %d from Redis: %s", camera_id, exc)
            return False

    def reconcile_camera(self, redis_client: Any, camera_id: int) -> bool:
        """
        Reconcile a single camera's state by reading keys cam:{id}:classes, cam:{id}:conf, and cam:{id}:rev.
        Returns True if state was found and updated.
        """
        try:
            keys = [f"cam:{camera_id}:classes", f"cam:{camera_id}:conf", f"cam:{camera_id}:rev"]
            raw_classes = None
            raw_conf = None
            raw_rev = None
            used_mget = False
            if hasattr(redis_client, "mget"):
                mget_vals = redis_client.mget(keys)
                if isinstance(mget_vals, (list, tuple)) and len(mget_vals) == 3:
                    raw_classes, raw_conf, raw_rev = mget_vals
                    used_mget = True
            if not used_mget:
                raw_classes = redis_client.get(keys[0])
                raw_conf = redis_client.get(keys[1])
                raw_rev = redis_client.get(keys[2])

            return self._apply_reconciled_values(camera_id, raw_classes, raw_conf, raw_rev)
        except (redis.RedisError, OSError) as exc:
            logger.error("Failed to reconcile camera %d from Redis: %s", camera_id, exc)
            return False

    def reconcile_all(self, redis_client: Any, camera_ids: Sequence[int]) -> int:
        """Reconcile state for all known cameras using a single batched MGET when supported."""
        cids = list(camera_ids)
        if not cids:
            return 0

        if len(cids) > 1 and hasattr(redis_client, "mget"):
            all_keys = [f"cam:{cid}:{k}" for cid in cids for k in ("classes", "conf", "rev")]
            try:
                mget_vals = redis_client.mget(all_keys)
                if isinstance(mget_vals, (list, tuple)) and len(mget_vals) == 3 * len(cids):
                    count = 0
                    for idx, cid in enumerate(cids):
                        base = idx * 3
                        if self._apply_reconciled_values(
                            cid,
                            mget_vals[base],
                            mget_vals[base + 1],
                            mget_vals[base + 2],
                        ):
                            count += 1
                    return count
            except (redis.RedisError, OSError) as exc:
                logger.error("Failed batched reconcile_all from Redis: %s", exc)
                return 0

        count = 0
        for cid in cids:
            if self.reconcile_camera(redis_client, cid):
                count += 1
        return count

    def listen_loop(
        self,
        redis_client: Any,
        channel: str = "ai:toggle",
        stop_event: threading.Event | None = None,
    ) -> None:
        """Listen to Redis pub/sub channel 'ai:toggle' and apply updates."""
        pubsub = redis_client.pubsub()
        pubsub.subscribe(channel)
        logger.info("Subscribed to Redis channel '%s'", channel)

        while stop_event is None or not stop_event.is_set():
            try:
                message = pubsub.get_message(ignore_subscribe_messages=True, timeout=1.0)
                if message and message["type"] == "message":
                    data = message["data"]
                    if isinstance(data, bytes):
                        data = data.decode("utf-8")
                    payload = json.loads(data)
                    self.update_from_message(payload)
            except (redis.RedisError, json.JSONDecodeError, ValueError, KeyError, OSError, TypeError) as exc:
                if stop_event and stop_event.is_set():
                    break
                logger.error("Error in ai:toggle pubsub listener loop: %s", exc)
                time.sleep(1.0)

        pubsub.unsubscribe(channel)
        pubsub.close()

    def reconciliation_loop(
        self,
        redis_client: Any,
        camera_ids_provider: Callable[[], Sequence[int]],
        stop_event: threading.Event,
        interval_sec: float = 5.0,
    ) -> None:
        """Periodically reconcile active classes, confidence, and rev every 5 seconds (Spec §6.2)."""
        while not stop_event.is_set():
            try:
                cids = camera_ids_provider()
                self.reconcile_all(redis_client, cids)
            except (redis.RedisError, json.JSONDecodeError, ValueError, KeyError, OSError, TypeError) as exc:
                logger.error("Error in periodic reconciliation loop: %s", exc)
            stop_event.wait(interval_sec)

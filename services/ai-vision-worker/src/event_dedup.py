"""Detection Event Deduplicator with thread-safe per-(camera, class) cooldown (Spec §8.2, Errata E17, Gate G2.7)."""

import os
import threading
from datetime import UTC, datetime
from typing import Any

from src.classes import COCO_CLASSES


class EventDeduplicator:
    """
    Suppresses redundant event records for identical (camera_id, class_id)
    pairs within EVENT_COOLDOWN_SEC to prevent flooding MySQL and disk.
    """

    def __init__(self, cooldown_sec: float | None = None) -> None:
        if cooldown_sec is None:
            cooldown_sec = float(os.getenv("EVENT_COOLDOWN_SEC", "5.0"))
        self.cooldown_sec = max(0.0, float(cooldown_sec))
        self._last_event_timestamps: dict[tuple[int, int], float] = {}
        self._lock = threading.Lock()
        self._ops_counter = 0

    def _prune_unlocked(self, current_timestamp: float, max_age_sec: float = 3600.0) -> int:
        keys_to_remove = [
            k
            for k, last_ts in self._last_event_timestamps.items()
            if (current_timestamp - last_ts) > max_age_sec
        ]
        for k in keys_to_remove:
            del self._last_event_timestamps[k]
        return len(keys_to_remove)

    def process_detection(
        self,
        camera_id: int,
        recording_id: int | None,
        detection: dict[str, Any],
        timestamp: float,
        confidence_threshold: float,
        snapshot_path: str | None = None,
    ) -> dict[str, Any] | None:
        """
        Evaluate a detection against confidence threshold and cooldown window.
        Returns event dict for ai_detection_events insertion, or None if suppressed.
        """
        conf = float(detection.get("conf", 0.0))
        if conf < confidence_threshold:
            return None

        class_id = int(detection.get("cls", 0))
        key = (camera_id, class_id)

        with self._lock:
            self._ops_counter += 1
            if self._ops_counter >= 200:
                self._ops_counter = 0
                self._prune_unlocked(timestamp)

            last_ts = self._last_event_timestamps.get(key)
            if last_ts is not None and (timestamp - last_ts) < self.cooldown_sec:
                return None
            self._last_event_timestamps[key] = timestamp

        class_name = COCO_CLASSES.get(class_id, f"class_{class_id}")
        detected_dt = datetime.fromtimestamp(timestamp, tz=UTC).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]

        box = detection.get("box")
        if box is None and "x1" in detection:
            box = [detection["x1"], detection["y1"], detection["x2"], detection["y2"]]
        if box is None:
            box = []

        return {
            "camera_id": camera_id,
            "recording_id": recording_id,
            "class_id": class_id,
            "class_name": class_name,
            "confidence": round(conf, 4),
            "bbox_json": box,
            "snapshot_path": snapshot_path,
            "detected_at": detected_dt,
        }

    def revert_cooldown(self, camera_id: int, class_id: int) -> None:
        """Remove cooldown timestamp if database commit failed, allowing retry."""
        with self._lock:
            self._last_event_timestamps.pop((camera_id, class_id), None)

    def prune_stale_entries(self, current_timestamp: float, max_age_sec: float = 3600.0) -> int:
        """Prune tracking keys older than max_age_sec to prevent unbounded memory growth."""
        with self._lock:
            return self._prune_unlocked(current_timestamp, max_age_sec)

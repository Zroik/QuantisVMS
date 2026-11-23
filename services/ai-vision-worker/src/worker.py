"""Camera Worker Pipeline and Manager (Spec §6.2, §8.2, Gates G2.2, G2.3, G2.5)."""

import json
import logging
import threading
import time
from collections.abc import Callable, Sequence
from typing import Any, TypeVar

import numpy as np
import pymysql
import redis

from src.activity_indexer import ActivityIndexer, ActivityWindow
from src.detector import YOLODetector
from src.event_dedup import EventDeduplicator
from src.gpu_stats import GPUStatsCollector
from src.stream_reader import CameraStreamReader, FrameQueue
from src.toggle_sync import ToggleSynchronizer

logger = logging.getLogger(__name__)
_T = TypeVar("_T")


def partition_boxes_for_slice(
    boxes: Sequence[dict[str, Any]],
    slice_index: int,
    split_count: int,
    allowed_classes: set[int],
    confidence_threshold: float,
) -> list[dict[str, Any]]:
    """Filter and vertically remap normalized boxes belonging to slice_index of split_count."""
    if split_count <= 1:
        return [
            b
            for b in boxes
            if int(b["cls"]) in allowed_classes and float(b["conf"]) >= confidence_threshold
        ]

    min_y = slice_index / split_count
    max_y = (slice_index + 1) / split_count
    remapped: list[dict[str, Any]] = []

    for b in boxes:
        cls_id = int(b["cls"])
        conf = float(b["conf"])
        if cls_id not in allowed_classes or conf < confidence_threshold:
            continue
        y1 = float(b["y1"])
        y2 = float(b["y2"])
        cy = (y1 + y2) / 2.0
        in_band = (min_y <= cy < max_y) or (slice_index == split_count - 1 and cy == max_y)
        if not in_band:
            continue

        rel_y1 = round(max(0.0, min(1.0, (y1 - min_y) * split_count)), 4)
        rel_y2 = round(max(0.0, min(1.0, (y2 - min_y) * split_count)), 4)
        x1 = round(float(b["x1"]), 4)
        x2 = round(float(b["x2"]), 4)
        remapped.append(
            {
                "cls": cls_id,
                "conf": conf,
                "x1": x1,
                "y1": rel_y1,
                "x2": x2,
                "y2": rel_y2,
                "box": [x1, rel_y1, x2, rel_y2],
                "slice_remapped": True,
            }
        )
    return remapped


class CameraWorkerPipeline:
    """
    Coordinates streaming, dynamic class-filtered detection, multi-sensor slice partitioning,
    Redis publication, forensic activity indexing, and event deduplication for a camera.
    """

    _DB_STALE_PING_SEC = 60.0

    def __init__(
        self,
        camera_id: int,
        rtsp_url: str,
        detector: YOLODetector,
        toggle_sync: ToggleSynchronizer,
        event_dedup: EventDeduplicator,
        redis_client: Any,
        db_connection: Any = None,
        window_duration_sec: int = 20,
        target_fps: float = 10.0,
        rtsp_transport: str = "tcp",
        split_count: int = 1,
        child_slices: Sequence[dict[str, Any]] | None = None,
    ) -> None:
        self.camera_id = camera_id
        self.rtsp_url = rtsp_url
        self.detector = detector
        self.toggle_sync = toggle_sync
        self.event_dedup = event_dedup
        self.redis_client = redis_client
        self.db_connection = db_connection
        self._db_lock = getattr(db_connection, "_lock", None) if db_connection is not None else None
        if self._db_lock is None and db_connection is not None:
            self._db_lock = threading.Lock()
            try:
                db_connection._lock = self._db_lock
            except (AttributeError, TypeError) as exc:
                logger.warning("Could not attach shared DB lock to connection: %s", exc)
        self._last_db_ok_ts: float = time.monotonic()
        self.window_duration_sec = window_duration_sec

        self._slices_lock = threading.Lock()
        self._split_count = max(1, int(split_count))
        self._child_slices: list[dict[str, Any]] = list(child_slices or [])

        self.activity_indexer = ActivityIndexer(window_duration_sec=window_duration_sec)
        self.stream_reader = CameraStreamReader(
            camera_id=camera_id,
            rtsp_url=rtsp_url,
            target_fps=target_fps,
            rtsp_transport=rtsp_transport,
            is_active_fn=self._has_active_classes,
        )
        self.frame_queue = FrameQueue(maxsize=2)

        self._stop_event = threading.Event()
        self._reader_thread: threading.Thread | None = None
        self._consumer_thread: threading.Thread | None = None
        self.current_recording_id: int | None = None
        self._recording_lookup_ts: float = 0.0
        self.consumer_errors: int = 0
        self.dropped_activity_windows: int = 0
        self._buffered_windows: list[ActivityWindow] = []
        self._was_active: bool = False
        self._active_overlay_targets: set[int] = set()
        self._last_seq: int = 0

    def set_slices(self, split_count: int, child_slices: Sequence[dict[str, Any]]) -> None:
        with self._slices_lock:
            self._split_count = max(1, int(split_count))
            self._child_slices = list(child_slices)

    def get_slice_ids(self) -> list[int]:
        with self._slices_lock:
            return [int(s["id"]) for s in self._child_slices if "id" in s]

    def _has_active_classes(self) -> bool:
        """Return True when the parent camera or any child slice has active classes enabled."""
        if self.toggle_sync.get_state(self.camera_id).active_classes:
            return True
        for slice_id in self.get_slice_ids():
            if self.toggle_sync.get_state(slice_id).active_classes:
                return True
        return False

    def notify_recording_status(self, recording_id: int, status: str) -> None:
        if status == "RECORDING":
            self.current_recording_id = int(recording_id)
            self._recording_lookup_ts = time.time()
        elif self.current_recording_id == int(recording_id):
            self.current_recording_id = None
            self._recording_lookup_ts = 0.0

    def is_reader_alive(self) -> bool:
        return bool(self._reader_thread and self._reader_thread.is_alive())

    def is_consumer_alive(self) -> bool:
        return bool(self._consumer_thread and self._consumer_thread.is_alive())

    def _reconnect_db_safely(self) -> bool:
        if self.db_connection is not None and hasattr(self.db_connection, "ping"):
            try:
                self.db_connection.ping(reconnect=True)
                self._last_db_ok_ts = time.monotonic()
                return True
            except (pymysql.MySQLError, OSError) as exc:
                logger.warning("DB reconnect failed for camera %d: %s", self.camera_id, exc)
                return False
        return False

    def _ensure_db_open(self) -> None:
        if self.db_connection is None or not hasattr(self.db_connection, "ping"):
            return
        is_closed = getattr(self.db_connection, "open", True) is False
        is_stale = (time.monotonic() - self._last_db_ok_ts) >= self._DB_STALE_PING_SEC
        if is_closed or is_stale:
            self._reconnect_db_safely()

    def _run_db_with_retry(self, op_name: str, fn: Callable[[], _T]) -> _T:
        lock = self._db_lock or threading.Lock()
        with lock:
            self._ensure_db_open()
            try:
                result = fn()
                self._last_db_ok_ts = time.monotonic()
                return result
            except (pymysql.OperationalError, pymysql.InterfaceError) as exc:
                logger.warning(
                    "MySQL connection error during %s for camera %d (%s); reconnecting and retrying once",
                    op_name,
                    self.camera_id,
                    exc,
                )
                self._reconnect_db_safely()
                result = fn()
                self._last_db_ok_ts = time.monotonic()
                return result

    def _resolve_active_recording_id(self, timestamp: float) -> int | None:
        """Resolve active RECORDING row immediately so early detections never write recording_id=NULL."""
        if self.db_connection is None:
            return self.current_recording_id
        if self.current_recording_id is not None and (timestamp - self._recording_lookup_ts) < 5.0:
            return self.current_recording_id

        def _query() -> int | None:
            with self.db_connection.cursor() as cursor:
                cursor.execute(
                    """
                    SELECT id, UNIX_TIMESTAMP(started_at) AS start_ts
                    FROM recordings
                    WHERE camera_id = %s
                      AND status = 'RECORDING'
                    ORDER BY started_at DESC, id DESC
                    LIMIT 1
                    """,
                    (self.camera_id,),
                )
                row = cursor.fetchone()
                if isinstance(row, dict) and row.get("id"):
                    self.current_recording_id = int(row["id"])
                    if row.get("start_ts") is not None:
                        self.activity_indexer.set_recording_start_ts(float(row["start_ts"]))
                elif isinstance(row, (list, tuple)) and len(row) > 0 and row[0]:
                    self.current_recording_id = int(row[0])
            self._recording_lookup_ts = timestamp
            return self.current_recording_id

        try:
            return self._run_db_with_retry("active recording lookup", _query)
        except (pymysql.MySQLError, OSError, ValueError, TypeError, KeyError, IndexError) as exc:
            logger.debug("Active recording lookup skipped for camera %d: %s", self.camera_id, exc)
        return self.current_recording_id

    def _persist_single_window(self, window: ActivityWindow, is_retry: bool = False) -> bool:
        win_start_epoch = (
            float(window.window_start_ts)
            if getattr(window, "window_start_ts", 0.0) > 0
            else float(window.start_offset_sec)
        )

        rec_id: int | None = None
        rec_started_at: float | None = None
        rec_ended_at: float | None = None

        with self.db_connection.cursor() as cursor:
            cursor.execute(
                """
                SELECT id, UNIX_TIMESTAMP(started_at) AS start_ts, UNIX_TIMESTAMP(ended_at) AS end_ts
                FROM recordings
                WHERE camera_id = %s
                  AND UNIX_TIMESTAMP(started_at) <= %s
                  AND (ended_at IS NULL OR UNIX_TIMESTAMP(ended_at) >= %s)
                ORDER BY started_at DESC, id DESC
                LIMIT 1
                """,
                (self.camera_id, win_start_epoch, win_start_epoch),
            )
            row = cursor.fetchone()
            if row:
                if isinstance(row, dict):
                    rec_id = row.get("id")
                    rec_started_at = row.get("start_ts")
                    rec_ended_at = row.get("end_ts")
                else:
                    rec_id = row[0] if len(row) > 0 else None
                    rec_started_at = row[1] if len(row) > 1 else None
                    rec_ended_at = row[2] if len(row) > 2 else None

        if not rec_id:
            return False
        if rec_started_at is not None and win_start_epoch < float(rec_started_at):
            return False
        if rec_ended_at is not None and win_start_epoch >= float(rec_ended_at):
            return False

        self.current_recording_id = int(rec_id)
        if rec_started_at is not None:
            self.activity_indexer.set_recording_start_ts(float(rec_started_at))
            rel_offset = max(0, int(win_start_epoch - float(rec_started_at)))
        else:
            rel_offset = max(0, int(window.start_offset_sec))

        rel_window_index = int(rel_offset // self.window_duration_sec)

        payload = window.to_db_payload(
            recording_id=int(rec_id),
            segment_index=0,
        )
        payload["start_offset_sec"] = rel_offset
        payload["window_index"] = rel_window_index

        with self.db_connection.cursor() as cursor:
            sql = """
            INSERT INTO recording_activity_windows
            (recording_id, segment_index, window_index, start_offset_sec,
             person_count, vehicle_count, pet_count, other_count,
             frames_processed, weighted_activity_score)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            ON DUPLICATE KEY UPDATE
             person_count = VALUES(person_count),
             vehicle_count = VALUES(vehicle_count),
             pet_count = VALUES(pet_count),
             other_count = VALUES(other_count),
             frames_processed = VALUES(frames_processed),
             weighted_activity_score = VALUES(weighted_activity_score)
            """
            cursor.execute(
                sql,
                (
                    payload["recording_id"],
                    payload["segment_index"],
                    payload["window_index"],
                    payload["start_offset_sec"],
                    payload["person_count"],
                    payload["vehicle_count"],
                    payload["pet_count"],
                    payload["other_count"],
                    payload["frames_processed"],
                    payload["weighted_activity_score"],
                ),
            )
        self.db_connection.commit()
        return True

    def flush_activity_window(self, window: ActivityWindow) -> None:
        if self.db_connection is None:
            return

        def _flush() -> None:
            while self._buffered_windows:
                buf_win = self._buffered_windows[0]
                persisted = self._persist_single_window(buf_win, is_retry=True)
                self._buffered_windows.pop(0)
                if not persisted:
                    self.dropped_activity_windows += 1
                    logger.warning(
                        "Dropping buffered activity window (ts=%.1f) for camera %d: no time-contained recording found",
                        getattr(buf_win, "window_start_ts", buf_win.start_offset_sec),
                        self.camera_id,
                    )

            if not self._persist_single_window(window, is_retry=False):
                if len(self._buffered_windows) < 5:
                    self._buffered_windows.append(window)
                else:
                    self.dropped_activity_windows += 1
                    logger.warning(
                        "Dropping activity window (ts=%.1f) for camera %d: buffer full and no matching recording",
                        getattr(window, "window_start_ts", window.start_offset_sec),
                        self.camera_id,
                    )

        try:
            self._run_db_with_retry("flush activity window", _flush)
        except (pymysql.OperationalError, pymysql.InterfaceError) as exc:
            logger.error("MySQL operational/interface error flushing activity window: %s", exc)
        except (pymysql.MySQLError, RuntimeError, OSError, ValueError, KeyError) as exc:
            logger.error("Failed to flush activity window to MySQL: %s", exc)

    def flush_detection_event(self, event: dict[str, Any]) -> bool:
        if self.db_connection is None:
            return True

        def _insert() -> bool:
            with self.db_connection.cursor() as cursor:
                sql = """
                INSERT INTO ai_detection_events
                (camera_id, recording_id, class_id, class_name, confidence, bbox_json, snapshot_path, detected_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                """
                cursor.execute(
                    sql,
                    (
                        event["camera_id"],
                        event["recording_id"],
                        event["class_id"],
                        event["class_name"],
                        event["confidence"],
                        json.dumps(event["bbox_json"]),
                        event.get("snapshot_path"),
                        event["detected_at"],
                    ),
                )
            self.db_connection.commit()
            return True

        try:
            return self._run_db_with_retry("flush detection event", _insert)
        except (pymysql.OperationalError, pymysql.InterfaceError) as exc:
            logger.error("MySQL operational/interface error flushing detection event: %s", exc)
            return False
        except (pymysql.MySQLError, AttributeError, OSError, ValueError) as exc:
            logger.error("Failed to flush detection event to MySQL: %s", exc)
            return False

    def _publish_detections(self, target_camera_id: int, seq: int, frame_ts_ms: int, boxes: Sequence[dict[str, Any]]) -> None:
        self._last_seq = max(self._last_seq, int(seq))
        if self.redis_client is None:
            return
        try:
            publish_payload = {
                "camera_id": target_camera_id,
                "seq": seq,
                "frame_ts_ms": frame_ts_ms,
                "boxes": [
                    {
                        "cls": b["cls"],
                        "conf": b["conf"],
                        "x1": b["x1"],
                        "y1": b["y1"],
                        "x2": b["x2"],
                        "y2": b["y2"],
                        **({"slice_remapped": True} if b.get("slice_remapped") else {}),
                    }
                    for b in boxes
                ],
            }
            self.redis_client.publish("ai:detections", json.dumps(publish_payload))
            if boxes:
                self._active_overlay_targets.add(target_camera_id)
            else:
                self._active_overlay_targets.discard(target_camera_id)
        except (redis.RedisError, OSError, TypeError, ValueError) as exc:
            logger.error("Failed to publish ai:detections to Redis: %s", exc)

    def _next_idle_seq(self) -> int:
        lock = getattr(self.detector, "_inference_lock", None)
        seq_map = getattr(self.detector, "_seq_by_camera", None)
        if lock is not None and isinstance(seq_map, dict):
            with lock:
                next_seq = int(seq_map.get(self.camera_id, self._last_seq)) + 1
                seq_map[self.camera_id] = next_seq
                return next_seq
        self._last_seq += 1
        return self._last_seq

    def _flush_inactive_overlay_if_needed(self, now: float) -> None:
        """Emit a single empty detection message per target on active->inactive transition."""
        if not self._was_active and not self._active_overlay_targets:
            return
        if self._has_active_classes():
            return
        targets = [self.camera_id]
        with self._slices_lock:
            if self._split_count > 1 and self._child_slices:
                targets.extend(int(s["id"]) for s in self._child_slices if "id" in s)
        all_targets = list(dict.fromkeys([*targets, *sorted(self._active_overlay_targets)]))
        next_seq = self._next_idle_seq()
        frame_ts_ms = int(now * 1000)
        for target_id in all_targets:
            self._publish_detections(target_id, next_seq, frame_ts_ms, [])
        self._was_active = False
        self._active_overlay_targets.clear()

    def process_single_frame(
        self,
        frame: np.ndarray,
        timestamp: float,
    ) -> dict[str, Any]:
        parent_state = self.toggle_sync.get_state(self.camera_id)
        capture_ts_ms = int(timestamp * 1000)

        with self._slices_lock:
            split_count = self._split_count
            child_slices = list(self._child_slices)

        if split_count <= 1 or not child_slices:
            dets = self.detector.detect_frame(
                camera_id=self.camera_id,
                frame=frame,
                active_classes=parent_state.active_classes,
                confidence_threshold=parent_state.confidence_threshold,
                capture_ts_ms=capture_ts_ms,
            )
            self._publish_detections(self.camera_id, dets["seq"], dets["frame_ts_ms"], dets["boxes"])
            self._was_active = bool(parent_state.active_classes)

            closed_windows = self.activity_indexer.add_frame(timestamp, dets["boxes"])
            for win in closed_windows:
                self.flush_activity_window(win)

            if dets["boxes"]:
                rec_id = self._resolve_active_recording_id(timestamp)
                for box in dets["boxes"]:
                    event = self.event_dedup.process_detection(
                        camera_id=self.camera_id,
                        recording_id=rec_id,
                        detection=box,
                        timestamp=timestamp,
                        confidence_threshold=parent_state.confidence_threshold,
                    )
                    if event is not None:
                        committed = self.flush_detection_event(event)
                        if not committed:
                            self.event_dedup.revert_cooldown(self.camera_id, event["class_id"])
            return dets

        # Split-camera path (HIGH-16): run 1 forward pass with union of classes & min confidence,
        # then partition and publish per-slice detections + per-slice events!
        slice_targets: list[tuple[int, int]] = [(self.camera_id, 0)]
        for s in child_slices:
            slice_targets.append((int(s["id"]), int(s.get("slice_index", 1))))

        union_classes: set[int] = set()
        min_conf = 1.0
        states_by_cam: dict[int, Any] = {}
        for cam_id, _ in slice_targets:
            st = self.toggle_sync.get_state(cam_id)
            states_by_cam[cam_id] = st
            union_classes.update(st.active_classes)
            min_conf = min(min_conf, st.confidence_threshold)

        dets = self.detector.detect_frame(
            camera_id=self.camera_id,
            frame=frame,
            active_classes=sorted(union_classes),
            confidence_threshold=min_conf if union_classes else 0.35,
            capture_ts_ms=capture_ts_ms,
        )

        # Activity indexer indexes the composite recording under parent camera_id
        closed_windows = self.activity_indexer.add_frame(timestamp, dets["boxes"])
        for win in closed_windows:
            self.flush_activity_window(win)

        rec_id = self._resolve_active_recording_id(timestamp) if dets["boxes"] else self.current_recording_id

        for slice_cam_id, slice_idx in slice_targets:
            st = states_by_cam[slice_cam_id]
            slice_boxes = partition_boxes_for_slice(
                dets["boxes"],
                slice_index=slice_idx,
                split_count=split_count,
                allowed_classes=set(st.active_classes),
                confidence_threshold=st.confidence_threshold,
            )
            self._publish_detections(slice_cam_id, dets["seq"], dets["frame_ts_ms"], slice_boxes)
            for box in slice_boxes:
                event = self.event_dedup.process_detection(
                    camera_id=slice_cam_id,
                    recording_id=rec_id,
                    detection=box,
                    timestamp=timestamp,
                    confidence_threshold=st.confidence_threshold,
                )
                if event is not None:
                    committed = self.flush_detection_event(event)
                    if not committed:
                        self.event_dedup.revert_cooldown(slice_cam_id, event["class_id"])

        self._was_active = bool(union_classes)
        return dets

    def _consumer_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                timestamp, frame = self.frame_queue.get(timeout=1.0)
            except TimeoutError:
                try:
                    now = time.time()
                    for win in self.activity_indexer.check_closed_windows(now):
                        self.flush_activity_window(win)
                    self._flush_inactive_overlay_if_needed(now)
                except Exception:
                    self.consumer_errors += 1
                    logger.exception("Error flushing timed-out activity window for camera %d", self.camera_id)
                continue

            try:
                self.process_single_frame(frame, timestamp)
            except Exception:
                if self._stop_event.is_set():
                    break
                self.consumer_errors += 1
                logger.exception("Unhandled error processing frame for camera %d", self.camera_id)

    def start(self) -> None:
        self._stop_event.clear()
        self._reader_thread = threading.Thread(
            target=self.stream_reader.run_reader,
            args=(self.frame_queue, self._stop_event),
            daemon=True,
            name=f"cam-{self.camera_id}-reader",
        )
        self._consumer_thread = threading.Thread(
            target=self._consumer_loop,
            daemon=True,
            name=f"cam-{self.camera_id}-consumer",
        )
        self._reader_thread.start()
        self._consumer_thread.start()
        logger.info("Started pipeline threads for camera %d", self.camera_id)

    def stop(self) -> None:
        self._stop_event.set()
        if self._reader_thread and self._reader_thread.is_alive():
            self._reader_thread.join(timeout=2.0)
        if self._consumer_thread and self._consumer_thread.is_alive():
            self._consumer_thread.join(timeout=2.0)

        try:
            open_window = self.activity_indexer.flush_current_window()
            if open_window is not None:
                self.flush_activity_window(open_window)
        except (pymysql.MySQLError, RuntimeError, OSError, ValueError, KeyError) as exc:
            logger.warning("Could not flush final activity window for camera %d: %s", self.camera_id, exc)

        logger.info("Stopped pipeline for camera %d", self.camera_id)


class VisionWorkerManager:
    """Supervises all camera pipelines, Redis pub/sub listeners, reconciliation, and GPU telemetry."""

    def __init__(
        self,
        model_path: str = "yolov8n.pt",
        redis_client: Any = None,
        db_connection: Any = None,
        gpu_index: int = 0,
        window_duration_sec: int = 20,
        target_fps: float = 10.0,
        rtsp_transport: str = "tcp",
    ) -> None:
        self.detector = YOLODetector(model_path=model_path)
        self.toggle_sync = ToggleSynchronizer()
        self.event_dedup = EventDeduplicator()
        self.gpu_stats = GPUStatsCollector(gpu_index=gpu_index)

        self.redis_client = redis_client
        self.db_connection = db_connection
        self._db_lock = getattr(db_connection, "_lock", None) if db_connection is not None else None
        if self._db_lock is None and db_connection is not None:
            self._db_lock = threading.Lock()
            try:
                db_connection._lock = self._db_lock
            except (AttributeError, TypeError) as exc:
                logger.warning("Could not attach shared DB lock to connection: %s", exc)
        self.window_duration_sec = window_duration_sec
        self.target_fps = target_fps
        self.rtsp_transport = rtsp_transport
        self._weights: dict[str, float | None] = {
            "person": None,
            "vehicle": None,
            "pet": None,
            "other": None,
        }

        self.pipelines: dict[int, CameraWorkerPipeline] = {}
        self._pipelines_lock = threading.RLock()
        self._stop_event = threading.Event()
        self._bg_threads: list[threading.Thread] = []

    def add_camera(
        self,
        camera_id: int,
        rtsp_url: str,
        split_count: int = 1,
        child_slices: Sequence[dict[str, Any]] | None = None,
    ) -> None:
        with self._pipelines_lock:
            existing = self.pipelines.pop(camera_id, None)
        if existing is not None:
            existing.stop()

        pipeline = CameraWorkerPipeline(
            camera_id=camera_id,
            rtsp_url=rtsp_url,
            detector=self.detector,
            toggle_sync=self.toggle_sync,
            event_dedup=self.event_dedup,
            redis_client=self.redis_client,
            db_connection=self.db_connection,
            window_duration_sec=self.window_duration_sec,
            target_fps=self.target_fps,
            rtsp_transport=self.rtsp_transport,
            split_count=split_count,
            child_slices=child_slices,
        )
        if any(w is not None for w in self._weights.values()):
            pipeline.activity_indexer.set_weights(
                person_weight=self._weights["person"],
                vehicle_weight=self._weights["vehicle"],
                pet_weight=self._weights["pet"],
                other_weight=self._weights["other"],
            )
        with self._pipelines_lock:
            self.pipelines[camera_id] = pipeline
        pipeline.start()

    def update_camera_slices(
        self,
        camera_id: int,
        split_count: int,
        child_slices: Sequence[dict[str, Any]],
    ) -> None:
        with self._pipelines_lock:
            pipeline = self.pipelines.get(camera_id)
        if pipeline is not None:
            pipeline.set_slices(split_count, child_slices)

    def on_recording_status(self, payload: dict[str, Any]) -> None:
        try:
            cam_id = int(payload.get("camera_id") or 0)
            rec_id = int(payload.get("recording_id") or 0)
            status = str(payload.get("status") or "")
        except (TypeError, ValueError):
            return
        if cam_id <= 0 or rec_id <= 0:
            return
        with self._pipelines_lock:
            pipeline = self.pipelines.get(cam_id)
        if pipeline is not None:
            pipeline.notify_recording_status(rec_id, status)

    def remove_camera(self, camera_id: int) -> None:
        with self._pipelines_lock:
            pipeline = self.pipelines.pop(camera_id, None)
        if pipeline is not None:
            pipeline.stop()

    def get_camera_ids(self) -> Sequence[int]:
        with self._pipelines_lock:
            return list(self.pipelines.keys())

    def get_all_monitored_camera_ids(self) -> Sequence[int]:
        ids: list[int] = []
        for cid, p in self._pipeline_snapshot():
            ids.append(cid)
            ids.extend(p.get_slice_ids())
        return ids

    def _pipeline_snapshot(self) -> list[tuple[int, CameraWorkerPipeline]]:
        with self._pipelines_lock:
            return list(self.pipelines.items())

    def get_reader_health(self) -> dict[int, bool]:
        return {cid: p.is_reader_alive() for cid, p in self._pipeline_snapshot()}

    def get_consumer_health(self) -> dict[int, bool]:
        return {cid: p.is_consumer_alive() for cid, p in self._pipeline_snapshot()}

    def get_consumer_errors(self) -> dict[int, int]:
        return {cid: p.consumer_errors for cid, p in self._pipeline_snapshot()}

    def check_and_restart_dead_pipelines(self) -> list[int]:
        restarted: list[int] = []
        if self._stop_event.is_set():
            return restarted

        for cid, pipeline in self._pipeline_snapshot():
            if pipeline._stop_event.is_set():
                continue
            reader_alive = pipeline.is_reader_alive()
            consumer_alive = pipeline.is_consumer_alive()
            if not reader_alive or not consumer_alive:
                logger.warning(
                    "Watchdog restarting camera %d pipeline (reader_alive=%s, consumer_alive=%s)",
                    cid,
                    reader_alive,
                    consumer_alive,
                )
                with pipeline._slices_lock:
                    split_count = pipeline._split_count
                    slices = list(pipeline._child_slices)
                self.add_camera(cid, pipeline.rtsp_url, split_count=split_count, child_slices=slices)
                restarted.append(cid)
        return restarted

    def apply_ai_config(self, ai_cfg: dict[str, Any]) -> None:
        if not isinstance(ai_cfg, dict):
            return
        if "inferenceFps" in ai_cfg and ai_cfg["inferenceFps"] is not None:
            try:
                new_fps = max(0.1, min(60.0, float(ai_cfg["inferenceFps"])))
                self.target_fps = new_fps
                for _, p in self._pipeline_snapshot():
                    p.stream_reader.set_target_fps(new_fps)
                logger.info("Dynamically updated AI target_fps to %.2f", new_fps)
            except (ValueError, TypeError) as exc:
                logger.warning("Invalid inferenceFps in ai_engine config: %s", exc)

        if "confidenceThreshold" in ai_cfg and ai_cfg["confidenceThreshold"] is not None:
            try:
                new_conf = max(0.01, min(1.0, float(ai_cfg["confidenceThreshold"])))
                self.toggle_sync.set_default_confidence(new_conf)
                logger.info("Dynamically updated default AI confidence_threshold to %.2f", new_conf)
            except (ValueError, TypeError) as exc:
                logger.warning("Invalid confidenceThreshold in ai_engine config: %s", exc)

        weights_obj = ai_cfg.get("weights") if isinstance(ai_cfg.get("weights"), dict) else {}
        wp = weights_obj.get("person", ai_cfg.get("weightPerson"))
        wv = weights_obj.get("vehicle", ai_cfg.get("weightVehicle"))
        wpet = weights_obj.get("pet", ai_cfg.get("weightPet"))
        wo = weights_obj.get("other", ai_cfg.get("weightOther"))
        if any(w is not None for w in (wp, wv, wpet, wo)):
            if wp is not None:
                self._weights["person"] = float(wp)
            if wv is not None:
                self._weights["vehicle"] = float(wv)
            if wpet is not None:
                self._weights["pet"] = float(wpet)
            if wo is not None:
                self._weights["other"] = float(wo)
            for _, p in self._pipeline_snapshot():
                p.activity_indexer.set_weights(
                    person_weight=self._weights["person"],
                    vehicle_weight=self._weights["vehicle"],
                    pet_weight=self._weights["pet"],
                    other_weight=self._weights["other"],
                )

    def apply_streaming_config(self, stream_cfg: dict[str, Any]) -> None:
        if not isinstance(stream_cfg, dict):
            return
        transport = stream_cfg.get("defaultTransport")
        if transport in ("tcp", "udp"):
            self.rtsp_transport = str(transport)
            for _, p in self._pipeline_snapshot():
                p.stream_reader.set_rtsp_transport(self.rtsp_transport)

    def get_health_status(self) -> dict[str, Any]:
        now = time.time()
        cameras_health: dict[int, dict[str, Any]] = {}
        for cid, p in self._pipeline_snapshot():
            last_ts = p.stream_reader.last_frame_ts
            age_sec = round(now - last_ts, 2) if last_ts > 0 else None
            cameras_health[cid] = {
                "connected": p.stream_reader.is_connected,
                "last_frame_age_sec": age_sec,
            }

        return {
            "status": "healthy",
            "active_cameras": len(self._pipeline_snapshot()),
            "cameras": cameras_health,
        }

    def start(self) -> None:
        self._stop_event.clear()

        if self.redis_client is not None:
            t_listen = threading.Thread(
                target=self.toggle_sync.listen_loop,
                args=(self.redis_client, "ai:toggle", self._stop_event),
                daemon=True,
                name="toggle-listener",
            )
            t_recon = threading.Thread(
                target=self.toggle_sync.reconciliation_loop,
                args=(self.redis_client, self.get_all_monitored_camera_ids, self._stop_event, 5.0),
                daemon=True,
                name="reconciliation-loop",
            )
            t_gpu = threading.Thread(
                target=self.gpu_stats.publish_loop,
                args=(self.redis_client, "hw:gpu", self._stop_event, 2.0),
                daemon=True,
                name="gpu-telemetry",
            )

            self._bg_threads = [t_listen, t_recon, t_gpu]
            for t in self._bg_threads:
                t.start()

    def stop(self) -> None:
        self._stop_event.set()
        for cid in [cid for cid, _ in self._pipeline_snapshot()]:
            self.remove_camera(cid)
        for t in self._bg_threads:
            if t.is_alive():
                t.join(timeout=2.0)
        self._bg_threads.clear()
        logger.info("VisionWorkerManager stopped.")

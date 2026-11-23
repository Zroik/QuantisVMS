"""Integration and pipeline tests for VisionWorker (Spec §8.2, Gates G2.2, G2.3)."""

import json
from unittest.mock import MagicMock

import numpy as np
import pymysql

from src.detector import YOLODetector
from src.event_dedup import EventDeduplicator
from src.toggle_sync import ToggleSynchronizer
from src.worker import CameraWorkerPipeline


def test_camera_worker_pipeline_frame_processing():
    """Verify end-to-end frame processing, detection publishing, and activity indexer update."""
    mock_redis = MagicMock()
    mock_db = MagicMock()

    detector = YOLODetector(model_path="yolov8n.pt")
    toggle_sync = ToggleSynchronizer()
    event_dedup = EventDeduplicator(cooldown_sec=5.0)

    pipeline = CameraWorkerPipeline(
        camera_id=1,
        rtsp_url="rtsp://localhost:8554/cam1",
        detector=detector,
        toggle_sync=toggle_sync,
        event_dedup=event_dedup,
        redis_client=mock_redis,
        db_connection=mock_db,
        window_duration_sec=20,
    )

    # Process a synthetic frame
    frame = np.zeros((480, 640, 3), dtype=np.uint8)
    ts = 1000.0

    detections = pipeline.process_single_frame(frame, timestamp=ts)
    assert detections is not None
    assert detections["camera_id"] == 1
    assert detections["seq"] == 1
    assert "frame_ts_ms" in detections
    assert "boxes" in detections

    # Verify redis publish was called with channel 'ai:detections'
    mock_redis.publish.assert_called_once()
    call_args = mock_redis.publish.call_args[0]
    assert call_args[0] == "ai:detections"
    payload = json.loads(call_args[1])
    assert payload["camera_id"] == 1
    assert payload["seq"] == 1
    assert isinstance(payload["boxes"], list)


def test_dynamic_toggle_in_pipeline():
    """Verify toggling active classes affects pipeline output immediately without reload."""
    mock_redis = MagicMock()
    detector = YOLODetector(model_path="yolov8n.pt")
    toggle_sync = ToggleSynchronizer()
    event_dedup = EventDeduplicator(cooldown_sec=5.0)

    pipeline = CameraWorkerPipeline(
        camera_id=1,
        rtsp_url="rtsp://localhost:8554/cam1",
        detector=detector,
        toggle_sync=toggle_sync,
        event_dedup=event_dedup,
        redis_client=mock_redis,
    )

    # 1. By default, classes are active
    frame = np.zeros((480, 640, 3), dtype=np.uint8)
    d1 = pipeline.process_single_frame(frame, timestamp=10.0)
    assert d1["seq"] == 1

    # 2. Toggle all classes off
    toggle_sync.update_from_message({
        "camera_id": 1,
        "resolved_active_ids": [],
        "confidence_threshold": 0.35,
        "rev": 1,
    })

    # Next frame processed immediately uses empty active_classes (0 boxes, contiguous seq 2)
    d2 = pipeline.process_single_frame(frame, timestamp=10.1)
    assert d2["seq"] == 2
    assert len(d2["boxes"]) == 0
    assert d2["latency_ms"] == 0.0


def test_mysql_connection_timeout_kwargs(monkeypatch):
    """[AI-02] get_mysql_connection passes connect_timeout=5, read_timeout=10, write_timeout=10."""
    from src import main as worker_main

    captured_kwargs = {}

    def fake_connect(**kwargs):
        captured_kwargs.update(kwargs)
        return MagicMock()

    monkeypatch.setattr(worker_main.pymysql, "connect", fake_connect)
    worker_main.get_mysql_connection()

    assert captured_kwargs["connect_timeout"] == 5
    assert captured_kwargs["read_timeout"] == 10
    assert captured_kwargs["write_timeout"] == 10


def test_recording_time_containment_in_flush_activity_window():
    """[AI-01] flush_activity_window only persists windows contained within recording [start_ts, end_ts)."""
    from src.activity_indexer import ActivityWindow

    mock_redis = MagicMock()
    mock_db = MagicMock()
    mock_cursor = MagicMock()
    mock_db.cursor.return_value.__enter__.return_value = mock_cursor

    detector = YOLODetector(model_path="yolov8n.pt")
    toggle_sync = ToggleSynchronizer()
    event_dedup = EventDeduplicator(cooldown_sec=5.0)

    pipeline = CameraWorkerPipeline(
        camera_id=1,
        rtsp_url="rtsp://localhost:8554/cam1",
        detector=detector,
        toggle_sync=toggle_sync,
        event_dedup=event_dedup,
        redis_client=mock_redis,
        db_connection=mock_db,
        window_duration_sec=20,
    )

    # Case 1: Recording started at 2000, window was at 1960 (before recording started) -> rejected/buffered
    mock_cursor.fetchone.return_value = {"id": 55, "start_ts": 2000, "end_ts": None}
    old_win = ActivityWindow(
        window_index=0,
        start_offset_sec=0,
        duration_sec=20,
        frames_processed=10,
        person_count=1,
        vehicle_count=0,
        pet_count=0,
        other_count=0,
        weighted_activity_score=3.0,
        window_start_ts=1960.0,
    )
    pipeline.flush_activity_window(old_win)
    # Should only have executed the SELECT query, NOT the INSERT
    assert mock_cursor.execute.call_count == 1
    assert len(pipeline._buffered_windows) == 1

    # Case 2: Window at 2020 falls inside active recording [2000, None) -> persisted with rel_offset=20, window_index=1
    pipeline._buffered_windows.clear()
    mock_cursor.reset_mock()
    mock_cursor.fetchone.return_value = {"id": 55, "start_ts": 2000, "end_ts": 2060}
    valid_win = ActivityWindow(
        window_index=0,
        start_offset_sec=0,
        duration_sec=20,
        frames_processed=15,
        person_count=2,
        vehicle_count=1,
        pet_count=0,
        other_count=0,
        weighted_activity_score=8.0,
        window_start_ts=2020.0,
    )
    pipeline.flush_activity_window(valid_win)
    assert mock_cursor.execute.call_count == 2
    insert_args = mock_cursor.execute.call_args_list[1][0][1]
    assert insert_args[0] == 55  # recording_id
    assert insert_args[2] == 1   # window_index = 20 // 20 = 1
    assert insert_args[3] == 20  # start_offset_sec = 2020 - 2000 = 20


def test_consumer_loop_resilience_and_watchdog():
    """[AI-04] _consumer_loop survives unexpected KeyError/AttributeError and increments consumer_errors."""
    mock_redis = MagicMock()
    detector = YOLODetector(model_path="yolov8n.pt")
    toggle_sync = ToggleSynchronizer()
    event_dedup = EventDeduplicator(cooldown_sec=5.0)

    pipeline = CameraWorkerPipeline(
        camera_id=1,
        rtsp_url="rtsp://localhost:8554/cam1",
        detector=detector,
        toggle_sync=toggle_sync,
        event_dedup=event_dedup,
        redis_client=mock_redis,
    )

    calls = 0

    def boom_then_stop(frame, ts):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise KeyError("unexpected key error in frame")
        pipeline._stop_event.set()
        return {}

    pipeline.process_single_frame = boom_then_stop  # type: ignore[method-assign]
    frame = np.zeros((32, 32, 3), dtype=np.uint8)
    pipeline.frame_queue.put((1.0, frame))
    pipeline.frame_queue.put((2.0, frame))

    pipeline._consumer_loop()
    assert calls == 2
    assert pipeline.consumer_errors == 1


def test_partition_boxes_for_slice_remaps_and_filters():
    """HIGH-16: partition_boxes_for_slice isolates vertical bands and remaps y coordinates."""
    from src.worker import partition_boxes_for_slice

    boxes = [
        {"cls": 0, "conf": 0.90, "x1": 0.1, "y1": 0.10, "x2": 0.3, "y2": 0.40},  # cy=0.25 -> slice 0
        {"cls": 2, "conf": 0.85, "x1": 0.5, "y1": 0.60, "x2": 0.8, "y2": 0.90},  # cy=0.75 -> slice 1
    ]

    top = partition_boxes_for_slice(boxes, slice_index=0, split_count=2, allowed_classes={0, 2}, confidence_threshold=0.5)
    assert len(top) == 1
    assert top[0]["cls"] == 0
    assert top[0]["y1"] == 0.20
    assert top[0]["y2"] == 0.80
    assert top[0]["slice_remapped"] is True

    bottom = partition_boxes_for_slice(boxes, slice_index=1, split_count=2, allowed_classes={2}, confidence_threshold=0.5)
    assert len(bottom) == 1
    assert bottom[0]["cls"] == 2
    assert bottom[0]["y1"] == 0.20
    assert bottom[0]["y2"] == 0.80

    filtered_out = partition_boxes_for_slice(boxes, slice_index=1, split_count=2, allowed_classes={0}, confidence_threshold=0.5)
    assert filtered_out == []


def test_apply_ai_config_nested_weights_persists_for_new_and_existing_cameras(monkeypatch):
    """HIGH-13: apply_ai_config honors nested weights dict for existing and newly added pipelines."""
    from src.worker import CameraWorkerPipeline, VisionWorkerManager

    monkeypatch.setattr(CameraWorkerPipeline, "start", lambda self: None)
    monkeypatch.setattr(CameraWorkerPipeline, "stop", lambda self: None)

    manager = VisionWorkerManager(model_path="yolov8n.pt")
    manager.apply_ai_config({
        "inferenceFps": 12,
        "confidenceThreshold": 0.42,
        "weights": {"person": 5, "vehicle": 4, "pet": 2, "other": 1},
    })

    manager.add_camera(10, "rtsp://127.0.0.1:8554/cam10")
    p10 = manager.pipelines[10]
    assert p10.activity_indexer.person_weight == 5.0
    assert p10.activity_indexer.vehicle_weight == 4.0
    assert p10.activity_indexer.pet_weight == 2.0
    assert p10.activity_indexer.other_weight == 1.0

    manager.apply_ai_config({"weights": {"person": 7}})
    assert p10.activity_indexer.person_weight == 7.0
    assert p10.activity_indexer.vehicle_weight == 4.0


def test_pipeline_is_active_fn_respects_parent_and_child_slices():
    """BACKEND-007: stream_reader.is_active_fn is True iff parent or any child slice has active classes."""
    toggle_sync = ToggleSynchronizer()
    pipeline = CameraWorkerPipeline(
        camera_id=10,
        rtsp_url="rtsp://localhost:8554/cam10",
        detector=YOLODetector(model_path="yolov8n.pt"),
        toggle_sync=toggle_sync,
        event_dedup=EventDeduplicator(cooldown_sec=5.0),
        redis_client=MagicMock(),
        split_count=2,
        child_slices=[{"id": 11, "slice_index": 1}],
    )

    assert pipeline.stream_reader.is_active_fn is not None
    assert pipeline.stream_reader.is_active_fn() is True

    # Disable parent only -> still active because child slice 11 uses defaults
    toggle_sync.update_from_message({
        "camera_id": 10,
        "resolved_active_ids": [],
        "confidence_threshold": 0.35,
        "rev": 1,
    })
    assert pipeline.stream_reader.is_active_fn() is True

    # Disable child slice 11 as well -> now inactive
    toggle_sync.update_from_message({
        "camera_id": 11,
        "resolved_active_ids": [],
        "confidence_threshold": 0.35,
        "rev": 1,
    })
    assert pipeline.stream_reader.is_active_fn() is False

    # Re-enable child slice 11 -> active again
    toggle_sync.update_from_message({
        "camera_id": 11,
        "resolved_active_ids": [0],
        "confidence_threshold": 0.35,
        "rev": 2,
    })
    assert pipeline.stream_reader.is_active_fn() is True


def test_pipeline_publishes_single_clear_on_active_to_inactive_edge(monkeypatch):
    """Active->inactive transition emits a single empty boxes payload without spamming Redis."""
    mock_redis = MagicMock()
    detector = YOLODetector(model_path="yolov8n.pt")
    detector.detect_frame = MagicMock(  # type: ignore[method-assign]
        return_value={
            "camera_id": 1,
            "seq": 7,
            "frame_ts_ms": 1000000,
            "boxes": [{"cls": 0, "conf": 0.9, "x1": 0.1, "y1": 0.1, "x2": 0.2, "y2": 0.2}],
            "latency_ms": 1.0,
        }
    )
    toggle_sync = ToggleSynchronizer()
    pipeline = CameraWorkerPipeline(
        camera_id=1,
        rtsp_url="rtsp://localhost:8554/cam1",
        detector=detector,
        toggle_sync=toggle_sync,
        event_dedup=EventDeduplicator(cooldown_sec=5.0),
        redis_client=mock_redis,
    )

    frame = np.zeros((32, 32, 3), dtype=np.uint8)
    pipeline.process_single_frame(frame, timestamp=1000.0)
    assert mock_redis.publish.call_count == 1

    # Toggle all classes off so stream_reader stops enqueueing frames
    toggle_sync.update_from_message({
        "camera_id": 1,
        "resolved_active_ids": [],
        "confidence_threshold": 0.35,
        "rev": 1,
    })

    # First idle tick clears overlay once; second idle tick does not spam Redis
    mock_redis.reset_mock()
    pipeline._flush_inactive_overlay_if_needed(1001.0)
    pipeline._flush_inactive_overlay_if_needed(1002.0)

    assert mock_redis.publish.call_count == 1
    channel, payload_raw = mock_redis.publish.call_args[0]
    assert channel == "ai:detections"
    payload = json.loads(payload_raw)
    assert payload["camera_id"] == 1
    assert payload["boxes"] == []
    assert payload["seq"] >= 1


def test_db_skips_hot_path_ping_when_open_and_fresh():
    """BACKEND-007: healthy open DB connection skips ping() on queries within 60s."""
    mock_db = MagicMock()
    mock_db.open = True
    mock_cursor = MagicMock()
    mock_cursor.fetchone.return_value = {"id": 42, "start_ts": 1000.0}
    mock_db.cursor.return_value.__enter__.return_value = mock_cursor

    pipeline = CameraWorkerPipeline(
        camera_id=1,
        rtsp_url="rtsp://localhost:8554/cam1",
        detector=YOLODetector(model_path="yolov8n.pt"),
        toggle_sync=ToggleSynchronizer(),
        event_dedup=EventDeduplicator(cooldown_sec=5.0),
        redis_client=MagicMock(),
        db_connection=mock_db,
    )

    rec_id = pipeline._resolve_active_recording_id(timestamp=1000.0)
    assert rec_id == 42

    ok = pipeline.flush_detection_event({
        "camera_id": 1,
        "recording_id": 42,
        "class_id": 0,
        "class_name": "person",
        "confidence": 0.9,
        "bbox_json": [0.1, 0.1, 0.2, 0.2],
        "detected_at": "2026-01-01 00:00:00",
    })
    assert ok is True
    mock_db.ping.assert_not_called()


def test_db_pings_when_closed_or_stale_and_retries_once_on_operational_error(monkeypatch):
    """BACKEND-007: _ensure_db_open pings only when closed/stale; OperationalError triggers 1 reconnect + retry."""
    from src import worker as worker_mod
    from src.activity_indexer import ActivityWindow

    mono_now = {"t": 100.0}
    monkeypatch.setattr(worker_mod.time, "monotonic", lambda: mono_now["t"])

    mock_db = MagicMock()
    mock_db.open = True
    mock_cursor = MagicMock()
    mock_db.cursor.return_value.__enter__.return_value = mock_cursor

    pipeline = CameraWorkerPipeline(
        camera_id=1,
        rtsp_url="rtsp://localhost:8554/cam1",
        detector=YOLODetector(model_path="yolov8n.pt"),
        toggle_sync=ToggleSynchronizer(),
        event_dedup=EventDeduplicator(cooldown_sec=5.0),
        redis_client=MagicMock(),
        db_connection=mock_db,
    )

    # 1. Transient OperationalError during flush_detection_event -> ping(reconnect=True) once & retry succeeds
    mock_cursor.execute.side_effect = [
        pymysql.OperationalError(2006, "MySQL server has gone away"),
        None,
    ]
    ok = pipeline.flush_detection_event({
        "camera_id": 1,
        "recording_id": 10,
        "class_id": 0,
        "class_name": "person",
        "confidence": 0.88,
        "bbox_json": [0.1, 0.2, 0.3, 0.4],
        "detected_at": "2026-01-01 00:00:00",
    })
    assert ok is True
    mock_db.ping.assert_called_once_with(reconnect=True)
    assert mock_cursor.execute.call_count == 2

    # 2. Transient InterfaceError during flush_activity_window preserves buffered window and retries cleanly
    mock_db.ping.reset_mock()
    mock_cursor.execute.reset_mock()
    mock_cursor.execute.side_effect = [
        pymysql.InterfaceError(0, "lost connection"),
        None,
        None,
        None,
        None,
    ]
    mock_cursor.fetchone.return_value = {"id": 55, "start_ts": 2000, "end_ts": None}
    buffered_win = ActivityWindow(
        window_index=0,
        start_offset_sec=0,
        duration_sec=20,
        frames_processed=5,
        person_count=1,
        vehicle_count=0,
        pet_count=0,
        other_count=0,
        weighted_activity_score=3.0,
        window_start_ts=2000.0,
    )
    current_win = ActivityWindow(
        window_index=1,
        start_offset_sec=20,
        duration_sec=20,
        frames_processed=6,
        person_count=1,
        vehicle_count=0,
        pet_count=0,
        other_count=0,
        weighted_activity_score=3.0,
        window_start_ts=2020.0,
    )
    pipeline._buffered_windows.append(buffered_win)
    pipeline.flush_activity_window(current_win)

    mock_db.ping.assert_called_once_with(reconnect=True)
    assert pipeline._buffered_windows == []
    assert pipeline.dropped_activity_windows == 0
    assert mock_cursor.execute.call_count == 5

    # 3. Stale (>= 60s) or closed connection triggers proactive ping before query
    mock_db.ping.reset_mock()
    mock_cursor.execute.side_effect = None
    mock_cursor.fetchone.return_value = {"id": 99, "start_ts": 3000.0}
    mono_now["t"] = 165.0
    assert pipeline._resolve_active_recording_id(timestamp=3005.0) == 99
    mock_db.ping.assert_called_once_with(reconnect=True)

    mock_db.ping.reset_mock()
    mock_db.open = False
    mono_now["t"] = 166.0
    assert pipeline._resolve_active_recording_id(timestamp=3020.0) == 99
    mock_db.ping.assert_called_once_with(reconnect=True)

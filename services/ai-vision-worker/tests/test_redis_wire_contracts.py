"""Cross-service Redis wire and system_config contract tests (Task 4.2 / Q-15)."""

import json
import threading
import time
from pathlib import Path
from typing import Any, Self
from unittest.mock import MagicMock

import numpy as np

from src import main as worker_main
from src.detector import YOLODetector
from src.event_dedup import EventDeduplicator
from src.toggle_sync import ToggleSynchronizer
from src.worker import CameraWorkerPipeline, VisionWorkerManager

FIXTURES_PATH = Path(__file__).resolve().parents[3] / "docs" / "contracts" / "redis-wire-fixtures.json"


def _load_fixtures() -> dict[str, Any]:
    return json.loads(FIXTURES_PATH.read_text(encoding="utf-8"))


class _FakePubSub:
    def __init__(self, messages: list[dict[str, Any]], stop_event: threading.Event) -> None:
        self._messages = list(messages)
        self._stop_event = stop_event
        self.subscribed_channels: tuple[str, ...] = ()
        self.closed = False

    def subscribe(self, *channels: str) -> None:
        self.subscribed_channels = channels

    def get_message(self, ignore_subscribe_messages: bool = True, timeout: float = 1.0) -> dict[str, Any] | None:
        if self._messages:
            return self._messages.pop(0)
        self._stop_event.set()
        return None

    def unsubscribe(self, *_channels: str) -> None:
        return None

    def close(self) -> None:
        self.closed = True


class _FakeRedis:
    def __init__(self, messages: list[dict[str, Any]], stop_event: threading.Event) -> None:
        self.pubsub_instance = _FakePubSub(messages, stop_event)
        self.published: list[tuple[str, str]] = []

    def pubsub(self) -> _FakePubSub:
        return self.pubsub_instance

    def publish(self, channel: str, data: str) -> int:
        self.published.append((channel, data))
        return 1


class _FakeCursor:
    def __init__(self, config_rows: list[dict[str, Any]], slice_rows: dict[int, tuple[int, list[dict[str, Any]]]] | None = None) -> None:
        self._config_rows = config_rows
        self._slice_rows = slice_rows or {}
        self._last_mode = ""
        self._last_cam_id = 0

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_args: object) -> None:
        return None

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        if "FROM system_config" in sql:
            self._last_mode = "system_config"
        elif "FROM cameras WHERE id = %s" in sql:
            self._last_mode = "camera_parent"
            self._last_cam_id = int(params[0])
        elif "FROM cameras" in sql and "parent_camera_id = %s" in sql:
            self._last_mode = "camera_children"
            self._last_cam_id = int(params[0])
        else:
            self._last_mode = ""

    def fetchall(self) -> list[dict[str, Any]]:
        if self._last_mode == "system_config":
            return self._config_rows
        if self._last_mode == "camera_children":
            _, children = self._slice_rows.get(self._last_cam_id, (1, []))
            return children
        return []

    def fetchone(self) -> dict[str, Any] | None:
        if self._last_mode == "camera_parent":
            split_count, _ = self._slice_rows.get(self._last_cam_id, (1, []))
            return {
                "split_count": split_count,
                "enabled": 1,
                "archived_at": None,
                "parent_camera_id": None,
            }
        return None


class _FakeDbConn:
    def __init__(self, config_rows: list[dict[str, Any]], slice_rows: dict[int, tuple[int, list[dict[str, Any]]]] | None = None) -> None:
        self._cursor = _FakeCursor(config_rows, slice_rows)

    def ping(self, reconnect: bool = True) -> None:
        return None

    def cursor(self) -> _FakeCursor:
        return self._cursor


def _make_redis_msg(channel: str, payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "type": "message",
        "channel": channel.encode("utf-8"),
        "data": json.dumps(payload).encode("utf-8"),
    }


def test_system_config_fixture_loads_into_vision_worker_manager(monkeypatch):
    """_load_initial_system_config applies canonical system_config sections to VisionWorkerManager."""
    fixtures = _load_fixtures()
    sys_cfg = fixtures["system_config"]
    sections = sys_cfg["defaultSections"]

    assert set(sys_cfg["sectionKeys"]) == {
        "general",
        "camera_streaming",
        "ai_engine",
        "recording",
        "compression",
        "storage",
        "network",
        "performance",
        "security",
    }
    assert set(sections.keys()) == set(sys_cfg["sectionKeys"])

    monkeypatch.setattr(CameraWorkerPipeline, "start", lambda self: None)
    monkeypatch.setattr(CameraWorkerPipeline, "stop", lambda self: None)

    manager = VisionWorkerManager(model_path="yolo26n.pt")
    db_rows = [
        {"config_key": "ai_engine", "config_value": json.dumps(sections["ai_engine"])},
        {"config_key": "camera_streaming", "config_value": json.dumps(sections["camera_streaming"])},
    ]
    worker_main._load_initial_system_config(_FakeDbConn(db_rows), manager)

    assert manager.target_fps == float(sections["ai_engine"]["inferenceFps"])
    assert manager.toggle_sync.default_confidence == float(sections["ai_engine"]["confidenceThreshold"])
    assert manager._weights == {
        "person": float(sections["ai_engine"]["weights"]["person"]),
        "vehicle": float(sections["ai_engine"]["weights"]["vehicle"]),
        "pet": float(sections["ai_engine"]["weights"]["pet"]),
        "other": float(sections["ai_engine"]["weights"]["other"]),
    }
    assert manager.rtsp_transport == sections["camera_streaming"]["defaultTransport"]


def test_system_config_changed_fixture_updates_active_pipelines(monkeypatch):
    """listen_camera_changes handles both partial_update and factory_reset system:config_changed fixtures."""
    fixtures = _load_fixtures()
    cfg_variants = fixtures["channels"]["system:config_changed"]

    monkeypatch.setattr(CameraWorkerPipeline, "start", lambda self: None)
    monkeypatch.setattr(CameraWorkerPipeline, "stop", lambda self: None)

    manager = VisionWorkerManager(model_path="yolo26n.pt")
    manager.add_camera(1, "rtsp://mediamtx:8554/cam1")

    # 1) partial_update raises inferenceFps -> 12, confidenceThreshold -> 0.4, person weight -> 4
    stop1 = threading.Event()
    redis1 = _FakeRedis([_make_redis_msg("system:config_changed", cfg_variants["partial_update"])], stop1)
    worker_main.listen_camera_changes(redis1, manager, None, stop1)

    assert redis1.pubsub_instance.subscribed_channels == ("camera:changed", "system:config_changed", "recording:status")
    assert redis1.pubsub_instance.closed is True
    assert manager.target_fps == 12.0
    assert manager.pipelines[1].stream_reader.target_fps == 12.0
    assert manager.toggle_sync.default_confidence == 0.4
    assert manager.pipelines[1].activity_indexer.person_weight == 4.0

    # 2) factory_reset restores defaults from nested config object (10 fps, 0.35 conf, weight 3)
    stop2 = threading.Event()
    redis2 = _FakeRedis([_make_redis_msg("system:config_changed", cfg_variants["factory_reset"])], stop2)
    worker_main.listen_camera_changes(redis2, manager, None, stop2)

    assert manager.target_fps == 10.0
    assert manager.pipelines[1].stream_reader.target_fps == 10.0
    assert manager.toggle_sync.default_confidence == 0.35
    assert manager.pipelines[1].activity_indexer.person_weight == 3.0


def test_camera_changed_fixtures_drive_pipeline_lifecycle(monkeypatch):
    """listen_camera_changes processes every camera:changed fixture variant against VisionWorkerManager."""
    fixtures = _load_fixtures()
    cam_events = fixtures["channels"]["camera:changed"]

    monkeypatch.setattr(CameraWorkerPipeline, "start", lambda self: None)
    monkeypatch.setattr(CameraWorkerPipeline, "stop", lambda self: None)

    manager = VisionWorkerManager(model_path="yolo26n.pt")
    fake_db = _FakeDbConn([], slice_rows={1: (2, [{"id": 2, "slice_index": 1}])})

    # added -> registers cam 1
    stop_evt = threading.Event()
    worker_main.listen_camera_changes(
        _FakeRedis([_make_redis_msg("camera:changed", cam_events["added"])], stop_evt),
        manager,
        fake_db,
        stop_evt,
    )
    assert list(manager.get_camera_ids()) == [1]
    initial_pipeline = manager.pipelines[1]

    # updated_slices -> updates slices in-place without recreating pipeline
    stop_evt = threading.Event()
    worker_main.listen_camera_changes(
        _FakeRedis([_make_redis_msg("camera:changed", cam_events["updated_slices"])], stop_evt),
        manager,
        fake_db,
        stop_evt,
    )
    assert manager.pipelines[1] is initial_pipeline
    assert manager.pipelines[1].get_slice_ids() == [2]
    assert list(manager.get_all_monitored_camera_ids()) == [1, 2]

    # updated_enabled -> replaces pipeline cleanly when rtsp_changed is true
    stop_evt = threading.Event()
    worker_main.listen_camera_changes(
        _FakeRedis([_make_redis_msg("camera:changed", cam_events["updated_enabled"])], stop_evt),
        manager,
        fake_db,
        stop_evt,
    )
    assert 1 in manager.get_camera_ids()
    assert manager.pipelines[1] is not initial_pipeline

    # updated_disabled -> stops pipeline
    stop_evt = threading.Event()
    worker_main.listen_camera_changes(
        _FakeRedis([_make_redis_msg("camera:changed", cam_events["updated_disabled"])], stop_evt),
        manager,
        fake_db,
        stop_evt,
    )
    assert list(manager.get_camera_ids()) == []

    # Re-add and verify removed_archived, removed_purged, and removed_child_slice
    for removal_key in ("removed_archived", "removed_purged"):
        manager.add_camera(1, "rtsp://mediamtx:8554/cam1")
        stop_evt = threading.Event()
        worker_main.listen_camera_changes(
            _FakeRedis([_make_redis_msg("camera:changed", cam_events[removal_key])], stop_evt),
            manager,
            fake_db,
            stop_evt,
        )
        assert list(manager.get_camera_ids()) == []

    stop_evt = threading.Event()
    worker_main.listen_camera_changes(
        _FakeRedis([_make_redis_msg("camera:changed", cam_events["removed_child_slice"])], stop_evt),
        manager,
        fake_db,
        stop_evt,
    )
    assert list(manager.get_camera_ids()) == []


def test_ai_toggle_fixtures_drive_toggle_synchronizer():
    """ToggleSynchronizer.listen_loop & update_from_message accept rest_update and socket_toggle fixtures."""
    fixtures = _load_fixtures()
    toggles = fixtures["channels"]["ai:toggle"]

    sync = ToggleSynchronizer()
    stop_evt = threading.Event()
    fake_redis = _FakeRedis(
        [
            _make_redis_msg("ai:toggle", toggles["rest_update"]),
            _make_redis_msg("ai:toggle", toggles["socket_toggle"]),
        ],
        stop_evt,
    )
    sync.listen_loop(fake_redis, channel="ai:toggle", stop_event=stop_evt)

    state = sync.get_state(toggles["socket_toggle"]["camera_id"])
    assert state.rev == toggles["socket_toggle"]["rev"]
    assert state.active_classes == sorted(toggles["socket_toggle"]["resolved_active_ids"])
    assert state.confidence_threshold == toggles["socket_toggle"]["confidence_threshold"]

    # Replaying lower-rev rest_update must be rejected
    assert sync.update_from_message(toggles["rest_update"]) is False
    assert sync.get_state(1).rev == 4


def test_ai_toggle_rejects_malformed_and_drifted_payloads():
    """ToggleSynchronizer.update_from_message fails closed without mutating state on wire drift."""
    sync = ToggleSynchronizer()
    assert (
        sync.update_from_message(
            {
                "rev": 5,
                "camera_id": 1,
                "resolved_active_ids": [0, 2],
                "confidence_threshold": 0.45,
            }
        )
        is True
    )

    bad_payloads: list[Any] = [
        None,
        [1, 2, 3],
        "not-a-dict",
        # Missing required fields
        {"rev": 10, "camera_id": 10, "confidence_threshold": 0.4},
        {"camera_id": 12, "resolved_active_ids": [0], "confidence_threshold": 0.4},
        {"rev": 10, "camera_id": 10, "resolved_active_ids": [0]},
        {"rev": 10, "resolved_active_ids": [0], "confidence_threshold": 0.4},
        # Invalid resolved_active_ids container / elements
        {"rev": 11, "camera_id": 11, "resolved_active_ids": "012", "confidence_threshold": 0.4},
        {"rev": 11, "camera_id": 11, "resolved_active_ids": None, "confidence_threshold": 0.4},
        {"rev": 11, "camera_id": 11, "resolved_active_ids": b"012", "confidence_threshold": 0.4},
        {"rev": 11, "camera_id": 11, "resolved_active_ids": [0, True], "confidence_threshold": 0.4},
        {"rev": 11, "camera_id": 11, "resolved_active_ids": [0, "2"], "confidence_threshold": 0.4},
        # Invalid camera_id / rev types and bounds (including bool)
        {"rev": 10, "camera_id": True, "resolved_active_ids": [0], "confidence_threshold": 0.4},
        {"rev": 10, "camera_id": 0, "resolved_active_ids": [0], "confidence_threshold": 0.4},
        {"rev": 10, "camera_id": -1, "resolved_active_ids": [0], "confidence_threshold": 0.4},
        {"rev": 10, "camera_id": "10", "resolved_active_ids": [0], "confidence_threshold": 0.4},
        {"rev": True, "camera_id": 10, "resolved_active_ids": [0], "confidence_threshold": 0.4},
        {"rev": -1, "camera_id": 10, "resolved_active_ids": [0], "confidence_threshold": 0.4},
        {"rev": "10", "camera_id": 10, "resolved_active_ids": [0], "confidence_threshold": 0.4},
        # Invalid confidence_threshold (bool, negative, out-of-bounds, NaN, inf)
        {"rev": 13, "camera_id": 1, "resolved_active_ids": [0], "confidence_threshold": True},
        {"rev": 13, "camera_id": 1, "resolved_active_ids": [0], "confidence_threshold": -5.0},
        {"rev": 13, "camera_id": 1, "resolved_active_ids": [0], "confidence_threshold": 0.0},
        {"rev": 13, "camera_id": 1, "resolved_active_ids": [0], "confidence_threshold": 1.01},
        {"rev": 13, "camera_id": 1, "resolved_active_ids": [0], "confidence_threshold": float("nan")},
        {"rev": 13, "camera_id": 1, "resolved_active_ids": [0], "confidence_threshold": float("inf")},
        {
            "rev": 13,
            "camera_id": 1,
            "resolved_active_ids": [0],
            "confidence_threshold": float("-inf"),
        },
        {"rev": 13, "camera_id": 1, "resolved_active_ids": [0], "confidence_threshold": "bad"},
    ]

    for bad in bad_payloads:
        assert sync.update_from_message(bad) is False

    # Neither camera 1's existing state nor unseen cameras (10..13) were mutated
    cam1 = sync.get_state(1)
    assert cam1.rev == 5
    assert cam1.active_classes == [0, 2]
    assert cam1.confidence_threshold == 0.45
    assert 10 not in sync._states
    assert 11 not in sync._states
    assert 12 not in sync._states
    assert 13 not in sync._states


def test_ai_detections_producer_matches_wire_fixtures():
    """CameraWorkerPipeline._publish_detections and split-slice path emit payloads matching ai:detections fixtures."""
    fixtures = _load_fixtures()
    std_fixture = fixtures["channels"]["ai:detections"]["standard"]
    slice_fixture = fixtures["channels"]["ai:detections"]["split_slice"]

    mock_redis = MagicMock()
    detector = YOLODetector(model_path="yolo26n.pt")
    pipeline = CameraWorkerPipeline(
        camera_id=1,
        rtsp_url="rtsp://mediamtx:8554/cam1",
        detector=detector,
        toggle_sync=ToggleSynchronizer(),
        event_dedup=EventDeduplicator(cooldown_sec=5.0),
        redis_client=mock_redis,
        split_count=2,
        child_slices=[{"id": 2, "slice_index": 1}],
    )

    pipeline._publish_detections(
        target_camera_id=std_fixture["camera_id"],
        seq=std_fixture["seq"],
        frame_ts_ms=std_fixture["frame_ts_ms"],
        boxes=std_fixture["boxes"],
    )
    channel, raw_payload = mock_redis.publish.call_args[0]
    assert channel == "ai:detections"
    emitted_std = json.loads(raw_payload)
    assert emitted_std == std_fixture

    # Verify split-slice production path produces slice_remapped boxes matching split_slice fixture keys
    mock_redis.reset_mock()
    detector.detect_frame = MagicMock(  # type: ignore[method-assign]
        return_value={
            "camera_id": 1,
            "seq": slice_fixture["seq"],
            "frame_ts_ms": slice_fixture["frame_ts_ms"],
            "boxes": [
                {"cls": 2, "conf": 0.854, "x1": 0.5, "y1": 0.6, "x2": 0.8, "y2": 0.9},
            ],
            "latency_ms": 5.0,
        }
    )
    frame = np.zeros((32, 32, 3), dtype=np.uint8)
    pipeline.process_single_frame(frame, timestamp=time.time())

    published_payloads = [json.loads(c[0][1]) for c in mock_redis.publish.call_args_list if c[0][0] == "ai:detections"]
    assert len(published_payloads) == 2
    child_payload = next(p for p in published_payloads if p["camera_id"] == slice_fixture["camera_id"])
    assert set(child_payload.keys()) == set(slice_fixture.keys())
    assert len(child_payload["boxes"]) == 1
    assert set(child_payload["boxes"][0].keys()) == set(slice_fixture["boxes"][0].keys())
    assert child_payload["boxes"][0]["slice_remapped"] is True


def test_recording_status_fixtures_update_pipeline_state(monkeypatch):
    """listen_camera_changes + VisionWorkerManager.on_recording_status handle all recording:status fixtures."""
    fixtures = _load_fixtures()
    rec_variants = fixtures["channels"]["recording:status"]

    monkeypatch.setattr(CameraWorkerPipeline, "start", lambda self: None)
    monkeypatch.setattr(CameraWorkerPipeline, "stop", lambda self: None)

    manager = VisionWorkerManager(model_path="yolo26n.pt")
    manager.add_camera(1, "rtsp://mediamtx:8554/cam1")
    pipeline = manager.pipelines[1]

    # recorder_started -> sets current_recording_id
    stop1 = threading.Event()
    worker_main.listen_camera_changes(
        _FakeRedis([_make_redis_msg("recording:status", rec_variants["recorder_started"])], stop1),
        manager,
        None,
        stop1,
    )
    assert pipeline.current_recording_id == rec_variants["recorder_started"]["recording_id"]

    # recorder_finalized -> clears current_recording_id
    stop2 = threading.Event()
    worker_main.listen_camera_changes(
        _FakeRedis([_make_redis_msg("recording:status", rec_variants["recorder_finalized"])], stop2),
        manager,
        None,
        stop2,
    )
    assert pipeline.current_recording_id is None

    # transition_queued, pipeline_encoding, and worker_failed (omits camera_id) are all handled safely
    stop3 = threading.Event()
    worker_main.listen_camera_changes(
        _FakeRedis(
            [
                _make_redis_msg("recording:status", rec_variants["transition_queued"]),
                _make_redis_msg("recording:status", rec_variants["pipeline_encoding"]),
                _make_redis_msg("recording:status", rec_variants["worker_failed"]),
            ],
            stop3,
        ),
        manager,
        None,
        stop3,
    )
    assert pipeline.current_recording_id is None

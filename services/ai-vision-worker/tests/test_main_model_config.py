"""Tests for YOLO26n model configuration coherence, heartbeat fields, and export_trt CLI."""

from pathlib import Path
from types import SimpleNamespace

import pytest

from src import export_trt
from src.main import build_heartbeat_payload, resolve_and_validate_model_config


def test_accepts_coherent_yolo26n_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    weight = tmp_path / "yolo26n.pt"
    weight.write_bytes(b"weights")
    monkeypatch.setenv("MODEL_NAME", "yolo26n")
    monkeypatch.setenv("MODEL_PATH", str(weight))

    model_name, model_path = resolve_and_validate_model_config()
    assert model_name == "yolo26n"
    assert model_path == str(weight)


def test_rejects_legacy_yolov8_model_name(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    weight = tmp_path / "yolo26n.pt"
    weight.write_bytes(b"weights")
    monkeypatch.setenv("MODEL_NAME", "yolov8n")
    monkeypatch.setenv("MODEL_PATH", str(weight))

    with pytest.raises(ValueError, match="Unsupported legacy MODEL_NAME"):
        resolve_and_validate_model_config()


def test_rejects_legacy_yolov8_model_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    weight = tmp_path / "yolov8n.pt"
    weight.write_bytes(b"weights")
    monkeypatch.setenv("MODEL_NAME", "yolo26n")
    monkeypatch.setenv("MODEL_PATH", str(weight))

    with pytest.raises(ValueError, match="Unsupported legacy MODEL_PATH"):
        resolve_and_validate_model_config()


def test_rejects_incoherent_model_name_and_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    weight = tmp_path / "other_model.pt"
    weight.write_bytes(b"weights")
    monkeypatch.setenv("MODEL_NAME", "yolo26n")
    monkeypatch.setenv("MODEL_PATH", str(weight))

    with pytest.raises(ValueError, match="Incoherent model configuration"):
        resolve_and_validate_model_config()


def test_rejects_missing_model_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MODEL_NAME", "yolo26n_missing")
    monkeypatch.setenv("MODEL_PATH", str(tmp_path / "yolo26n_missing.pt"))

    with pytest.raises(FileNotFoundError, match="MODEL_PATH does not exist"):
        resolve_and_validate_model_config()


def test_build_heartbeat_payload_includes_tensorrt_fields() -> None:
    detector = SimpleNamespace(
        model_path="/data/models/yolo26n.pt",
        effective_model_path="/data/models/yolo26n_sm89_abc123def456_fp16.engine",
        device="cuda:0",
        backend_format="tensorrt",
        precision="fp16",
        tensorrt_version="10.7.0",
    )
    manager = SimpleNamespace(
        detector=detector,
        get_camera_ids=lambda: [1, 2],
        get_reader_health=lambda: {1: True, 2: True},
        get_consumer_health=lambda: {1: True, 2: True},
        get_consumer_errors=lambda: {1: 0, 2: 0},
    )

    payload = build_heartbeat_payload("yolo26n", "/data/models/yolo26n.pt", manager)
    assert payload["backend"] == "tensorrt"
    assert payload["precision"] == "fp16"
    assert payload["engine_path"] == "/data/models/yolo26n_sm89_abc123def456_fp16.engine"
    assert payload["tensorrt_version"] == "10.7.0"
    assert payload["model_path"] == "/data/models/yolo26n.pt"
    assert payload["device"] == "cuda:0"


def test_export_trt_cli_validates_fp16_and_exits_nonzero_on_mismatch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    weight = tmp_path / "yolo26n.pt"
    weight.write_bytes(b"weights")
    monkeypatch.setenv("MODEL_NAME", "yolo26n")
    monkeypatch.setenv("MODEL_PATH", str(weight))

    monkeypatch.setattr(
        export_trt,
        "YOLODetector",
        lambda **_kw: SimpleNamespace(
            backend_format="tensorrt",
            precision="fp32",
            effective_model_path=str(tmp_path / "yolo26n.engine"),
            tensorrt_version="10.7.0",
            device="cuda:0",
        ),
    )
    assert export_trt.main() == 1

    monkeypatch.setattr(
        export_trt,
        "YOLODetector",
        lambda **_kw: SimpleNamespace(
            backend_format="tensorrt",
            precision="fp16",
            effective_model_path=str(tmp_path / "yolo26n_fp16.engine"),
            tensorrt_version="10.7.0",
            device="cuda:0",
        ),
    )
    assert export_trt.main() == 0

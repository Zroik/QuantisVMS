"""Unit and integration tests for YOLODetector (Spec §8.2, Errata E3, Gates G2.1, G2.2, G2.3)."""

import os
import sys
import tempfile
import types
from pathlib import Path
from unittest.mock import MagicMock

import numpy as np
import pytest

import src.detector as detector_mod
from src.detector import YOLODetector, _compute_gpu_fingerprint


def test_coco_names_assertion_gate_g2_1():
    """Gate G2.1: model.names assertion matches all Appendix A / COCO groups."""
    detector = YOLODetector(model_path="yolo26n.pt")
    model_names = detector.get_class_names()

    required_check = {
        0: "person",
        1: "bicycle",
        2: "car",
        3: "motorcycle",
        5: "bus",
        7: "truck",
        14: "bird",
        15: "cat",
        16: "dog",
        24: "backpack",
        25: "umbrella",
        26: "handbag",
        28: "suitcase",
        34: "baseball bat",
        39: "bottle",
        43: "knife",
        76: "scissors",
        62: "tv",
        63: "laptop",
        64: "mouse",
        66: "keyboard",
        67: "cell phone",
    }
    for class_id, expected_name in required_check.items():
        assert model_names[class_id] == expected_name, (
            f"Class {class_id} mismatch: expected {expected_name}, got {model_names.get(class_id)}"
        )


def test_bounding_box_normalization_gate_g2_2():
    """Gate G2.2: coords must be normalized to [0, 1]."""
    detector = YOLODetector(model_path="yolo26n.pt")

    # Mock raw prediction output with box on a 640x480 frame
    mock_box = MagicMock()
    mock_box.cls = [0]
    mock_box.conf = [0.88]
    # Pixels: x1=64, y1=48, x2=320, y2=240 on (640, 480)
    mock_box.xyxy = [[64.0, 48.0, 320.0, 240.0]]

    normalized = detector.normalize_box(mock_box, img_w=640, img_h=480)
    assert normalized["cls"] == 0
    assert normalized["conf"] == 0.88
    assert normalized["x1"] == 0.10
    assert normalized["y1"] == 0.10
    assert normalized["x2"] == 0.50
    assert normalized["y2"] == 0.50

    # Ensure bounds clamping
    clamped_box = MagicMock()
    clamped_box.cls = [2]
    clamped_box.conf = [0.95]
    clamped_box.xyxy = [[-20.0, -10.0, 700.0, 500.0]]
    clamped = detector.normalize_box(clamped_box, img_w=640, img_h=480)
    assert 0.0 <= clamped["x1"] <= 1.0
    assert 0.0 <= clamped["y1"] <= 1.0
    assert 0.0 <= clamped["x2"] <= 1.0
    assert 0.0 <= clamped["y2"] <= 1.0
    assert clamped["x1"] == 0.0
    assert clamped["y1"] == 0.0
    assert clamped["x2"] == 1.0
    assert clamped["y2"] == 1.0


def test_toggle_without_model_reload_and_contiguous_seq_gate_g2_3():
    """Gate G2.3: Toggle off person => no person boxes; model loaded once; seq contiguous."""
    detector = YOLODetector(model_path="yolo26n.pt")
    initial_model = detector.model

    frame = np.zeros((480, 640, 3), dtype=np.uint8)

    # 1. Inference with person enabled
    res1 = detector.detect_frame(
        camera_id=1,
        frame=frame,
        active_classes=[0],
        confidence_threshold=0.35,
    )
    assert res1["camera_id"] == 1
    assert res1["seq"] == 1
    assert detector.model is initial_model

    # 2. Toggle off all classes (empty active_classes)
    res2 = detector.detect_frame(
        camera_id=1,
        frame=frame,
        active_classes=[],
        confidence_threshold=0.35,
    )
    assert res2["camera_id"] == 1
    assert res2["seq"] == 2
    assert len(res2["boxes"]) == 0
    # Model instance MUST NOT be reloaded or re-instantiated
    assert detector.model is initial_model

    # 3. Subsequent frame with active classes restores detection with contiguous seq
    res3 = detector.detect_frame(
        camera_id=1,
        frame=frame,
        active_classes=[0, 2],
        confidence_threshold=0.35,
    )
    assert res3["seq"] == 3
    assert detector.model is initial_model


def _patch_cuda_and_trt(monkeypatch: pytest.MonkeyPatch, trt_ver: str = "10.7.0") -> types.SimpleNamespace:
    import torch

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "get_device_name", lambda _idx=0: "NVIDIA GeForce RTX 4060 Laptop GPU")
    monkeypatch.setattr(torch.cuda, "get_device_capability", lambda _idx=0: (8, 9))
    monkeypatch.setattr(torch.version, "cuda", "12.4")
    fake_trt = types.SimpleNamespace(__version__=trt_ver)
    monkeypatch.setitem(sys.modules, "tensorrt", fake_trt)
    return fake_trt


def test_gpu_fingerprint_invalidation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pt_file = tmp_path / "yolo26n.pt"
    pt_file.write_bytes(b"weights-v1")
    fake_trt = _patch_cuda_and_trt(monkeypatch, "10.7.0")

    fp1 = _compute_gpu_fingerprint(pt_file, imgsz=640, half=True)
    assert fp1.startswith("sm89_")

    pt_file.write_bytes(b"weights-v2")
    assert _compute_gpu_fingerprint(pt_file, imgsz=640, half=True) != fp1

    pt_file.write_bytes(b"weights-v1")
    assert _compute_gpu_fingerprint(pt_file, imgsz=640, half=False) != fp1
    assert _compute_gpu_fingerprint(pt_file, imgsz=320, half=True) != fp1

    fake_trt.__version__ = "10.8.0"
    assert _compute_gpu_fingerprint(pt_file, imgsz=640, half=True) != fp1


def test_tensorrt_cache_hit_skips_export(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pt_file = tmp_path / "yolo26n.pt"
    pt_file.write_bytes(b"weights-v1")
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    _patch_cuda_and_trt(monkeypatch, "10.7.0")

    fp = _compute_gpu_fingerprint(pt_file, imgsz=640, half=True)
    target_engine = cache_dir / f"yolo26n_{fp}_fp16.engine"
    target_engine.write_bytes(b"\x00" * (1024 * 1024 + 64))

    yolo_calls: list[tuple[str, dict]] = []

    def fake_yolo(path: str, **kwargs):
        yolo_calls.append((path, kwargs))
        model = MagicMock()
        model.names = {0: "person"}
        model.export.side_effect = AssertionError("export() must not run on cache hit")
        return model

    monkeypatch.setattr(detector_mod, "YOLO", fake_yolo)
    detector = YOLODetector(
        model_path=str(pt_file),
        device="cuda:0",
        enable_tensorrt=True,
        cache_dir=str(cache_dir),
    )

    assert detector.backend_format == "tensorrt"
    assert detector.precision == "fp16"
    assert detector.effective_model_path == str(target_engine)
    assert detector.tensorrt_version == "10.7.0"
    assert yolo_calls == [(str(target_engine), {"task": "detect"})]


def test_tensorrt_atomic_export_cleans_temp_on_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pt_file = tmp_path / "yolo26n.pt"
    pt_file.write_bytes(b"weights-v1")
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    _patch_cuda_and_trt(monkeypatch, "10.7.0")

    created_tmp_dirs: list[str] = []
    real_mkdtemp = tempfile.mkdtemp

    def tracking_mkdtemp(*args, **kwargs):
        d = real_mkdtemp(*args, **kwargs)
        created_tmp_dirs.append(d)
        return d

    monkeypatch.setattr(detector_mod.tempfile, "mkdtemp", tracking_mkdtemp)

    def fake_yolo(path: str, **kwargs):
        model = MagicMock()
        model.names = {0: "person"}
        if path.endswith(".pt") and os.path.dirname(path) in created_tmp_dirs:
            def fake_export(**_kw):
                work_dir = Path(path).parent
                (work_dir / "yolo26n.onnx").write_bytes(b"onnx-temp")
                eng = work_dir / "yolo26n.engine"
                eng.write_bytes(b"\x01" * (1024 * 1024 + 64))
                return str(eng)

            model.export = fake_export
        elif path.endswith(".engine"):
            model.predict.side_effect = RuntimeError("warmup validation failed")
        return model

    monkeypatch.setattr(detector_mod, "YOLO", fake_yolo)
    detector = YOLODetector(
        model_path=str(pt_file),
        device="cuda:0",
        enable_tensorrt=True,
        cache_dir=str(cache_dir),
        require_tensorrt=False,
    )

    assert detector.backend_format == "pytorch"
    assert detector.precision == "fp32"
    assert list(cache_dir.iterdir()) == []
    assert len(created_tmp_dirs) == 1
    assert not os.path.exists(created_tmp_dirs[0])


def test_tensorrt_runtime_error_reloads_pt_instead_of_cpu_on_engine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pt_file = tmp_path / "yolo26n.pt"
    pt_file.write_bytes(b"weights-v1")
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    _patch_cuda_and_trt(monkeypatch, "10.7.0")

    fp = _compute_gpu_fingerprint(pt_file, imgsz=640, half=True)
    target_engine = cache_dir / f"yolo26n_{fp}_fp16.engine"
    target_engine.write_bytes(b"\x00" * (1024 * 1024 + 64))

    engine_model = MagicMock()
    engine_model.names = {0: "person"}
    engine_model.predict.side_effect = RuntimeError("TRT enqueue failed")

    pt_model = MagicMock()
    pt_model.names = {0: "person"}
    pt_model.predict.return_value = []

    yolo_calls: list[tuple[str, dict]] = []

    def fake_yolo(path: str, **kwargs):
        yolo_calls.append((path, kwargs))
        return engine_model if path.endswith(".engine") else pt_model

    monkeypatch.setattr(detector_mod, "YOLO", fake_yolo)
    detector = YOLODetector(
        model_path=str(pt_file),
        device="cuda:0",
        enable_tensorrt=True,
        cache_dir=str(cache_dir),
        require_tensorrt=False,
    )
    assert detector.backend_format == "tensorrt"

    res = detector.detect_frame(1, np.zeros((480, 640, 3), dtype=np.uint8), active_classes=[0])
    assert res["boxes"] == []
    assert engine_model.predict.call_count == 1
    assert engine_model.predict.call_args.kwargs["device"] == "cuda:0"
    assert engine_model.predict.call_args.kwargs["half"] is True

    assert (str(pt_file), {"task": "detect"}) in yolo_calls
    assert detector.backend_format == "pytorch"
    assert detector.precision == "fp32"
    assert detector.effective_model_path == str(pt_file)
    assert detector.tensorrt_version is None
    assert pt_model.predict.call_args.kwargs["half"] is False


def test_require_tensorrt_fail_closed_init_and_runtime(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pt_file = tmp_path / "yolo26n.pt"
    pt_file.write_bytes(b"weights-v1")
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    _patch_cuda_and_trt(monkeypatch, "10.7.0")
    monkeypatch.setenv("REQUIRE_TENSORRT", "true")

    # Init fail-closed when TensorRT cannot be initialized on CPU
    with pytest.raises(RuntimeError, match="REQUIRE_TENSORRT=true"):
        YOLODetector(
            model_path=str(pt_file),
            device="cpu",
            enable_tensorrt=True,
            cache_dir=str(cache_dir),
        )

    # Runtime fail-closed when cached engine raises RuntimeError
    fp = _compute_gpu_fingerprint(pt_file, imgsz=640, half=True)
    target_engine = cache_dir / f"yolo26n_{fp}_fp16.engine"
    target_engine.write_bytes(b"\x00" * (1024 * 1024 + 64))

    engine_model = MagicMock()
    engine_model.names = {0: "person"}
    engine_model.predict.side_effect = RuntimeError("TRT runtime failure")

    yolo_calls: list[str] = []

    def fake_yolo(path: str, **_kwargs):
        yolo_calls.append(path)
        return engine_model

    monkeypatch.setattr(detector_mod, "YOLO", fake_yolo)
    detector = YOLODetector(
        model_path=str(pt_file),
        device="cuda:0",
        enable_tensorrt=True,
        cache_dir=str(cache_dir),
    )

    with pytest.raises(RuntimeError, match="TRT runtime failure"):
        detector.detect_frame(1, np.zeros((480, 640, 3), dtype=np.uint8), active_classes=[0])
    assert yolo_calls == [str(target_engine)]


def test_tensorrt_export_publishes_when_chmod_raises_permission_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pt_file = tmp_path / "yolo26n.pt"
    pt_file.write_bytes(b"weights-v1")
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    _patch_cuda_and_trt(monkeypatch, "10.7.0")

    fp = _compute_gpu_fingerprint(pt_file, imgsz=640, half=True)
    expected_engine = cache_dir / f"yolo26n_{fp}_fp16.engine"

    def deny_chmod(*_args, **_kwargs):
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(detector_mod.os, "chmod", deny_chmod)

    def fake_yolo(path: str, **_kwargs):
        model = MagicMock()
        model.names = {0: "person"}
        if path.endswith(".pt"):
            def fake_export(**_kw):
                work_dir = Path(path).parent
                (work_dir / "yolo26n.onnx").write_bytes(b"onnx-temp")
                eng = work_dir / "yolo26n.engine"
                eng.write_bytes(b"\x02" * (1024 * 1024 + 64))
                return str(eng)

            model.export = fake_export
        return model

    monkeypatch.setattr(detector_mod, "YOLO", fake_yolo)
    detector = YOLODetector(
        model_path=str(pt_file),
        device="cuda:0",
        enable_tensorrt=True,
        cache_dir=str(cache_dir),
        require_tensorrt=True,
    )

    assert detector.backend_format == "tensorrt"
    assert detector.precision == "fp16"
    assert detector.effective_model_path == str(expected_engine)
    assert expected_engine.exists()
    assert [p.name for p in cache_dir.iterdir()] == [expected_engine.name]

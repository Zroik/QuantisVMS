"""YOLO Detector Engine Runner with Dynamic Class Filtering & TensorRT Cache (Spec §8.2, Errata E3)."""

import hashlib
import inspect
import logging
import os
import shutil
import threading
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import numpy as np
import ultralytics
from ultralytics import YOLO

logger = logging.getLogger(__name__)


def resolve_model_path(model_path: str) -> str:
    """Resolve model_path against CWD, MODEL_DIR (/data/models), or repo ./data/models."""
    if os.path.exists(model_path):
        return model_path

    basename = os.path.basename(model_path)
    candidates = [
        os.path.join(os.getenv("MODEL_DIR", "/data/models"), basename),
        str(Path(__file__).resolve().parents[3] / "data" / "models" / basename),
    ]
    for candidate in candidates:
        if os.path.exists(candidate):
            return candidate
    return model_path


def _compute_gpu_fingerprint() -> str:
    gpu_name = "cpu"
    arch = "cpu"
    trt_ver = "none"
    try:
        import torch

        if torch.cuda.is_available():
            gpu_name = torch.cuda.get_device_name(0)
            major, minor = torch.cuda.get_device_capability(0)
            arch = f"sm{major}{minor}"
    except (ImportError, RuntimeError) as exc:
        logger.debug("CUDA device query unavailable for TensorRT fingerprint: %s", exc)

    try:
        import tensorrt as trt  # type: ignore[import-not-found]

        trt_ver = str(getattr(trt, "__version__", "unknown"))
    except ImportError:
        trt_ver = "notrt"

    ultra_ver = str(getattr(ultralytics, "__version__", "unknown"))
    digest = hashlib.sha256(f"{gpu_name}:{arch}:{trt_ver}:{ultra_ver}".encode()).hexdigest()[:12]
    return f"{arch}_{digest}"


class YOLODetector:
    """
    Supervises a single loaded YOLO instance.
    Supports optional GPU-fingerprinted TensorRT .engine caching in /data/models
    and dynamic sub-second class filtering via classes=<ids> without reloading (Spec §8.2).
    """

    def __init__(
        self,
        model_path: str = "yolov8n.pt",
        device: str | None = None,
        enable_tensorrt: bool | None = None,
        cache_dir: str | None = None,
    ) -> None:
        resolved_source = resolve_model_path(model_path)
        self.model_path = resolved_source
        if device is None:
            try:
                import torch

                self.device = "cuda:0" if torch.cuda.is_available() else "cpu"
            except (ImportError, RuntimeError):
                self.device = "cpu"
        else:
            self.device = device

        trt_enabled = (
            enable_tensorrt
            if enable_tensorrt is not None
            else os.getenv("ENABLE_TENSORRT", "false").lower() == "true"
        )
        models_dir = cache_dir or os.getenv("MODEL_CACHE_DIR", "/data/models")
        self.backend_format = "pytorch"
        effective_model_path = resolved_source

        if trt_enabled and self.device.startswith("cuda") and not resolved_source.endswith(".engine"):
            cached_engine = self._resolve_or_build_tensorrt_engine(resolved_source, models_dir)
            if cached_engine is not None:
                effective_model_path = cached_engine
                self.backend_format = "tensorrt"

        logger.info(
            "Loading YOLO model from %s on device %s (backend=%s)...",
            effective_model_path,
            self.device,
            self.backend_format,
        )
        self.model = YOLO(effective_model_path)
        if self.device.startswith("cuda") and self.backend_format == "pytorch":
            try:
                self.model.to(self.device)
            except (RuntimeError, ValueError) as exc:
                logger.warning("Could not move model to %s (%s); falling back to CPU", self.device, exc)
                self.device = "cpu"

        self._seq_by_camera: dict[int, int] = {}
        self._inference_lock = threading.Lock()
        logger.info("YOLO model loaded successfully. Classes count: %d", len(self.model.names))

    def _resolve_or_build_tensorrt_engine(self, source_pt: str, cache_dir: str) -> str | None:
        """Return cached TensorRT .engine path in cache_dir, exporting once if missing."""
        try:
            stem = Path(source_pt).stem
            fp = _compute_gpu_fingerprint()
            half = os.getenv("TENSORRT_FP16", "true").lower() != "false"
            prec = "fp16" if half else "fp32"
            os.makedirs(cache_dir, exist_ok=True)
            target_engine = os.path.join(cache_dir, f"{stem}_{fp}_{prec}.engine")
            if os.path.exists(target_engine) and os.path.getsize(target_engine) > 1024:
                logger.info("Using cached TensorRT engine: %s", target_engine)
                return target_engine

            logger.info("Exporting TensorRT engine to %s (half=%s)...", target_engine, half)
            exporter = YOLO(source_pt)
            export_kwargs: dict[str, Any] = {"format": "engine", "device": 0, "imgsz": 640}
            sig = inspect.signature(exporter.export)
            if "half" in sig.parameters:
                export_kwargs["half"] = half
            exported_path = str(exporter.export(**export_kwargs))
            if exported_path and os.path.exists(exported_path):
                if os.path.abspath(exported_path) != os.path.abspath(target_engine):
                    shutil.move(exported_path, target_engine)
                return target_engine
        except (ImportError, RuntimeError, OSError, ValueError, TypeError) as exc:
            logger.warning("TensorRT engine export unavailable (%s); continuing with PyTorch", exc)
        return None

    def get_class_names(self) -> dict[int, str]:
        """Return the mapping of class IDs to class names (Gate G2.1)."""
        return {int(k): str(v) for k, v in self.model.names.items()}

    def normalize_box(self, box: Any, img_w: int, img_h: int) -> dict[str, Any]:
        """Extract and normalize bounding box coordinates to [0.0, 1.0] range (Gate G2.2)."""
        cls_id = int(box.cls[0])
        conf = float(box.conf[0])

        raw_xyxy = box.xyxy[0]
        x1_px = float(raw_xyxy[0])
        y1_px = float(raw_xyxy[1])
        x2_px = float(raw_xyxy[2])
        y2_px = float(raw_xyxy[3])

        x1 = max(0.0, min(1.0, x1_px / max(1, img_w)))
        y1 = max(0.0, min(1.0, y1_px / max(1, img_h)))
        x2 = max(0.0, min(1.0, x2_px / max(1, img_w)))
        y2 = max(0.0, min(1.0, y2_px / max(1, img_h)))

        return {
            "cls": cls_id,
            "conf": round(conf, 4),
            "x1": round(x1, 4),
            "y1": round(y1, 4),
            "x2": round(x2, 4),
            "y2": round(y2, 4),
            "box": [round(x1, 4), round(y1, 4), round(x2, 4), round(y2, 4)],
        }

    def detect_frame(
        self,
        camera_id: int,
        frame: np.ndarray,
        active_classes: Sequence[int],
        confidence_threshold: float = 0.35,
        capture_ts_ms: int | None = None,
    ) -> dict[str, Any]:
        """Perform detection on a single frame with dynamic class filtering."""
        frame_ts_ms = capture_ts_ms if capture_ts_ms is not None else int(time.time() * 1000)

        with self._inference_lock:
            cur_seq = self._seq_by_camera.get(camera_id, 0) + 1
            self._seq_by_camera[camera_id] = cur_seq

            if not active_classes:
                return {
                    "camera_id": camera_id,
                    "seq": cur_seq,
                    "frame_ts_ms": frame_ts_ms,
                    "boxes": [],
                    "latency_ms": 0.0,
                }

            start_time = time.perf_counter()
            img_h, img_w = frame.shape[:2]

            predict_kwargs: dict[str, Any] = {
                "source": frame,
                "classes": list(active_classes),
                "conf": confidence_threshold,
                "verbose": False,
                "imgsz": 640,
            }
            if self.device is not None:
                predict_kwargs["device"] = self.device

            try:
                results = self.model.predict(**predict_kwargs)
            except RuntimeError as exc:
                if self.device == "cpu":
                    raise
                logger.warning("Inference failed on %s (%s); retrying on CPU", self.device, exc)
                self.device = "cpu"
                predict_kwargs["device"] = "cpu"
                results = self.model.predict(**predict_kwargs)
            inference_duration_ms = round((time.perf_counter() - start_time) * 1000, 2)

        boxes: list[dict[str, Any]] = []
        if results and len(results) > 0 and results[0].boxes is not None:
            for b in results[0].boxes:
                boxes.append(self.normalize_box(b, img_w=img_w, img_h=img_h))

        return {
            "camera_id": camera_id,
            "seq": cur_seq,
            "frame_ts_ms": frame_ts_ms,
            "boxes": boxes,
            "latency_ms": inference_duration_ms,
        }

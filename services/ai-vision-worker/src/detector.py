"""YOLO Detector Engine Runner with Dynamic Class Filtering & TensorRT Cache (Spec §8.2, Errata E3)."""

import hashlib
import inspect
import logging
import os
import shutil
import tempfile
import threading
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import numpy as np
import ultralytics
from ultralytics import YOLO

logger = logging.getLogger(__name__)
_MIN_ENGINE_BYTES = 1024 * 1024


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


def _get_tensorrt_version() -> str | None:
    try:
        import tensorrt as trt  # type: ignore[import-not-found]

        return str(getattr(trt, "__version__", "unknown"))
    except ImportError:
        return None


def _file_sha256_prefix(path: str | Path, length: int = 16) -> str:
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()[:length]
    except OSError:
        return "missing"


def _compute_gpu_fingerprint(
    source_pt: str | Path,
    imgsz: int = 640,
    half: bool = True,
) -> str:
    gpu_name = "cpu"
    arch = "cpu"
    cuda_ver = "nocuda"
    try:
        import torch

        cuda_ver = str(getattr(torch.version, "cuda", None) or "nocuda")
        if torch.cuda.is_available():
            gpu_name = torch.cuda.get_device_name(0)
            major, minor = torch.cuda.get_device_capability(0)
            arch = f"sm{major}{minor}"
    except (ImportError, RuntimeError) as exc:
        logger.debug("CUDA device query unavailable for TensorRT fingerprint: %s", exc)

    trt_ver = _get_tensorrt_version() or "notrt"
    ultra_ver = str(getattr(ultralytics, "__version__", "unknown"))
    pt_sha256 = _file_sha256_prefix(source_pt, 16)
    prec = "fp16" if half else "fp32"
    raw = f"{gpu_name}:{arch}:{cuda_ver}:{trt_ver}:{ultra_ver}:{pt_sha256}:imgsz{imgsz}:{prec}:nms0"
    digest = hashlib.sha256(raw.encode()).hexdigest()[:12]
    return f"{arch}_{digest}"


class YOLODetector:
    """
    Supervises a single loaded YOLO instance.
    Supports optional GPU-fingerprinted TensorRT .engine caching in /data/models
    and dynamic sub-second class filtering via classes=<ids> without reloading (Spec §8.2).
    """

    def __init__(
        self,
        model_path: str = "yolo26n.pt",
        device: str | None = None,
        enable_tensorrt: bool | None = None,
        cache_dir: str | None = None,
        require_tensorrt: bool | None = None,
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
        self._require_tensorrt = (
            require_tensorrt
            if require_tensorrt is not None
            else os.getenv("REQUIRE_TENSORRT", "false").lower() == "true"
        )
        half = os.getenv("TENSORRT_FP16", "true").lower() != "false"
        models_dir = cache_dir or os.getenv("MODEL_CACHE_DIR", "/data/models")
        self.backend_format = "pytorch"
        effective_model_path = resolved_source

        if resolved_source.endswith(".engine"):
            self.backend_format = "tensorrt"
        elif trt_enabled and self.device.startswith("cuda"):
            cached_engine = self._resolve_or_build_tensorrt_engine(
                resolved_source,
                models_dir,
                require_tensorrt=self._require_tensorrt,
            )
            if cached_engine is not None:
                effective_model_path = cached_engine
                self.backend_format = "tensorrt"

        if self._require_tensorrt and self.backend_format != "tensorrt":
            raise RuntimeError(
                f"REQUIRE_TENSORRT=true but TensorRT backend is unavailable "
                f"(enable_tensorrt={trt_enabled}, device={self.device}, source={resolved_source})"
            )

        self.effective_model_path = effective_model_path
        self.precision = "fp16" if (self.backend_format == "tensorrt" and half) else "fp32"
        self.tensorrt_version = _get_tensorrt_version() if self.backend_format == "tensorrt" else None

        logger.info(
            "Loading YOLO model from %s on device %s (backend=%s, precision=%s, trt=%s)...",
            self.effective_model_path,
            self.device,
            self.backend_format,
            self.precision,
            self.tensorrt_version or "none",
        )
        self.model = YOLO(self.effective_model_path, task="detect")
        if self.device.startswith("cuda") and self.backend_format == "pytorch":
            try:
                self.model.to(self.device)
            except (RuntimeError, ValueError) as exc:
                logger.warning("Could not move model to %s (%s); falling back to CPU", self.device, exc)
                self.device = "cpu"

        self._seq_by_camera: dict[int, int] = {}
        self._inference_lock = threading.Lock()
        logger.info("YOLO model loaded successfully. Classes count: %d", len(self.model.names))

    def _resolve_or_build_tensorrt_engine(
        self,
        source_pt: str,
        cache_dir: str,
        require_tensorrt: bool = False,
    ) -> str | None:
        """Return cached TensorRT .engine path in cache_dir, exporting inside an isolated temp dir."""
        tmp_dir: str | None = None
        tmp_stage: str | None = None
        try:
            stem = Path(source_pt).stem
            half = os.getenv("TENSORRT_FP16", "true").lower() != "false"
            prec = "fp16" if half else "fp32"
            fp = _compute_gpu_fingerprint(source_pt, imgsz=640, half=half)
            os.makedirs(cache_dir, exist_ok=True)
            target_engine = os.path.join(cache_dir, f"{stem}_{fp}_{prec}.engine")
            if os.path.exists(target_engine) and os.path.getsize(target_engine) > _MIN_ENGINE_BYTES:
                logger.info("Using cached TensorRT engine: %s", target_engine)
                return target_engine

            logger.info("Exporting TensorRT engine to %s (half=%s)...", target_engine, half)
            tmp_dir = tempfile.mkdtemp(prefix=f"trt_export_{os.getpid()}_")
            export_src = source_pt
            if os.path.exists(source_pt):
                export_src = os.path.join(tmp_dir, os.path.basename(source_pt))
                shutil.copyfile(source_pt, export_src)

            exporter = YOLO(export_src, task="detect")
            desired_kwargs: dict[str, Any] = {
                "format": "engine",
                "device": 0,
                "imgsz": 640,
                "half": half,
                "nms": False,
                "simplify": True,
                "workspace": 2,
            }
            sig = inspect.signature(exporter.export)
            has_var_kw = any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            )
            export_kwargs = (
                desired_kwargs
                if has_var_kw
                else {k: v for k, v in desired_kwargs.items() if k in sig.parameters}
            )
            exported_path = str(exporter.export(**export_kwargs))
            if not exported_path or not os.path.exists(exported_path):
                raise RuntimeError(f"TensorRT export produced no engine file: {exported_path}")
            engine_size = os.path.getsize(exported_path)
            if engine_size <= _MIN_ENGINE_BYTES:
                raise RuntimeError(
                    f"Exported TensorRT engine too small ({engine_size} bytes): {exported_path}"
                )

            # Warmup 1 frame in temp dir before publishing into cache_dir
            warmup_model = YOLO(exported_path, task="detect")
            warmup_frame = np.zeros((640, 640, 3), dtype=np.uint8)
            warmup_model.predict(
                source=warmup_frame,
                imgsz=640,
                device=getattr(self, "device", "cuda:0"),
                half=half,
                verbose=False,
            )
            del warmup_model

            tmp_stage = f"{target_engine}.tmp.{os.getpid()}"
            shutil.copyfile(exported_path, tmp_stage)
            try:
                os.chmod(tmp_stage, 0o644)
            except OSError:
                pass
            os.replace(tmp_stage, target_engine)
            tmp_stage = None
            return target_engine
        except (ImportError, RuntimeError, OSError, ValueError, TypeError) as exc:
            if require_tensorrt:
                logger.error("TensorRT engine export failed with REQUIRE_TENSORRT=true: %s", exc)
                raise
            logger.error("TensorRT engine export unavailable (%s); falling back to PyTorch", exc)
            return None
        finally:
            if tmp_stage and os.path.exists(tmp_stage):
                try:
                    os.remove(tmp_stage)
                except OSError:
                    pass
            if tmp_dir and os.path.exists(tmp_dir):
                shutil.rmtree(tmp_dir, ignore_errors=True)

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
                "half": self.backend_format == "tensorrt" and self.precision == "fp16",
            }
            if self.device is not None:
                predict_kwargs["device"] = self.device

            try:
                results = self.model.predict(**predict_kwargs)
            except RuntimeError as exc:
                if self.backend_format == "tensorrt":
                    if self._require_tensorrt or self.model_path.endswith(".engine"):
                        logger.error("TensorRT inference failed with fail-closed policy: %s", exc)
                        raise
                    logger.error(
                        "TensorRT inference failed on %s (%s); reloading PyTorch model from %s",
                        self.device,
                        exc,
                        self.model_path,
                    )
                    self.backend_format = "pytorch"
                    self.precision = "fp32"
                    self.effective_model_path = self.model_path
                    self.tensorrt_version = None
                    self.model = YOLO(self.model_path, task="detect")
                    predict_kwargs["half"] = False
                    if self.device and self.device.startswith("cuda"):
                        try:
                            self.model.to(self.device)
                            results = self.model.predict(**predict_kwargs)
                        except (RuntimeError, ValueError) as cuda_exc:
                            logger.warning(
                                "PyTorch CUDA fallback failed on %s (%s); using CPU",
                                self.device,
                                cuda_exc,
                            )
                            self.device = "cpu"
                            predict_kwargs["device"] = "cpu"
                            results = self.model.predict(**predict_kwargs)
                    else:
                        self.device = "cpu"
                        predict_kwargs["device"] = "cpu"
                        results = self.model.predict(**predict_kwargs)
                else:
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

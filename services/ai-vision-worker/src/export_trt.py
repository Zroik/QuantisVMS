"""One-shot CLI to pre-compile and validate the cached TensorRT FP16 engine."""

import logging
import os
import sys

from src.detector import YOLODetector
from src.main import resolve_and_validate_model_config

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("export-trt")


def main() -> int:
    try:
        _, model_path = resolve_and_validate_model_config()
        detector = YOLODetector(model_path=model_path, enable_tensorrt=True, require_tensorrt=True)
    except (ValueError, FileNotFoundError, RuntimeError, OSError) as exc:
        logger.error("TensorRT pre-compile failed: %s", exc)
        return 1

    if detector.backend_format != "tensorrt" or detector.precision != "fp16":
        logger.error(
            "Expected TensorRT FP16 engine, got backend=%s precision=%s path=%s",
            detector.backend_format,
            detector.precision,
            detector.effective_model_path,
        )
        return 1

    logger.info(
        "TensorRT FP16 engine ready: engine_path=%s trt_version=%s device=%s",
        detector.effective_model_path,
        detector.tensorrt_version or "unknown",
        detector.device,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

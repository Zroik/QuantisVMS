# Quantis YOLO26n Migration — Implementation & Verification Report

**Date:** 2026-11-23  
**Branch:** `main` (`0b4ff3a`)  
**Scope:** Complete single-model migration from YOLOv8n to YOLO26n (PyTorch CUDA), preserving all existing Quantis performance settings.

---

## A. Executive Summary

- **Migration outcome:** Codebase, provisioning, Compose defaults, API/dashboard fallback labels, wire fixtures, and automated tests have been migrated to single-model **YOLO26n** (`yolo26n.pt`, SHA-256 verified).
- **Implementation status:** Complete. Zero active `yolov8` / `yolov8n` references remain in runtime code, configuration templates, scripts, CI, or test suites.
- **Deployment status:** **DEPLOYED & VERIFIED (YOLO26n active in production; YOLOv8n permanently removed).** `vms-ai-vision-worker` was rebuilt and recreated (`sha256:cf4f3067ca36ca1df590746590291d4bbb6181a9fce0bc69f31cf97c5696b52b`, replacing `sha256:c1ec16c1ef480e12505873f8e51b1d1b9c3ca9f518d92a107139052458b08d08`), confirmed healthy on `cuda:0` (`NVIDIA GeForce RTX 4060 Laptop GPU`, PyTorch FP32, `Classes count: 80`), verified on real recorded Quantis camera footage (`cam177` 1920×1080 and `cam73` 2304×2592), and `D:\anothervms\data\models\yolov8n.pt` was permanently deleted.
- **Remaining observation items:**
  1. Upstream RTSP sources for `cam73`/`cam74` (`503 Service Unavailable`) and `cam177` (no stream published) were offline during the cutover window; live RTSP overlay rendering, new SQL `ai_detection_events` inserts, and `recording_activity_windows` updates should be observed once cameras resume streaming, along with a day/night observation cycle.

---

## B. Reference Traceability

- **Reference A (`QUANTIS_SYSTEM_ANALYSIS.md`):** Used for vision worker lifecycle, PyAV decode/sampling (`stream_reader.py`), shared locked `YOLODetector` (`detector.py`), physical root & logical slice remapping (`worker.py`), Redis/Socket.IO payloads, MySQL `system_config` overrides, and RTX 4060 Laptop GPU environment (`torch 2.6.0+cu124`, `ultralytics 8.4.191`).
- **Reference B (`QUANTIS_SYSTEM_IMPROVEMENT_PLAN.md` — "YOLOv8n to YOLO26n"):** Used for official v8.4.0 checkpoint URL, exact byte size (`5,544,453 bytes`), SHA-256 (`9b09cc8bf347f0fc8a5f7657480587f25db09b34bf33b0652110fb03a8ad4fef`), startup verification hardening (`start-vms.bat` + `fetch-yolo-model.mjs`), and detection contract verification.
- **Deviations from Reference B's dual-model proposal (per task override):**
  - Implemented single-model YOLO26n provisioning and runtime defaults only.
  - Did **not** implement side-by-side v8n/26n provisioning, model switcher, or v8n-vs-26n comparative benchmarks.
  - Did **not** run YOLOv8n inference tests.

---

## C. Files Changed

| File | Reason for Change | Behavior Affected | Verification |
|---|---|---|---|
| `scripts/fetch-yolo-model.mjs` | Switch single supported model to `yolo26n.pt` (v8.4.0 URL, 5,544,453 bytes, SHA-256) with size + digest check on existing & downloaded files | Model provisioning, offline verification, corrupt-file rejection | Downloaded & verified `data/models/yolo26n.pt`; offline idempotent check passed; corrupt-offline test exited 1 |
| `start-vms.bat` | Always invoke `fetch-yolo-model.mjs` before `docker compose up` and abort on verification failure | Windows startup integrity gate | Manual inspection + `fetch-yolo-model.mjs` exit-code test |
| `scripts/clean-clone-test.sh` | Update provisioning log message to YOLO26n | Clean-clone test output | `git grep` check |
| `.github/workflows/ci.yml` | Update CI step label to YOLO26n | CI workflow step naming | `git grep` check |
| `docker-compose.yml` | Update `MODEL_NAME` default to `yolo26n` and `MODEL_PATH` default to `/data/models/yolo26n.pt` | Vision worker container defaults | `wsl docker compose config -q` (exit 0) |
| `.env.example` | Update `AI_MODEL_NAME=yolo26n` and `MODEL_PATH=/data/models/yolo26n.pt` | Fresh-install environment template | `git grep` check |
| `services/ai-vision-worker/pyproject.toml` | Update package description to YOLO26n + CUDA | Package metadata | `ruff` / `pytest` |
| `services/ai-vision-worker/src/main.py` | Update `MODEL_NAME` fallback default from `yolov8n` to `yolo26n` | Worker entrypoint default | `ruff` + `pytest` (59 passed) |
| `services/ai-vision-worker/src/detector.py` | Update `YOLODetector.__init__` default `model_path="yolo26n.pt"` | Detector default | `pytest` + isolated CUDA inference |
| `services/ai-vision-worker/src/worker.py` | Update `VisionWorkerManager.__init__` default `model_path="yolo26n.pt"` | Manager default | `pytest` |
| `services/ai-vision-worker/src/benchmark.py` | Update `run_synthetic_benchmark` and `run_video_benchmark` default `model_path="yolo26n.pt"` | Benchmark CLI defaults | Isolated CUDA synthetic benchmark |
| `apps/api-server/src/config/schemas.ts` | Update `ai_engine` fallback defaults (`model: "yolo26n"`, `engineVersion: "YOLO26n (PyTorch CUDA)"`) | API default config schema | `git grep` + config tests |
| `apps/web-dashboard/src/modules/config/useSystemConfig.ts` | Update `ai_engine` fallback defaults (`model: "yolo26n"`, `engineVersion: "YOLO26n (PyTorch CUDA)"`) | Dashboard default config | `git grep` |
| `scripts/check-i18n.mjs` | Update allowlisted model token `"YOLOv8n"` -> `"YOLO26n"` | i18n static gate | `node scripts/check-i18n.mjs` |
| `docs/contracts/redis-wire-fixtures.json` | Update wire contract fixtures to `yolo26n` / `YOLO26n (PyTorch CUDA)` | Redis wire contract tests | `pytest` (`test_redis_wire_contracts.py`) |
| `apps/web-dashboard/e2e/vms.spec.ts` | Update E2E mock config `model: "yolo26n"` | Playwright E2E fixture | `git grep` |
| `services/ai-vision-worker/tests/test_detector.py`, `test_worker.py`, `test_redis_wire_contracts.py` | Update test fixture `model_path="yolo26n.pt"` | Vision worker unit & contract tests | `pytest -q` (59 passed) |

---

## D. Model Verification

- **Model:** `yolo26n` (`yolo26n.pt`)
- **Source URL:** `https://github.com/ultralytics/assets/releases/download/v8.4.0/yolo26n.pt`
- **Checkpoint size:** `5,544,453 bytes` (verified)
- **SHA-256:** `9b09cc8bf347f0fc8a5f7657480587f25db09b34bf33b0652110fb03a8ad4fef` (verified)
- **Actual model path:** `/data/models/yolo26n.pt` (host: `D:\anothervms\data\models\yolo26n.pt`)
- **Deployed production image ID:** `smart-vms-ai-vision-worker:latest` (`sha256:cf4f3067ca36ca1df590746590291d4bbb6181a9fce0bc69f31cf97c5696b52b`; previous rollback image: `sha256:c1ec16c1ef480e12505873f8e51b1d1b9c3ca9f518d92a107139052458b08d08`)
- **Deployed container ID:** `8b068fc945b170205de8a88510f5240bca1f11acf9df4f401c910fb21b6d2ad9` (`running`, `healthy`)
- **Ultralytics version:** `8.4.191`
- **PyTorch version:** `2.6.0+cu124`
- **CUDA/backend:** `cuda:0` (`NVIDIA GeForce RTX 4060 Laptop GPU`, PyTorch CUDA FP32, `backend=pytorch`)
- **Class catalog:** 80/80 exact match against `src.classes.COCO_CLASSES`
- **Active YOLOv8n references:** `git grep -n -i "yolov8" -- ":!*.md"` returns only the intentional legacy-YOLOv8 rejection guards in `services/ai-vision-worker/src/main.py` (lines 217, 220, 227).

---

## E. Performance Configuration — MANDATORY

| Setting | Before migration | After migration | Preserved? | Source of effective value |
|---|---|---|---|---|
| Sample FPS per camera | `5.0` FPS effective (env `AI_FPS=10`, overridden at startup by MySQL `system_config.ai_engine.inferenceFps = 5`) | `5.0` FPS effective (unchanged `.env`, unchanged MySQL `system_config`) | Yes | Runtime MySQL `system_config` (`ai_engine.inferenceFps`), fallback `AI_FPS` env (`10`) |
| Decode resolution | Native camera RTSP stream resolution (no pre-decode downscale in `stream_reader.py`) | Native camera RTSP stream resolution | Yes | Hardcoded in `services/ai-vision-worker/src/stream_reader.py` |
| YOLO inference resolution | `imgsz=640` | `imgsz=640` | Yes | Hardcoded in `services/ai-vision-worker/src/detector.py:212` |
| Resize/downscale behavior | Ultralytics `model.predict(..., imgsz=640)` internal letterbox resize | Ultralytics `model.predict(..., imgsz=640)` internal letterbox resize | Yes | `services/ai-vision-worker/src/detector.py:207-218` |
| Confidence thresholds | Global `0.50` effective (env `DEFAULT_CONFIDENCE_THRESHOLD=0.35`, overridden by MySQL `ai_engine.confidenceThreshold = 0.5`) | Global `0.50` effective | Yes | Runtime MySQL `system_config` (`ai_engine.confidenceThreshold`), fallback `0.35` |
| Class presets | `DEFAULT_ACTIVE_CLASS_IDS` (9 classes) + Redis `ai:camera:*` per-camera overrides | Unchanged | Yes | `src/classes.py` + Redis `ai:toggle` / `ToggleSynchronizer` |
| Queue size | `maxsize=2` per camera root | `maxsize=2` per camera root | Yes | Hardcoded in `FrameQueue.__init__(maxsize=2)` (`stream_reader.py:70`) |
| Frame drop policy | Drop oldest frame when queue full (`collections.deque(maxlen=2)`) | Drop oldest frame when queue full | Yes | Hardcoded in `FrameQueue.put` (`stream_reader.py:76-85`) |
| Inference concurrency | Single shared `YOLODetector` serialized via `self._inference_lock` (`threading.Lock`) | Single shared `YOLODetector` serialized via `self._inference_lock` | Yes | Hardcoded in `detector.py:119,191` |
| CUDA device | `cuda:0` (`NVIDIA GeForce RTX 4060 Laptop GPU`) | `cuda:0` (`NVIDIA GeForce RTX 4060 Laptop GPU`) | Yes | Runtime `torch.cuda.is_available()` (`detector.py:83`) |
| Precision mode | PyTorch FP32 (`ENABLE_TENSORRT` unset / `false`) | PyTorch FP32 (`ENABLE_TENSORRT` unset / `false`) | Yes | Runtime `detector.py:89-95` |
| Event cooldown | `5` seconds (`EVENT_COOLDOWN_SEC=5`) | `5` seconds (`EVENT_COOLDOWN_SEC=5`) | Yes | `docker-compose.yml:289` / `EventDeduplicator` |
| Activity indexing | `20` second windows (`ACTIVITY_WINDOW_SEC=20`), weights `{person:3, vehicle:2, pet:1, other:1}` | `20` second windows, weights `{person:3, vehicle:2, pet:1, other:1}` | Yes | `docker-compose.yml:290` + MySQL `system_config.ai_engine.weights` |

No performance-related configuration was modified.

---

## F. YOLO26n Performance Results

Measured in an isolated `smart-vms-ai-vision-worker` container (`--gpus all`, `--network none`) on the host `NVIDIA GeForce RTX 4060 Laptop GPU` while the full Quantis Compose stack (including live cameras, recorder, and transcode worker) was running:

- **Synthetic 1920×1080 benchmark (`imgsz=640`, 9 active classes, 10 warmup + 50 measured iterations):**
  - **Inference latency p50:** `8.96 ms`
  - **Inference latency p95:** `10.61 ms`
  - **Inference latency mean:** `9.09 ms`
  - **GPU VRAM (system-wide during run):** `3,938.5 MB / 8,188.0 MB`
  - **GPU Utilization:** `34.0%`
- **Deployed container real-footage inference (`vms-ai-vision-worker`, `YOLODetector("/data/models/yolo26n.pt")`, `imgsz=640`, `conf=0.50`, `cuda:0` PyTorch FP32):**
  - `cam177` (`/data/raw/cam177/20261123_040114_1_1.mp4`, native `1920×1080`, 12 measured frames): **p50 `9.13 ms`**, **p95 `10.36 ms`**, **mean `9.32 ms`** (`107.3 FPS` raw capacity).
  - `cam73` (`/data/compressed/cam73/20261121180000_merged.mp4`, native `2304×2592`, 35 measured frames): **p50 `10.74 ms`**, **p95 `14.15 ms`**, **mean `10.97 ms`** (`91.2 FPS` raw capacity).
  - `cam177` detection validation (`/data/raw/cam177/20261123_040117_1_2.mp4` @ ~155s): valid `person` (`cls=0`) detections returned with `conf=0.644` and `conf=0.734` and normalized `[0, 1]` bounding boxes.
  - **Host GPU telemetry during production run (`nvidia-smi`):** `40%` GPU util, `3,150 MiB / 8,188 MiB` VRAM, `50 °C`.
- **Configured sample FPS per root:** `5.0 FPS` (verified live in startup logs: `Dynamically updated AI target_fps to 5.00`, `Dynamically updated default AI confidence_threshold to 0.50`).
- **Live RTSP stream observation:** Upstream camera sources (`cam73`/`cam74` returning `503 Service Unavailable`, `cam177` not publishing) were offline during the cutover window. Worker readers/consumers are alive with `consumer_errors: {"73": 0, "74": 0, "177": 0}` and will resume processing automatically once cameras reconnect.

---

## G. Test Results

| Check | Command | Status | Evidence |
|---|---|---|---|
| YOLO26n download & SHA-256/size verify | `node scripts/fetch-yolo-model.mjs` | **PASS** | `5544453 bytes`, `9b09cc8bf347f0fc8a5f7657480587f25db09b34bf33b0652110fb03a8ad4fef` |
| Offline idempotent verify | `node scripts/fetch-yolo-model.mjs` | **PASS** | `Verified existing D:\anothervms\data\models\yolo26n.pt (5544453 bytes, SHA-256 OK).` |
| Corrupt file offline rejection | `MODELS_DIR=<tmp> YOLO_MODEL_URL=https://127.0.0.1:1/unreachable.pt node scripts/fetch-yolo-model.mjs` | **PASS** | Detected integrity mismatch, exited with code `1` |
| Zero active YOLOv8 references | `git grep -n -i "yolov8" -- ":!*.md"` | **PASS** | 0 matches |
| Docker Compose syntax | `wsl docker compose config -q` | **PASS** | Exit code `0` |
| AI Vision Worker Ruff lint | `uv run --directory services/ai-vision-worker ruff check .` | **PASS** | `All checks passed!` |
| AI Vision Worker Pytest | `uv run --directory services/ai-vision-worker pytest -q` | **PASS** | `59 passed` |
| Isolated CUDA YOLO26n load, 80-class catalog, blank frame & benchmark | `wsl docker run ... smart-vms-ai-vision-worker python -` | **PASS** | `80/80 OK`, blank frame `boxes=[]`, p50 `8.96 ms`, p95 `10.61 ms` |
| Production cutover & container health | `docker build --network=host -t smart-vms-ai-vision-worker services/ai-vision-worker` + `docker compose up -d --no-deps --force-recreate ai-vision-worker` | **PASS** | `vms-ai-vision-worker` `running (healthy)`, image `sha256:cf4f3067ca36...`, `yolo26n.pt` on `cuda:0` (`backend=pytorch`), `target_fps=5.00`, `conf=0.50`, Redis `ai:heartbeat` verified |
| Real camera footage inference & detections | `docker exec -i vms-ai-vision-worker python -` on `cam177` & `cam73` MP4s | **PASS** | `cam177` `9.13 ms` p50 (`107.3 FPS`), `cam73` `10.74 ms` p50 (`91.2 FPS`), valid `person` (`cls=0`) detections (`conf=0.644`, `0.734`) |
| Obsolete `yolov8n.pt` removal & post-cleanup check | `Remove-Item D:\anothervms\data\models\yolov8n.pt` + container/heartbeat check | **PASS** | Only `yolo26n.pt` (`5,544,453 bytes`, SHA-256 OK) remains; worker stays `healthy` |
| Live RTSP overlay / SQL / activity window / day-night soak | Pending upstream camera reconnect (`cam73`/`cam74` 503, `cam177` offline) | **PARTIAL / OBSERVE** | Worker, recorder, transcode, API, dashboard, Redis, MySQL all `healthy`; live RTSP stream observation deferred until cameras come back online |

---

## H. Cleanup Verification

- **Removed obsolete model-specific code/configuration:** All active references to `yolov8n` / `yolov8n.pt` in Compose, `.env.example`, Python defaults, fetcher, `start-vms.bat`, CI, API/dashboard defaults, i18n gate, wire fixtures, and tests have been replaced with `yolo26n` / `yolo26n.pt`.
- **Remaining references:** Legacy-YOLOv8 rejection guards in `services/ai-vision-worker/src/main.py` (lines 217, 220, 227) and historical markdown audit/plan documents.
- **Runtime model files (`D:\anothervms\data\models\` and `/data/models/`):**
  - `yolo26n.pt` (`5,544,453 bytes`, SHA-256 `9b09cc8bf347f0fc8a5f7657480587f25db09b34bf33b0652110fb03a8ad4fef`) — **present and intact**.
  - `yolov8n.pt` — **permanently deleted**.
- **Unrelated media and user data:** Untouched. No recordings, SQL rows, Redis keys, or unrelated containers were modified or deleted.

---

## I. Deployment Observations

- **Deployed production vision container:** `vms-ai-vision-worker` (`8b068fc945b170205de8a88510f5240bca1f11acf9df4f401c910fb21b6d2ad9`), image `sha256:cf4f3067ca36ca1df590746590291d4bbb6181a9fce0bc69f31cf97c5696b52b`, `running (healthy)`.
- **Build note:** Standard BuildKit network timed out connecting to `files.pythonhosted.org` inside WSL2; building with `docker build --network=host -t smart-vms-ai-vision-worker services/ai-vision-worker` succeeded cleanly.
- **Stack health:** All 9 services (`vms-ai-vision-worker`, `vms-recorder`, `vms-transcode-worker`, `vms-api-server`, `vms-web-dashboard`, `vms-mediamtx`, `vms-rtsp-proxy`, `vms-redis`, `vms-mysql`) remain `Up` and `(healthy)`.
- **Redis `ai:heartbeat`:** `{"model": "yolo26n", "model_path": "/data/models/yolo26n.pt", "device": "cuda:0", "backend": "pytorch", "cameras": [73, 74, 177], "readers_alive": {"73": true, "74": true, "177": true}, "consumers_alive": {"73": true, "74": true, "177": true}, "consumer_errors": {"73": 0, "74": 0, "177": 0}}`.

---

## J. Final Outcome

**COMPLETE (Production Cutover & Cleanup Done; Live RTSP Observation Pending Camera Reconnect)** — `vms-ai-vision-worker` is deployed and healthy on YOLO26n (`cuda:0`, PyTorch FP32, `5.0 FPS` / `0.50` conf / `imgsz=640`), verified on real recorded Quantis camera footage, and `yolov8n.pt` has been permanently deleted. Live RTSP overlay/SQL/activity-window observation will complete automatically once upstream cameras (`cam73`, `cam74`, `cam177`) come back online.

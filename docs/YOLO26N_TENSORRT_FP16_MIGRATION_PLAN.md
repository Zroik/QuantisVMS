# Quantis YOLO26n → TensorRT FP16 Audit Report & Migration Plan

**Date:** 2026-11-24  
**Scope:** Verify whether Quantis currently runs YOLO26n on TensorRT FP16 and provide a complete, production-safe migration plan to TensorRT 10.x FP16 (NMS-Free).  
**Status:** **AUDIT & PLAN ONLY — No source code, dependencies, Dockerfiles, Compose files, or live containers were modified.**

---

## 1. Executive Verdict: Does YOLO26n Currently Use TensorRT FP16?

**NO.** Quantis currently runs YOLO26n on **PyTorch CUDA FP32** (`backend="pytorch"`, `device="cuda:0"`), **not** TensorRT FP16.

*(Note: Live MySQL `system_config.ai_engine.engineVersion` currently displays a stale label `"YOLO26n TensorRT 10.x (CUDA FP16 NMS-Free)"`, which is purely cosmetic and does not match the actual runtime backend.)*

### Direct Measured Evidence (2026-11-24)

| Verification Point | Measured Live State | Implication |
|---|---|---|
| **Redis `ai:heartbeat`** | `{"model":"yolo26n","model_path":"/data/models/yolo26n.pt","device":"cuda:0","backend":"pytorch",...}` | Confirmed PyTorch backend, not TensorRT. |
| **`vms-ai-vision-worker` startup logs** | `Loading YOLO model from /data/models/yolo26n.pt on device cuda:0 (backend=pytorch)...` | Confirmed `.pt` loaded via PyTorch. |
| **`/data/models/` contents** | `.gitkeep`, `yolo26n.pt` (`5,544,453` bytes) | Zero `.engine` or `.onnx` compiled artifacts exist. |
| **Container env vars** | `AI_FPS=10`, `MODEL_DIR=/data/models`, `MODEL_NAME=yolo26n`, `MODEL_PATH=/data/models/yolo26n.pt` | `ENABLE_TENSORRT` is unset → defaults to `"false"` in `detector.py:92`. |
| **Installed Python packages** | `python 3.12.16`, `torch 2.6.0+cu124`, `cuDNN 9.1.0`, `ultralytics 8.4.191`; **`tensorrt`, `onnx`, `onnxslim`, `onnxruntime` = NOT INSTALLED** | TensorRT export and runtime cannot execute in the current container image. |
| **Target GPU** | `NVIDIA GeForce RTX 4060 Laptop GPU` (Ada Lovelace, Compute Capability `sm_89`, `8,188 MiB` VRAM) | Native FP16 Tensor Cores fully support TensorRT 10.x FP16. |
| **Inference precision** | [detector.py:207-218](file:///d:/anothervms/services/ai-vision-worker/src/detector.py#L207-L218) calls `self.model.predict(...)` without `half=True` | Running PyTorch **FP32**. |

---

## 2. Audit of Existing Dormant TensorRT Code (6 Defects That Must Be Fixed Before Enabling)

`services/ai-vision-worker/src/detector.py` already contains dormant scaffolding (`ENABLE_TENSORRT`, `_compute_gpu_fingerprint`, `_resolve_or_build_tensorrt_engine`), **but simply setting `ENABLE_TENSORRT=true` will fail or introduce subtle bugs** due to 6 verified gaps:

1. **Missing dependencies in `pyproject.toml` / `Dockerfile`:**
   - [pyproject.toml](file:///d:/anothervms/services/ai-vision-worker/pyproject.toml) does not declare `tensorrt` (CUDA 12 wheel), `onnx`, or `onnxslim`.
   - [Dockerfile](file:///d:/anothervms/services/ai-vision-worker/Dockerfile) uses `python:3.12-slim` (no system CUDA/TensorRT apt libraries), so Python-wheel TensorRT shared libraries (`tensorrt_libs` and `nvidia/*/lib` inside `/app/.venv/lib/python3.12/site-packages`) must be verified on `LD_LIBRARY_PATH` / dynamic linker resolution.
2. **Broken CPU fallback on TensorRT `.engine` ([detector.py:217-226](file:///d:/anothervms/services/ai-vision-worker/src/detector.py#L217-L226)):**
   - On `RuntimeError`, `detect_frame` switches `self.device = "cpu"` and calls `self.model.predict(..., device="cpu")` on the **same `self.model` instance**. A compiled TensorRT `.engine` **cannot run on CPU** — this will raise a fatal crash instead of recovering.
3. **Missing explicit `task="detect"` on `.engine` load ([detector.py:110](file:///d:/anothervms/services/ai-vision-worker/src/detector.py#L110)):**
   - `YOLO(effective_model_path)` should pass `task="detect"` when loading `.engine` files so Ultralytics does not rely on heuristic task detection.
4. **Incomplete engine fingerprint, non-atomic export, and leftover `.onnx` ([detector.py:37-60, 122-148](file:///d:/anothervms/services/ai-vision-worker/src/detector.py#L37-L60)):**
   - `_compute_gpu_fingerprint()` hashes `gpu_name:arch:trt_ver:ultra_ver` but **omits the `yolo26n.pt` SHA-256**, `imgsz`, `cuda_ver`, and `nms` mode — risking stale `.engine` reuse if weights or export flags change.
   - `exporter.export(...)` writes `yolo26n.onnx` and `yolo26n.engine` directly inside `/data/models/` next to `source_pt`. A crash mid-export can leave a partial `.engine` (>1024 bytes) or stray `yolo26n.onnx` in `/data/models/`.
   - YOLO26n is natively **NMS-free (one-to-one head)**; export must explicitly pass `format="engine"`, `half=True`, `nms=False`, `imgsz=640`, `device=0`, `simplify=True`, and a bounded `workspace` (e.g., `2`–`4` GB) so compilation does not OOM the 8 GB RTX 4060 Laptop GPU while `vms-transcode-worker` is active.
5. **Docker healthcheck startup race ([docker-compose.yml:298-303](file:///d:/anothervms/docker-compose.yml#L298-L303) & [healthcheck.py](file:///d:/anothervms/services/ai-vision-worker/src/healthcheck.py)):**
   - Current healthcheck: `start_period: 10s`, `interval: 10s`, `retries: 5` (60s total grace).
   - First-time TensorRT FP16 engine compilation on RTX 4060 Laptop typically takes **30–120 seconds**, which can trip Docker `unhealthy` before the first `ai:heartbeat` is emitted.
6. **Observability & silent fallback risk ([main.py](file:///d:/anothervms/services/ai-vision-worker/src/main.py), [detector.py](file:///d:/anothervms/services/ai-vision-worker/src/detector.py)):**
   - `ai:heartbeat` reports `backend`, but does **not** report `precision` (`fp16` vs `fp32`), `tensorrt_version`, or the loaded `.engine` path separately from the source `.pt`.
   - `_resolve_or_build_tensorrt_engine` silently catches `ImportError` / `RuntimeError` and falls back to PyTorch FP32 with only a warning. We need an explicit `REQUIRE_TENSORRT` toggle (optional strict mode for qualification/prod) and heartbeat `precision` field so PyTorch FP32 can never masquerade as TensorRT FP16.

---

## 3. Non-Negotiable Preservation Rules

Migrating the inference backend to TensorRT FP16 must **NOT** alter Quantis's existing operational policy:

| Setting | Current Effective Value | Must Preserve? |
|---|---|---|
| Active model | `yolo26n` (`/data/models/yolo26n.pt`, SHA-256 `9b09cc8b...8ad4fef`) | **YES** (single model; no YOLOv8n) |
| Sample FPS per physical root | `5.0 FPS` (`system_config.ai_engine.inferenceFps`) | **YES** |
| Decode resolution | Native camera RTSP resolution | **YES** |
| Inference `imgsz` | `640` (static `1×3×640×640` TensorRT profile) | **YES** |
| Confidence threshold | `0.50` global (`system_config`), per-camera overrides preserved | **YES** |
| Dynamic class filtering | Sub-second filtering via `classes=<ids>` without reloading engine | **YES** (Gate G2.3) |
| Frame queue & drop policy | `maxsize=2` drop-oldest per physical root | **YES** |
| Event cooldown & activity window | `5s` cooldown, `20s` activity windows | **YES** |
| Non-root container user | UID/GID `10001` (`appuser`) | **YES** |

---

## 4. Phased Migration Plan (PyTorch CUDA FP32 → TensorRT 10.x FP16)

### Phase 0 — Baseline Capture & Pre-Flight Safety Gate
1. Record current `vms-ai-vision-worker` immutable image ID (`sha256:cf4f3067ca36...`) and tag a verified rollback image:
   ```bash
   docker image tag smart-vms-ai-vision-worker quantis-ai-vision:rollback-pytorch-fp32
   ```
2. Record baseline YOLO26n PyTorch CUDA FP32 metrics on RTX 4060 Laptop (already measured: `imgsz=640`, p50 `8.96 ms`, p95 `10.61 ms`, VRAM ~`2.1–2.7 GiB` system-wide).
3. Verify `/data/models/yolo26n.pt` SHA-256 (`9b09cc8bf347f0fc8a5f7657480587f25db09b34bf33b0652110fb03a8ad4fef`) and check free disk space on `/data` and WSL Docker storage.

---

### Phase 1 — Dependency & Container Image Upgrade (`services/ai-vision-worker/`)
1. **Update [pyproject.toml](file:///d:/anothervms/services/ai-vision-worker/pyproject.toml) & regenerate `uv.lock`:**
   - Pin TensorRT 10.x CUDA 12 runtime/builder and ONNX export tooling compatible with `torch 2.6.0+cu124` and Python `3.12`:
     - `tensorrt-cu12>=10.7.0,<11.0.0` (or `tensorrt>=10.7.0,<11.0.0` verified via `uv lock` against PyPI + CUDA 12.4 wheels)
     - `onnx>=1.16.0,<2.0.0`
     - `onnxslim>=0.1.31`
   - Verify no version conflict with `torch==2.6.0+cu124` or `ultralytics==8.4.191`.
2. **Update [Dockerfile](file:///d:/anothervms/services/ai-vision-worker/Dockerfile):**
   - Keep `python:3.12-slim` and non-root UID/GID `10001`.
   - Set `LD_LIBRARY_PATH` (or verify `tensorrt` wheel's bundled `tensorrt_libs` + `nvidia/cuda_runtime/lib` + `nvidia/cublas/lib` + `nvidia/cudnn/lib` load cleanly in `python -c "import tensorrt as trt; print(trt.__version__)"`).
   - Keep the existing `rm -rf .../site-packages/triton` cleanup only after confirming neither `tensorrt` nor `onnxslim` imports `triton`.
   - Measure final image size delta before proceeding.

---

### Phase 2 — Harden `YOLODetector` TensorRT Lifecycle (`src/detector.py` & `src/main.py`)
1. **Strong Engine Fingerprint (`_compute_gpu_fingerprint`):**
   - Hash `f"{gpu_name}:{arch}:{cuda_ver}:{trt_ver}:{ultra_ver}:{pt_sha256[:16]}:imgsz{imgsz}:{prec}:nms0"` → filename: `yolo26n_{arch}_{hash12}_fp16.engine`.
   - Guarantees automatic invalidation on GPU change, TensorRT upgrade, Ultralytics upgrade, or weights change.
2. **Atomic Isolated Engine Export (`_resolve_or_build_tensorrt_engine`):**
   - Export inside an isolated temp dir (`/tmp/trt_export_<pid>`), copying `source_pt` or specifying working directory so `yolo26n.onnx` never pollutes `/data/models/`.
   - Call `exporter.export(format="engine", device=0, imgsz=640, half=True, nms=False, simplify=True, workspace=2)`.
   - Verify exported `.engine` size (`> 1 MB`) and run a **1-frame warmup validation** (`YOLO(tmp_engine, task="detect").predict(...)`) **before** atomically installing it into `/data/models/<target>.engine` (write to `<target>.engine.tmp.<pid>` on `/data/models` then `os.replace`, `chmod 0644`, delete temp dir).
   - Add an optional `REQUIRE_TENSORRT=true` fail-closed mode (when `true`, raise instead of silently falling back to PyTorch; default `false` allows controlled fallback with loud `ERROR` log).
3. **Explicit `task="detect"` & Fixed Runtime Failure Handling (`YOLODetector.__init__` & `detect_frame`):**
   - Load engine with `YOLO(effective_model_path, task="detect")`.
   - Track `self.precision = "fp16"` (for TensorRT FP16) vs `"fp32"` (for PyTorch FP32) and `self.effective_model_path`.
   - In `detect_frame()`: pass `half=(self.backend_format == "tensorrt" and self.precision == "fp16")` (verify AutoBackend behavior on Ultralytics `8.4.191`).
   - Fix the `RuntimeError` fallback bug: if `self.backend_format == "tensorrt"` fails at inference time, **never** run `.engine` on `device="cpu"`; reload `self.model = YOLO(self.model_path, task="detect")` on PyTorch CUDA/CPU (if `REQUIRE_TENSORRT` is false) and update `self.backend_format = "pytorch"` and `self.precision = "fp32"`.
4. **Add Pre-Build Utility (`python -m src.export_trt` or CLI flag):**
   - Allows building & verifying `/data/models/yolo26n_<fp>_fp16.engine` in a one-shot GPU container **before** cutting over the live worker, eliminating first-boot downtime.
5. **Heartbeat & Observability ([main.py](file:///d:/anothervms/services/ai-vision-worker/src/main.py)):**
   - Extend `ai:heartbeat` with:
     - `precision`: `"fp16"` or `"fp32"`
     - `engine_path`: active `.engine` or `.pt` path
     - `tensorrt_version`: e.g. `"10.x.y"` or `null`
   - Log exact loaded backend, precision, TensorRT version, and engine path on startup.

---

### Phase 3 — Compose, Config & Documentation Alignment
1. **[docker-compose.yml](file:///d:/anothervms/docker-compose.yml) (`ai-vision-worker`):**
   - Add environment variables:
     - `ENABLE_TENSORRT: ${ENABLE_TENSORRT:-true}`
     - `TENSORRT_FP16: ${TENSORRT_FP16:-true}`
     - `REQUIRE_TENSORRT: ${REQUIRE_TENSORRT:-false}`
     - `MODEL_CACHE_DIR: /data/models`
   - Increase `healthcheck.start_period` from `10s` → `180s` so even a cold cache rebuild never causes a false Docker unhealthy restart loop.
2. **[.env.example](file:///d:/anothervms/.env.example) & `.env`:**
   - Document `ENABLE_TENSORRT=true`, `TENSORRT_FP16=true`, `REQUIRE_TENSORRT=false`.
3. **Config display labels:**
   - Keep [apps/api-server/src/config/schemas.ts](file:///d:/anothervms/apps/api-server/src/config/schemas.ts) and [apps/web-dashboard/src/modules/config/useSystemConfig.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/config/useSystemConfig.ts) aligned with the actual deployed engine (`"YOLO26n TensorRT 10.x (CUDA FP16 NMS-Free)"` once live on TensorRT FP16).

---

### Phase 4 — Isolated Qualification & Parity Testing (Before Production Cutover)
Run all checks in an isolated container (`--gpus all --network none`, read-only/disposable test mount) **before** touching the running `vms-ai-vision-worker`:

1. **Unit & Lint Suite (`pytest` + `ruff`):**
   - Existing 64 tests pass.
   - Add new unit tests covering:
     - Engine fingerprint includes `.pt` SHA-256 + precision + GPU arch + TRT version.
     - Cached `.engine` hit skips `export()`.
     - Atomic temp-dir export cleans up `.onnx` and partial files on failure.
     - `RuntimeError` during TensorRT inference does **not** pass `device="cpu"` to `.engine`.
     - `REQUIRE_TENSORRT=true` fails closed when TensorRT is unavailable.
     - `ai:heartbeat` emits `backend="tensorrt"`, `precision="fp16"`, `tensorrt_version`.
2. **Real GPU TensorRT FP16 Compilation & Cold/Warm Startup Test:**
   - Run one-shot export on RTX 4060 Laptop (`sm_89`), record compile time, `.engine` size, and confirm zero stray `.onnx` in `/data/models/`.
   - Verify second startup loads cached `.engine` in `< 3s`.
3. **Functional Parity & Contract Verification (PyTorch FP32 vs TensorRT FP16 on YOLO26n only):**
   - **80/80 COCO class catalog** (`detector.get_class_names()` matches `src.classes.COCO_CLASSES`).
   - **Dynamic class filtering (Gate G2.3):** toggling `active_classes` (`[0]`, `[]`, `[0, 2]`) works without reloading `.engine` and keeps contiguous `seq`.
   - **Detection accuracy sanity check:** run real recorded frames from `/data/raw/cam73` & `/data/raw/cam74` through YOLO26n PyTorch FP32 and YOLO26n TensorRT FP16 — verify bounding-box IoU and confidence parity (typical FP16 drift `< 0.02` confidence, identical detected objects, zero NaN/Inf boxes, all normalized `[0.0, 1.0]`).
   - **Blank frame check:** all-zero `1920×1080` frame produces `boxes=[]`.
4. **Performance & Shared-GPU Contention Benchmark (RTX 4060 Laptop):**
   - 1920×1080 `imgsz=640`, 10 warmup + 100 measured iterations:
     - Measure p50 / p95 latency (expected: ~`2–5 ms` vs `8.96 ms` PyTorch FP32) and peak VRAM.
   - Test with concurrent `av1_nvenc` / `libvmaf_cuda` activity in `vms-transcode-worker` to confirm zero CUDA OOM and sustained `5.0 FPS` per camera root.

---

### Phase 5 — Zero-Downtime-Minimized Production Cutover
1. Pre-compile `/data/models/yolo26n_<fp>_fp16.engine` using the new candidate image in a one-shot container **while the old worker keeps running** (eliminates the 30–120s compile gap during cutover!).
2. Recreate **only** `ai-vision-worker`:
   ```bash
   docker compose up -d --no-deps --force-recreate --wait --wait-timeout 90 ai-vision-worker
   ```
3. Verify live state:
   - `docker ps` → all 9 containers `healthy`.
   - `docker logs vms-ai-vision-worker` → `Using cached TensorRT engine: /data/models/yolo26n_sm89_..._fp16.engine` and `backend=tensorrt precision=fp16`.
   - Redis `ai:heartbeat` → `backend="tensorrt"`, `precision="fp16"`, `device="cuda:0"`, `consumer_errors=0`.
   - Live detections on connected cameras → Redis `ai:detections`, dashboard WebRTC bounding boxes, MySQL `ai_detection_events` (`5s` cooldown), `recording_activity_windows` (`20s` windows), effective `5.0 FPS` cap preserved.

---

### Phase 6 — Deterministic Rollback Plan
If TensorRT FP16 exhibits numerical drift, CUDA instability, or OOM under shared NVENC load:
- **Fast config rollback (< 15s, no rebuild):** Set `ENABLE_TENSORRT=false` in `.env` and recreate `ai-vision-worker` — immediately reverts to verified YOLO26n PyTorch CUDA FP32 using the intact `/data/models/yolo26n.pt`.
- **Full image rollback (< 20s):** Retag `quantis-ai-vision:rollback-pytorch-fp32` → `smart-vms-ai-vision-worker` and run `docker compose up -d --no-deps --no-build --pull never --force-recreate --wait ai-vision-worker`.
- Optionally remove `/data/models/yolo26n_*_fp16.engine`; never touch `/data/models/yolo26n.pt` or recordings.

---

## 5. Summary Checklist Before Execution

- [ ] Operator approves executing Phases 0–5.
- [ ] Rollback image `quantis-ai-vision:rollback-pytorch-fp32` tagged.
- [ ] `tensorrt-cu12`, `onnx`, `onnxslim` locked in `uv.lock` and verified in Docker build.
- [ ] `detector.py` hardened (SHA-256 fingerprint, atomic temp export, `nms=False`, `task="detect"`, safe CPU fallback, `precision` heartbeat).
- [ ] Isolated RTX 4060 Laptop parity + latency + shared-GPU NVENC tests pass.
- [ ] Pre-compiled `.engine` cached in `/data/models/`, `ai-vision-worker` cut over cleanly, live heartbeat confirms `backend="tensorrt"` + `precision="fp16"`.

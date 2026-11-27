# YOLO26n TensorRT 10.x FP16 Migration & Verification Report

**Date:** 2026-11-24  
**Plan:** [YOLO26N_TENSORRT_FP16_MIGRATION_PLAN.md](file:///d:/anothervms/docs/YOLO26N_TENSORRT_FP16_MIGRATION_PLAN.md)  
**Outcome:** **COMPLETE & VERIFIED IN PRODUCTION** — `vms-ai-vision-worker` is live on **TensorRT `10.16.1.11` FP16** (`yolo26n_sm89_21e8d2cc6440_fp16.engine`), with all 9 Quantis containers `healthy` and `vms-transcode-worker` / `vms-recorder` untouched.

---

## 1. Rollback & Artifact Summary

| Item | Value |
|---|---|
| Rollback image tag | `quantis-ai-vision:rollback-pytorch-fp32` (`cf4f3067ca36`) |
| Candidate / live image | `smart-vms-ai-vision-worker:latest` (`sha256:6529875eb3faf6ef32ffe40e05e4ee1cb7fafbc447f45bd3a2230f2d7837557d`, `19,976,647,725` bytes) |
| Source weights | `/data/models/yolo26n.pt` (`5,544,453` bytes, SHA-256 `9b09cc8bf347f0fc8a5f7657480587f25db09b34bf33b0652110fb03a8ad4fef`) |
| Compiled TensorRT engine | `/data/models/yolo26n_sm89_21e8d2cc6440_fp16.engine` (`7,871,928` bytes / `7.51 MiB`) |
| Stray `.onnx` / `.tmp` in `/data/models/` | **0** (verified via `ls -la`) |
| Runtime stack | Python `3.12.16`, PyTorch `2.6.0+cu124`, Ultralytics `8.4.191`, TensorRT `10.16.1.11`, ONNX `1.23.2`, onnxslim `0.1.98` |
| GPU | NVIDIA GeForce RTX 4060 Laptop GPU (`sm_89`, `8,188 MiB`) |

---

## 2. Diff Review & Defect Resolution

All 6 defects from the migration plan were verified resolved across the modified files:

1. **Dependencies & non-root UID `10001` resolution:** [pyproject.toml](file:///d:/anothervms/services/ai-vision-worker/pyproject.toml), [uv.lock](file:///d:/anothervms/services/ai-vision-worker/uv.lock), and [Dockerfile](file:///d:/anothervms/services/ai-vision-worker/Dockerfile) pin `tensorrt-cu12`, `tensorrt-cu12-libs`, `tensorrt-cu12-bindings`, `onnx`, and `onnxslim`, and set `LD_LIBRARY_PATH` for `tensorrt_libs` and `nvidia/{cuda_runtime,cublas,cudnn}/lib`.
2. **Broken CPU fallback on `.engine` fixed:** `YOLODetector.detect_frame` in [detector.py](file:///d:/anothervms/services/ai-vision-worker/src/detector.py#L327-L363) reloads `YOLO(self.model_path, task="detect")` as PyTorch FP32 when TensorRT fails at runtime (and `REQUIRE_TENSORRT=false`), never passing `device="cpu"` to `.engine`.
3. **Explicit `task="detect"`:** Passed on all `YOLO(..., task="detect")` calls in [detector.py](file:///d:/anothervms/services/ai-vision-worker/src/detector.py).
4. **Strong fingerprint & isolated atomic export:** `_compute_gpu_fingerprint` hashes `gpu_name:arch:cuda_ver:trt_ver:ultra_ver:pt_sha256[:16]:imgsz{imgsz}:{prec}:nms0`; `_resolve_or_build_tensorrt_engine` exports with `format="engine", device=0, imgsz=640, half=half, nms=False, simplify=True, workspace=2` inside `tempfile.mkdtemp`, checks `> 1 MiB`, runs a 1-frame warmup before staging atomically via `shutil.copyfile` + best-effort `os.chmod` + `os.replace`, and cleans up temp artifacts in `finally`.
   - *Real-container defect caught & fixed during verification:* `shutil.copy2` and unconditional `os.chmod` raised `PermissionError: [Errno 1] Operation not permitted` on WSL2 drvfs (`/data/models` owned by UID `1000` while container runs as UID `10001`). Replaced with `shutil.copyfile` and best-effort `os.chmod` (`detector.py:196,239-243`).
5. **Healthcheck & Compose config:** [docker-compose.yml](file:///d:/anothervms/docker-compose.yml#L283-L307), [.env.example](file:///d:/anothervms/.env.example#L102-L108), and `.env` configure `ENABLE_TENSORRT=true`, `TENSORRT_FP16=true`, `REQUIRE_TENSORRT=false`, `MODEL_CACHE_DIR=/data/models`, and raise `healthcheck.start_period` from `10s` to `180s`.
6. **Observability & pre-compile CLI:** [main.py](file:///d:/anothervms/services/ai-vision-worker/src/main.py#L211-L231) emits `precision`, `engine_path`, and `tensorrt_version` in `ai:heartbeat`; [export_trt.py](file:///d:/anothervms/services/ai-vision-worker/src/export_trt.py) pre-compiles and fails closed if `backend_format != "tensorrt"` or `precision != "fp16"`.

### Unit Tests & Lint
- `uv run --directory services/ai-vision-worker pytest -q`: **72 passed** (1 deprecation warning from `torch.cuda` importing `pynvml`).
- `uv run --directory services/ai-vision-worker ruff check .`: **All checks passed!**

---

## 3. Isolated GPU Qualification & Parity (`--gpus all --network none`)

### Pre-Compile & Warm Reload
- `python -m src.export_trt`: Engine build completed in `536.46s` (`9m26.7s` total container runtime while live worker/system remained active), producing `yolo26n_sm89_21e8d2cc6440_fp16.engine` (`7,871,928` bytes), `Classes count: 80`.
- Warm reload (`YOLODetector(..., enable_tensorrt=True, require_tensorrt=True)` with `/data/models:ro`): **`0.674s`** (`< 3.0s` target).
- `get_class_names()`: **80/80** matching `src.classes.COCO_CLASSES`.
- Gate G2.3 dynamic class toggle (`[0]` -> `[]` -> `[0, 2]` on `1920x1080` blank frame): `seq=[1, 2, 3]`, `boxes=[]`, `detector.model` identity preserved (`is initial_model`).

### Parity Verification (YOLO26n PyTorch FP32 NMS-Free vs TensorRT FP16)
*Important finding during parity testing:* In Ultralytics `8.4.191`, `yolo26n.pt` exposes both the one-to-many NMS head (default on `.pt` when `nms` is unset) and the one-to-one NMS-free head (`nms=False`, exported as `(1, 300, 6)` in `.engine`). Comparing against PyTorch FP32 `nms=False` (square `640x640`) confirms near-exact numerical parity across real `cam177` frames and Ultralytics reference images:

| Sample | PyTorch FP32 (`nms=False`, `imgsz=(640,640)`) | TensorRT FP16 (`imgsz=640`) | Max Conf Delta |
|---|---|---|---|
| `cam177/20261123_054258_1_14.mp4#f0` | `person: 0.9120, 0.4002` | `person: 0.9118, 0.3961` | `0.0041` |
| `cam177/20261123_054258_1_14.mp4#f150` | `person: 0.9353` | `person: 0.9349` (+ `0.3666`) | `0.0004` |
| `cam177/20261123_060451_1_16.mp4#f0` | `person: 0.8505` | `person: 0.8510` | `0.0005` |
| `cam177/20261123_060451_1_16.mp4#f150` | `person: 0.8375` | `person: 0.8366` | `0.0009` |
| `bus.jpg` | `bus: 0.9253; person: 0.9150, 0.8991, 0.8603, 0.5252` | `bus: 0.9258; person: 0.9155, 0.8998, 0.8615, 0.5273` | `0.0021` |
| `zidane.jpg` | `person: 0.9189, 0.9030; tie: 0.5303` | `person: 0.9196, 0.9033; tie: 0.5293` | `0.0010` |

*(On `cam177/20261123_031553_1_1.mp4#f0` — night scene bench `cls=13` — `PT_FP32` default one-to-many scored `0.6156`, `PT_FP32_NMS0` scored `0.3994`, and `TRT_FP16` scored `0.3961`, confirming `0.9863` box IoU and `0.0033` NMS-free FP16 delta.)*

### Latency & VRAM Benchmark (`1920x1080`, `imgsz=640`, 10 warmup + 100 measured)

| Backend | p50 | p95 | Min | Max | PyTorch Peak Alloc | Total GPU Used |
|---|---|---|---|---|---|---|
| **PyTorch CUDA FP32** | `9.84 ms` | `13.21 ms` | `7.93 ms` | `17.44 ms` | `73.2 MiB` | `1,295.5 MiB` |
| **TensorRT 10.16 FP16** | **`2.48 ms`** | **`4.30 ms`** | `2.18 ms` | `6.69 ms` | `69.6 MiB` | `1,295.5 MiB` |
| **Speedup** | **3.97x** | **3.07x** | — | — | `-3.6 MiB` | — |

---

## 4. Production Cutover & Live Verification

Executed worker-only cutover:
```bash
wsl -d Ubuntu-24.04 -- bash -c "cd /mnt/d/anothervms && docker compose up -d --no-deps --no-build --force-recreate --wait --wait-timeout 90 ai-vision-worker"
```

Verified live state:
- **All 9 compose services `healthy`:** `vms-ai-vision-worker`, `vms-api-server`, `vms-mediamtx`, `vms-mysql`, `vms-recorder`, `vms-redis`, `vms-rtsp-proxy`, `vms-transcode-worker`, `vms-web-dashboard`.
- **Untouched siblings confirmed:**
  - `vms-transcode-worker`: ID `c05606671cf2...`, `StartedAt=2026-11-24T13:31:40.329512768Z`
  - `vms-recorder`: ID `37ec430cb128...`, `StartedAt=2026-11-24T13:31:41.640982005Z`
- **`docker logs vms-ai-vision-worker`:**
  - `Using cached TensorRT engine: /data/models/yolo26n_sm89_21e8d2cc6440_fp16.engine`
  - `Detector initialized: backend=tensorrt precision=fp16 trt_version=10.16.1.11 engine_path=/data/models/yolo26n_sm89_21e8d2cc6440_fp16.engine device=cuda:0`
  - `Dynamically updated AI target_fps to 5.00`, `Dynamically updated default AI confidence_threshold to 0.50`
- **Redis `ai:heartbeat`:**
  `{"ts_ms": 1795535226532, "model": "yolo26n", "model_path": "/data/models/yolo26n.pt", "engine_path": "/data/models/yolo26n_sm89_21e8d2cc6440_fp16.engine", "device": "cuda:0", "backend": "tensorrt", "precision": "fp16", "tensorrt_version": "10.16.1.11", "cameras": [73, 74, 177], "readers_alive": {"73": true, "74": true, "177": true}, "consumers_alive": {"73": true, "74": true, "177": true}, "consumer_errors": {"73": 0, "74": 0, "177": 0}}`
- **Live GPU VRAM:** `1,991 MiB / 8,188 MiB` (`7%` utilization).

---

## 5. Non-Blocking Follow-Up Notes

1. **Per-frame deprecation log noise:** Ultralytics `8.4.191` emits `WARNING ⚠️ 'half' is deprecated and will be removed in the future. Use 'quantize' instead.` on `model.predict(..., half=...)`, and `TensorRTBackend` already reads precision from the serialized `.engine`. Omitting `half` from `predict_kwargs` when `backend_format == "tensorrt"` (in a future cleanup) will silence the per-frame stdout warning without changing inference output.
2. **Cold compile vs `start_period`:** On a cold GPU build under background load, TensorRT FP16 engine compilation took `536.5s` (`> 180s` `start_period`), so pre-compiling with `python -m src.export_trt` remains recommended whenever upgrading TensorRT/Ultralytics or `yolo26n.pt`.
3. **Config UI fallback label:** [schemas.ts](file:///d:/anothervms/apps/api-server/src/config/schemas.ts#L320) and [useSystemConfig.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/config/useSystemConfig.ts#L117) still have default fallback string `"YOLO26n (PyTorch CUDA)"` (live MySQL `system_config` already displays `"YOLO26n TensorRT 10.x (CUDA FP16 NMS-Free)"`).

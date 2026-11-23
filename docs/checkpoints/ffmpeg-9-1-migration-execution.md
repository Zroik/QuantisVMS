# Quantis FFmpeg 9.1 Migration Execution Report

**Date:** 2026-11-22 (UTC) / 2026-11-23 (WIB)  
**Git HEAD:** `8498c1458573a4fb03537a4a802b41b48e1d6986` (preserving all pre-existing local changes and untracked files)  
**Release Recommendation:** **CUTOVER COMPLETE — `transcode-worker` live on FFmpeg 9.1 (`sha256:a4fbc14b7ccac3b3e0bc30ec451a01dab8d4adff6d31ebb81f80b5e5c3721aab`); live canary (first 3–5 newly eligible recordings) and 24-hour soak PENDING**

---

## 1. Executive Summary

The FFmpeg 9.1 migration for the Quantis `transcode-worker` and standalone `ffmpeg-cli` runtime has been implemented, built from pinned and digest-verified sources, and hardware-qualified on the deployment **NVIDIA GeForce RTX 4060 Laptop GPU** (driver `617.14`).

- **CUDA VMAF restored:** Both direct `libvmaf_cuda` (1920×1080, 50 frames) and application-level `TranscodeMediaRunner` scoring (`hevc_nvenc` and `av1_nvenc`, 10-bit `p010le`, 100 frames) succeeded on **CUDA attempt 1** with zero `CUDA_ERROR_INVALID_PTX` errors and zero CPU fallback.
- **CPU/CUDA parity verified:** Equal-frame (`VMAF_SUBSAMPLE=1`) mean and P25 differences are `<= 0.015` VMAF points (well inside the `<= 0.2` acceptance gate).
- **Final-artifact integrity defect fixed:** `verifyDecodeIntegrity` now enforces `-xerror` and executes in `pipeline.ts` **after** the post-concat quality-retry loop on the exact final candidate selected for publication, covered by corruption-injection regression tests.
- **Production cutover executed (`transcode-worker` only):** After verifying an idle BullMQ queue (`wait=0`, `active=0`, `delayed=0`), `DELETE_RAW_AFTER_VERIFY=false`, and `system_config.storage.autoDeleteRaw=false`, `vms-transcode-worker` was recreated on `sha256:a4fbc14b7ccac3b3e0bc30ec451a01dab8d4adff6d31ebb81f80b5e5c3721aab` (FFmpeg/ffprobe `9.1`, UID `10001`, healthy). All other 8 containers remained untouched. Live canary recordings (first 3–5 newly eligible recordings) and the 24-hour soak are **PENDING**.

---

## 2. Reference Compliance

Both mandatory reference documents were read in full before implementation:
1. `QUANTIS_SYSTEM_ANALYSIS.md`
2. `QUANTIS_FFMPEG_9_1_MIGRATION_PLAN.md`
3. Supporting reference: `QUANTIS_SYSTEM_IMPROVEMENT_PLAN.md` (Must-Fix #1 final-artifact verification remediation).

**Deviations:** None on pinned versions, SHA-256 digests, libvmaf commit, CUDA base digests, or acceptance tolerances. `services/media-engine/Dockerfile.ffmpeg` was retained in place until all external callers are reviewed.

---

## 3. Baseline and Rollback Readiness

| Item | Measured Value |
|---|---|
| Live worker service | `transcode-worker` (`vms-transcode-worker`) |
| Live image ref | `smart-vms-transcode-worker` |
| Live image ID (n8.1.1) | `sha256:ad2b452b109cdd9653700c664d43a896622647c716144b2c5702597100c29241` |
| Verified rollback tag | `quantis-worker:rollback-20261122T183919Z` (verified identical ID) |
| Candidate worker tag / ID | `quantis-worker:ffmpeg-9.1-rc1` / `sha256:a4fbc14b7ccac3b3e0bc30ec451a01dab8d4adff6d31ebb81f80b5e5c3721aab` |
| Candidate CLI tag / ID | `vms-ffmpeg-cuda:9.1` / `sha256:75987579eac49ca990fc3a763d8fec3a09b355ac89792cc37c27fd9461a77b9d` |
| Host GPU / Driver / VRAM | NVIDIA GeForce RTX 4060 Laptop GPU, driver `617.14`, `8188 MiB` total (`5114 MiB` free) |
| Storage headroom | `/data` (`D:\`): `183G` free (62% used); `/scratch` (`/dev/sdd`): `931G` free (3% used) |

---

## 4. Implementation Details

1. **FFmpeg 9.1 shared multi-stage build (`apps/api-server/Dockerfile.worker`, `docker-compose.yml`, `scripts/check-ffmpeg.sh`)**
   - Pinned `nvidia/cuda:12.8.1-devel-ubuntu24.04@sha256:520292dbb4f755fd360766059e62956e9379485d9e073bbd2f6e3c20c270ed66` and `nvidia/cuda:12.8.1-runtime-ubuntu24.04@sha256:ebef3c171eeef0298e4eb2e4be843105edf3b8b0ac45e0b43acee358e8046867`.
   - Verified `nv-codec-headers-13.1.15.0.tar.gz` SHA-256 (`52532ceade3d5c1af62624986f13cf01b63c910576b08c0c278756c5e4b41ad0`), `Netflix/vmaf` `v3.2.1` commit (`f85a853692a8c730d0270cd733c8bb30b5b93b7c`), and `ffmpeg-9.1.tar.xz` SHA-256 (`1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433`).
   - Built shared `media-runtime` with `ffmpeg-cli` and `worker` targets running as non-root UID/GID `10001`.
   - Updated `docker-compose.yml` `ffmpeg-cuda-base` profile service to target `ffmpeg-cli` (`vms-ffmpeg-cuda:9.1`).
   - Extended `scripts/check-ffmpeg.sh` to verify `ffprobe`, `scale_cuda`, and `hwupload_cuda` in addition to `cuda`, `av1_nvenc`, `hevc_nvenc`, `libvmaf`, and `libvmaf_cuda`.
2. **VMAF compatibility & diagnostics (`apps/api-server/src/vmaf/runner.ts`, `apps/api-server/src/vmaf/index.test.ts`)**
   - Explicitly pinned `model=version=vmaf_v0.6.1` in both `libvmaf_cuda` and `libvmaf` filter graphs.
   - Logged every rejected CUDA attempt with `attempt=<1|2>` and `reason=<process_failed|frame_count_mismatch|json_parse_error>`.
   - Added unit tests for model pinning and rejected-attempt warning logs.
3. **Final-artifact integrity remediation (`apps/api-server/src/transcode/media-runner.ts`, `apps/api-server/src/transcode/pipeline.ts`, `apps/api-server/src/transcode/final-artifact-integrity.test.ts`)**
   - Added `-xerror` to `verifyDecodeIntegrity` so recoverable and fatal decoder errors both fail verification.
   - Moved `verifyDecodeIntegrity` in `pipeline.ts` to execute **after** the post-concat quality-retry loop on the exact final candidate before recording verification success or publishing.
   - Added regression tests covering clean no-retry single decode and forced-retry corruption outside the VMAF sample window.

---

## 5. Verification & Test Results

| Test / Gate | Status | Evidence |
|---|---|---|
| Deprecated FFmpeg options scan (`git grep`) | **PASS** | Only `--enable-libnpp` in Dockerfiles; zero deprecated options in TS/Python/scripts |
| `docker compose --profile build-base config -q` | **PASS** | Exit 0 |
| Worker & CLI Docker build + `ldd` + `check-ffmpeg.sh` | **PASS** | FFmpeg/ffprobe `9.1`, `libavcodec 63.24.100`, `libavfilter 12.8.100`, UID `10001` |
| API Vitest suites (VMAF, encoder commands, chunking, publish recovery, final-artifact integrity) | **PASS** | 5 files, **68/68 tests passed** |
| `@vms/api-server` TypeScript build (`pnpm --filter @vms/api-server run build`) | **PASS** | Exit 0 |
| 4B Direct GPU VMAF smoke (1920×1080, 25fps, 2s) | **PASS** | `framesScored=50`, `mean=99.6011`, `p25=99.5672`, zero PTX errors, zero fallback |
| 4C Application codec test (`hevc_nvenc`, p5/CQ32/p010le) | **PASS** | `cudaAttempts=1`, 100 CUDA frames, `869 ms`, `meanDiff=0.0146`, `p25Diff=0.0004`, `VMAF_SUBSAMPLE=2` -> 50 frames |
| 4C Application codec test (`av1_nvenc`, p5/CQ32/p010le) | **PASS** | `cudaAttempts=1`, 100 CUDA frames, `964 ms`, `meanDiff=0.0130`, `p25Diff=0.0001`, `VMAF_SUBSAMPLE=2` -> 50 frames |
| 4D Isolated real-footage validation (`cam73` 2304×2592 `yuvj420p` + `cam74` 1920×1080 `yuv420p`, `:ro` copies) | **PASS** | All 4 runs (`av1_nvenc` + `hevc_nvenc`) scored on `cuda` with zero fallback, zero PTX errors, and `-xerror` decode integrity PASS (see Section 6.1) |
| 5. Worker-only production cutover (`transcode-worker`) | **PASS** | Live on `sha256:a4fbc14b7ccac3b3e0bc30ec451a01dab8d4adff6d31ebb81f80b5e5c3721aab`, FFmpeg/ffprobe `9.1`, UID `10001`, `DELETE_RAW_AFTER_VERIFY=false`, `autoDeleteRaw=false`, healthy; 8 other containers untouched |
| 5B. Live canary (first 3–5 newly eligible recordings) & 24-hour soak | **PENDING** | Post-cutover check at `2026-11-22T19:26:19Z` (~24m post-cutover): worker healthy (`uid=10001`, `DELETE_RAW_AFTER_VERIFY=false`, `autoDeleteRaw=false`), zero errors; BullMQ `bull:transcode` idle (`wait=0, active=0, delayed=0, completed=0, failed=32` historical); 0 `RECORDING`/`RAW`/`QUEUED`/`PROBING`/`ENCODING`/`VERIFYING` rows in `recordings` (all 604 rows terminal: `COMPLETED=78`, `SKIPPED=477`, `FAILED=49`; newest `id=2384` from `2026-11-21 18:24:36Z`) and 0 new `vmaf_probe_logs` since `18:23:49Z` (`compressionDelayHours=24`). Recorder and AI vision worker unaffected (`Up 3 hours (healthy)`). Awaiting newly eligible recordings and 24-hour soak window. |

---

## 6. Performance Comparison (4-second 1280×720 Synthetic Fixture)

| Codec | Old n8.1.1 (CUDA retry -> CPU fallback) | New 9.1 (CUDA attempt 1) | Speedup |
|---|---:|---:|---:|
| `hevc_nvenc` (p5, p010le) | `5,910 ms` (CPU, 50 frames) | **`869 ms`** (CUDA, 100 frames) | **6.8× faster** |
| `av1_nvenc` (p5, p010le) | `5,487 ms` (CPU, 50 frames) | **`964 ms`** (CUDA, 100 frames) | **5.7× faster** |

*(Synthetic 4-second fixture results are kept separate from sustained camera-hour throughput, which must be measured during the 24-hour soak.)*

### 6.1 Phase 4D Isolated Real-Footage Validation (Read-Only Copies from `/data/raw`)

Executed in an isolated `--gpus all --volumes-from vms-transcode-worker:ro` container (`quantis-worker:ffmpeg-9.1-rc1`, `VMAF_SUBSAMPLE=1`, preset `p5`, CQ `32`, `p010le`) against local copies in `/tmp/phase4d-real-footage` without modifying `/data/raw`:

| Source Footage | Codec | In -> Out (Ratio) | Transcode | CUDA VMAF | `-xerror` Verify | VMAF Mean / P25 (Frames) | Backend |
|---|---|---|---:|---:|---:|---|---|
| `cam73` (`2304×2592`, `yuvj420p`, 10.15s) | `av1_nvenc` | `781 KB` -> `2.21 MB` (`2.901×`) | `7,250 ms` | `2,436 ms` | `1,028 ms` (PASS) | `94.4528` / `94.5761` (153) | `cuda` |
| `cam73` (`2304×2592`, `yuvj420p`, 10.15s) | `hevc_nvenc` | `781 KB` -> `1.33 MB` (`1.746×`) | `1,548 ms` | `2,284 ms` | `640 ms` (PASS) | `90.8622` / `90.4178` (153) | `cuda` |
| `cam74` (`1920×1080`, `yuv420p`, 13.88s) | `av1_nvenc` | `13.71 MB` -> `5.41 MB` (`0.394×`) | `1,376 ms` | `2,239 ms` | `1,224 ms` (PASS) | `93.4498` / `93.2235` (348) | `cuda` |
| `cam74` (`1920×1080`, `yuv420p`, 13.88s) | `hevc_nvenc` | `13.71 MB` -> `2.59 MB` (`0.189×`) | `1,309 ms` | `1,911 ms` | `528 ms` (PASS) | `90.9079` / `90.6394` (348) | `cuda` |

---

## 7. Cutover Execution & Rollback Commands

**Cutover executed (2026-11-22 UTC / 2026-11-23 WIB, worker-only, idle queue verified):**
```bash
docker image tag sha256:a4fbc14b7ccac3b3e0bc30ec451a01dab8d4adff6d31ebb81f80b5e5c3721aab smart-vms-transcode-worker
docker compose up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 120 transcode-worker
```

**Rollback (if any gate fails):**
```bash
docker image tag quantis-worker:rollback-20261122T183919Z smart-vms-transcode-worker
docker compose up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 120 transcode-worker
```

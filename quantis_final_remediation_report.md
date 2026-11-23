# Quantis VMS — Final Remediation & Release Gate Report

**Date:** 2026-11-21  
**Baseline Commit (`HEAD`):** `8498c1458573a4fb03537a4a802b41b48e1d6986` (`main`, uncommitted working tree)  
**Release Gate Verdict:** **`APPROVED WITH CONDITIONS`**  
**Live Stack Mutated During Audit/Remediation:** **No** — all 9 live `vms-*` containers remained untouched (`Up 7 hours (healthy)`, `Restart=0`), live MySQL (`:3306`), live Redis (`:6379`), and `d:/anothervms/data/` remained unmutated, and isolated `quantis-test-mysql` / `quantis-test-redis` containers were returned to `Exited (0)`.

---

## 1. Executive Summary & Release Decision

All remaining P0 and P1 defects verified in [`quantis_post_implementation_verification.md`](file:///d:/anothervms/quantis_post_implementation_verification.md) have been resolved, reviewed by an independent read-only QA reviewer (`rem-qa`, `QA_VERDICT: PASS`), hardened with 2 non-blocking P2 fixes, and re-verified across all workspace build/typecheck/lint gates, isolated MySQL/Redis integration tests, real Chromium Playwright E2E tests, real FFmpeg/NVENC/`libvmaf_cuda` GPU benchmarks, and real PyAV H.264 demux/IDR-resume tests.

**Why the verdict is `APPROVED WITH CONDITIONS` (and neither unqualified `APPROVED` nor `BLOCKED`):**

1. **Zero P0/P1 code or test regressions remain.** Every automated verification gate ran against final post-edit code exited `0` (excluding the 2 pre-existing hardware/camera-gated suites skipped by env flag `RUN_INTEGRATION_TESTS` / `LIVE_RTSP_URL` and mobile `G5.6` screenshot capture, each covered directly via real container FFmpeg / real PyAV / unit tests).
2. **Pre-cutover operator conditions apply before recreating live containers** (authorization prohibited modifying live services or `./data` during this task):
   - **Project Namespace Preservation:** Live containers run under Docker Compose project **`smart-vms`** (owning volumes `smart-vms_mysql_data` and `smart-vms_redis_data`). Deployment commands must explicitly pass `-p smart-vms` so recreated containers reattach to existing state without `container_name` (`vms-*`) collisions.
   - **Host Storage Identity Seed (`./data/.quantis-storage-id`):** `d:/anothervms/data/.quantis-storage-id` does not exist yet (`false`). While Linux `/proc/self/mountinfo` validation succeeds on the `9p` `/data` bind mount when `STORAGE_MOUNT_ID` is empty, enabling `STORAGE_MOUNT_ID` requires seeding `./data/.quantis-storage-id` beforehand.
   - **Non-Root `transcode-worker` Permission Verification Without Recursive `chmod`/`chown`:** Live `vms-transcode-worker` currently runs as `User=` (root), whereas [`Dockerfile.worker`](file:///d:/anothervms/apps/api-server/Dockerfile.worker) switches to `10001:10001` with `/scratch` pre-chowned (`transcode_scratch`). Operators must verify targeted UID `10001` write access to `./data/{raw,compressed}` on WSL2 `9p` without broad recursive `chmod -R` / `chown -R` over `./data`.
   - **Post-Cutover Live Smoke Verification:** `scripts/security-audit.mjs` (`Sec.2`, `Sec.3`, `Sec.6`), `pipeline.integration.test.ts` (`G4.4–G4.11`), and `recorder.integration.test.ts` (`G3.6–G3.7`) require a running HTTP/RTSP/GPU container stack and remain `UNVERIFIED-HW` against live containers until cutover.

---

## 2. Final Remediation Matrix

| Finding ID | Severity | Resolution Implemented | Primary Files | Verification Evidence |
| :--- | :--- | :--- | :--- | :--- |
| `BACKEND-002` / `BACKEND-003` | P0 | Fixed root cause of `libvmaf_cuda` GPU fallback (`:n_threads=8` caused exit `234`, `problem during vmaf_read_pictures`; omitted `:n_threads=` by default unless `VMAF_CUDA_THREADS` > 0). Replaced `-c copy` `ref_sample.mp4` and `verify_{ref,dist}_*.mp4` artifacts with direct `-ss`/`-t` per-input seeking, `settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p` filtergraph normalization, `resolveProbeSampleSlice`, bounded `countSliceDecodableFrames`, `alignSeekOffsetForStreamStart` (e.g., `0.021016s` AAC priming shift), multi-chunk `EncoderAudioMode` (`copy`/`aac`/`none`), and 0-frame empty-tail dropping (`k > 0 && decodableFrames === 0`). | [`runner.ts`](file:///d:/anothervms/apps/api-server/src/vmaf/runner.ts), [`media-runner.ts`](file:///d:/anothervms/apps/api-server/src/transcode/media-runner.ts), [`pipeline.ts`](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts) | [`vmaf/index.test.ts`](file:///d:/anothervms/apps/api-server/src/vmaf/index.test.ts) (15/15), [`encoder_commands.test.ts`](file:///d:/anothervms/apps/api-server/src/transcode/encoder_commands.test.ts) (15/15), [`pipeline-chunking.test.ts`](file:///d:/anothervms/apps/api-server/src/transcode/pipeline-chunking.test.ts) (15/15), [`ffmpeg-real.integration.test.ts`](file:///d:/anothervms/apps/api-server/src/transcode/ffmpeg-real.integration.test.ts) (5/5), plus live container `libvmaf_cuda` & CPU runs |
| `BACKEND-004` | P1 | Replaced dead boolean tautology and nonempty-directory heuristic with fail-closed `isStorageMountHealthy`. Validates `stat`/`access(R_OK)`/`statfs(blocks > 0)`, non-symlink `.quantis-storage-id` via `lstat`, and Linux `/proc/self/mountinfo` (`parseMountInfo`, `formatStatDevMajorMinor`), accepting `9p` and same-`st_dev` Linux bind mounts (`mountId !== rootMount.mountId`, matching `devMajorMinor`) plus legitimate empty mounts while rejecting `/` fallback, `overlay` (unless allowed), and nonempty rootfs stubs. Exports `isStorageMountUnavailableError`; preserves `RAW`/`QUEUED` during outages without marking `SKIPPED` or `raw_deleted_at`. | [`mount-health.ts`](file:///d:/anothervms/apps/api-server/src/transcode/mount-health.ts), [`enqueue.ts`](file:///d:/anothervms/apps/api-server/src/transcode/enqueue.ts), [`transcode/worker.ts`](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts) | [`mount-health.test.ts`](file:///d:/anothervms/apps/api-server/src/transcode/mount-health.test.ts) (12/12 covering Scenarios 1–8), [`publish-recovery.test.ts`](file:///d:/anothervms/apps/api-server/src/transcode/publish-recovery.test.ts) (16/16) |
| `WSL-001` / `WSL-002` | P1 | Added top-level `transcode_scratch` Docker volume mounted at `/scratch` on `transcode-worker` (`TRANSCODE_SCRATCH_DIR`, `STORAGE_MOUNT_ID`), pre-created `/scratch` owned by `10001:10001` in `Dockerfile.worker`, pinned FFmpeg git clone to tag `n8.1.1` in both Dockerfiles, routed consolidator scratch via `resolveConsolidatorScratchDir`, checked headroom across both `dataDir` and `effectiveTmpDir`, hardened `EXDEV` `moveFileAcrossFs` copy+size-verify+unlink, and documented WSL2 sparse `df` vs physical `D:` capacity in `.env.example`. | [`docker-compose.yml`](file:///d:/anothervms/docker-compose.yml), [`.env.example`](file:///d:/anothervms/.env.example), [`Dockerfile.worker`](file:///d:/anothervms/apps/api-server/Dockerfile.worker), [`Dockerfile.ffmpeg`](file:///d:/anothervms/services/media-engine/Dockerfile.ffmpeg), [`consolidator.ts`](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts), [`transcode/worker.ts`](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts), [`worker.ts`](file:///d:/anothervms/apps/api-server/src/worker.ts) | `wsl docker compose config --quiet` (exit `0`), [`consolidator.test.ts`](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.test.ts) (17/17), WSL2 `ext4` (`1.2 GB/s` write / `16.4 GB/s` read) vs `9p` (`174 MB/s` write / `244 MB/s` read) benchmark |
| `BACKEND-001` / `BACKEND-008` | P1 / P2 | Added pre-rename atomic `*.consolidate_journal.json`, `commitAttempted` flag, and `verifyConsolidationCommitState` via fresh `pool.query` (preserving published `mergedFilePath` when committed, preserving everything when DB unreachable/ambiguous, rolling back only on confirmed rollback), exported `reconcileConsolidatorJournals` (called on startup in `worker.ts` and each consolidation pass), protected journals in `cleanupOrphanedConsolidatorFiles`, and replaced 3 direct consolidator `spawn` helpers with `defaultProcessExecutor`. Hardened `killProcessTree` (`exitCode`/`signalCode` check + Windows `taskkill` async `error` fallback). | [`consolidator.ts`](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts), [`worker.ts`](file:///d:/anothervms/apps/api-server/src/worker.ts), [`runner.ts`](file:///d:/anothervms/apps/api-server/src/vmaf/runner.ts) | [`consolidator.test.ts`](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.test.ts) (17/17), [`process-lifecycle.test.ts`](file:///d:/anothervms/apps/api-server/src/transcode/process-lifecycle.test.ts) (3/3 real OS child-process tree kills with `SIGTERM`-trapping children) |
| `FRONTEND-001` | P1 | Registered module-level `onAuthCleared(() => resetSharedWhepPool())` to close `RTCPeerConnection`s and `DELETE` active WHEP sessions immediately on logout even before unmount. Added `onAuthCleared(() => stopAll())` + `onUnmounted` unsubscribe in `VideoPlayer.vue`, and changed `startWhep` `onFallback` so immediate `startHls` runs only at `retryAttempt === 0` while `retryAttempt > 0` uses `scheduleStreamReconnect` exponential backoff (`1s -> 2s -> 4s -> 8s -> 15s`). | [`sharedWhepPool.ts`](file:///d:/anothervms/apps/web-dashboard/src/modules/whep/sharedWhepPool.ts), [`VideoPlayer.vue`](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue) | [`sharedWhepPool.test.ts`](file:///d:/anothervms/apps/web-dashboard/src/modules/whep/sharedWhepPool.test.ts) (6/6), [`VideoPlayer.test.ts`](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.test.ts) (5/5), [`vms.spec.ts`](file:///d:/anothervms/apps/web-dashboard/e2e/vms.spec.ts) (`chromium` + `mobile-360px` dual-sensor shared `POST /whep` + logout `DELETE` + `502` HLS fallback) |
| `BACKEND-007` | P1 | Refactored `CameraStreamReader.run_reader` to iterate `container.demux(video_stream)`. When `is_active_fn()` is `False`, updates watchdog/heartbeat timestamps (`activity["last"]`, `last_frame_ts`) and skips `packet.decode()` entirely. On transition back to active (`suspended == True`), drops non-IDR packets until `packet.is_keyframe`, calls `codec_context.flush_buffers()`, and decodes `packet.decode()` cleanly (including EOF `dts is None` flush packets when active). | [`stream_reader.py`](file:///d:/anothervms/services/ai-vision-worker/src/stream_reader.py) | [`test_stream_reader.py`](file:///d:/anothervms/services/ai-vision-worker/tests/test_stream_reader.py) + `services/ai-vision-worker` pytest (`59/59` incl. unskipped real `av.open` 4-GOP `test_run_reader_real_pyav_demux_skip_and_mid_gop_resume`), **97.6%–98.1%** idle CPU reduction benchmarked |
| `BACKEND-005` / `SEC-001` / `VMAF-001` | P1 | Verified intact in codebase and post-edit integration/security suites (`D-013` archived camera `404` isolation, `ai:toggle_class` admin delegation, AST SQL `0` template interpolations across 56 TS files, `/vmaf` route/nav/page-only API removal while keeping VMAF transcode config & scoring intact). | [`app.ts`](file:///d:/anothervms/apps/api-server/src/app.ts), [`stats.ts`](file:///d:/anothervms/apps/api-server/src/routes/stats.ts), [`cameras.ts`](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts), [`gateway.ts`](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts) | [`sec-001.test.ts`](file:///d:/anothervms/apps/api-server/src/routes/sec-001.test.ts), [`security-verification.integration.test.ts`](file:///d:/anothervms/apps/api-server/src/security-verification.integration.test.ts), [`cameras.test.ts`](file:///d:/anothervms/apps/api-server/src/routes/cameras.test.ts), [`stats.test.ts`](file:///d:/anothervms/apps/api-server/src/routes/stats.test.ts), `security-audit.mjs`, `check-i18n.mjs` |
| `CLEANUP-001` | P2 | Verified `git diff HEAD` package removals (`pino`, `pino-pretty` from `api-server` & `recorder`; `zod` from `recorder`; `@fontsource-variable/geist-mono` & `@fontsource-variable/urbanist` from `web-dashboard`) and 9 deleted PNG assets. Corrected prior verification report inaccuracies (see §2.1). | [`apps/api-server/package.json`](file:///d:/anothervms/apps/api-server/package.json), [`apps/web-dashboard/package.json`](file:///d:/anothervms/apps/web-dashboard/package.json), [`services/media-engine/recorder/package.json`](file:///d:/anothervms/services/media-engine/recorder/package.json) | Direct `git diff HEAD`, `pnpm install --frozen-lockfile --offline`, filesystem checks (`tests/fixtures/hikvision_vmaf.json`, `data/{snapshots,testing}`) |

### 2.1 Correction to `quantis_post_implementation_verification.md` & Artifact Hygiene Notes
- **Correction on Removed Packages:** [`quantis_post_implementation_verification.md`](file:///d:/anothervms/quantis_post_implementation_verification.md) previously stated `chart.js`, `vue-chartjs`, `autoprefixer`, and `@types/jsonwebtoken` were removed. Direct `git diff HEAD` verification established that:
  - **Actually removed vs `HEAD`:** `pino` (`^10.4.0`) + `pino-pretty` (`^13.0.0`) from `apps/api-server/package.json` and `services/media-engine/recorder/package.json`; `zod` (`^4.6.7`) from `services/media-engine/recorder/package.json`; `@fontsource-variable/geist-mono` + `@fontsource-variable/urbanist` (`5.3.0`) from `apps/web-dashboard/package.json`.
  - **Retained (still actively imported):** `@types/jsonwebtoken` (`^9.0.9`) and `zod` (`^4.6.7`) in `apps/api-server/package.json`.
  - **Never present at `HEAD`:** `chart.js`, `vue-chartjs`, `autoprefixer` (0 references at `HEAD` and in `pnpm-lock.yaml`).
- **Deleted Static Assets (9 PNGs verified `D`):** `apps/web-dashboard/public/{favicon,quantis-dark,quantis-original,quantis}.png` (4), `docs/assets/{quantis,quantis_symbol}.png` (2), `docs/screenshots/{restructure-live,vmaf-dark,vmaf-light}.png` (3). Only `apps/web-dashboard/public/quantis-symbol.png` remains in `public/`.
- **Regenerated Screenshots from E2E:** Running Playwright `test:e2e` executes `G5.6` on `chromium`, updating the 10 remaining tracked PNGs in `docs/screenshots/{configuration,live,login,monitor,playback}-{dark,light}.png` (`M` in `git status -s`); the 3 deleted obsolete screenshots were not recreated.
- **Untracked / Local Artifacts (Preserved Untouched):** `tests/fixtures/hikvision_vmaf.json` (`260,144` bytes per `rem-f`, untracked & gitignored via `.gitignore` `tests/fixtures/*.json`), `data/snapshots/.gitkeep` (`6` bytes, tracked), and empty untracked `data/testing/` directory (no automated `check-cleanup` script exists).

---

## 3. Independent QA Review Summary (`rem-qa`)

- Fresh read-only reviewer `rem-qa` audited all Phase 1 and Phase 2 diffs, re-ran real `/usr/local/bin/ffmpeg` (`n8.1.1`) GPU/CPU VMAF probes inside `vms-transcode-worker` (`/tmp/quantis-qa-*`, cleaned up verified `NONE`), re-ran all workspace unit/E2E/Python/security checks, and posted **`QA_VERDICT: PASS`** with **zero P0/P1 findings**.
- `rem-qa` flagged **3 non-blocking P2 observations**:
  1. [`runner.ts`](file:///d:/anothervms/apps/api-server/src/vmaf/runner.ts#L9-L33): `killProcessTree` short-circuited on `child.killed` and omitted an async `killer.on("error", ...)` fallback on Windows `taskkill`. **Fixed in Step 1:** now checks `child.exitCode !== null || child.signalCode !== null` and falls back to `child.kill("SIGKILL")` on `killer` error.
  2. [`worker.ts`](file:///d:/anothervms/apps/api-server/src/worker.ts#L99-L107): `reconcileConsolidatorJournals` only ran inside `consolidateHourlyRecordings` ticks rather than unconditionally on worker startup. **Fixed in Step 1:** `startWorker` now calls `reconcileConsolidatorJournals(pool, dataDir)` on startup and passes `{ scratchDir: startupScratchDir }` to `cleanupOrphanedConsolidatorFiles`.
  3. [`vms.spec.ts`](file:///d:/anothervms/apps/web-dashboard/e2e/vms.spec.ts#L747-L792): `G5.6` updates tracked PNGs in `docs/screenshots/` on `chromium` runs (documented in §2.1).

---

## 4. Phase 4 Verification Results (Post-Final-Edit)

All commands below were executed on **2026-11-21 / 2026-11-22** after the final P2 edits (`runner.ts` and `worker.ts` re-verified by `api-server` `typecheck`, `lint`, `build`, `scan-secrets.mjs`, `security-audit.mjs`, and the full `@vms/api-server` Vitest suite against isolated `quantis-test-mysql` + `quantis-test-redis`):

| Gate / Scope | Command | Result | Exact Counts / Notes |
| :--- | :--- | :--- | :--- |
| Lockfile / Supply Chain | `pnpm install --frozen-lockfile --offline` | `EXIT 0` | Verified in `86ms` (`4` workspace projects) |
| Secrets Scan | `node scripts/scan-secrets.mjs` | `EXIT 0` | `0` cleartext secrets or high-risk credential patterns |
| i18n Parity | `node scripts/check-i18n.mjs` | `EXIT 0` | `629` symmetric keys + placeholders across `28` Vue components (`0` violations) |
| Design Tokens | `node scripts/check-design-tokens.mjs` | `EXIT 0` | `29` frontend files scanned (`0` violations) |
| Spec §10 Security Audit | `node scripts/security-audit.mjs` | `EXIT 0` | `Sec.1, Sec.4, Sec.5, Sec.7, Sec.8, Sec.9, Sec.10`: **PASS** (`0` templated SQL across 56 TS files; `0` shell spawns across 57 files; `pnpm audit` + `uv pip-audit` exit `0`). `Sec.2, Sec.3, Sec.6`: **UNVERIFIED-HW** because live `:3000` stack kept untouched (covered in isolated Vitest integration suite). |
| Compose Manifest | `wsl docker compose config --quiet` | `EXIT 0` | `9` services, `3` volumes (`transcode_scratch`, `mysql_data`, `redis_data`) |
| Workspace Typecheck | `pnpm -r typecheck` & `@vms/api-server typecheck` | `EXIT 0` | `api-server`, `web-dashboard`, `recorder` clean post-final-edit |
| Workspace Lint | `pnpm -r lint` & `@vms/api-server lint` | `EXIT 0` | ESLint clean across all `src` and `e2e` post-final-edit |
| Workspace Build | `pnpm -r build` & `@vms/api-server build` | `EXIT 0` | `tsc` + `vite build` (`2501` modules in `1.46s`) clean post-final-edit |
| `@vms/api-server` Full Suite | `pnpm --filter @vms/api-server test` (isolated `quantis-test-mysql` `:3307` + `quantis-test-redis` `:6380`, temp `DATA_DIR`) | `EXIT 0` | **39 passed \| 1 skipped (40 files); 273 passed \| 5 skipped (278 tests)** in `73.88s`. Skipped: `src/transcode/pipeline.integration.test.ts` (`5` tests: `G4.4/G4.10/G4.11`, `G4.5`, `G4.6`, `G4.7`, `G4.8`, gated by `RUN_INTEGRATION_TESTS` on Windows host without `libvmaf`/NVENC). |
| `@vms/recorder` Suite | `pnpm --filter @vms/recorder test` | `EXIT 0` | **5 passed \| 1 skipped (6 files); 32 passed \| 3 skipped (35 tests)** in `3.15s`. Skipped: `src/recorder.integration.test.ts` (`3` tests: `G3.6`, `G3.7 kill ffmpeg`, `G3.7 kill recorder mid-file`, gated by unset `LIVE_RTSP_URL`). |
| `@vms/web-dashboard` Unit | `pnpm --filter @vms/web-dashboard test` | `EXIT 0` | **12 passed (12 files); 79 passed (79 tests)** in `3.57s` (`0` skipped). |
| `@vms/web-dashboard` Playwright E2E | `pnpm --filter @vms/web-dashboard test:e2e` | `EXIT 0` | **15 passed (27.4s), 1 skipped** (`chromium` + `mobile-360px`; `1` skipped: `G5.6` screenshot capture skipped on `mobile-360px` by design, passes on `chromium`). Mocked HTTP/media routes. |
| `services/ai-vision-worker` | `.venv\Scripts\ruff.exe check .` & `.venv\Scripts\python.exe -m pytest` | `EXIT 0` | `ruff` clean (`All checks passed!`); pytest **59 passed, 1 warning in 6.62s** (`0` skipped; includes unskipped real `av.open` `test_run_reader_real_pyav_demux_skip_and_mid_gop_resume`). |
| `services/media-engine/rtsp-proxy` | `.venv\Scripts\ruff.exe check` & `pytest -v` | `EXIT 0` | `ruff` clean (`All checks passed!`); pytest **52 passed in 0.31s** (`0` skipped). |

---

## 5. Empirical Performance & Alignment Benchmarks

### 5.1 WSL2 Filesystem I/O & Physical vs Sparse Capacity

- **Sequential 128 MiB I/O Benchmark (WSL2 host):**
  - `ext4` (`/tmp`): Write (`conv=fdatasync`) `0.113246 s` (**`1.2 GB/s`**); Seq Read `0.00816226 s` (**`16.4 GB/s`**, buffered page cache).
  - `9p` (`/mnt/d/anothervms`): Write (`conv=fdatasync`) `0.77075 s` (**`174 MB/s`**); Seq Read `0.549338 s` (**`244 MB/s`**).
  - Routing transcode chunks & consolidation temp files to `/scratch` (`ext4` Docker volume) delivers **~6.8x faster synced writes** than writing temporary scratch to `./data/tmp` over `9p`.
- **Disk Capacity Clarification (WSL2 Sparse VHDX vs Physical Host Drive):**
  - Inside WSL2 (`df -h /`): `/dev/sdd` shows **`1007G` Size / `66G` Used / `890G` Avail (`7%`)** because WSL2 dynamically allocates a `1 TiB` virtual sparse VHDX (`ext4.vhdx`).
  - Physical Windows backing volume (`Get-PSDrive D` & `df -h /mnt/d`): **`D:` = `476.94 GB` Total / `356.88 GB` Used / `120.06 GB` Free (`75%`)** (`C:` = `476.65 GB` Total / `412.87 GB` Used / `63.78 GB` Free). Operators must monitor **Windows `D:` physical free space**, not WSL `/dev/sdd` `890G`, when scheduling retention/Docker builds.

### 5.2 Container Hardware NVENC & `libvmaf_cuda` vs CPU (`vms-transcode-worker`)

Source clip generated in isolated `/tmp/quantis-bench-*` (`rm -rf` verified `NONE`): `10s` `1920x1080` `25fps` `libx264` (`g=25`, `bf=2`, `yuv420p`) + `48kHz` AAC (`11,161,998` bytes); `4s` VMAF evaluation slices.

| Benchmark Case | Exit Code | Wall Time (ms) | Frames Scored | VMAF Mean / Min | Output Size / Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `hevc_nvenc` (`main10`, `p010le`, `-cq 28`, `-preset p4`) | `0` | `1871.8` | `250` encoded | — | `6,944,344` bytes (`-37.8%` vs raw) |
| `av1_nvenc` (`main10`, `p010le`, `-cq 30`, `-preset p4`) | `0` | `1982.2` | `250` encoded | — | `9,942,171` bytes (`-10.9%` vs raw) |
| `libvmaf_cuda` keyframe-aligned (`-ss 0 -t 4`, HEVC) | `0` | `1609.0` | `100` (1x) | `95.0515` / `93.0545` | No `:n_threads=` |
| CPU `libvmaf` keyframe-aligned (`-ss 0 -t 4`, `n_threads=16:n_subsample=2`, HEVC) | `0` | `1369.2` | `50` (2x sub) | `95.4728` / `93.4306` | Reference CPU fallback |
| `libvmaf_cuda` non-keyframe (`-ss 3.5 -t 4`, HEVC) | `0` | `1862.6` | `100` (1x) | `95.3279` / `93.1267` | Frame-accurate non-IDR alignment |
| CPU `libvmaf` non-keyframe (`-ss 3.5 -t 4`, `n_subsample=2`, HEVC) | `0` | `1526.8` | `50` (2x sub) | `95.6870` / `93.1267` | Aligned with CUDA |
| `libvmaf_cuda` non-keyframe (`-ss 3.5 -t 4`, AV1) | `0` | `1831.7` | `100` (1x) | `98.9579` / `95.5978` | AV1 GPU VMAF clean |
| `libvmaf_cuda` 1-frame shift negative control (`-ss 3.54` vs `3.5`) | `0` | `1801.6` | `100` | `30.3619` / `21.8490` | Confirms genuine temporal misalignment detection |
| Regression check: `libvmaf_cuda` WITH `:n_threads=8` (Phase 0 / QA repro) | `234` | — | aborted | `null` | `problem during vmaf_read_pictures` |

### 5.3 AI Vision Worker PyAV `demux` vs Decode (`rem-f`, `5s` `1080p25` `g=25` `bf=2`, `N=20` passes, `av 19.0.2`)

| Mode / Benchmark | Process CPU Total (`N=20`) | Per-Clip CPU | Frames / Packets Processed | Savings / Resume Latency |
| :--- | :--- | :--- | :--- | :--- |
| Isolated `container.decode` (active `bgr24`, `target_fps` sampled) | `7.2500 s` | `362.50 ms/clip` | `840` sampled frames (`42/clip`) | Baseline active |
| Isolated `container.decode` + `continue` (old idle path) | `3.3594 s` | `167.97 ms/clip` | `2,500` frames decoded (`125/clip`) | Old wasted decode |
| Isolated `container.demux` + `continue` (new idle skip) | `0.0625 s` | `3.12 ms/clip` | `2,520` packets demuxed (`126/clip`) | **98.1% CPU reduction (`53.7x`) vs old idle decode** |
| Full `CameraStreamReader.run_reader` active (`target_fps=10.0`) | `4.6250 s` | `231.25 ms/clip` | `56` queued frames | Wall `20.15s` incl. watchdog wait |
| Full `CameraStreamReader.run_reader` idle (`is_active_fn=False`) | `0.1094 s` | `5.47 ms/clip` | `0` queued frames | **97.6% CPU savings vs active reader** |
| Mid-GOP IDR resume latency (15 non-IDR skipped + `flush_buffers()` + IDR decode + `bgr24`, `N=20`) | — | — | `1` IDR decoded | **`mean=8.08 ms`** (`min=4.61 ms`, `max=14.71 ms`; isolated IDR step `1.42 ms`; real-time wait bounded by next camera IDR `< 1/GOP`) |

---

## 6. Safe, Reversible Production Deployment & Rollback Plan

> [!WARNING]
> **Not Executed Automatically.** Review pre-deploy conditions carefully. Always run Compose under `-p smart-vms` matching the live stack (`Project=smart-vms`), and **NEVER** run broad recursive `chmod -R` / `chown -R` over `./data`.

### 6.1 Live Baseline Snapshot Observed Before Cutover

| Container | Current Image | Current Image ID (`sha256:...`) | Current User | Project |
| :--- | :--- | :--- | :--- | :--- |
| `vms-mysql` | `mysql:8.4` | `a0225d1ea6631c8bc2385dc4c2faba17bbf1834ecf369e1659a9a382bd8d5dd7` | default (`mysql`) | `smart-vms` |
| `vms-redis` | `redis:7.4-alpine` | `6ba19c50b56777f5c11c58eff8ddb69d0d5f27ba131cffb63f180ccfd43c66af` | default (`redis`) | `smart-vms` |
| `vms-mediamtx` | `bluenviron/mediamtx:1.21.3` | `59e43552f3be43695b70c19424dc2a42fcec18075f88d91561a24ac5d70a586c` | default | `smart-vms` |
| `vms-rtsp-proxy` | `smart-vms-rtsp-proxy` | `914e7c5d3db9b661e7be986ff54b9e06709ea2f4bd0cf35b89863c342b48aa22` | `10001:10001` | `smart-vms` |
| `vms-api-server` | `smart-vms-api-server` | `e2b2586875eab2efb32de78d3c4c42b79e8e653f1d7b0faa8301666cf59ebd0e` | `10001:10001` | `smart-vms` |
| `vms-recorder` | `smart-vms-recorder` | `cda164dc49faa7ad8d4f778e0bc1d3c67eab42f683cc6d5ce148b8dc3735aa4c` | `10001:10001` | `smart-vms` |
| `vms-transcode-worker` | `vms-transcode-worker:latest` | `ebdfc115501864c2940cb8a1e5d2cea6acde70b61d24c4cc3785f929c47b2861` | root (`""`) | `smart-vms` |
| `vms-ai-vision-worker` | `smart-vms-ai-vision-worker` | `3bdf96e7a65a93ea413779fce7ecdb8a17e9ad5ba6d9ddb1976147a4511e3192` | `10001:10001` | `smart-vms` |
| `vms-web-dashboard` | `smart-vms-web-dashboard` | `dfbe702fdd9040814424cf432b131fded7250bd374bf21a8f1ca4db303cd16c2` | `101` | `smart-vms` |

### 6.2 Step-by-Step Deployment Procedure (WSL Bash, Zero Broad `chmod -R` / `chown -R`)

1. **Snapshot Working Tree & Tag Live Images Outside Repo Before Any Build:**
   ```bash
   set -euo pipefail
   cd /mnt/d/anothervms
   BACKUP_DIR="$HOME/quantis-predeploy-20261121"
   mkdir -p "$BACKUP_DIR"
   git diff HEAD > "$BACKUP_DIR/worktree.patch"
   git status -s > "$BACKUP_DIR/git-status.txt"

   # Tag every custom service image before rebuilding (keeps instant rollback digests alive)
   docker tag smart-vms-api-server:latest smart-vms-api-server:pre-deploy-20261121
   docker tag smart-vms-recorder:latest smart-vms-recorder:pre-deploy-20261121
   docker tag smart-vms-rtsp-proxy:latest smart-vms-rtsp-proxy:pre-deploy-20261121
   docker tag vms-transcode-worker:latest vms-transcode-worker:pre-deploy-20261121
   docker tag smart-vms-ai-vision-worker:latest smart-vms-ai-vision-worker:pre-deploy-20261121
   docker tag smart-vms-web-dashboard:latest smart-vms-web-dashboard:pre-deploy-20261121
   ```

2. **Verify Physical Disk Headroom, Mount Identity & UID `10001` Targeted Write Access:**
   ```bash
   # Ensure >= 30 GB free physically on /mnt/d before docker builds (currently ~120 GB free)
   df -h / /mnt/d

   # If configuring STORAGE_MOUNT_ID in .env, create matching .quantis-storage-id FIRST:
   # grep '^STORAGE_MOUNT_ID=' .env | cut -d= -f2- > /mnt/d/anothervms/data/.quantis-storage-id

   # Verify targeted write/stat access as non-root UID 10001 on 9p WITHOUT recursive chmod/chown over ./data:
   mkdir -p /mnt/d/anothervms/data/raw /mnt/d/anothervms/data/compressed
   docker run --rm --user 10001:10001 -v /mnt/d/anothervms/data:/data alpine:3.20 \
     sh -c 'test -r /data && touch /data/raw/.uid10001-probe && rm /data/raw/.uid10001-probe && echo UID10001_RAW_OK'
   ```

3. **Build New Images While Live Services Keep Running:**
   ```bash
   docker compose -p smart-vms build \
     api-server recorder rtsp-proxy transcode-worker ai-vision-worker web-dashboard
   ```

4. **Reconcile In-Flight Database State & Recreate Application Services Incrementally (`--no-deps`):**
   - Do **not** recreate `mysql`, `redis`, or `mediamtx`.
   ```bash
   # Ensure smart-vms_transcode_scratch volume exists cleanly with UID 10001 permissions from Dockerfile.worker (/scratch)
   docker compose -p smart-vms up -d --no-deps api-server
   docker compose -p smart-vms up -d --no-deps transcode-worker
   docker compose -p smart-vms up -d --no-deps ai-vision-worker
   docker compose -p smart-vms up -d --no-deps recorder
   docker compose -p smart-vms up -d --no-deps rtsp-proxy
   docker compose -p smart-vms up -d --no-deps web-dashboard
   ```

5. **Post-Cutover Smoke Verification (Non-Destructive):**
   ```bash
   docker compose -p smart-vms ps
   docker exec vms-transcode-worker id
   docker exec vms-transcode-worker sh -c 'df -h /scratch /data && test -w /scratch && echo SCRATCH_WRITABLE'
   docker logs --tail 60 vms-transcode-worker
   docker logs --tail 60 vms-ai-vision-worker
   node /mnt/d/anothervms/scripts/security-audit.mjs
   ```
   - Confirm in logs: zero `[Transcode Worker] Storage mount unavailable` errors, `User=10001:10001` on `vms-transcode-worker`, `/scratch` mounted on `ext4` (`smart-vms_transcode_scratch`), no repeated PyAV decode CPU spikes on inactive streams, and `GET /api/stats` / live WHEP playback + logout cleanup + transcode VMAF verification succeed.

### 6.3 Deterministic Rollback Procedure

If any smoke check fails or an application regression appears post-cutover:

```bash
set -euo pipefail
cd /mnt/d/anothervms

# 1. Restore pre-deploy image tags immediately
docker tag smart-vms-api-server:pre-deploy-20261121 smart-vms-api-server:latest
docker tag smart-vms-recorder:pre-deploy-20261121 smart-vms-recorder:latest
docker tag smart-vms-rtsp-proxy:pre-deploy-20261121 smart-vms-rtsp-proxy:latest
docker tag vms-transcode-worker:pre-deploy-20261121 vms-transcode-worker:latest
docker tag smart-vms-ai-vision-worker:pre-deploy-20261121 smart-vms-ai-vision-worker:latest
docker tag smart-vms-web-dashboard:pre-deploy-20261121 smart-vms-web-dashboard:latest

# 2. Recreate containers WITHOUT building and WITHOUT touching mysql/redis/data
docker compose -p smart-vms up -d --no-deps --no-build \
  api-server transcode-worker ai-vision-worker recorder rtsp-proxy web-dashboard

# 3. Verify pre-deploy ImageIDs and healthchecks restored
docker compose -p smart-vms ps
```

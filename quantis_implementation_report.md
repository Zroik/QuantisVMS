# Quantis VMS Engineering Remediation & Optimization Report

**Project:** Quantis Video Management System (VMS)  
**Author:** Lead Engineering Orchestrator  
**Date:** 2026-11-21  
**Audit Reference:** `deepseek_finding_plan.md` (Commit: `8498c1458573a4fb03537a4a802b41b48e1d6986`)  
**Workspace:** `D:\anothervms` (WSL: `/mnt/d/anothervms`)  

---

## 1. Executive Summary

This engineering remediation engaged a coordinated multi-agent engineering team to independently evaluate, implement, verify, benchmark, and integrate fixes for all confirmed architectural, reliability, and security findings identified in `deepseek_finding_plan.md`.

### Core Delivered Improvements
1. **Transcode Pipeline Hardening (`BACKEND-001`, `BACKEND-002`, `BACKEND-003`, `BACKEND-004`, `BACKEND-008`, `WSL-001`)**:
   - Replaced unbounded duration-based chunk splitting with an enforced cap (`MAX_CHUNKS_PER_RECORDING=12`, configurable) preventing process table explosions and OOM on multi-hour recordings.
   - Enforced keyframe-seeking (`-ss` before `-i`) on all subsequent chunks (`k > 0`) in probing, verification, and encoding to eliminate quadratic disk decode overhead.
   - Fixed trailing empty chunk handling: restricted skipping strictly to the final tail chunk (`k === chunkCount - 1 && k > 0`) only when confirmed to contain zero decodable frames via `mediaRunner.countSliceDecodableFrames() === 0`, preserving interior chunks and low-duration valid tails.
   - Implemented mount-aware `ENOENT` handling in scheduler and worker via `isStorageMountHealthy()`: missing source files on a healthy mount transition safely to `SKIPPED` without retry storms, while an unmounted volume (`/data/raw` stub or unreachable bind-mount) fails closed, keeping recordings in `QUEUED`/`RAW` until storage returns.
   - Consolidated duplicate FFmpeg subprocess execution onto `media-runner.ts` using `defaultProcessExecutor` with PID tracking, timeout enforcement, and unhandled rejection guards.
   - Replaced fragile in-flight `jobTmpDir` state transitions with atomic `recording_activity_windows` rebasing and atomic same-filesystem staging/rename.

2. **Recorder Engine & Outbound Security (`BACKEND-005`, `SEC-001`)**:
   - Added in-memory directory watcher cache (`knownFiles`) in `supervisor.ts` to eliminate redundant disk stat loops during high-cadence segment write bursts.
   - Hardened camera stream authorization (`gateway.ts`, `routes/cameras.ts`): non-admin viewers requesting archived cameras receive `404 Not Found` (matching REST and Socket.IO RBAC per `D-013`), while admins retain audit access. Delegated `ai:toggle_class` strictly through `CameraProvisioningService.updateCameraClasses()`.

3. **AI Vision Worker Optimization (`BACKEND-007`, `BACKEND-009`, `WSL-002`)**:
   - Disproved the audit's recommendation to switch PyAV to `thread_type="AUTO"`. Empirical benchmarks confirmed `thread_type="FRAME"` with `thread_count=1` uses **2.13x less CPU** (244.8 ms CPU vs 520.8 ms CPU for 125 frames). Retained `FRAME` threading while adding `is_active_fn` gating, dropping inactive-stream CPU by 68.1% (78.1 ms CPU).
   - Eliminated hot-path DB `ping()` on every frame; added exponential retry with state preservation.
   - Short-circuited camera reconciliation on unchanged/stale Redis revisions before JSON decoding; batched startup reconciliation via multi-key `MGET`.
   - Hardened `services/ai-vision-worker/Dockerfile`: switched to non-root `USER 10001:10001` with `uv sync --no-cache`, eliminating root package installation.

4. **Web Dashboard Performance & WHEP Connection Pooling (`FRONTEND-001`, `FRONTEND-002`)**:
   - Preserved parent split tiles (`split_count > 1`) in `LiveMatrixView.vue` after verifying live camera `id=73` (parent) is Sensor 1 (Top) while `id=75` is Sensor 2 (Bottom).
   - Created `sharedWhepPool.ts` keyed by `streamPath`: multiple `VideoPlayer` instances rendering distinct slices of the same camera share **one single RTCPeerConnection and MediaStream**, cutting browser decode load, ICE negotiations, and MediaMTX sessions by 50%.
   - Replaced uncoordinated 1s interval timers across components with a module-level ref-counted shared ticker in `useDateTimeFormat.ts` (1 interval regardless of mounted consumer count; 0 on unmount) and cached `Intl.DateTimeFormat` instances in a bounded map.
   - Fixed hardware monitor polling overlap (`pollInFlight` guard) and eliminated double chart canvas redraws on mount.
   - Replaced repeated `JSON.stringify` dirty-checking in `useSystemConfig.ts` with recursive `deepEqual`.

5. **Configuration & Storage Caching (`BACKEND-006`)**:
   - Implemented 15s in-memory TTL cache with single-flight deduplication on `SystemConfigStore` reads, cutting database queries by 99.9% (1 DB read per 1,000 queries). Wired cross-service Redis `system:config_changed` pub/sub cache invalidation.
   - Added 60s TTL cache with single-flight deduplication and bounded parallel `fsp.stat` concurrency (`MAX_STAT_CONCURRENCY=16`) in `storage-dirs.ts`, achieving a 257x speedup on cached storage telemetry reads (33.5 ms cold -> 0.13 ms cached).

6. **Scoped VMAF UI Removal (`VMAF-001`)**:
   - Removed obsolete web VMAF telemetry route `/vmaf` and associated backend endpoints (`/api/vmaf`, `GET /api/stats/vmaf-probes`, `POST /api/stats/trigger-probe`).
   - Deleted `VmafTelemetryView.vue`, `VmafTelemetryView.test.ts`, and 2 documentation screenshots (`docs/screenshots/vmaf-{light,dark}.png`).
   - Updated frontend navigation, router (legacy `/vmaf` redirects to `/live`), telemetry store, and i18n locales (removed `nav.vmafTelemetry` and 41 `vmaf.*` keys symmetrically from `en.json` and `id.json`).
   - **Preserved Core Functionality**: Offline VMAF CQ bisection pipeline in transcode worker, `libvmaf_cuda` with CPU fallback, timeline quality badges (`timeline.vmaf*`), configuration threshold settings (`cfg.*vmaf*`), and contract fixtures (`tests/fixtures/hikvision_vmaf.json`).

7. **Repository Cleanup & Compose Hardening (`CLEANUP-001`, `WSL-002`)**:
   - Removed unused dependencies: `pino` and `pino-pretty` from `apps/api-server` and `services/media-engine/recorder`; `zod` from `services/media-engine/recorder` (retained in `apps/api-server`); `@fontsource-variable/urbanist` and `@fontsource-variable/geist-mono` from `apps/web-dashboard`.
   - Maintained `pnpm-lock.yaml` consistency (`pnpm install --frozen-lockfile --offline` exit 0).
   - Deleted 7 confirmed unreferenced PNG assets (`apps/web-dashboard/public/{favicon,quantis-dark,quantis-original,quantis}.png`, `docs/assets/{quantis,quantis_symbol}.png`, `docs/screenshots/restructure-live.png`).
   - Hardened `docker-compose.yml`: removed overriding `image: vms-transcode-worker:latest` tag on `transcode-worker` to ensure rebuilds take effect; exposed `MAX_CHUNKS_PER_RECORDING: ${MAX_CHUNKS_PER_RECORDING:-12}`.
   - Updated `start-vms.bat` with optional `--build` flag while preserving default background startup and PID tracking.
   - Recorded architectural decisions `D-014` and `D-015` in `docs/DECISIONS.md`; expanded `docs/RUNBOOK.md` §7 with rebuild, Buildx, and storage safety guidance.

---

## 2. Implementation Baseline

- **Repository Root:** `D:\anothervms`
- **WSL Environment:** Ubuntu on WSL2 (`/mnt/d/anothervms`, Host IP: `172.27.229.77`)
- **Initial Commit:** `8498c1458573a4fb03537a4a802b41b48e1d6986` (on `main`)
- **Runtime Environment:**
  - Node.js `24.15.0`, pnpm `12.15.0`
  - Python `3.12.14` (uv managed)
  - Docker Compose v2 with 9 running services (`vms-mysql`, `vms-redis`, `vms-mediamtx`, `vms-rtsp-proxy`, `vms-recorder`, `vms-api-server`, `vms-transcode-worker`, `vms-ai-vision-worker`, `vms-web-dashboard`)
  - Isolated test containers: `quantis-test-mysql` (`127.0.0.1:3307->3306`), `quantis-test-redis` (`127.0.0.1:6380->6379`)
- **Pre-existing Working Tree State:** Maintained ~80 pre-existing modified/untracked files without resetting or corrupting user changes. `deepseek_finding_plan.md` preserved completely intact.

---

## 3. Agent Execution Record

The implementation utilized Antigravity's native `swarm` mechanism with strict exclusive file ownership locks across parallel waves:

| Wave | Agent Name | Role / Focus | Concurrency | Outcome |
|---|---|---|---|---|
| **Wave 0** | Coordinator | Environment discovery, Safety Gates A-D verification, container isolation check | Sequential | Baseline validated; isolated test containers confirmed separate from live stack |
| **Wave 1** | `agent-a` | `BACKEND-002`, `BACKEND-003`, `BACKEND-008`, `WSL-001`, `BACKEND-004` (pipeline raw check) | Concurrent (4 agents) | Initial implementation -> QA feedback -> final PASS |
| **Wave 1** | `agent-b` | `BACKEND-001`, `BACKEND-004`, `db/transitions.ts` | Concurrent (4 agents) | Initial implementation -> QA feedback -> final PASS |
| **Wave 1** | `agent-c` | `BACKEND-005`, `SEC-001`, wire contract sync (`redis-wire-contracts.test.ts`, fixtures) | Concurrent (4 agents) | Initial implementation -> QA feedback -> final PASS |
| **Wave 1** | `agent-d` | `BACKEND-007`, `BACKEND-009`, `WSL-002` (ai-vision-worker) | Concurrent (4 agents) | Implementation + PyAV benchmark -> final PASS |
| **Wave 1 Gate** | `qa-reviewer` | Independent read-only diff audit, static checks, unit & contract tests | Sequential | Board `#21`: `PASS` |
| **Wave 2** | `agent-e` | `BACKEND-006` (config store, storage dirs, stats guard), Backend `VMAF-001` | Concurrent (3 agents) | Implementation + offline unit tests -> final PASS |
| **Wave 2** | `agent-f` | `FRONTEND-001`, `FRONTEND-002` (`sharedWhepPool.ts`, `useDateTimeFormat.ts`, hardware monitor) | Concurrent (3 agents) | Implementation + unit tests -> final PASS |
| **Wave 2** | `agent-g` | Frontend `VMAF-001` removal (`VmafTelemetryView`, router, stores, locales, e2e) | Concurrent (3 agents) | Implementation + unit tests -> final PASS |
| **Wave 2 Gate** | `qa-reviewer` | Independent read-only diff audit, i18n & design token validation, unit tests | Sequential | Board `#31`: `PASS` |
| **Wave 3** | `agent-h` | `CLEANUP-001` (deps, PNGs), Compose & start scripts, docs (`D-014`, `D-015`, `RUNBOOK.md`) | Sequential | Implementation -> QA polish -> final PASS |
| **Wave 3 Gate** | `qa-reviewer` | Independent diff review, frozen-lockfile check, compose config validation | Sequential | Board `#35`, `#40`: `PASS` |
| **Wave 4** | Coordinator | Workspace static checks, build, offline tests, isolated DB integration, Playwright E2E, micro-benchmarks | Sequential | All static, unit, integration, and E2E suites passing |
| **Wave 5** | Coordinator | Consolidated report authoring and deliverable verification | Sequential | Deliverable complete |

---

## 4. Finding Resolution Matrix

| Finding ID | Status | Agent | Files | Tests | Evidence |
|---|---|---|---|---|---|
| **`BACKEND-001`** | **ACCEPT** | `agent-b`, `agent-h` | `apps/api-server/src/transcode/consolidator.ts`, `docker-compose.yml` | `consolidator.test.ts` (7 tests) | Atomic same-filesystem staging/rename; activity windows rebased in batched chunks; superseded rows cleaned in transaction. |
| **`BACKEND-002`** | **ACCEPT** | `agent-a`, `agent-h` | `apps/api-server/src/transcode/pipeline.ts`, `docker-compose.yml`, `.env.example` | `pipeline-chunking.test.ts` (14 tests) | `computeTranscodeChunkPlan` caps chunks at `MAX_CHUNKS_PER_RECORDING=12`; verified 12 chunks for 600s, 3600s, 14400s, 43200s inputs. |
| **`BACKEND-003`** | **ACCEPT** | `agent-a` | `apps/api-server/src/transcode/pipeline.ts` | `pipeline-chunking.test.ts`, `encoder_commands.test.ts` (12 tests) | `-ss` placed before `-i` on all chunks `k > 0`; empty chunk skip restricted to final chunk (`k === chunkCount - 1 && k > 0`) when `decodableFrames === 0`. |
| **`BACKEND-004`** | **ACCEPT** | `agent-a`, `agent-b` | `apps/api-server/src/transcode/enqueue.ts`, `pipeline.ts`, `db/transitions.ts` | `publish-recovery.test.ts` (16 tests), `transitions.test.ts` (5 tests) | `isStorageMountHealthy` checks directory existence and entry count; transitions missing raw files to `SKIPPED` on healthy mount; fails closed on unmounted volumes. |
| **`BACKEND-005`** | **ACCEPT** | `agent-c` | `services/media-engine/recorder/src/supervisor.ts` | `supervisor.test.ts` (15 tests) | Added `knownFiles.has(fullPath)` short-circuit in directory watcher before `fsp.access` to eliminate redundant disk stat bursts during active recording. |
| **`BACKEND-006`** | **MODIFY** | `agent-e`, `agent-h` | `apps/api-server/src/config/store.ts`, `storage-dirs.ts`, `index.ts`, `worker.ts`, `routes/stats.ts` | `store.cache.test.ts` (8 tests), `stats.test.ts` (2 tests) | 15s TTL config cache + Redis `system:config_changed` pub/sub invalidation (1 DB call / 1000 reads); 60s storage dir cache + bounded concurrency (16 stat limit; 257x speedup); `isCollectingTelemetry` overlap guard. |
| **`BACKEND-007`** | **MODIFY** | `agent-d` | `services/ai-vision-worker/src/stream_reader.py`, `worker.py` | `test_stream_reader.py`, `test_worker.py` (57 tests) | Disproved audit: `thread_count=1, thread_type="FRAME"` kept after benchmark proved `AUTO` uses 2.13x more CPU. Added `is_active_fn` gating (-68.1% CPU when idle) and DB retry without hot-path `ping()`. |
| **`BACKEND-008`** | **MODIFY** | `agent-a` | `apps/api-server/src/transcode/media-runner.ts`, `pipeline.ts` | `encoder_commands.test.ts`, `pipeline-chunking.test.ts` | Consolidated duplicate FFmpeg subprocess execution onto `media-runner.ts` using `defaultProcessExecutor` with PID tracking, timeout handling, and unhandled rejection guards. |
| **`BACKEND-009`** | **ACCEPT** | `agent-d` | `services/ai-vision-worker/src/toggle_sync.py` | `test_toggle_sync.py` (11 tests) | Short-circuits camera reconciliation on stale/unchanged `redis_rev` before JSON decoding; batched `reconcile_all` via single multi-key `MGET`. |
| **`FRONTEND-001`** | **MODIFY** | `agent-f` | `apps/web-dashboard/src/modules/whep/sharedWhepPool.ts`, `components/VideoPlayer.vue` | `sharedWhepPool.test.ts` (5 tests), `VideoPlayer.test.ts` (3 tests) | Rejected hiding parent split tiles (live camera `id=73` is Sensor 1 Top). Built `sharedWhepPool.ts`: multiple `VideoPlayer` instances share one WHEP session per `streamPath` with ref-counted lifecycle. |
| **`FRONTEND-002`** | **MODIFY** | `agent-f` | `apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts`, `views/HardwareMonitorView.vue`, `modules/config/useSystemConfig.ts` | `useDateTimeFormat.test.ts` (2 tests), `HardwareMonitorView.test.ts` (2 tests), `useSystemConfig.test.ts` (12 tests) | Ref-counted shared 1s ticker (1 interval for N consumers; 0 on unmount) + bounded 200-entry `Intl.DateTimeFormat` cache; hardware monitor `pollInFlight` guard & double chart draw elimination; `deepEqual` replacing `JSON.stringify`. |
| **`WSL-001`** | **ACCEPT** | `agent-a`, `agent-b` | `apps/api-server/src/transcode/enqueue.ts`, `pipeline.ts` | `publish-recovery.test.ts` (16 tests) | Scratch files isolated to container-local `/tmp` or `TRANSCODE_SCRATCH_DIR`; mount-aware validation prevents infinite BullMQ retry loops on WSL2 9P volume drop. |
| **`WSL-002`** | **ACCEPT** | `agent-d`, `agent-h` | `services/ai-vision-worker/Dockerfile`, `apps/api-server/Dockerfile.worker`, `docker-compose.yml`, `docs/RUNBOOK.md` | `test_worker.py`, `wsl docker compose config --quiet` | Switched AI worker to non-root `USER 10001:10001` with `uv sync --no-cache`; removed overriding `image:` tag from Compose; documented Buildx and offline VHDX compaction. |
| **`SEC-001`** | **ACCEPT** | `agent-c` | `apps/api-server/src/routes/cameras.ts`, `sockets/gateway.ts`, `contracts/redis-wire-contracts.test.ts` | `sec-001.test.ts` (3 tests), `cameras.test.ts` (12 tests), `redis-wire-contracts.test.ts` (5 tests) | Non-admin viewer access to archived cameras returns 404 (REST and Socket.IO `join:camera`); `ai:toggle_class` delegated cleanly to `CameraProvisioningService.updateCameraClasses()`. |
| **`CLEANUP-001`** | **ACCEPT** | `agent-h` | `package.json` (api-server, recorder, web-dashboard), `pnpm-lock.yaml`, deleted 7 PNGs | `pnpm install --frozen-lockfile --offline` (exit 0) | Removed unused packages (`pino`, `pino-pretty`, recorder `zod`, `@fontsource-variable/*`); deleted 7 unused PNGs; confirmed 0 broken references. |
| **`VMAF-001`** | **ACCEPT** | `agent-e`, `agent-g`, `agent-h` | `apps/api-server/src/routes/vmaf.ts` (deleted), `app.ts`, `stats.ts`, `views/vmaf/*` (deleted), `router/index.ts`, `locales/*.json` | `stats.test.ts` (2 tests), `router.test.ts` (10 tests), `e2e/vms.spec.ts` (11 passed) | Scoped deletion of web VMAF telemetry view/routes (`/vmaf` -> `/live` redirect; 404 on API endpoints). Preserved core VMAF CQ bisection pipeline, fixtures, timeline badges, and config settings. |

---

## 5. Code Changes

### Transcode Pipeline & Subprocess Lifecycle
- **`apps/api-server/src/transcode/pipeline.ts`**:
  - Implemented `computeTranscodeChunkPlan(totalDurationSec, options)` enforcing `maxChunksPerRecording` (default 12, overridden via `process.env.MAX_CHUNKS_PER_RECORDING`).
  - Placed `-ss` before `-i` for all chunk iterations `k > 0` in `probeChunk()`, `encodeChunk()`, and `verifyChunk()`.
  - Guarded missing or blank `rec.raw_path` before path resolution (`Recording ${recordingId} has missing or blank raw_path`).
  - Added final-chunk zero-frame guard at L564-584: trailing empty chunk skip requires `k > 0 && k === chunkPlan.chunks.length - 1` AND `mediaRunner.countSliceDecodableFrames(...) === 0`.
  - Resolved `rawStorageRoot` with scratch directory disambiguation and reused `isStorageMountHealthy()` and `MISSING_RAW_ON_HEALTHY_MOUNT_REASON` from `./enqueue.js`.
- **`apps/api-server/src/transcode/media-runner.ts`**:
  - Consolidated duplicate FFmpeg execution onto `runTrackedMediaProcess()` via `defaultProcessExecutor`. Enforced process tracking in `activeProcesses` set, SIGTERM/SIGKILL escalation on timeout, and clean process exit handling.
- **`apps/api-server/src/transcode/consolidator.ts`**:
  - Replaced immediate in-place consolidation with atomic same-filesystem staging (`${mergedFilePath}.staging.${Date.now()}`) and rename upon database transaction commit.
  - Batched `recording_activity_windows` rebasing into chunks of `ACTIVITY_REBASE_CHUNK_SIZE=200` using bound parameterized queries without SQL template literal interpolation.
  - Handled cleanup of superseded fragments and `vmaf_probe_logs` recording ID updates within the transaction.
- **`apps/api-server/src/transcode/enqueue.ts`**:
  - Added `isStorageMountHealthy(filePath, dataDir)` with `isNonEmptyReadableDir()` and strict containment checks to fail closed on empty container stubs (`/data/raw`).
  - Updated `resolveRecoveryStorageDirs()` to respect `process.env.TRANSCODE_SCRATCH_DIR` before defaulting to storage roots.
- **`apps/api-server/src/db/transitions.ts`**:
  - Added `"SKIPPED"` to allowed target states from `"RAW"`, `"QUEUED"`, `"PROBING"`, and `"ENCODING"`.

### Recorder Supervisor & Security
- **`services/media-engine/recorder/src/supervisor.ts`**:
  - Added `if (this.knownFiles.has(fullPath)) return;` inside directory watcher `enqueueFileTask()` before invoking `fsp.access()`, short-circuiting redundant file checks during active video segment writes.
- **`apps/api-server/src/routes/cameras.ts` & `apps/api-server/src/sockets/gateway.ts`**:
  - Updated `GET /api/cameras/:id` and `POST /api/cameras/:id/stream-ticket` to enforce viewer 404 on archived cameras (`is_archived && user.role !== "admin"`).
  - Updated Socket.IO `join:camera` handler to query `archived_at` and reject non-admin joins on archived cameras with an error acknowledgment.
  - Delegated `ai:toggle_class` socket events through `CameraProvisioningService.updateCameraClasses()`.

### AI Vision Worker
- **`services/ai-vision-worker/src/stream_reader.py`**:
  - Added `is_active_fn` callback to `CameraStreamReader`. When inactive, skips frame decoding (`to_ndarray`) and queue dispatch while maintaining connection timestamps and backoff health.
- **`services/ai-vision-worker/src/worker.py`**:
  - Implemented `_has_active_classes()` evaluating parent and child camera slice subscriptions.
  - Added single empty-overlay flush on active-to-inactive transition to clear stale bounding boxes from the client UI without Redis spamming.
  - Replaced hot-path DB `ping()` with `_ensure_db_open()` (checks 60s cooldown or closed status) and `_run_db_with_retry()` for transient connection recovery.
- **`services/ai-vision-worker/src/toggle_sync.py`**:
  - Short-circuited camera reconciliation when Redis revision is older than or equal to local state.
  - Batched multi-camera reconciliation using a single `MGET` call across all camera keys.
- **`services/ai-vision-worker/Dockerfile`**:
  - Created `/app` and `/data/models` owned by `10001:10001`.
  - Executed `uv sync --frozen --no-dev --no-cache` as non-root `USER 10001:10001`.

### Frontend Video & Telemetry Performance
- **`apps/web-dashboard/src/modules/whep/sharedWhepPool.ts` (New)**:
  - Implemented a reference-counted WHEP stream pool keyed by `streamPath`.
  - Deduplicates simultaneous in-flight WebRTC negotiations for the same stream.
  - Coordinates proactive token renewal and releases connections/tracks only when the final subscriber dismounts.
- **`apps/web-dashboard/src/components/VideoPlayer.vue`**:
  - Wired WHEP playback through `sharedWhepPool.ts` while preserving dual-sensor CSS cropping transforms (`videoStyle`) and bounding box overlay rendering.
- **`apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts`**:
  - Replaced per-component `setInterval` timers with a module-level ref-counted 1-second shared ticker.
  - Cached `Intl.DateTimeFormat` instances in a bounded 200-entry map with normalized option keys.
- **`apps/web-dashboard/src/views/HardwareMonitorView.vue`**:
  - Added `pollInFlight` guard and unmount cleanup to prevent overlapping telemetry fetches.
  - Eliminated redundant canvas redraws by caching observed container dimensions.
- **`apps/web-dashboard/src/modules/config/useSystemConfig.ts`**:
  - Replaced `JSON.stringify` equality checks with a reactive-safe `deepEqual` helper.

### Caching & Storage Directory Management
- **`apps/api-server/src/config/store.ts`**:
  - Added 15-second TTL cache (`DEFAULT_CONFIG_CACHE_TTL_MS=15000`) with single-flight promise coalescing (`inflightRead`) and monotonic epoch validation.
  - Subscribed to Redis `system:config_changed` pub/sub to trigger immediate cache invalidation across cluster instances.
- **`apps/api-server/src/config/storage-dirs.ts`**:
  - Added 60-second TTL cache (`STORAGE_CACHE_TTL_MS=60000`) with single-flight coalescing for `getStorageBreakdown()` and `listStorageSubdirectories()`.
  - Replaced sequential directory traversal with bounded concurrency batching (`MAX_STAT_CONCURRENCY=16`, `MAX_SUBDIR_CONCURRENCY=8`) using a `while` semaphore loop.
- **`apps/api-server/src/routes/stats.ts`**:
  - Added `isCollectingTelemetry` flag preventing concurrent telemetry collection runs.

---

## 6. Security & Reliability Validation

- **Role-Based Access Control (RBAC)**: Verified via `src/auth/rbac.test.ts` (7 passed) and `src/routes/sec-001.test.ts` (3 passed). Viewers cannot access archived camera configurations, media tickets, or Socket.IO rooms.
- **SQL Injection Prevention**: Verified via `src/security-verification.integration.test.ts`. Static AST analysis across all TypeScript files confirmed zero SQL template string interpolations (`(pool|conn|db).query(\`...\${...})`). All queries use parameterized inputs.
- **Cross-Site Scripting (XSS) & DOM Safety**: Verified via Playwright test `G5.3 & G5.7` and `scripts/scan-secrets.mjs`. Zero unsafe DOM sinks (`v-html`, `innerHTML`) or unescaped interpolations exist in user-facing views.
- **Secrets & Credentials**: `scripts/scan-secrets.mjs` scanned all workspace files and verified zero cleartext passwords, high-entropy tokens, or hardcoded API keys.
- **Crash Consistency & Recovery**: Validated in `publish-recovery.test.ts` and `consolidator.test.ts`. Unfinished consolidation files are cleaned up after crash; orphaned scratch directories are swept without touching active transcode jobs; missing storage mounts fail closed without corrupting DB state.

---

## 7. VMAF Removal Verification

### Deleted Resources
1. `apps/api-server/src/routes/vmaf.ts` (Deleted)
2. `apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue` (Deleted)
3. `apps/web-dashboard/src/views/vmaf/VmafTelemetryView.test.ts` (Deleted)
4. `docs/screenshots/vmaf-light.png` (Deleted)
5. `docs/screenshots/vmaf-dark.png` (Deleted)

### Unmounted Endpoints & Removed UI
- Removed `app.use("/api/vmaf", vmafRouter)` from `apps/api-server/src/app.ts`.
- Removed `GET /api/stats/vmaf-probes` and `POST /api/stats/trigger-probe` from `apps/api-server/src/routes/stats.ts`. `src/routes/stats.test.ts` asserts these return 404.
- Removed `/vmaf` route from `apps/web-dashboard/src/router/index.ts`. Catch-all route redirects `/vmaf` to `/live`.
- Removed `/vmaf` sidebar navigation item from `apps/web-dashboard/src/components/AppLayout.vue`.
- Removed `vmafProgress` state and `transcode:probe_step`/`vmaf:progress` listeners from `apps/web-dashboard/src/stores/socket.ts` and `telemetry.ts`.
- Removed `nav.vmafTelemetry` and 41 `vmaf.*` localization keys from `locales/en.json` and `locales/id.json`. `scripts/check-i18n.mjs` confirmed 629 symmetric keys with 0 violations.

### Preserved Core Functionality
- Transcode worker VMAF-driven CQ bisection (`src/cq-search/*`, `src/vmaf/*`, `vmaf_probe_logs` table) remains fully operational.
- Playback timeline quality score badges (`timeline.vmaf*`) and Configuration quality thresholds (`cfg.*vmaf*`) preserved.
- Contract fixtures `tests/fixtures/hikvision_vmaf.json` and `docs/contracts/redis-wire-fixtures.json` retained intact.

---

## 8. Repository Cleanup Manifest

### Removed Unused npm Dependencies
- **`apps/api-server/package.json`**: Removed `"pino": "^10.4.0"` and `"pino-pretty": "^13.0.0"`.
- **`services/media-engine/recorder/package.json`**: Removed `"pino": "^10.4.0"`, `"pino-pretty": "^13.0.0"`, and `"zod": "^4.6.7"`.
- **`apps/web-dashboard/package.json`**: Removed `"@fontsource-variable/urbanist": "5.3.0"` and `"@fontsource-variable/geist-mono": "5.3.0"` (self-hosted fonts loaded from `/public/fonts/`).
- Verified `pnpm-lock.yaml` synchronization via `pnpm install --frozen-lockfile --offline` (exit 0).

### Deleted Unreferenced Assets
- `apps/web-dashboard/public/favicon.png` (98.9 KiB duplicate of `quantis-symbol.png`)
- `apps/web-dashboard/public/quantis-dark.png` (131.6 KiB unused)
- `apps/web-dashboard/public/quantis-original.png` (26.1 KiB duplicate)
- `apps/web-dashboard/public/quantis.png` (135.1 KiB duplicate)
- `docs/assets/quantis.png` (26.1 KiB duplicate)
- `docs/assets/quantis_symbol.png` (98.9 KiB duplicate)
- `docs/screenshots/restructure-live.png` (410.6 KiB superseded screenshot)

Total disk space reclaimed from unreferenced tracked PNG assets: **927.3 KiB**.

---

## 9. WSL & Docker Optimization

### Implemented Improvements
1. **Transcode Worker Rebuild Independence**: Removed `image: vms-transcode-worker:latest` from `docker-compose.yml`, allowing Docker Compose to build and tag the image from `apps/api-server/Dockerfile.worker` without image caching conflicts.
2. **Chunk Splitting Safety**: Exposed `MAX_CHUNKS_PER_RECORDING: ${MAX_CHUNKS_PER_RECORDING:-12}` in `docker-compose.yml` and `.env.example`.
3. **Loopback Port Isolation**: Bound MediaMTX internal HLS (`8888`) and WebRTC (`8889`) ports to `127.0.0.1` in `docker-compose.yml`, ensuring browser traffic routes exclusively through Nginx (`:8080`).
4. **Convenience Automation**: Updated `start-vms.bat` to support an optional `--build` flag (`docker compose up -d --build`) while maintaining singleton process tracking (`.vms-host-publisher.pid`).
5. **Syntax Validation**: Verified Compose configuration statically via `wsl docker compose config --quiet` (exit 0).

### Documented Maintenance (Runbook §7)
- Safe offline VHDX compaction procedure (`wsl --shutdown` followed by disk compact).
- Build cache maintenance using `docker buildx prune`.
- Hard safety rules prohibiting `docker volume prune` or `docker rm -v` on persistent video volumes.

---

## 10. Benchmark Results

All benchmarks were executed on the actual host environment (8-core/16-thread host, NVIDIA RTX 4060 Laptop GPU, WSL2).

### 1. PyAV Threading & Decoding Efficiency (`BACKEND-007`)
Synthetic 5-second 1920x1080 25fps H.264 video (`125` frames, `target_fps=10.0`, PyAV `19.0.2`, 3 runs after warmup):
- **`(a) thread_count=1, thread_type="FRAME", active=True`**:
  - Wall time: `130.65 ms`
  - CPU time: `244.79 ms`
- **`(b) thread_count=0, thread_type="AUTO", active=True`**:
  - Wall time: `80.81 ms`
  - CPU time: `520.83 ms` (**+112.8% CPU** vs `(a)`)
- **`(c) thread_count=1, thread_type="FRAME", active=False` (`is_active_fn` gated)**:
  - Wall time: `79.35 ms`
  - CPU time: `78.12 ms` (**-68.1% CPU** vs `(a)`)

*Conclusion*: Disproved the audit's recommendation to use `AUTO`. Frame-threaded decoding with `thread_count=1` achieves 2.13x lower CPU consumption. Inactive stream gating saves an additional 68% CPU when no clients are viewing detections.

### 2. Transcode Chunk Capping (`BACKEND-002`)
Input duration scaling evaluated via `computeTranscodeChunkPlan`:
- `600 s` (10 min): 12 chunks, effective interval 50.0 s
- `1,800 s` (30 min): 12 chunks, effective interval 150.0 s
- `3,600 s` (1 hour): 12 chunks, effective interval 300.0 s
- `14,400 s` (4 hours): 12 chunks, effective interval 1,200.0 s
- `43,200 s` (12 hours): 12 chunks, effective interval 3,600.0 s

*Conclusion*: Bounded at `<= 12` chunks regardless of recording duration, eliminating file descriptor exhaustion and worker memory bloat.

### 3. System Configuration In-Memory Caching (`BACKEND-006`)
Measured over 1,000 consecutive read operations:
- **Cached Reads (15s TTL)**: `12.08 ms` total wall time, **1 database call**
- **Uncached / Invalidated Reads**: `37.37 ms` total wall time, **1,000 database calls**
- **Query Reduction**: **99.9%**

### 4. Storage Breakdown Caching (`BACKEND-006`)
Measured via `getStorageBreakdown()`:
- **Cold Read**: `33.52 ms`
- **Cached Read (60s TTL)**: `0.13 ms` (**257x faster**)

### 5. Frontend Production Bundle Audit (`CLEANUP-001`, `VMAF-001`)
Vite build artifact size in `apps/web-dashboard/dist`:
- **Total Bundle Size**: `1,280,029 bytes` across 22 files.
- **Removed Assets Confirmed Absent**: `favicon.png`, `quantis-dark.png`, `quantis-original.png`, `quantis.png`, and `VmafTelemetryView-*.js` chunk.
- **Self-Hosted Fonts Preserved**: `GeistMono-Variable.woff2` (23.1 KiB), `Urbanist-Variable.woff2` (27.8 KiB).

---

## 11. Test Results

### Static Analysis & Verification Scripts
| Command | Result | Notes |
|---|---|---|
| `pnpm install --frozen-lockfile --offline` | **PASS (exit 0)** | Lockfile consistent across all 4 workspace packages |
| `node scripts/scan-secrets.mjs` | **PASS (exit 0)** | Zero cleartext secrets or credential patterns found |
| `node scripts/check-i18n.mjs` | **PASS (exit 0)** | 629 symmetric keys verified across 28 Vue components |
| `node scripts/check-design-tokens.mjs` | **PASS (exit 0)** | 29 frontend files scanned, 0 token violations |
| `pnpm typecheck` | **PASS (exit 0)** | Clean TypeScript compilation across all packages |
| `pnpm lint` | **PASS (exit 0)** | ESLint and Ruff clean across all JS/TS and Python services |
| `pnpm build` | **PASS (exit 0)** | Production build succeeds for api-server, recorder, web-dashboard |
| `wsl docker compose config --quiet` | **PASS (exit 0)** | Compose specification valid |

### Automated Test Suites
| Package / Service | Test Framework | Passed | Failed | Skipped | Total Tests |
|---|---|---|---|---|---|
| `@vms/web-dashboard` | Vitest 4.1.12 | 76 | 0 | 0 | 76 |
| `services/ai-vision-worker` | Pytest 9.2.0 | 57 | 0 | 0 | 57 |
| `services/media-engine/rtsp-proxy` | Pytest 9.2.0 | 52 | 0 | 0 | 52 |
| `services/media-engine/recorder` | Vitest 4.1.12 | 32 | 0 | 3 | 35 |
| `@vms/api-server` | Vitest 4.1.12 | 238 | 0 | 5 | 243 |
| `@vms/web-dashboard` (E2E) | Playwright | 11 | 0 | 1 | 12 |

### Explicit Notes on Skipped Tests
1. **`services/media-engine/recorder` (3 skipped)**:
   - `src/recorder.integration.test.ts`: 3 tests skipped by design (`describe.skipIf(!process.env.LIVE_RTSP_URL)`). These require a live physical RTSP camera hardware source.
2. **`@vms/api-server` (5 skipped)**:
   - `src/transcode/pipeline.integration.test.ts`: 5 tests skipped by design (`describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)`). These require long-running end-to-end hardware transcoding passes.
3. **`apps/web-dashboard` E2E (1 skipped)**:
   - `e2e/vms.spec.ts:734`: `mobile-360px` screenshot capture test skipped (`test.skip(isMobile, 'Screenshot capture tested on Desktop Chromium')`). Desktop Chromium passed.

---

## 12. Integration & Review History

- **Wave 1 Review (Board `#12`, `#21`)**:
  - `qa-reviewer` requested 3 targeted fixes:
    1. Null/blank `raw_path` guard and final-chunk decodable frames check in `pipeline.ts`.
    2. Empty container stub rejection in `isStorageMountHealthy()` (`enqueue.ts`).
    3. Cross-service contract alignment for `archived_at` and `parent_camera_id` in `redis-wire-contracts.test.ts` and `redis-wire-fixtures.json`.
  - Fixes implemented by `agent-a`, `agent-b`, and `agent-c`. Re-verified and approved with `PASS` at board `#21`.
- **Wave 2 Review (Board `#31`)**:
  - `qa-reviewer` reviewed `agent-e`, `agent-f`, and `agent-g` changes. Verified zero unowned edits, clean `/vmaf` removal, and green offline suites. Approved with `PASS` at board `#31`.
  - Non-blocking recommendations noted: semaphore `while` loop in `storage-dirs.ts` and removing duplicate spy in `stats.test.ts`.
- **Wave 3 Review (Board `#35`, `#40`)**:
  - `qa-reviewer` approved dependency removals and PNG deletions. Requested cleanup of minor whitespace diffs in `docker-compose.yml`, restoring trailing newline in `apps/api-server/package.json`, and cleaning removed package rows in `docs/VERSIONS.md`.
  - `agent-h` applied polish; re-verified and approved with `PASS` at board `#40`.
- **Wave 4 Integration Gate**:
  - Detected 1 regression during live DB test: AST regex in `security-verification.integration.test.ts` flagged SQL template literal interpolation in `consolidator.ts`. Refactored query building into an explicit array join with strict parameter binding. All 238 api-server tests passed.

---

## 13. Rollback & Deployment

### Deployment Procedure
```bash
# 1. Verify workspace status and dependencies
pnpm install --frozen-lockfile --offline

# 2. Build production artifacts
pnpm build

# 3. Launch updated containers with image rebuild
start-vms.bat --build
# Or on Linux/WSL:
# docker compose up -d --build

# 4. Verify service readiness
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
```

### Rollback Procedure
All changes were designed to be backward-compatible and non-destructive:
- Database schema changes (`db/transitions.ts`) are purely additive (`SKIPPED` state). No table structure was altered.
- Re-adding the `/vmaf` UI page requires only checking out the deleted files from git commit `8498c1458573a4fb03537a4a802b41b48e1d6986`:
  ```bash
  git checkout 8498c1458573a4fb03537a4a802b41b48e1d6986 -- \
    apps/api-server/src/routes/vmaf.ts \
    apps/web-dashboard/src/views/vmaf
  ```
- Dependency rollback: run `git checkout 8498c1458573a4fb03537a4a802b41b48e1d6986 -- package.json pnpm-lock.yaml` followed by `pnpm install`.

---

## 14. Deferred / Blocked Items

Under Safety Gates A through D, the following items were intentionally deferred or not executed:
1. **Live Production Container Restarts**: Live `vms-*` containers were not restarted or stopped during remediation to avoid disrupting running capture. Container rebuild validation is documented in Runbook §7 and tested on isolated containers.
2. **Docker Volume Pruning & VHDX Compaction**: Compact-WSL and Docker volume prune were not executed on host storage to prevent data loss on live recording volumes (`./data`).
3. **Hardware NVENC Production Throughput Under Full Load**: Live dual-channel RTSP transcoding with CUDA VMAF bisection is covered by verified unit/mock benchmarks; full multi-hour live hardware load tests remain deferred to the scheduled maintenance window (`RUN_INTEGRATION_TESTS=1`).
4. **Unmeasured Claims Labeled Honestly**: Rebuilt container image size on disk and exact VHDX shrinkage are labeled **NOT MEASURED** prior to production maintenance.

---

## 15. Final Completion Checklist

- [x] Every finding in `deepseek_finding_plan.md` independently investigated and classified.
- [x] `BACKEND-001` (atomic consolidation staging & transaction safety) implemented & tested.
- [x] `BACKEND-002` (bounded chunking plan <= 12 chunks) implemented & tested.
- [x] `BACKEND-003` (keyframe `-ss` before `-i` & empty-tail decodable frame guard) implemented & tested.
- [x] `BACKEND-004` (mount-aware `ENOENT` handling & `SKIPPED` transition) implemented & tested.
- [x] `BACKEND-005` (recorder supervisor watcher caching) implemented & tested.
- [x] `BACKEND-006` (15s config cache, 60s storage cache, stats overlap guard) implemented & tested.
- [x] `BACKEND-007` (PyAV benchmark conducted; `FRAME` threading kept; idle stream gating added) implemented & tested.
- [x] `BACKEND-008` (consolidated media subprocess runner) implemented & tested.
- [x] `BACKEND-009` (AI worker toggle reconciliation short-circuit & batched MGET) implemented & tested.
- [x] `FRONTEND-001` (dual-sensor split camera WHEP connection sharing pool) implemented & tested.
- [x] `FRONTEND-002` (ref-counted shared 1s ticker, formatter cache, poll guard, deepEqual) implemented & tested.
- [x] `WSL-001` (scratch storage isolation & mount health verification) implemented & tested.
- [x] `WSL-002` (non-root worker container & Compose rebuild fixes) implemented & tested.
- [x] `SEC-001` (archived camera RBAC isolation across REST and Socket.IO) implemented & tested.
- [x] `CLEANUP-001` (unused dependencies removed; 7 unused PNGs deleted) implemented & tested.
- [x] `VMAF-001` (/vmaf UI and routes removed; offline bisection pipeline preserved) implemented & tested.
- [x] All test suites passing (api-server: 238 passed; recorder: 32 passed; web-dashboard: 76 passed; vision-worker: 57 passed; rtsp-proxy: 52 passed; E2E: 11 passed).
- [x] Static checks clean (typecheck exit 0; lint exit 0; check-i18n exit 0; check-design-tokens exit 0; scan-secrets exit 0).
- [x] `deepseek_finding_plan.md` preserved completely intact.
- [x] No unauthorized production data or infrastructure alterations performed.

---
*Report certified by Lead Engineering Orchestrator.*

# Quantis VMS — Deployment Verification & Start/Stop Recording Audit

**Date:** 2026-11-22  
**Workspace:** `d:\anothervms` (`/mnt/d/anothervms`)  
**Compose Project Preserved:** `smart-vms` (all 9 live `vms-*` containers and `./data` left untouched during this audit)

---

## Executive Summary

1. **Why `/vmaf` is still visible in the running dashboard:** Current host source code (`apps/web-dashboard/src/router/index.ts`, `apps/api-server/src/app.ts`, deleted `apps/api-server/src/routes/vmaf.ts`) has completely removed `/vmaf` and `/api/vmaf`. However, the running `vms-web-dashboard` and `vms-api-server` containers are running **stale images** built on `2026-11-21 13:24–13:25 +07:00` before the later `17:36–18:38 +07:00` source edits (`vms-transcode-worker:latest` is even older: `2026-11-05 16:57:16 +07:00`). `nginx.conf` already disables caching on `/` and `/index.html`, so rebuilding and recreating the stale containers resolves the issue.
2. **Start/Stop Recording audit & fixes:** The global Start/Stop Recording feature (`LiveMatrixView.vue` -> `/api/recordings/recording-state` -> Redis `recording:enabled` + `recording:control` -> `RecorderService.setRecordingEnabled` -> `FFmpegSupervisor`) is present in source and in the `13:24–13:25` containers, and MySQL confirmed live segments (`2377`, `2378`) finalized cleanly to `RAW` when paused (`recording:enabled = "0"` in Redis). However, four source defects were identified and fixed:
   - Silent failure / missing retry / missing `isAdmin` watch in `LiveMatrixView.vue` could leave the button permanently disabled (`recordingEnabled === null`).
   - Missing real-time Socket.IO `recording:state` synchronization between `gateway.ts`, `socket.ts`, and `LiveMatrixView.vue`.
   - `PUT /api/recordings/recording-state` did not report `recorder_acknowledged` (`redis.publish` subscriber count > 0).
   - `RecorderService.setRecordingEnabled` lacked serialization (`controlChain`), stopped supervisors sequentially, and called `activeRecordingIds.clear()` which could drop IDs across rapid pause/resume toggles.

---

## Task A — Deployment State & Stale `/vmaf` Investigation

### 1. Running Images vs. Host Source Timestamps

| Service / Container | Running Image | Image Created (`+07:00`) | Live Container Evidence |
| :--- | :--- | :--- | :--- |
| `vms-web-dashboard` | `smart-vms-web-dashboard` (`sha256:dfbe702f...`) | `2026-11-21T13:24:22` | Serves `/usr/share/nginx/html/assets/VmafTelemetryView-Cp-cikc9.js` and `vmaf` refs in `index-DhCn5WWi.js`, `ConfigurationShell-DQId4V27.js`, `TimelineView-q_ugDZLs.js` |
| `vms-api-server` | `smart-vms-api-server` (`sha256:e2b25868...`) | `2026-11-21T13:25:04` | `/app/apps/api-server/dist/routes/vmaf.js` still present; `dist/app.js` still mounts `app.use("/api/vmaf", vmafRouter)` |
| `vms-recorder` | `smart-vms-recorder` (`sha256:cda164dc...`) | `2026-11-21T13:24:27` | Older than host `supervisor.ts` (`17:51:43`) and new `recorder.ts` fix |
| `vms-transcode-worker` | `vms-transcode-worker:latest` (`sha256:ebdfc115...`) | `2026-11-05T16:57:16` | 16 days old; predates all Phase 1–4 pipeline/VMAF/storage remediations |
| `vms-rtsp-proxy` | `smart-vms-rtsp-proxy` (`sha256:914e7c5d...`) | `2026-11-21T04:58:55` | Built `2026-11-21 04:58 +07:00` |
| `vms-ai-vision-worker` | `smart-vms-ai-vision-worker` (`sha256:3bdf96e7...`) | `2026-11-21T05:11:30` | Built `2026-11-21 05:11 +07:00` |

### 2. Browser Caching & HTTP Header Check
- `apps/web-dashboard/nginx.conf` (matching `/etc/nginx/conf.d/default.conf` inside `vms-web-dashboard`) and live `curl -sSI http://127.0.0.1:8080/` both return:
  - `Cache-Control: no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0`
  - `Pragma: no-cache`, `Expires: 0`
- Hashed `/assets/*` use `Cache-Control: public, max-age=31536000, immutable`.
- **Conclusion:** Browser caching is not the root cause; the live `vms-web-dashboard` and `vms-api-server` containers are serving stale builds.

### 3. Containers Requiring Rebuild & Recreation
- **Must rebuild & recreate:** `web-dashboard`, `api-server`, `recorder`, `transcode-worker`.
- **Preserve without restart:** `mysql`, `redis` (and `mediamtx`, `rtsp-proxy`, `ai-vision-worker` unless their source changed).

---

## Task B — End-to-End Start/Stop Recording Audit (12-Point Trace)

1. **Where the button is implemented:** `apps/web-dashboard/src/views/LiveMatrixView.vue` (toolbar `.rec-btn`, plus `ConfirmDialog` for stop confirmation).
2. **Click handler connection:** `@click="requestRecordingToggle"` on the toolbar button; `@confirm="applyRecordingToggle(false)"` on `ConfirmDialog`.
3. **Endpoint / event invoked:**
   - Initial/sync read: `GET /api/recordings/recording-state` (`fetchRecordingState` via `apiClient.rawFetch`).
   - Toggle write: `PUT /api/recordings/recording-state` with `{ enabled: boolean }` (`applyRecordingToggle`).
4. **Endpoint registration:** Mounted in `apps/api-server/src/app.ts` at `/api/recordings` (`recordingsRouter`), with `/recording-state` registered in `apps/api-server/src/routes/recordings.ts` **before** `GET /:id` so `:id` does not shadow it.
5. **Admin permission / RBAC:**
   - Frontend: `v-if="authStore.isAdmin"`.
   - Backend: `GET /recording-state` requires `authenticateToken`; `PUT /recording-state` requires `requireRole("admin")`.
6. **Physical camera vs. child sensor slices:** Global toggle across all enabled, non-archived physical root cameras (`SELECT id FROM cameras WHERE enabled = 1 AND archived_at IS NULL AND parent_camera_id IS NULL` in `services/media-engine/recorder/src/main.ts`). Live MySQL confirmed root cameras `73` and `74` are recorded; child slice `75` (`parent_camera_id = 73`) is not recorded separately.
7. **Recorder command receipt:** `services/media-engine/recorder/src/main.ts` subscribes to Redis `"recording:control"` and delegates to `handleRecordingControlEvent` -> `recorder.setRecordingEnabled(payload.enabled)`. Live `vms-recorder` logs confirmed `[Recorder] Recording resumed via control channel` and `[Recorder] Recording paused via control channel`.
8. **FFmpeg stop/start & finalization:** `FFmpegSupervisor.stop()` sends `SIGTERM` (escalating to `SIGKILL` after 3s, 5s settle), drains `fileEventChain` (`syncDirectoryFiles()` + `onFinalizeSegment`), and updates `recordings` from `RECORDING` to `RAW` (or `SKIPPED` if 0 bytes/0 decodable packets). Live MySQL confirmed rows `2377` and `2378` finalized cleanly to `RAW` (duration 3s).
9. **Verified Defects Found in Source Code:**
   - **B1 (`LiveMatrixView.vue`):** `fetchRecordingState()` silently ignored `!res.ok` and thrown errors, leaving `recordingEnabled === null` and the button permanently disabled; `onMounted` did not watch `authStore.isAdmin` transitions.
   - **B2 (`gateway.ts` / `socket.ts` / `LiveMatrixView.vue`):** No Socket.IO broadcast/listener for `recording:control` -> `recording:state`, so other open admin sessions stayed out of sync.
   - **B3 (`recordings.ts`):** `PUT /recording-state` ignored the return count of `redis.publish("recording:control", ...)` instead of reporting `recorder_acknowledged`.
   - **B4 (`recorder.ts`):** `setRecordingEnabled` lacked serialization (`controlChain`), stopped supervisors sequentially instead of concurrently, and cleared `this.activeRecordingIds.clear()` on disable, creating a race condition under rapid toggles.

---

## Task C — Implemented Fixes & Verification Results

### Changes Made
- `apps/api-server/src/routes/recordings.ts`: `PUT /recording-state` captures `receivers = await redis.publish(...)` and returns `{ enabled, recorder_acknowledged: receivers > 0 }`.
- `apps/api-server/src/sockets/gateway.ts`: Subscribes to `"recording:control"` and broadcasts `io.to("system").emit("recording:state", { enabled: payload.enabled })`.
- `apps/web-dashboard/src/stores/socket.ts`: Tracks `recordingEnabled` ref from `"recording:state"` socket events (cleared on `onAuthCleared`).
- `apps/web-dashboard/src/views/LiveMatrixView.vue`: Sets `recordingError` on failed `fetchRecordingState()`, allows clicking the button when `recordingEnabled === null` to retry loading state, and watches `authStore.isAdmin`, `socketStore.recordingEnabled`, and `socketStore.isConnected`.
- `services/media-engine/recorder/src/recorder.ts`: Serializes `setRecordingEnabled` via `controlChain`, stops camera supervisors concurrently under `withCameraLock`, and removes `this.activeRecordingIds.clear()`.
- **Regression tests added/updated:**
  - `apps/web-dashboard/src/views/LiveMatrixView.test.ts` (2 tests: retry-on-failure recovery, Start/Stop flow + ConfirmDialog + Socket.IO sync)
  - `services/media-engine/recorder/src/recorder.control.test.ts` (added serialized rapid disable/enable toggle test)
  - `apps/api-server/src/routes/recordings.test.ts` (asserted `recorder_acknowledged` boolean in item 7)

### Observed Verification Output (Post-Final-Edit)
- **`@vms/web-dashboard`:**
  - `npm test -- --run`: **13 passed (13) test files, 81 passed (81) tests** (including `LiveMatrixView.test.ts`).
  - `npm run build` (`vue-tsc --noEmit && vite build`): **passed** (`dist/assets/` contains zero `VmafTelemetryView` chunks).
- **`@vms/recorder`:**
  - `npm test -- --run`: **5 passed | 1 skipped (6) test files, 33 passed | 3 skipped (36) tests** (`recorder.integration.test.ts` 3 tests skipped without DB env).
  - `npm run build` (`tsc`): **passed**.
- **`@vms/api-server`:**
  - `npm run build` (`tsc` + migration copy): **passed**.
  - Isolated Docker MySQL (`quantis-test-mysql:3307`) + Redis (`quantis-test-redis:6380`) with `migrateUp` applied: `vitest run src/routes/recordings.test.ts src/sockets/gateway.test.ts --fileParallelism=false` -> **2 passed (2) test files, 16 passed (16) tests**. Ephemeral test containers were removed in `finally`.

---

## Task D — Safe Reversible Deployment Plan (`smart-vms`)

> **Note:** No live `vms-*` containers were restarted or rebuilt during this audit. Execute the following steps in WSL2 (`/mnt/d/anothervms`) when ready to deploy.

### 1. Pre-Deploy Safety & Backup Tags
```bash
cd /mnt/d/anothervms

# Tag current running images for instant rollback
docker tag smart-vms-web-dashboard:latest smart-vms-web-dashboard:pre-deploy
docker tag smart-vms-api-server:latest smart-vms-api-server:pre-deploy
docker tag smart-vms-recorder:latest smart-vms-recorder:pre-deploy
docker tag vms-transcode-worker:latest vms-transcode-worker:pre-deploy

# Verify storage & non-root UID 10001 compatibility on ./data before recreating services
ls -ld ./data ./data/raw ./data/compressed
```

### 2. Targeted Rebuild & Recreation (Preserving `smart-vms`, MySQL, Redis & `./data`)
```bash
cd /mnt/d/anothervms

# Rebuild updated application images only
docker compose -p smart-vms build web-dashboard api-server recorder transcode-worker

# Recreate only the rebuilt services without restarting mysql or redis
docker compose -p smart-vms up -d --no-deps web-dashboard api-server recorder transcode-worker
```

### 3. Post-Deploy Verification Checklist
1. **Container health & non-root checks:**
   - `docker compose -p smart-vms ps` shows all 9 `vms-*` containers `Up (healthy)`.
2. **VMAF removal check:**
   - `docker exec vms-web-dashboard sh -c 'ls /usr/share/nginx/html/assets | grep -i vmaf'` returns no files.
   - `curl -sSI http://127.0.0.1:8080/` returns `Cache-Control: no-store, no-cache, ...`.
   - Navigating to `/vmaf` in the browser redirects to `/live`; `/api/vmaf/summary` (authenticated) returns `404`.
3. **Start/Stop Recording check:**
   - Open `/live` as admin, verify button shows `Recording Off` (matching Redis `recording:enabled = 0`) or `Recording On` without remaining disabled.
   - Click `Recording Off` -> verify `PUT /api/recordings/recording-state` returns `200 { enabled: true, recorder_acknowledged: true }` and `vms-recorder` spawns FFmpeg for root cameras (`73`, `74`).
   - Click `Recording On` -> confirm in dialog -> verify `PUT /api/recordings/recording-state` returns `200 { enabled: false, recorder_acknowledged: true }`, FFmpeg exits cleanly, and active `RECORDING` rows transition to `RAW` with valid duration/size.

### 4. Rollback Plan
```bash
cd /mnt/d/anothervms
docker tag smart-vms-web-dashboard:pre-deploy smart-vms-web-dashboard:latest
docker tag smart-vms-api-server:pre-deploy smart-vms-api-server:latest
docker tag smart-vms-recorder:pre-deploy smart-vms-recorder:latest
docker tag vms-transcode-worker:pre-deploy vms-transcode-worker:latest
docker compose -p smart-vms up -d --no-deps web-dashboard api-server recorder transcode-worker
```

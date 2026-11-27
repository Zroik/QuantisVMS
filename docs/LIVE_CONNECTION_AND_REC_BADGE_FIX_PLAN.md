# Audit & Fix Plan: Persistent Socket Disconnect Banner + `REC` Badge on Offline Cameras

**Audit Date:** 2026-11-26  
**Scope:** Read-only root-cause audit & fix plan (no code modified yet).  
**Observed Targets:** `/live` (`LiveMatrixView.vue`), global socket lifecycle (`App.vue`, `stores/socket.ts`, `stores/auth.ts`, `gateway.ts`).

---

## Issue 1: `'Live connection lost. Reconnecting…'` Stuck in Top-Left While Live Video Works

### 1.1 Root Cause (Verified From Live Production Logs + Source)

Live video uses WebRTC WHEP / HLS (`/stream/webrtc/*`, `/stream/hls/*` + short-lived `/api/cameras/:id/stream-ticket` requests via `apiClient`), which auto-refreshes expired JWTs on `401`.  
The **Socket.IO** channel (`/socket.io/` -> `apps/api-server/src/sockets/gateway.ts`), which only carries YOLO overlays, alerts, `recording:state`, and `hw:stats`, broke permanently after the first 15-minute access token expired:

#### Exact Production Timeline Observed (`vms-web-dashboard` nginx logs, UTC = WIB - 7h)
1. **`17:39:00` (`00:39:00 WIB`):** Browser opened `/live`, called `POST /api/auth/refresh` (`200 OK`), obtained `accessToken #1` (TTL = **15 minutes** per `system_config.security.jwtAccessExpiryMin: 15`), and opened Socket.IO connection `sid=uhcuAbHpwThvMFnWAAAC`.
   - At handshake time, [gateway.ts](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts#L59-L67) pinned `socket.data.tokenExp` to `17:54:00`.
2. **`17:54:00`, `18:10:23`, `19:02:41`:** User was on `/processes`. `apiClient` transparently refreshed HTTP `accessToken` (#2, #3, #4).
   - **Bug A (Missing Socket Token Sync):** Rotating `authStore.token` in [auth.ts](file:///d:/anothervms/apps/web-dashboard/src/stores/auth.ts#L28-L30) never refreshed the live Socket.IO session on the server, so `socket.data.tokenExp` remained stuck at `17:54:00`.
3. **`19:02:43` (`02:02:43 WIB`, 2s after HTTP refresh #4):** User navigated to `/live`, triggering `socketStore.joinCameraRoom(id)` -> emitting `join:camera`.
   - **Bug B (Forced Server Disconnect):** Incoming packet middleware in [gateway.ts](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts#L83-L88) checks `now / 1000 >= socket.data.tokenExp` and calls **`socket.disconnect(true)`** (`101 3849318` connection closed in nginx logs at `19:02:43`).
4. **`19:02:43` -> `20:00:14+` (nearly 1 hour, 0 `/socket.io/` requests):**
   - **Bug C (Dead Reconnect on `"io server disconnect"`):** By Socket.IO v4 client design, when the server forcefully closes the socket via `socket.disconnect(true)`, the client emits `disconnect` with `reason = "io server disconnect"` and **disables automatic reconnection indefinitely** until `socket.connect()` is explicitly called.
   - [socket.ts](file:///d:/anothervms/apps/web-dashboard/src/stores/socket.ts#L117-L121) listens to `on("disconnect", () => ...)` without checking `reason` and never calls `socket.connect()`.
   - Because `hasConnectedOnce` stays `true` and `isConnected` stays `false`, [App.vue](file:///d:/anothervms/apps/web-dashboard/src/App.vue#L2-L9) displays **`"Live connection lost. Reconnecting…"`** forever — while actually sending **zero** reconnection requests — until a full page reload (`F5`).
5. **Bug D (UI Banner Collision & Zero Debounce in [App.vue](file:///d:/anothervms/apps/web-dashboard/src/App.vue#L39-L54)):**
   - `.conn-lost` is `position: fixed; top: 16px; left: 16px; z-index: 9999;`. When the left sidebar is collapsed (`72px`), this badge covers both the `Q` brand icon and overlaps `<h1>Live View</h1>`.
   - It renders immediately on 0ms disconnect without a brief grace window, causing unnecessary UI flicker on normal handoffs.

### 1.2 Fix Plan for Issue 1

1. **Graceful Token Refresh on Existing Socket (Prevent Disconnect in the First Place):**
   - **`apps/api-server/src/sockets/gateway.ts`:**
     - Add an `auth:refresh` socket event (`token: string`) that verifies the fresh access token with `verifyAccessTokenWithClaims`, checks session generation (`getUserSessionGen`), ensures `claims.userId === socket.data.user.userId`, and updates `socket.data.tokenExp` & `socket.data.sessionGen` in place (returning `{ ok: true }` ack).
     - Allow `"auth:refresh"` packets in `socket.use(...)` to bypass the stale `socket.data.tokenExp` disconnect check (while still enforcing rate limiting and validating the new token directly inside `auth:refresh` — note `tokenExp` enforcement on all other events remains 100% intact for security/SEC-001).
   - **`apps/web-dashboard/src/stores/socket.ts`:**
     - Watch `authStore.token` while `socket.value && isConnected.value`: whenever HTTP refresh updates `authStore.token`, immediately emit `"auth:refresh"` with the new token.
2. **Recover Automatically from `"io server disconnect"` (Defense in Depth):**
   - **`apps/web-dashboard/src/stores/socket.ts`:**
     - Update `socket.value.on("disconnect", async (reason) => { ... })`:
       - Mark `isConnected = false`, clear `cameraDetections`, mark telemetry stale.
       - If `reason === "io server disconnect"`, do **not** stay dead forever! Check `authStore.token`; attempt `await authStore.refreshAccessToken()` (guarded against concurrent loops and post-logout `clearAuth()` via `!socket.value`), then call `socket.value?.connect()` (with bounded backoff if it fails).
       - Note: if user clicked explicit logout (`reason === "io client disconnect"` or `disconnect()` called), do **not** reconnect.
     - On `connect_error` / reconnect `auth` callback: always read `authStore.token` dynamically (already uses `auth: (cb) => cb({ token: authStore.token ?? "" })`) and keep the 5s refresh guard in `connect_error` cleanly aligned with `on("disconnect")`.
3. **Fix Banner Position & Flicker (`apps/web-dashboard/src/App.vue`):**
   - Reposition `.conn-lost` to **top-center** (`top: 16px; left: 50%; transform: translateX(-50%);` — matching `.toast` in `style.css`, clear of both collapsed/expanded sidebars and `<h1>` titles) or **bottom-center**, and clamp `max-width: calc(100vw - 32px)` for mobile safety.
   - Add a short **`1500ms` debounce timer** before showing `.conn-lost` when `hasConnectedOnce && !isConnected` becomes true (canceling cleanly on reconnect or `onUnmounted`), so transient <1.5s handoffs never flash a false error banner, while genuine outages still show clearly.
4. **Tests to Add / Update:**
   - **Backend (`apps/api-server/src/sockets/gateway.test.ts`):** Verify `auth:refresh` refreshes `socket.data.tokenExp` cleanly even near/after old expiry and rejects mismatched user / invalid tokens; verify expired sockets without refresh still disconnect on normal packets (`join:camera`, etc.).
   - **Frontend (`apps/web-dashboard/src/stores/socket.test.ts`):** Mock `socket.io-client` to verify: (a) `"io server disconnect"` triggers token refresh + `socket.connect()` instead of getting stuck offline, (b) `"io client disconnect"` stays disconnected, and (c) `authStore.token` updates emit `"auth:refresh"`.

---

## Issue 2: `REC` Badge Shown on Offline / Dead Cameras on `/live`

### 2.1 Root Cause (Verified in Code + Live DB)

In [LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue#L158-L164):
```html
<span
  v-if="recordingEnabled === true && isCameraEnabled(camera)"
  class="rec-pill mono"
  aria-label="REC"
>
  <i class="rec-dot" aria-hidden="true"></i>REC
</span>
```
The pill only checks global `recordingEnabled === true` (armed state) and `isCameraEnabled(camera)` (DB `enabled === 1`). It **ignores live stream health** (`tileStates[camera.id]`) and backend recording status.  
As verified in MySQL right now: cameras `73` and `74` have active `recordings` (`status = 'RECORDING'`), while camera `177` (`IP Webcam (Hotspot)`) is failing with `404 Not Found` and has **zero** active `RECORDING` rows — yet its tile displays a bright red **`● REC`** badge directly beside **`Offline`**.

### 2.2 Fix Plan for Issue 2

- **Primary UI Fix (Clean, Minimal, Instant Sync — `apps/web-dashboard/src/views/LiveMatrixView.vue`):**
  - Replace inline `v-if="recordingEnabled === true && isCameraEnabled(camera)"` with a clear helper `isCameraRecordingBadgeVisible(camera)`:
    ```ts
    const isCameraRecordingBadgeVisible = (cam: Camera) =>
      recordingEnabled.value === true &&
      isCameraEnabled(cam) &&
      tileStates.value[cam.id] === "streaming";
    ```
  - Result per tile state when global recording is ON:
    - **Online (`streaming`)**: shows `● REC` + `Online` (`73`, `74`, and split-sensor `75`).
    - **Reconnecting (`connecting` / initial)**: shows `Reconnecting...` only — no premature `● REC`.
    - **Offline (`offline`)**: shows `Offline` only — **no misleading `● REC`**.
    - **Disabled (`!enabled`)**: shows `DISABLED` only — no `● REC`.
  - Note: Keep the global top-bar button as `Recording On` (reflects system-wide armed state so admin can still toggle global recording even if one camera is temporarily offline).

- **Optional Enhancement (Backend Recorder Ground Truth — only if needed later):**
  - Extend `GET /api/recordings/recording-state` to also return `active_recording_camera_ids` (from `SELECT DISTINCT camera_id FROM recordings WHERE status = 'RECORDING'`, mapped onto child slices via `parent_camera_id`) and require `tileStates[cam.id] === 'streaming' && activeRecordingSet.has(effectiveCamId)` so even a crashed `vms-recorder` container wouldn't falsely show `REC`. *(Recommended to discuss/confirm whether the minimal frontend `tileStates` gate is sufficient or if you want this backend check included too — `tileStates === 'streaming'` alone already fixes the offline/dead camera bug immediately with zero backend risk.)*

- **Tests to Add (`apps/web-dashboard/src/views/LiveMatrixView.test.ts`):**
  - When `recordingEnabled === true`, verify an `Online` (`streaming`) camera displays `.rec-pill`, whereas `Offline`, `connecting`, and `Disabled` cameras **do not** render `.rec-pill`.

---

## Execution Checklist (Awaiting Approval)

- [ ] **Issue 1 Backend:** Add `auth:refresh` handler & test in `gateway.ts` / `gateway.test.ts`.
- [ ] **Issue 1 Frontend:** Handle `"io server disconnect"` auto-recovery + token-watch `"auth:refresh"` in `socket.ts`, debounce + center-align `.conn-lost` in `App.vue`, add `socket.test.ts`.
- [ ] **Issue 2 Frontend:** Gate per-tile `.rec-pill` on `tileStates[camera.id] === "streaming"` in `LiveMatrixView.vue` (+ optional backend `active_recording_camera_ids` check if desired), add unit test in `LiveMatrixView.test.ts`.
- [ ] **Verify & Deploy:** Run `vitest`, `vue-tsc`, `eslint`, `api-server` tests, rebuild & restart `api-server` and `web-dashboard` containers cleanly.

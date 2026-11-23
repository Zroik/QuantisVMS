# Quantis remediation plan

**Plan date** 20 November 2026, Asia/Jakarta  
**Source baseline** [QUANTIS_SYSTEM_ANALYSIS.md](QUANTIS_SYSTEM_ANALYSIS.md) at working-tree commit `8498c1458573a4fb03537a4a802b41b48e1d6986`  
**Scope** Prioritized engineering remediation plan covering findings `Q-01` through `Q-16`, ordered by operational risk, forensic data safety, and state consistency. Source code remains untouched by this plan.

## Contents

1. [Priority matrix and execution order](#01-priority-matrix-and-execution-order)
2. [Dependency graph and phase gates](#02-dependency-graph-and-phase-gates)
3. [Phase 1: Immediate blockers (P0)](#03-phase-1-immediate-blockers-p0)
   - [Task 1.1 (Q-01): Cold browser session restoration](#task-11-q-01-cold-browser-session-restoration)
   - [Task 1.2 (Q-02): Critical disk usage admission and scratch protection](#task-12-q-02-critical-disk-usage-admission-and-scratch-protection)
   - [Task 1.3 (Q-03): Camera provisioning and lifecycle projection consistency](#task-13-q-03-camera-provisioning-and-lifecycle-projection-consistency)
   - [Checkpoint 1: P0 verification gate](#checkpoint-1-p0-verification-gate)
4. [Phase 2: Crash consistency and network security boundaries (P1)](#04-phase-2-crash-consistency-and-network-security-boundaries-p1)
   - [Task 2.1 (Q-04): Transcode publish and camera purge crash consistency](#task-21-q-04-transcode-publish-and-camera-purge-crash-consistency)
   - [Task 2.2 (Q-12): Dial-time outbound network guard in the RTSP proxy](#task-22-q-12-dial-time-outbound-network-guard-in-the-rtsp-proxy)
   - [Task 2.3 (Q-05): TLS termination boundary, media port exposure, and ticket redaction](#task-23-q-05-tls-termination-boundary-media-port-exposure-and-ticket-redaction)
   - [Task 2.4 (Q-06): RTSP transport mode constraint and hop validation](#task-24-q-06-rtsp-transport-mode-constraint-and-hop-validation)
   - [Checkpoint 2: P1 verification gate](#checkpoint-2-p1-verification-gate)
5. [Phase 3: Operator accuracy, UI guidelines, and resource lifecycle (P2)](#05-phase-3-operator-accuracy-ui-guidelines-and-resource-lifecycle-p2)
   - [Task 3.1 (Q-07): VMAF curve gate accuracy and effective policy alignment](#task-31-q-07-vmaf-curve-gate-accuracy-and-effective-policy-alignment)
   - [Task 3.2 (Q-08): Forensic timeline pagination, truncation disclosure, and query tie-breaking](#task-32-q-08-forensic-timeline-pagination-truncation-disclosure-and-query-tie-breaking)
   - [Task 3.3 (Q-09): Server-side WHEP session disposal on player teardown](#task-33-q-09-server-side-whep-session-disposal-on-player-teardown)
   - [Task 3.4 (Q-16 and Q-11): Archived camera detail authorization and access policy contract](#task-34-q-16-and-q-11-archived-camera-detail-authorization-and-access-policy-contract)
   - [Task 3.5 (Q-13): Configuration setting ownership badges and SNTP probe labeling](#task-35-q-13-configuration-setting-ownership-badges-and-sntp-probe-labeling)
   - [Checkpoint 3: P2 verification gate](#checkpoint-3-p2-verification-gate)
6. [Phase 4: Throughput scaling, documentation alignment, and shared contracts (P3)](#06-phase-4-throughput-scaling-documentation-alignment-and-shared-contracts-p3)
   - [Task 4.1 (Q-10): Split-sensor decode fan-out and YOLO inference scheduling](#task-41-q-10-split-sensor-decode-fan-out-and-yolo-inference-scheduling)
   - [Task 4.2 (Q-14 and Q-15): Documentation truth pass and cross-service contract tests](#task-42-q-14-and-q-15-documentation-truth-pass-and-cross-service-contract-tests)
   - [Checkpoint 4: Release verification gate](#checkpoint-4-release-verification-gate)
7. [UI compliance and quality lock checklist](#07-ui-compliance-and-quality-lock-checklist)

---

## 01 Priority matrix and execution order

The sequence below places the three highest-impact defects first: operator session continuity on browser reload (`Q-01`), live recording protection under critical disk pressure (`Q-02`), and distributed state convergence across MySQL, Redis, and MediaMTX during camera lifecycle mutations (`Q-03`).

| Order | Finding | Priority | Target subsystem | Operational defect | Primary files affected |
|---|---|---|---|---|---|
| 1 | `Q-01` | P0 | Dashboard auth and router | `refreshAccessToken()` rejects valid refresh responses whenever `token.value` is `null`, breaking cold page reloads and discarding rotated cookies. | [auth.ts](apps/web-dashboard/src/stores/auth.ts#L84), [router/index.ts](apps/web-dashboard/src/router/index.ts#L113), [stores.test.ts](apps/web-dashboard/src/stores.test.ts#L96), [router.test.ts](apps/web-dashboard/src/router.test.ts#L19) |
| 2 | `Q-02` | P0 | Transcode scheduler, consolidator, and manual enqueue routes | `runSchedulerTick` ignores the `"critical"` level returned by `evaluateDiskWatermark()` and continues into hourly consolidation and normal RAW enqueueing; manual probe and requeue endpoints also bypass disk watermark checks. | [worker.ts](apps/api-server/src/transcode/worker.ts#L208), [watermark.ts](apps/api-server/src/transcode/watermark.ts#L67), [pipeline.ts](apps/api-server/src/transcode/pipeline.ts#L312), [stats.ts](apps/api-server/src/routes/stats.ts#L567), [recordings.ts](apps/api-server/src/routes/recordings.ts#L607) |
| 3 | `Q-03` | P0 | Camera provisioning and class toggle routes | `createCamera`, `updateCamera`, `splitCamera`, `archiveCamera`, `restoreCamera`, and `PUT /api/cameras/:id/classes` commit MySQL transactions before Redis and MediaMTX projections complete, leaving silent drift on partial failure. | [provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L465), [cameras.ts](apps/api-server/src/routes/cameras.ts#L153), [onvif.ts](apps/api-server/src/routes/onvif.ts#L217), [index.ts](apps/api-server/src/index.ts#L95) |
| 4 | `Q-04` | P1 | Transcode publication and camera purge | `processRecordingTranscode` renames the final MP4 before updating MySQL status to `COMPLETED`; `purgeCamera` deletes MySQL rows before tearing down active capture and unlinking media files. | [pipeline.ts](apps/api-server/src/transcode/pipeline.ts#L1124), [provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L1005), [reconciler.ts](services/media-engine/recorder/src/reconciler.ts#L13) |
| 5 | `Q-12` | P1 | Python RTSP proxy and outbound network policy | Outbound SSRF and DNS checks run in the Node API during provisioning, whereas `proxy.py` resolves and dials camera hosts later without blocked-subnet verification. | [proxy.py](services/media-engine/rtsp-proxy/proxy.py#L618), [outbound-guard.ts](apps/api-server/src/security/outbound-guard.ts#L100) |
| 6 | `Q-05` | P1 | Gateway, Compose topology, and access logging | Nginx serves plain HTTP on `:8080`, `docker-compose.yml` publishes MediaMTX `:8888` and `:8889` directly on all host interfaces, and query tickets risk appearing in proxy logs. | [nginx.conf](apps/web-dashboard/nginx.conf#L6), [docker-compose.yml](docker-compose.yml#L84), [.env.example](.env.example) |
| 7 | `Q-06` | P1 | Stream transport configuration and RTSP relay | UI and MediaMTX client allow `udp` transport selection, but `rtsp-proxy` only implements TCP sockets and interleaved RTP (`$`). | [client.ts](apps/api-server/src/mediamtx/client.ts#L42), [proxy.py](services/media-engine/rtsp-proxy/proxy.py#L642), [schemas.ts](apps/api-server/src/config/schemas.ts#L311) |
| 8 | `Q-07` | P2 | VMAF telemetry API and dashboard view | `GET /api/stats/vmaf-probes` hardcodes `gateMet: avg_vmaf_mean >= 80.0`, while `VmafTelemetryView.vue` plots global targets even when filtered to a camera with custom overrides. | [stats.ts](apps/api-server/src/routes/stats.ts#L545), [VmafTelemetryView.vue](apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue#L197) |
| 9 | `Q-08` | P2 | Forensic timeline view and recordings/events routes | `TimelineView.vue` requests only page 1 (`limit=100`) for recordings and events without showing total counts, truncation state, or pagination controls; SQL ordering lacks an `id DESC` tie-breaker. | [TimelineView.vue](apps/web-dashboard/src/views/TimelineView.vue#L1145), [recordings.ts](apps/api-server/src/routes/recordings.ts#L160), [events.ts](apps/api-server/src/routes/events.ts#L29) |
| 10 | `Q-09` | P2 | WebRTC WHEP player lifecycle | `VideoPlayer.vue` closes the local `RTCPeerConnection` without sending HTTP `DELETE` to the WHEP session resource returned in the `Location` header. | [VideoPlayer.vue](apps/web-dashboard/src/components/VideoPlayer.vue#L177), [nginx.conf](apps/web-dashboard/nginx.conf#L116) |
| 11 | `Q-16`, `Q-11` | P2 | Camera authorization and RBAC boundary | `GET /api/cameras` hides archived rows from viewers, but `GET /api/cameras/:id` returns archived camera metadata to any authenticated viewer; role model lacks documented per-camera scope boundaries. | [cameras.ts](apps/api-server/src/routes/cameras.ts#L143), [provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L451) |
| 12 | `Q-13` | P2 | System configuration schema, routes, and UI | `network` port fields and `performance.gpuVramCapMb` appear as live settings despite static Compose ownership, and `/api/config/sync-ntp` only probes clock offset. | [schemas.ts](apps/api-server/src/config/schemas.ts#L196), [config.ts](apps/api-server/src/routes/config.ts#L314), [GeneralTimeSection.vue](apps/web-dashboard/src/views/configuration/sections/GeneralTimeSection.vue) |
| 13 | `Q-10` | P3 | Live matrix split tiles and vision worker | Split camera tiles instantiate duplicate `VideoPlayer` sessions against the same root path, and `YOLODetector` serializes inference across camera consumers behind a single lock. | [LiveMatrixView.vue](apps/web-dashboard/src/views/LiveMatrixView.vue#L128), [detector.py](services/ai-vision-worker/src/detector.py#L180), [stream_reader.py](services/ai-vision-worker/src/stream_reader.py#L63) |
| 14 | `Q-14`, `Q-15` | P3 | Documentation and cross-process Redis/SQL contracts | Historical reports contradict the active `/vmaf` route and `yolov8n` default weights; Redis pub/sub and `system_config` schemas lack cross-language contract tests. | [router/index.ts](apps/web-dashboard/src/router/index.ts#L61), [fetch-yolo-model.mjs](scripts/fetch-yolo-model.mjs), [main.py](services/ai-vision-worker/src/main.py#L215) |

---

## 02 Dependency graph and phase gates

~~~mermaid
flowchart TD
  subgraph P0["Phase 1: Immediate Blockers (P0)"]
    T11["Task 1.1 (Q-01): Cold Session Restoration"]
    T12["Task 1.2 (Q-02): Critical Disk Admission Gate"]
    T13["Task 1.3 (Q-03): Camera Projection Consistency"]
  end

  subgraph P1["Phase 2: Crash Consistency & Security (P1)"]
    T21["Task 2.1 (Q-04): Publish & Purge Crash Ordering"]
    T22["Task 2.2 (Q-12): RTSP Proxy Dial-Time Outbound Guard"]
    T23["Task 2.3 (Q-05): TLS Gateway & Port Isolation"]
    T24["Task 2.4 (Q-06): RTSP Transport Mode Enforcement"]
  end

  subgraph P2["Phase 3: Operator Accuracy & UI Lifecycle (P2)"]
    T31["Task 3.1 (Q-07): VMAF Curve Gate & Policy Alignment"]
    T32["Task 3.2 (Q-08): Timeline Pagination & Truncation UI"]
    T33["Task 3.3 (Q-09): WHEP Session Resource Disposal"]
    T34["Task 3.4 (Q-16/Q-11): Archived Camera Auth Alignment"]
    T35["Task 3.5 (Q-13): Config Ownership & NTP Probe Labels"]
  end

  subgraph P3["Phase 4: Scaling & Cross-Service Contracts (P3)"]
    T41["Task 4.1 (Q-10): Split Tile Decode & Vision Scheduling"]
    T42["Task 4.2 (Q-14/Q-15): Docs & Cross-Process Contract Suite"]
  end

  T11 --> T32
  T11 --> T34
  T12 --> T21
  T12 --> T31
  T13 --> T21
  T13 --> T24
  T13 --> T34
  T22 --> T24
  T23 --> T33
  T24 --> T41
  T31 --> T42
  T35 --> T42
~~~

Execution rules across all phases:
1. Complete each task as a vertical slice with unit or integration tests before advancing to the next task.
2. Do not advance across a phase checkpoint until every automated check and required manual verification step in that checkpoint passes.
3. Any runtime verification step that requires physical IP cameras or an NVIDIA CUDA GPU (`[HW]`) must be recorded as `UNVERIFIED-HW` with the exact command if the current test machine lacks that hardware. Never substitute a mocked pass for hardware evidence.

---

## 03 Phase 1: Immediate blockers (P0)

### Task 1.1 (`Q-01`): Cold browser session restoration

**Problem analysis and source evidence**
- On a cold browser load or full page refresh (`F5`), Pinia initializes `useAuthStore` with `token.value = null` and `user.value = null` ([apps/web-dashboard/src/stores/auth.ts](apps/web-dashboard/src/stores/auth.ts#L19)).
- The router guard in [apps/web-dashboard/src/router/index.ts](apps/web-dashboard/src/router/index.ts#L113) checks `if (!authStore.token)` and awaits `authStore.refreshAccessToken()`.
- `refreshAccessToken()` sends `POST /api/auth/refresh` with `credentials: "include"`. When the browser holds a valid `HttpOnly` refresh cookie, the API rotates the refresh token in Redis, sets a new refresh cookie, and returns `200 OK` with `{ accessToken, expiresIn }` ([apps/api-server/src/auth/routes.ts](apps/api-server/src/auth/routes.ts#L194)).
- In [apps/web-dashboard/src/stores/auth.ts](apps/web-dashboard/src/stores/auth.ts#L108), the store checks:
  ```ts
  const data = await res.json();
  if (opEpoch !== authEpoch || !token.value) {
    return false;
  }
  setTokens(data.accessToken);
  ```
- Because `token.value` is always `null` during a cold load, `!token.value` evaluates to `true`. The store discards `data.accessToken`, returns `false`, and the router redirects the authenticated operator to `/login` ([apps/web-dashboard/src/router/index.ts](apps/web-dashboard/src/router/index.ts#L120)).
- The `authEpoch` counter ([apps/web-dashboard/src/stores/auth.ts](apps/web-dashboard/src/stores/auth.ts#L23)) is already incremented by `clearAuth()` (line 33) and `login()` (line 45). Comparing `opEpoch !== authEpoch` is the necessary and sufficient guard against a stale refresh completing after logout or a concurrent login.

**Remediation steps**
1. **Fix cold refresh acceptance in `useAuthStore` ([apps/web-dashboard/src/stores/auth.ts](apps/web-dashboard/src/stores/auth.ts#L86))**:
   - Remove `|| !token.value` from line 108.
   - Validate that `opEpoch === authEpoch` and `typeof data?.accessToken === "string" && data.accessToken.length > 0` before calling `setTokens(data.accessToken)`.
   - If `opEpoch !== authEpoch`, return `false` without mutating `token.value`.
   - If `res.ok` is `true` but `data.accessToken` is missing or empty, call `clearAuth()` when `opEpoch === authEpoch` and return `false`.
2. **Harden cold-entry identity hydration in `router.beforeEach` ([apps/web-dashboard/src/router/index.ts](apps/web-dashboard/src/router/index.ts#L113))**:
   - When `!authStore.token`, run `await authStore.refreshAccessToken()`.
   - Whenever `authStore.token` is present and `!authStore.user` (including when navigating to `/login` with `meta.guestOnly`), call `await authStore.fetchCurrentUser()`. If `fetchCurrentUser()` returns `false`, call `authStore.clearAuth()` so a token with a revoked or unresolvable user never redirects a guest-only route to `/live` in a loop.
   - Preserve the requested destination route (`to.fullPath`) across cold reload so refreshing `/playback`, `/monitor`, `/vmaf`, or `/configuration` stays on that route after session restoration (unless `to.meta.requiresAdmin && !authStore.isAdmin`, which redirects to `{ name: "live" }`).
3. **Preserve single-flight 401 retry and logout race safety in `ApiClient` ([apps/web-dashboard/src/services/apiClient.ts](apps/web-dashboard/src/services/apiClient.ts#L110))**:
   - Keep `res.status === 401` refresh retry in `ApiClient.rawFetch` coalesced through `authStore.refreshAccessToken(this.transport)`.
   - Confirm that if `logout()` or `clearAuth()` runs while `refreshAccessToken()` and `fetchCurrentUser()` are in flight, `authEpoch` invalidates both operations and leaves `token.value === null` and `user.value === null`.

**Acceptance criteria**
- [ ] Reloading the browser on `/live`, `/playback`, `/monitor`, `/vmaf`, or `/configuration` with a valid refresh cookie restores `authStore.token` and `authStore.user` and keeps the operator on the requested route.
- [ ] Navigating directly to `/login` with a valid refresh cookie restores the session, hydrates `authStore.user`, and redirects to `/live`.
- [ ] Reloading on `/configuration` as a `viewer` restores the session and redirects to `/live` without dropping authentication.
- [ ] Calling `logout()` while a cold or warm `refreshAccessToken()` request is in flight discards the late refresh response and leaves `authStore.isAuthenticated === false`.

**Verification steps**
1. **Unit tests ([apps/web-dashboard/src/stores.test.ts](apps/web-dashboard/src/stores.test.ts) and [apps/web-dashboard/src/router.test.ts](apps/web-dashboard/src/router.test.ts))**:
   - Add a unit test in `stores.test.ts`: initialize `useAuthStore()` with `token.value === null`, pass a mock transport returning `200 OK` with `{ accessToken: "cold-restored-jwt" }`, assert `await authStore.refreshAccessToken(mockTransport)` returns `true` and `authStore.token === "cold-restored-jwt"`.
   - Add a race test in `stores.test.ts`: start `authStore.refreshAccessToken(delayedTransport)` while `token.value === null`, call `await authStore.logout()` before the refresh resolves, resolve the refresh with `{ accessToken: "late-jwt" }`, and assert `authStore.token === null` and `authStore.isAuthenticated === false`.
   - Add a router guard test in `router.test.ts`: simulate cold navigation to `/configuration` with `token === null`, mock `/api/auth/refresh` returning a token and `/api/auth/me` returning `{ user: { id: 1, username: "admin", role: "admin" } }`, and assert navigation resolves to `/configuration`.
   - Run:
     ```powershell
     pnpm --filter @vms/web-dashboard test
     pnpm --filter @vms/web-dashboard typecheck
     pnpm --filter @vms/web-dashboard lint
     ```
2. **End-to-end browser verification ([apps/web-dashboard/e2e/vms.spec.ts](apps/web-dashboard/e2e/vms.spec.ts))**:
   - Add or run a Playwright test that logs in, navigates to `/playback`, executes `await page.reload()`, and asserts the URL remains `/playback`, the login form is not rendered, and keyboard focus moves to the route heading (`main h1`).
   - Run:
     ```powershell
     pnpm --filter @vms/web-dashboard test:e2e
     ```

**Dependencies:** None  
**Estimated scope:** Small (4 files: `stores/auth.ts`, `router/index.ts`, `stores.test.ts`, `router.test.ts`)

---

### Task 1.2 (`Q-02`): Critical disk usage admission and scratch protection

**Problem analysis and source evidence**
- `evaluateDiskWatermark()` in [apps/api-server/src/transcode/watermark.ts](apps/api-server/src/transcode/watermark.ts#L67) classifies disk usage into `"normal"`, `"high"` (`>= highWatermarkPct`, default 85%), or `"critical"` (`>= criticalWatermarkPct`, default 95%, or `NaN` when `fs.statfs` fails).
- At `"critical"`, `evaluateDiskWatermark()` skips its own early-enqueue loop and publishes a critical `system:alert` (line 110).
- However, `runSchedulerTick()` in [apps/api-server/src/transcode/worker.ts](apps/api-server/src/transcode/worker.ts#L208) ignores the returned `WatermarkResult`:
  1. Line 219 runs `consolidateHourlyRecordings(pool, dataDir, redis)`, which concatenates full clock-hour segments into `/data/tmp/consolidate_*.mp4` and moves them to `/data/raw/camN/*_merged.mp4` before unlinking originals ([apps/api-server/src/transcode/consolidator.ts](apps/api-server/src/transcode/consolidator.ts#L353)).
  2. Line 265 runs normal age-based RAW selection (`WHERE r.status = 'RAW' ... LIMIT 50`) and enqueues up to 50 transcode jobs into BullMQ.
- Additionally, three other paths can start scratch-heavy work during critical disk pressure:
  1. `POST /api/stats/trigger-probe` ([apps/api-server/src/routes/stats.ts](apps/api-server/src/routes/stats.ts#L567)) enqueues a RAW recording without checking disk usage.
  2. `POST /api/recordings/:id/requeue` ([apps/api-server/src/routes/recordings.ts](apps/api-server/src/routes/recordings.ts#L607)) enqueues a recording without checking disk usage.
  3. Active or waiting BullMQ jobs picked up by `createTranscodeWorker` ([apps/api-server/src/transcode/worker.ts](apps/api-server/src/transcode/worker.ts#L43)) invoke `processRecordingTranscode()` ([apps/api-server/src/transcode/pipeline.ts](apps/api-server/src/transcode/pipeline.ts#L312)), extracting reference/distorted samples and encoding full chunks into `/data/tmp` even if disk usage crossed `criticalWatermarkPct` after the job was queued.

**Remediation steps**
1. **Create a shared critical-disk admission check in `watermark.ts` ([apps/api-server/src/transcode/watermark.ts](apps/api-server/src/transcode/watermark.ts))**:
   - Export `checkDiskAdmission(pool: Pool, dataDir?: string): Promise<{ allowed: boolean; level: "normal" | "high" | "critical"; usagePct: number; criticalWatermark: number; highWatermark: number }>`.
   - Read configured `highWatermarkPct` and `criticalWatermarkPct` from `system_config` (`storage` section) with fallback to `resolveWatermarkThresholds()`, call `getDiskUsage(resolvedDataDir)`, and return `allowed: false` whenever `!Number.isFinite(usagePct) || usagePct >= criticalWatermark`.
2. **Gate scratch-producing steps in `runSchedulerTick` ([apps/api-server/src/transcode/worker.ts](apps/api-server/src/transcode/worker.ts#L207))**:
   - Capture `const watermarkResult = await evaluateDiskWatermark(...)`.
   - Always allow Step 2.7 (deferred raw deletion of already-verified `COMPLETED` recordings where `quality_gate_met = 1`, `compressed_path` exists on disk, and the grace period has elapsed, lines 224 to 262) to execute first, because unlinking verified raw files reclaims disk space without creating scratch files.
   - When `watermarkResult.level === "critical"`:
     - Skip Step 2.5 (`consolidateHourlyRecordings`) completely.
     - Skip Step 3 (normal age-based RAW enqueue loop) completely.
     - Pause the BullMQ queue (`await queue.pause().catch(() => {})`) so waiting jobs are not pulled while disk headroom is critical, and return `{ enqueued: 0, reprioritized: 0, recovered: 0 }` (after running deferred raw deletion).
   - When `watermarkResult.level !== "critical"` (i.e. `"normal"` or `"high"`):
     - Ensure the queue is resumed if previously paused (`if (await queue.isPaused().catch(() => false)) await queue.resume().catch(() => {})`).
     - At `"high"`, skip `consolidateHourlyRecordings` if free bytes are less than `2 * maxHourGroupBytes` (or pause consolidation during `"high"` watermark so free space is reserved for live capture and transcode reclamation).
3. **Enforce critical-disk admission on manual enqueue routes ([apps/api-server/src/routes/stats.ts](apps/api-server/src/routes/stats.ts#L567) and [apps/api-server/src/routes/recordings.ts](apps/api-server/src/routes/recordings.ts#L607))**:
   - In `POST /api/stats/trigger-probe` and `POST /api/recordings/:id/requeue`, call `checkDiskAdmission(pool, process.env.DATA_DIR || "/data")` before calling `enqueueRecording()`.
   - When `!admission.allowed`, reject the request with HTTP `409 Conflict` (or `507 Insufficient Storage`) and a clear payload:
     ```json
     {
       "error": "Disk usage is at or above the critical watermark; new transcode and probe jobs are suspended to protect live recording.",
       "code": "DISK_CRITICAL_WATERMARK",
       "usagePct": 96.2,
       "criticalWatermarkPct": 95
     }
     ```
4. **Guard worker execution admission in `createTranscodeWorker` / `processRecordingTranscode` ([apps/api-server/src/transcode/worker.ts](apps/api-server/src/transcode/worker.ts#L44))**:
   - Before `processRecordingTranscode` creates `jobTmpDir` or spawns `ffmpeg`, check `checkDiskAdmission(pool, dataDir)`.
   - If `!admission.allowed`, revert the recording status from `QUEUED` back to `RAW` without incrementing `attempts`, remove or delay the job cleanly, and publish a `system:alert` (`disk_watermark`) so the recording will be re-enqueued automatically once disk usage recovers below `criticalWatermarkPct`.

**Acceptance criteria**
- [ ] When `usagePct >= criticalWatermarkPct` (or `usagePct` is `NaN`), `runSchedulerTick` enqueues `0` recordings, does not invoke `consolidateHourlyRecordings`, and still executes deferred raw deletion for eligible verified recordings.
- [ ] `POST /api/stats/trigger-probe` and `POST /api/recordings/:id/requeue` return `409` with `code: "DISK_CRITICAL_WATERMARK"` and do not transition the recording to `QUEUED` when disk usage is critical.
- [ ] When disk usage drops below `criticalWatermarkPct` on a subsequent tick, the queue resumes and normal scheduling proceeds.
- [ ] No unverified raw recording (`status !== 'COMPLETED'` or `quality_gate_met !== 1`) is ever deleted at any watermark level.

**Verification steps**
1. **Unit and integration tests ([apps/api-server/src/transcode/watermark.test.ts](apps/api-server/src/transcode/watermark.test.ts))**:
   - Add a test for `runSchedulerTick` with mocked `getDiskUsage` returning `usagePct: 96.5`: seed an eligible ended `RAW` recording (older than 24h), seed two past-hour `RAW` fragments, and seed one `COMPLETED` recording with `quality_gate_met = 1` and `verified_at` past the grace window. Assert:
     - `enqueued === 0` and the `RAW` recording remains `RAW` in MySQL.
     - `consolidateHourlyRecordings` is not called (the two fragments remain unmerged).
     - The eligible `COMPLETED` recording has its raw file unlinked and `raw_deleted_at` populated.
   - Add route tests for `POST /api/stats/trigger-probe` and `POST /api/recordings/:id/requeue` when disk usage is >= `criticalWatermarkPct`, asserting HTTP `409` and `status === 'RAW'` in MySQL.
   - Run:
     ```powershell
     pnpm --filter @vms/api-server test src/transcode/watermark.test.ts
     pnpm --filter @vms/api-server test src/routes/recordings.test.ts
     pnpm --filter @vms/api-server verify
     ```

**Dependencies:** None  
**Estimated scope:** Medium (5 files: `transcode/watermark.ts`, `transcode/worker.ts`, `routes/stats.ts`, `routes/recordings.ts`, `transcode/watermark.test.ts`)

---

### Task 1.3 (`Q-03`): Camera provisioning and lifecycle projection consistency

**Problem analysis and source evidence**
- Camera state is distributed across three stores:
  1. **MySQL (`cameras` table)**: authoritative persistence for root cameras and logical child slices ([apps/api-server/src/cameras/provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L506)).
  2. **Redis**: `cam:{id}:rtsp_url` (read by `rtsp-proxy`), `cam:{id}:classes`, `cam:{id}:conf`, `cam:{id}:rev` (read by `ai-vision-worker`), plus transient pub/sub notifications on `camera:changed` and `ai:toggle`.
  3. **MediaMTX Control API (`:9997`)**: active relay paths `cam{rootId}` configured via `syncCameraToMediaMTX` and `removeCameraFromMediaMTX` ([apps/api-server/src/mediamtx/client.ts](apps/api-server/src/mediamtx/client.ts#L41)).
- Across six mutation paths, MySQL commits first, and Redis/MediaMTX projections run afterward without durable projection state, rollback compensation, or full reconciliation:
  1. `createCamera` ([provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L506)): commits SQL at line 538, then writes Redis keys at lines 546 to 569 and syncs MediaMTX at line 572. If Redis fails after commit, the client receives HTTP `500` while the camera row persists in MySQL without Redis keys or MediaMTX routing.
  2. `updateCamera` ([provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L577)): commits SQL at line 728, then updates Redis and MediaMTX. In addition, line 785 computes `const streamChanged = data.rtsp_url !== undefined || enabling;`, so if a camera previously failed MediaMTX sync, a subsequent update never retries `relay.syncCamera`.
  3. `splitCamera` ([provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L824)): commits SQL at line 850, then mutates Redis and MediaMTX.
  4. `archiveCamera` ([provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L892)): commits `archived_at = UTC_TIMESTAMP(3), enabled = 0` at line 921, then deletes `cam:{cid}:rtsp_url`, removes the MediaMTX path, and publishes `camera:changed`. A Redis or MediaMTX error leaves live capture and streaming active for an archived camera.
  5. `restoreCamera` ([provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L942)): commits `archived_at = NULL, enabled = 1` at line 974, then sets `cam:{id}:rtsp_url` and syncs MediaMTX, but does not re-project `cam:{cid}:classes`, `cam:{cid}:conf`, or `cam:{cid}:rev` for the root camera or its restored child slices.
  6. `PUT /api/cameras/:id/classes` ([apps/api-server/src/routes/cameras.ts](apps/api-server/src/routes/cameras.ts#L361)): updates MySQL directly in the route handler (line 402) before updating Redis keys (lines 408 to 419), bypassing `CameraProvisioningService`.

**Remediation steps**
1. **Centralize idempotent camera family projection in `CameraProvisioningService` ([apps/api-server/src/cameras/provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts))**:
   - Add a single idempotent method `projectCameraFamilyState(rootCameraId: number, options?: { action?: "added" | "updated" | "removed"; rtspChanged?: boolean; slicesChanged?: boolean; removedChildIds?: number[] }): Promise<{ redisSynced: boolean; relaySynced: boolean; warnings: string[] }>`.
   - Given `rootCameraId`, read the current committed family state from MySQL (`WHERE id = ? OR parent_camera_id = ?`).
   - For an active root camera (`enabled = 1 AND archived_at IS NULL`):
     - Project `cam:{rootId}:rtsp_url`, `cam:{rootId}:classes`, `cam:{rootId}:conf`, and initialize or increment `cam:{rootId}:rev` via a Redis pipeline/multi.
     - For every active child slice, project `cam:{childId}:classes`, `cam:{childId}:conf`, and `cam:{childId}:rev`, and ensure `cam:{childId}:rtsp_url` is absent.
     - Call `this.relay.syncCamera(rootId, { rtspTransport })`.
   - For a disabled or archived root camera (`enabled = 0 OR archived_at IS NOT NULL`):
     - Delete `cam:{cid}:rtsp_url` for the root and all child slices, call `this.relay.removeCamera(rootId)` (and any removed child IDs), and publish `camera:changed`.
   - For any `removedChildIds`, delete `cam:{removedId}:rtsp_url`, `classes`, `conf`, `rev`, call `this.relay.removeCamera(removedId)`, and publish `camera:changed` with `action: "removed"`.
2. **Prevent false HTTP 500 responses after MySQL commit and surface explicit projection status**:
   - Once `conn.commit()` succeeds in `createCamera`, `updateCamera`, `splitCamera`, `archiveCamera`, `restoreCamera`, or `updateCameraClasses`, wrap post-commit Redis and MediaMTX projection in a structured try/catch inside `projectCameraFamilyState`.
   - Never throw an unhandled exception after `conn.commit()` that disguises a committed SQL mutation as a failed DB write. Instead:
     - Record projection health in Redis (`cameras:projection_pending` set containing `rootCameraId`) or in memory when Redis itself is unreachable.
     - Return `{ camera, synced: redisSynced && relaySynced, warnings }` from the service methods.
     - In [apps/api-server/src/routes/cameras.ts](apps/api-server/src/routes/cameras.ts) and [apps/api-server/src/routes/onvif.ts](apps/api-server/src/routes/onvif.ts#L217), include `warning` (and `projection_synced: false`) in the JSON response whenever `warnings.length > 0` so the operator UI (`CameraFormModal.vue`, `CamerasOnvifSection.vue`) displays the exact degradation notice instead of assuming either total failure or silent success.
3. **Move `PUT /api/cameras/:id/classes` into `CameraProvisioningService.updateCameraClasses` ([apps/api-server/src/routes/cameras.ts](apps/api-server/src/routes/cameras.ts#L361))**:
   - Execute the MySQL `UPDATE cameras SET active_yolo_classes = ?, confidence_threshold = ? WHERE id = ?` inside `CameraProvisioningService`, followed by the guarded Redis projection (`cam:{id}:rev`, `cam:{id}:classes`, `cam:{id}:conf`, and `ai:toggle` publish) and Socket.IO room broadcast.
4. **Upgrade `syncActiveRootCamerasOnBoot` into a full reconciliation pass and run it periodically ([apps/api-server/src/cameras/provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L372), [apps/api-server/src/index.ts](apps/api-server/src/index.ts#L95))**:
   - Extend `syncActiveRootCamerasOnBoot` (and an interval/on-demand `reconcileCameraProjections()` helper) to:
     - Project `cam:{id}:rtsp_url`, `cam:{id}:classes`, `cam:{id}:conf`, and `cam:{id}:rev` for all active roots and active child slices (not only `rtsp_url` on roots).
     - Purge stale `cam:{id}:rtsp_url` keys and MediaMTX paths for disabled or archived cameras.
     - Drain any IDs in `cameras:projection_pending`.

**Acceptance criteria**
- [ ] If Redis or MediaMTX throws after `conn.commit()` in `createCamera`, `updateCamera`, `splitCamera`, `archiveCamera`, `restoreCamera`, or `updateCameraClasses`, the API returns the committed camera state with an explicit `warning` field and schedules the camera for projection reconciliation rather than returning an ambiguous HTTP `500`.
- [ ] `restoreCamera` re-projects `cam:{id}:classes`, `cam:{id}:conf`, and `cam:{id}:rev` for both the root camera and all child slices, in addition to `cam:{rootId}:rtsp_url` and MediaMTX path sync.
- [ ] `syncActiveRootCamerasOnBoot` reconciles Redis class/confidence keys for roots and child slices and removes Redis `rtsp_url` keys for archived or disabled cameras.
- [ ] Updating an enabled camera retries MediaMTX path synchronization if the camera was previously unsynced.

**Verification steps**
1. **Unit and integration tests ([apps/api-server/src/routes/cameras.test.ts](apps/api-server/src/routes/cameras.test.ts))**:
   - Add a test injecting a `MediaRelayPort` stub that returns `false` on `createCamera`, then returns `true` on a subsequent `updateCamera` or `reconcileCameraProjections()`: assert `createCamera` returns HTTP `201` with `warning` and persists the row, and reconciliation converges MediaMTX.
   - Add a test simulating a transient Redis error during `createCamera` and `archiveCamera` after SQL commit: assert the HTTP response reflects the committed DB state with a projection warning, and a subsequent reconciliation pass populates (or removes) the Redis keys (`cam:{id}:rtsp_url`, `cam:{id}:classes`, `cam:{id}:conf`, `cam:{id}:rev`).
   - Add a test for `restoreCamera` on a split camera (`split_count = 2`) after flushing Redis keys: assert restoring the parent camera restores `cam:{parentId}:rtsp_url`, `cam:{parentId}:classes`, `cam:{childId}:classes`, `cam:{childId}:conf`, and `cam:{childId}:rev`.
   - Run:
     ```powershell
     pnpm --filter @vms/api-server test src/routes/cameras.test.ts
     pnpm --filter @vms/api-server verify
     ```

**Dependencies:** None  
**Estimated scope:** Medium (4 files: `cameras/provisioning.service.ts`, `routes/cameras.ts`, `index.ts`, `routes/cameras.test.ts`)

---

### Checkpoint 1: P0 verification gate

Before starting Phase 2, verify all Phase 1 tasks together:
- [ ] `pnpm --filter @vms/web-dashboard verify` passes (typecheck, ESLint, Vitest unit tests, and Playwright E2E cold-reload session test).
- [ ] `pnpm --filter @vms/api-server verify` passes (typecheck, ESLint, Vitest unit and integration suites for watermark admission and camera projection consistency).
- [ ] `git status --short` shows only intended changes (during implementation; zero source files modified during this planning phase).

---

## 04 Phase 2: Crash consistency and network security boundaries (P1)

### Task 2.1 (`Q-04`): Transcode publish and camera purge crash consistency

**Problem analysis and source evidence**
- **Transcode artifact publication ([apps/api-server/src/transcode/pipeline.ts](apps/api-server/src/transcode/pipeline.ts#L1124))**:
  - Line 1124 renames `finalArtifactPath` (in `/data/tmp`) to `finalFinalPath` (in `/data/compressed/camN/rec_...mp4`).
  - Line 1131 then calls `transitionRecordingStatus(pool, recordingId, "COMPLETED", { compressed_path: finalFinalPath, ... })`.
  - If the worker process crashes or MySQL loses connectivity between lines 1124 and 1131, the compressed file sits at `finalFinalPath` while the MySQL row stays in `VERIFYING`. When `reconcileOrphanedQueued` resets the row or BullMQ retries the job, either the orphan file remains unreferenced or a retry collides with it.
- **Camera purge ordering ([apps/api-server/src/cameras/provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L1005))**:
  - Lines 1011 to 1055 collect file paths from `recordings` and `ai_detection_events` and commit `DELETE FROM cameras WHERE id = ?` (which cascades and deletes all `recordings` rows).
  - Only after `conn.commit()` does `purgeCamera` delete Redis keys, publish `camera:changed` (`purged: true`), remove the MediaMTX path (lines 1063 to 1076), and unlink files on disk (lines 1078 to 1125).
  - Because `recorder` and `mediamtx` are still running during the SQL transaction, `recorder` can finalize or write a segment while the camera row is disappearing, and a process crash after line 1055 permanently loses the list of `candidateFiles` that were stored in the cascaded `recordings` rows.

**Remediation steps**
1. **Quiesce active streams and capture before SQL deletion in `purgeCamera` ([apps/api-server/src/cameras/provisioning.service.ts](apps/api-server/src/cameras/provisioning.service.ts#L1005))**:
   - Step 1: In a short pre-purge transaction, verify the target is a root camera (`parent_camera_id IS NULL`), lock the root and child rows, and set `enabled = 0, archived_at = COALESCE(archived_at, UTC_TIMESTAMP(3))` so no new stream tickets or capture sessions can start.
   - Step 2: Immediately delete `cam:{cid}:rtsp_url` in Redis, publish `camera:changed` (`action: "removed", purged: true`), and call `this.relay.removeCamera(cid)` so `recorder`, `ai-vision-worker`, and `rtsp-proxy` tear down active streams before file cleanup begins.
   - Step 3: Collect all referenced media paths (`raw_path`, `compressed_path`, `snapshot_path`) and unlink the contained files and `cam{cid}` subdirectories under `raw` and `compressed` storage roots first, tracking any files that fail to unlink (other than `ENOENT`).
   - Step 4: Execute the final SQL transaction `DELETE FROM cameras WHERE parent_camera_id = ?` and `DELETE FROM cameras WHERE id = ?`, then delete the remaining Redis metadata keys (`classes`, `conf`, `rev`). If any file unlink failed due to permissions or I/O errors, log the exact residual paths and return `files_failed: string[]` in the purge response.
2. **Make transcode publication crash-recoverable ([apps/api-server/src/transcode/pipeline.ts](apps/api-server/src/transcode/pipeline.ts#L1117), [apps/api-server/src/transcode/enqueue.ts](apps/api-server/src/transcode/enqueue.ts))**:
   - Record the deterministic target `compressed_path` and `compressed_size_bytes` on the recording row while in `VERIFYING` just before `fsp.rename(finalArtifactPath, finalFinalPath)`, or make `reconcileOrphanedQueued` check whether a recording stuck in `VERIFYING` with all `recording_chunks.status = 'VERIFIED'` already has a valid, size-checked, tail-decodable file at `finalFinalPath`.
   - If the verified file already exists at `finalFinalPath` and `vmaf_probe_logs` has the iteration-0 summary row (`pipeline.ts:1096`), `reconcileOrphanedQueued` completes the `VERIFYING -> COMPLETED` transition instead of resetting the recording back to `RAW` and re-encoding it from scratch. If the file is incomplete or unverified, `reconcileOrphanedQueued` unlinks the partial destination artifact before resetting to `RAW`.

**Acceptance criteria**
- [ ] `purgeCamera` stops MediaMTX routing and notifies `recorder` via Redis before deleting camera and recording metadata or unlinking media files.
- [ ] A crash between `fsp.rename(finalArtifactPath, finalFinalPath)` and `transitionRecordingStatus(..., "COMPLETED")` is deterministically recovered on the next scheduler reconciliation tick without leaving orphan files or re-encoding an already-verified file.

**Verification steps**
1. **Unit and integration tests**:
   - In [apps/api-server/src/routes/cameras.test.ts](apps/api-server/src/routes/cameras.test.ts), spy on `relay.removeCamera` and `redis.publish` during `purgeCamera` and assert both are invoked before the final `DELETE FROM cameras` commit.
   - In `apps/api-server/src/transcode/`, add a test where a recording is in `VERIFYING` with `recording_chunks.status = 'VERIFIED'`, an iteration-0 `vmaf_probe_logs` entry, and the renamed output file on disk; run `reconcileOrphanedQueued` and assert the recording transitions to `COMPLETED` with `compressed_path` intact.
   - Run:
     ```powershell
     pnpm --filter @vms/api-server test
     ```

**Dependencies:** Task 1.2, Task 1.3  
**Estimated scope:** Medium (3 files: `cameras/provisioning.service.ts`, `transcode/pipeline.ts`, `transcode/enqueue.ts`)

---

### Task 2.2 (`Q-12`): Dial-time outbound network guard in the RTSP proxy

**Problem analysis and source evidence**
- When an admin creates or updates a camera, the Node API calls `assertSafeOutboundUrl(data.rtsp_url, { allowedProtocols: ["rtsp:", "rtsps:"] })` ([apps/api-server/src/security/outbound-guard.ts](apps/api-server/src/security/outbound-guard.ts#L100)). That check resolves DNS at provisioning time and blocks loopback (`127.0.0.0/8`, `::1`), link-local/cloud metadata (`169.254.0.0/16`, `fe80::/10`, `100.100.100.200`, `fd00:ec2::254`), unspecified (`0.0.0.0/8`, `::`), and internal service names (`mysql`, `redis`, `mediamtx`, `api-server`, `rtsp-proxy`, `recorder`, `transcode-worker`, `ai-vision-worker`, `web-dashboard`, `host.docker.internal`).
- Later, when MediaMTX pulls `rtsp://rtsp-proxy:8555/camN`, the Python proxy decrypts the RTSP URL from Redis and calls `connect_upstream_socket(scheme, host, port)` ([services/media-engine/rtsp-proxy/proxy.py](services/media-engine/rtsp-proxy/proxy.py#L618)), which executes `socket.create_connection((host, port), timeout=timeout)` directly.
- If a camera hostname uses DNS and its record changes after provisioning (DNS rebinding), or if a hostile Redis payload or redirect (`Content-Base`) points to an internal host, `proxy.py` will dial the target without verifying the resolved IP against the blocked subnets.

**Remediation steps**
1. **Add a dial-time destination validator in `proxy.py` ([services/media-engine/rtsp-proxy/proxy.py](services/media-engine/rtsp-proxy/proxy.py#L618))**:
   - Mirror the exact policy from [apps/api-server/src/security/outbound-guard.ts](apps/api-server/src/security/outbound-guard.ts#L12):
     - Block internal hostnames (`localhost`, `mysql`, `vms-mysql`, `redis`, `vms-redis`, `mediamtx`, `vms-mediamtx`, `api-server`, `vms-api-server`, `rtsp-proxy`, `vms-rtsp-proxy`, `recorder`, `vms-recorder`, `transcode-worker`, `vms-transcode-worker`, `ai-vision-worker`, `vms-ai-vision-worker`, `web-dashboard`, `vms-web-dashboard`, `metadata`, `metadata.google.internal`, `host.docker.internal`, plus `*.internal` and `*.localhost`).
     - Resolve `host` with `socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)` and validate every returned IP address with Python's `ipaddress.ip_address`: reject loopback (`is_loopback`), link-local (`is_link_local`), unspecified (`is_unspecified`), multicast (`is_multicast`), `100.100.100.200`, and `fd00:ec2::254` (including IPv4-mapped IPv6 addresses `::ffff:...`).
   - Connect the TCP socket directly to the validated resolved IP address while passing the original `host` as `server_hostname` during `ctx.wrap_socket(...)` for `rtsps://` TLS SNI and certificate verification.
   - Apply the same host/IP validation to any `Content-Base` header returned by the upstream camera before rewriting subsequent RTSP request URIs.

**Acceptance criteria**
- [ ] `connect_upstream_socket` refuses connections to loopback, link-local, metadata IPs, multicast, and internal Docker service hostnames even if the URL was already stored in Redis or returned via `Content-Base`.
- [ ] `rtsps://` connections dial the validated IP address while preserving `server_hostname=host` for TLS certificate hostname verification.

**Verification steps**
1. **Python unit tests ([services/media-engine/rtsp-proxy/test_digest_auth.py](services/media-engine/rtsp-proxy/test_digest_auth.py))**:
   - Add unit tests for the new dial-time guard covering:
     - `127.0.0.1`, `::1`, `::ffff:127.0.0.1`, `169.254.169.254`, `100.100.100.200`, `fd00:ec2::254`, `0.0.0.0` (all rejected).
     - Internal Docker hostnames `redis`, `mysql`, `api-server`, `host.docker.internal`, `foo.internal` (all rejected).
     - DNS rebinding simulation where `socket.getaddrinfo` returns `127.0.0.1` for `cam.example.lan` (rejected before socket connect).
     - Valid LAN camera address `192.168.1.100` (allowed).
   - Run:
     ```powershell
     uv run --python 3.12 --directory services/media-engine/rtsp-proxy --with pytest,ruff,cryptography,redis pytest
     uv run --python 3.12 --directory services/media-engine/rtsp-proxy --with ruff ruff check .
     ```

**Dependencies:** None  
**Estimated scope:** Small (2 files: `services/media-engine/rtsp-proxy/proxy.py`, `services/media-engine/rtsp-proxy/test_digest_auth.py`)

---

### Task 2.3 (`Q-05`): TLS termination boundary, media port exposure, and ticket redaction

**Problem analysis and source evidence**
- [apps/web-dashboard/nginx.conf](apps/web-dashboard/nginx.conf#L7) listens only on plain HTTP `:8080` while emitting `Strict-Transport-Security` headers.
- [docker-compose.yml](docker-compose.yml#L84) publishes MediaMTX HTTP signaling/media ports `8888:8888` (HLS) and `8889:8889` (WHEP) directly on all host interfaces (`0.0.0.0`), even though the browser dashboard accesses both through the single-origin Nginx proxy (`/stream/hls/` and `/stream/webrtc/`). Only the WebRTC ICE UDP/TCP port (`8189`) needs direct host reachability for media transport.
- Live stream and recording playback requests pass short-lived bearer tickets in query parameters (`?ticket=...`). Standard Nginx access logging logs `$request_uri` including query strings unless redacted.

**Remediation steps**
1. **Restrict direct MediaMTX HTTP port publishing in `docker-compose.yml` ([docker-compose.yml](docker-compose.yml#L84))**:
   - Remove host port bindings for `8888` (HLS) and `8889` (WHEP) from the base production [docker-compose.yml](docker-compose.yml#L85) (or bind them strictly to `127.0.0.1:${MEDIAMTX_HLS_PORT:-8888}:8888` and `127.0.0.1:${MEDIAMTX_WEBRTC_PORT:-8889}:8889`), keeping all browser WHEP and LL-HLS traffic routed through Nginx (`/stream/webrtc/` and `/stream/hls/`) while leaving `8189/udp` and `8189/tcp` published for WebRTC ICE media.
2. **Redact `ticket` query parameters in Nginx access logs ([apps/web-dashboard/nginx.conf](apps/web-dashboard/nginx.conf#L1))**:
   - Define a `map $request_uri $redacted_request_uri` block in `nginx.conf` that replaces `ticket=[^&]+` with `ticket=[REDACTED]` and use a custom `log_format quantis_redacted` so bearer media tickets are never written to container stdout or log files.
3. **Document and enforce TLS proxy / `COOKIE_SECURE` deployment contract ([docs/RUNBOOK.md](docs/RUNBOOK.md), [.env.example](.env.example), [apps/web-dashboard/nginx.conf](apps/web-dashboard/nginx.conf))**:
   - Configure `proxy_set_header X-Forwarded-Proto $scheme;` (or forward existing `$http_x_forwarded_proto` when behind an upstream TLS reverse proxy) in `nginx.conf`.
   - Document the production TLS termination topology in `docs/RUNBOOK.md` and `.env.example`, clarifying when `COOKIE_SECURE=true` must be enabled and how `WEB_PORT` should bind to `127.0.0.1:8080:8080` when placed behind a host TLS terminator (Caddy, Nginx, or Traefik).

**Acceptance criteria**
- [ ] Nginx access logs redact `ticket=...` query values on `/stream/hls/`, `/stream/webrtc/`, and `/api/recordings/:id/(stream|download)`.
- [ ] MediaMTX HLS (`:8888`) and WHEP (`:8889`) HTTP endpoints are not exposed on public host interfaces (`0.0.0.0`) in the base production Compose file; browser WHEP and HLS continue to function through the Nginx gateway on `:8080`.

**Verification steps**
1. **Static and container configuration checks**:
   - Validate Compose syntax and Nginx configuration:
     ```powershell
     docker compose -f docker-compose.yml config --quiet
     docker compose -f docker-compose.yml -f docker-compose.dev.yml config --quiet
     ```
   - Inspect `docker-compose.yml` port mappings to confirm `:8888` and `:8889` are either internal-only or loopback-bound (`127.0.0.1`), and inspect `nginx.conf` to verify `$redacted_request_uri` is used by `access_log`.

**Dependencies:** None  
**Estimated scope:** Small (3 files: `apps/web-dashboard/nginx.conf`, `docker-compose.yml`, `docs/RUNBOOK.md`)

---

### Task 2.4 (`Q-06`): RTSP transport mode constraint and hop validation

**Problem analysis and source evidence**
- `FullCameraStreamingConfigSchema` ([apps/api-server/src/config/schemas.ts](apps/api-server/src/config/schemas.ts#L311)) and `RecordingStreamSection.vue` allow the admin to set `defaultTransport` to `"tcp"` or `"udp"`.
- When set to `"udp"`, `syncCameraToMediaMTX` ([apps/api-server/src/mediamtx/client.ts](apps/api-server/src/mediamtx/client.ts#L63)) configures MediaMTX with:
  ```json
  {
    "source": "rtsp://rtsp-proxy:8555/cam1",
    "sourceOnDemand": false,
    "rtspTransport": "udp"
  }
  ```
- However, `rtsp-proxy` ([services/media-engine/rtsp-proxy/proxy.py](services/media-engine/rtsp-proxy/proxy.py#L642)) is a TCP-only RTSP proxy that forwards interleaved RTP frames (`$` framing) over a single TCP/TLS connection and does not allocate ephemeral UDP RTP/RTCP port pairs between MediaMTX and the upstream camera. Setting `rtspTransport: "udp"` on the MediaMTX-to-proxy hop causes MediaMTX to request non-interleaved `RTP/AVP;unicast;client_port=...` during RTSP `SETUP`, which fails or stalls stream acquisition through `rtsp-proxy`.
- Downstream internal hops (`recorder` in [services/media-engine/recorder/src/supervisor.ts](services/media-engine/recorder/src/supervisor.ts#L308) and `ai-vision-worker` in [services/ai-vision-worker/src/stream_reader.py](services/ai-vision-worker/src/stream_reader.py)) also connect to `mediamtx:8554` over the local Docker bridge.

**Remediation steps**
1. **Pin the MediaMTX-to-`rtsp-proxy` hop to TCP ([apps/api-server/src/mediamtx/client.ts](apps/api-server/src/mediamtx/client.ts#L53))**:
   - Whenever `source` points to `rtsp://rtsp-proxy:8555/...` (the default encrypted-credential proxy hop), always send `rtspTransport: "tcp"` to MediaMTX because `rtsp-proxy` frames RTP exclusively over TCP interleaved channels.
   - Only permit `rtspTransport: "udp"` when a `customSource` bypasses `rtsp-proxy` in a test or direct-ingest fixture, or constrain `camera_streaming.defaultTransport` in the UI (`RecordingStreamSection.vue`) to `"tcp"` with an explanation that encrypted camera relay uses TCP/TLS interleaved transport.
2. **Prevent proxy `Transport` header mismatch ([services/media-engine/rtsp-proxy/proxy.py](services/media-engine/rtsp-proxy/proxy.py))**:
   - In `proxy.py`, if a downstream client sends a `SETUP` request with a non-interleaved UDP `Transport:` header (`RTP/AVP` without `interleaved=`), return a deterministic `461 Unsupported Transport` RTSP response immediately instead of forwarding a UDP port negotiation that the TCP proxy cannot relay.

**Acceptance criteria**
- [ ] MediaMTX path configurations targeting `rtsp://rtsp-proxy:8555/camN` always use `rtspTransport: "tcp"`.
- [ ] `rtsp-proxy` rejects non-interleaved UDP `SETUP` requests with `461 Unsupported Transport` rather than hanging the session.
- [ ] The configuration UI (`RecordingStreamSection.vue`) does not allow an operator to strand camera ingestion by selecting an unsupported proxy transport mode.

**Verification steps**
1. **Unit tests**:
   - In `apps/api-server`, test `syncCameraToMediaMTX(1, { rtspTransport: "udp" })` with default proxy source and assert the JSON body sent to MediaMTX `/v3/config/paths/...` forces `rtspTransport: "tcp"`.
   - In `services/media-engine/rtsp-proxy/test_digest_auth.py`, test an RTSP `SETUP` message carrying `Transport: RTP/AVP;unicast;client_port=8000-8001` and assert `proxy.py` responds with `RTSP/1.0 461 Unsupported Transport`.
   - Run:
     ```powershell
     pnpm --filter @vms/api-server test
     uv run --python 3.12 --directory services/media-engine/rtsp-proxy --with pytest,ruff,cryptography,redis pytest
     ```

**Dependencies:** Task 1.3, Task 2.2  
**Estimated scope:** Small (3 files: `apps/api-server/src/mediamtx/client.ts`, `services/media-engine/rtsp-proxy/proxy.py`, `apps/web-dashboard/src/views/configuration/sections/RecordingStreamSection.vue`)

---

### Checkpoint 2: P1 verification gate

Before starting Phase 3, verify all Phase 2 tasks together:
- [ ] `pnpm --filter @vms/api-server verify` passes with new crash-recovery, purge ordering, and MediaMTX transport tests.
- [ ] `uv run --python 3.12 --directory services/media-engine/rtsp-proxy --with pytest,ruff,cryptography,redis pytest` and `ruff check .` pass with zero warnings.
- [ ] `docker compose -f docker-compose.yml config --quiet` succeeds.

---

## 05 Phase 3: Operator accuracy, UI guidelines, and resource lifecycle (P2)

### Task 3.1 (`Q-07`): VMAF curve gate accuracy and effective policy alignment

**Problem analysis and source evidence**
- `GET /api/stats/vmaf-probes` in [apps/api-server/src/routes/stats.ts](apps/api-server/src/routes/stats.ts#L545) computes the CQ-to-VMAF curve over the last 30 days and returns:
  ```ts
  curve: curveRows.map((c: any) => ({
    cq: Number(c.cq),
    vmaf: Number(c.avg_vmaf_mean),
    vmaf_p25: Number(c.avg_vmaf_p25),
    sample_count: Number(c.sample_count),
    gateMet: Number(c.avg_vmaf_mean) >= 80.0,
  }))
  ```
- Meanwhile, the actual compression gate in [apps/api-server/src/transcode/pipeline.ts](apps/api-server/src/transcode/pipeline.ts#L984) requires `vmaf.mean >= targetVmafMean && vmaf.p25 >= targetVmafP25`, where `targetVmafMean` and `targetVmafP25` resolve from the camera's `target_vmaf` / `target_vmaf_p25` overrides or the global `system_config.compression` defaults (`85.0` mean and `81.0` P25).
- In [apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue](apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue#L197), `targetMean` and `targetP25` read only `configStore.config?.compression?.targetVmafMean ?? 85` and `targetVmafP25 ?? 81`, ignoring the currently selected camera's overrides when `selectedCameraId > 0`.

**Remediation steps**
1. **Resolve effective VMAF thresholds in `GET /api/stats/vmaf-probes` ([apps/api-server/src/routes/stats.ts](apps/api-server/src/routes/stats.ts#L486))**:
   - Read global `targetVmafMean` and `targetVmafP25` from `systemConfigStore.getSection("compression")`.
   - When `cameraId` is provided, query `SELECT target_vmaf, target_vmaf_p25 FROM cameras WHERE id = ?` and resolve `effectiveTargetMean = cam.target_vmaf ?? globalMean` and `effectiveTargetP25 = cam.target_vmaf_p25 ?? globalP25`.
   - Compute `gateMet: Number(c.avg_vmaf_mean) >= effectiveTargetMean && Number(c.avg_vmaf_p25) >= effectiveTargetP25` on each curve point, and include `effectiveThresholds: { targetVmafMean: effectiveTargetMean, targetVmafP25: effectiveTargetP25, isCameraOverride: Boolean(cam?.target_vmaf != null || cam?.target_vmaf_p25 != null) }` in the response payload.
2. **Update `VmafTelemetryView.vue` to display effective thresholds and accessible chart summary ([apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue](apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue#L68))**:
   - Bind `targetMean` and `targetP25` to the selected camera's effective thresholds (from `camerasStore.cameras` / `effectiveThresholds` response), falling back to global `configStore` thresholds when viewing "All Cameras".
   - Follow Web Interface Guidelines and `antislop` R-17 / R-25 / R-27:
     - Distinguish loading, fetch error (with retry button), and empty-probe states (`noProbesYet`).
     - Bind the manual probe status message to the camera that initiated it, and add `scope="col"` on all `<th>` elements in the historical probes table.

**Acceptance criteria**
- [ ] `GET /api/stats/vmaf-probes` evaluates `gateMet` against both `effectiveTargetMean` and `effectiveTargetP25` (including per-camera overrides when `cameraId` is specified) instead of a fixed `80.0` mean check.
- [ ] Selecting a camera with custom VMAF overrides in `VmafTelemetryView.vue` updates the chart subtitle, dashed threshold lines, and axis labels to that camera's effective targets.

**Verification steps**
1. **Unit tests**:
   - Add an API test for `GET /api/stats/vmaf-probes?cameraId=...` with a camera having `target_vmaf = 90, target_vmaf_p25 = 86` and a probe log at `sample_vmaf_mean = 84.0, sample_vmaf_p25 = 82.0`: assert `curve[0].gateMet === false` and `effectiveThresholds.targetVmafMean === 90`.
   - Run:
     ```powershell
     pnpm --filter @vms/api-server test
     pnpm --filter @vms/web-dashboard test
     node scripts/check-i18n.mjs
     ```

**Dependencies:** Task 1.2  
**Estimated scope:** Small (3 files: `apps/api-server/src/routes/stats.ts`, `apps/web-dashboard/src/stores/telemetry.ts`, `apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue`)

---

### Task 3.2 (`Q-08`): Forensic timeline pagination, truncation disclosure, and query tie-breaking

**Problem analysis and source evidence**
- `TimelineView.vue` fetches `/api/recordings?camera_id=${camId}&limit=100` ([apps/web-dashboard/src/views/TimelineView.vue](apps/web-dashboard/src/views/TimelineView.vue#L1145)) and `/api/events?camera_id=${rec.camera_id}&from=${fromTime}&to=${toTime}&limit=100` (line 1259).
- Both API endpoints return `{ total, page, limit, recordings | events }`, but `TimelineView.vue` discards `data.total` and `data.page`, never passes `page` or `from`/`to` date filters on `/api/recordings`, and gives the operator no indication when older segments or detection events are omitted past item 100.
- On the backend, [apps/api-server/src/routes/recordings.ts](apps/api-server/src/routes/recordings.ts#L197) orders by `ORDER BY started_at DESC LIMIT ? OFFSET ?` without a deterministic secondary key (`id DESC`), and [apps/api-server/src/routes/events.ts](apps/api-server/src/routes/events.ts#L68) orders by `ORDER BY occurred_at DESC LIMIT ? OFFSET ?` without `id DESC`. When two rows share a timestamp, page boundaries can duplicate or skip rows.

**Remediation steps**
1. **Add deterministic tie-breaker ordering in `recordings.ts` and `events.ts` ([apps/api-server/src/routes/recordings.ts](apps/api-server/src/routes/recordings.ts#L197), [apps/api-server/src/routes/events.ts](apps/api-server/src/routes/events.ts#L68))**:
   - Change `ORDER BY started_at DESC` to `ORDER BY started_at DESC, id DESC` in `GET /api/recordings`.
   - Change `ORDER BY occurred_at DESC` to `ORDER BY occurred_at DESC, id DESC` in `GET /api/events`.
2. **Surface total counts, truncation banners, date range filtering, and pagination controls in `TimelineView.vue` ([apps/web-dashboard/src/views/TimelineView.vue](apps/web-dashboard/src/views/TimelineView.vue#L1116))**:
   - Store `recordingsTotal`, `recordingsPage`, `eventsTotal`, and `eventsPage` in `TimelineView.vue`.
   - Add pagination controls ("Previous page" / "Next page" or "Load older segments" with keyboard-accessible `<button type="button">` elements and `tabular-nums` counters showing e.g. `Showing 1-100 of 342 segments`) and an optional date filter (`from` / `to`) for recordings.
   - When `eventsTotal > detectionEvents.length`, display an explicit notice (`Showing 100 of {total} detections in this segment`) with a "Load more detections" action so operators never mistake a 100-item page cap for the complete forensic record (`antislop` R-17 / R-38).
   - Add symmetric English and Indonesian keys in [apps/web-dashboard/src/locales/en.json](apps/web-dashboard/src/locales/en.json) and [apps/web-dashboard/src/locales/id.json](apps/web-dashboard/src/locales/id.json).

**Acceptance criteria**
- [ ] `GET /api/recordings` and `GET /api/events` order results deterministically with `id DESC` as a secondary sort key.
- [ ] `TimelineView.vue` displays total segment and event counts and allows navigating beyond the first 100 items via keyboard-operable pagination controls.
- [ ] Rapidly switching cameras or pages cancels in-flight requests via `AbortController` and never overwrites newer state with a delayed response.

**Verification steps**
1. **Automated checks**:
   - In [apps/api-server/src/routes/recordings.test.ts](apps/api-server/src/routes/recordings.test.ts), seed >2 recordings with identical `started_at` and paginate with `limit=1&page=1` and `limit=1&page=2`, asserting deterministic non-overlapping IDs.
   - Run i18n and dashboard tests:
     ```powershell
     node scripts/check-i18n.mjs
     node scripts/check-design-tokens.mjs
     pnpm --filter @vms/api-server test src/routes/recordings.test.ts
     pnpm --filter @vms/web-dashboard verify
     ```

**Dependencies:** Task 1.1  
**Estimated scope:** Medium (5 files: `routes/recordings.ts`, `routes/events.ts`, `views/TimelineView.vue`, `locales/en.json`, `locales/id.json`)

---

### Task 3.3 (`Q-09`): Server-side WHEP session disposal on player teardown

**Problem analysis and source evidence**
- When `VideoPlayer.vue` initiates WebRTC playback via `startWhep()` ([apps/web-dashboard/src/components/VideoPlayer.vue](apps/web-dashboard/src/components/VideoPlayer.vue#L476)), it sends `POST /stream/webrtc/${path}/whep?ticket=...`.
- Per the IETF WHEP specification implemented by MediaMTX, the `201 Created` SDP answer includes a `Location` header identifying the server-side WHEP session resource (e.g. `/cam1/whep/<session-uuid>`).
- Currently `VideoPlayer.vue` does not read the `Location` header, and `stopAll()` ([apps/web-dashboard/src/components/VideoPlayer.vue](apps/web-dashboard/src/components/VideoPlayer.vue#L178)) only calls `pc.close()` locally. Rapidly switching grid layouts, changing routes, or falling back to HLS leaves server-side WHEP sessions open in MediaMTX until ICE liveness timeouts expire.

**Remediation steps**
1. **Rewrite or preserve the WHEP `Location` header through Nginx ([apps/web-dashboard/nginx.conf](apps/web-dashboard/nginx.conf#L116))**:
   - Ensure `/stream/webrtc/` proxies the `Location` response header cleanly (or prefixes `/stream/webrtc/` when MediaMTX returns a root-relative path `/camN/whep/...`).
2. **Track and `DELETE` the active WHEP session URL in `VideoPlayer.vue` ([apps/web-dashboard/src/components/VideoPlayer.vue](apps/web-dashboard/src/components/VideoPlayer.vue#L178))**:
   - Store `activeWhepSessionUrl: string | null = null` when `startWhep` receives a `201` response with a `Location` header (normalizing relative paths under `/stream/webrtc/`).
   - If `gen !== streamGen` after `fetch(whepUrl)` resolves (meaning `stopAll()` ran while the WHEP `POST` was in flight), or whenever `stopAll()` tears down an established `activeWhepSessionUrl`, fire a best-effort bounded `fetch(sessionUrlWithTicket, { method: "DELETE", keepalive: true }).catch(() => {})` and clear `activeWhepSessionUrl = null`.

**Acceptance criteria**
- [ ] Unmounting `VideoPlayer.vue`, switching cameras, or falling back from WHEP to HLS sends a best-effort HTTP `DELETE` to the active WHEP session resource URL.
- [ ] A late WHEP `POST` response arriving after `stopAll()` immediately disposes its server-side session rather than leaking it.

**Verification steps**
1. **Unit tests**:
   - Add a Vitest component/controller test for `VideoPlayer.vue` mocking `RTCPeerConnection` and `fetch`: return a `201` SDP response with `Location: /cam1/whep/session-123`, unmount the component, and assert `fetch` is called with `method: "DELETE"` targeting `/stream/webrtc/cam1/whep/session-123`.
   - Run:
     ```powershell
     pnpm --filter @vms/web-dashboard test
     ```

**Dependencies:** Task 2.3  
**Estimated scope:** Small (2 files: `apps/web-dashboard/src/components/VideoPlayer.vue`, `apps/web-dashboard/nginx.conf`)

---

### Task 3.4 (`Q-16` and `Q-11`): Archived camera detail authorization and access policy contract

**Problem analysis and source evidence**
- `GET /api/cameras` ([apps/api-server/src/routes/cameras.ts](apps/api-server/src/routes/cameras.ts#L143)) only honors `include_archived=true` when `req.user?.role === "admin"`.
- In contrast, `GET /api/cameras/:id` (line 172) returns the formatted camera row regardless of whether `camera.archived_at` is non-null or whether `req.user?.role` is `"viewer"`.
- Separately (`Q-11`), Quantis implements two global roles (`admin` and `viewer`) where any authenticated `viewer` can read all active cameras, recordings, and detection events across the node.

**Remediation steps**
1. **Align `GET /api/cameras/:id` with viewer archive visibility ([apps/api-server/src/routes/cameras.ts](apps/api-server/src/routes/cameras.ts#L172))**:
   - In `GET /api/cameras/:id`, if `camera.archived_at != null && req.user?.role !== "admin"`, return HTTP `404` (`{ error: "Camera not found" }`) so list and detail endpoints enforce the same visibility boundary for non-admin operators.
2. **Document the role-based access boundary in `docs/DECISIONS.md` and `docs/ARCHITECTURE.md` (`Q-11`)**:
   - Record an explicit ADR entry stating that Quantis v1.0 enforces node-wide two-tier RBAC (`admin` for mutations, ONVIF device control, configuration, and archived-camera management; `viewer` for read-only live monitoring and forensic playback of active cameras).
   - Specify the schema and enforcement points required if multi-tenant per-camera ACLs are introduced in a future version (`user_camera_grants(user_id, camera_id)` enforced uniformly across `GET /api/cameras`, `POST /api/cameras/:id/stream-ticket`, `GET /api/recordings`, `POST /api/recordings/:id/ticket`, `GET /api/events`, and Socket.IO `join:camera` room authorization in [apps/api-server/src/sockets/gateway.ts](apps/api-server/src/sockets/gateway.ts)).

**Acceptance criteria**
- [ ] An authenticated `viewer` requesting `GET /api/cameras/:id` for an archived camera receives HTTP `404`, while an `admin` receives HTTP `200` with the archived camera metadata.
- [ ] `docs/DECISIONS.md` documents the node-wide RBAC boundary and the four enforcement points required for future per-camera ACLs.

**Verification steps**
1. **RBAC test suite ([apps/api-server/src/auth/rbac.test.ts](apps/api-server/src/auth/rbac.test.ts))**:
   - Add a test archiving a camera as `admin`, then requesting `GET /api/cameras/:id` as `viewer` (assert `404`) and as `admin` (assert `200` with `archived_at !== null`).
   - Run:
     ```powershell
     pnpm --filter @vms/api-server test src/auth/rbac.test.ts
     ```

**Dependencies:** Task 1.1, Task 1.3  
**Estimated scope:** Small (3 files: `apps/api-server/src/routes/cameras.ts`, `apps/api-server/src/auth/rbac.test.ts`, `docs/DECISIONS.md`)

---

### Task 3.5 (`Q-13`): Configuration setting ownership badges and SNTP probe labeling

**Problem analysis and source evidence**
- `FullSystemConfig` ([apps/api-server/src/config/schemas.ts](apps/api-server/src/config/schemas.ts#L196)) persists nine sections, mixing settings that take effect immediately via Redis pub/sub (`compression`, `storage`, `recording.segmentSec`, `ai_engine`, `general`, `security`) with fields that reflect static Docker Compose or container startup parameters (`network.httpPort`, `network.apiPort`, `network.rtspPort`, `network.whepPort`, `network.hlsPort`, `performance.gpuVramCapMb`).
- `POST /api/config/sync-ntp` ([apps/api-server/src/routes/config.ts](apps/api-server/src/routes/config.ts#L315)) is an alias for `handleTestNtp` (line 266), which performs a read-only UDP SNTP reachability and clock-offset probe without adjusting the host or container clock.

**Remediation steps**
1. **Clarify SNTP probe behavior in UI copy and API metadata ([apps/api-server/src/routes/config.ts](apps/api-server/src/routes/config.ts#L298), [apps/web-dashboard/src/views/configuration/sections/GeneralTimeSection.vue](apps/web-dashboard/src/views/configuration/sections/GeneralTimeSection.vue), [apps/web-dashboard/src/locales/en.json](apps/web-dashboard/src/locales/en.json), [apps/web-dashboard/src/locales/id.json](apps/web-dashboard/src/locales/id.json))**:
   - Include `mode: "diagnostic_probe"` and `clockAdjusted: false` in the `handleTestNtp` JSON response while keeping `/api/config/test-ntp` and `/api/config/sync-ntp` backwards-compatible.
   - Ensure the button label and result banner in `GeneralTimeSection.vue` explicitly state that the action probes SNTP reachability, round-trip latency, and clock offset relative to the host clock (without claiming that the server OS clock was modified, per `antislop` R-15 / R-36).
   - Invalidate displayed NTP probe feedback whenever the admin edits the `ntpServer` input field so stale probe results from a previous hostname are never shown next to a new unprobed hostname.
2. **Add explicit setting-ownership indicators in configuration sections ([apps/web-dashboard/src/views/configuration/sections/](apps/web-dashboard/src/views/configuration/sections/))**:
   - Label settings in the configuration UI according to their actual runtime effect:
     - **Live runtime**: applied immediately via `system:config_changed` (e.g. watermarks, VMAF targets, segment duration, AI FPS/cooldown, JWT expiry).
     - **Next job / segment**: applied on the next recording boundary or transcode job.
     - **Deployment / Compose managed**: host port bindings and container GPU reservation limits governed by `docker-compose.yml` and `.env`.

**Acceptance criteria**
- [ ] The NTP diagnostic control in `GeneralTimeSection.vue` accurately describes the action as an SNTP offset probe and clears prior probe status when the `ntpServer` draft input changes.
- [ ] Configuration fields that depend on Docker Compose port bindings or container startup are labeled as deployment-managed so operators do not expect saving the form to rebind container ports at runtime.

**Verification steps**
1. **Automated checks**:
   - Run i18n symmetry, design token gates, and config unit tests:
     ```powershell
     node scripts/check-i18n.mjs
     node scripts/check-design-tokens.mjs
     pnpm --filter @vms/web-dashboard test src/modules/config/useSystemConfig.test.ts
     pnpm --filter @vms/api-server test src/config/config.test.ts
     ```

**Dependencies:** None  
**Estimated scope:** Small (4 files: `routes/config.ts`, `GeneralTimeSection.vue`, `locales/en.json`, `locales/id.json`)

---

### Checkpoint 3: P2 verification gate

Before starting Phase 4, verify all Phase 3 tasks together:
- [ ] `node scripts/check-i18n.mjs` passes with 100% key symmetry across `en.json` and `id.json`.
- [ ] `node scripts/check-design-tokens.mjs` passes with 0 violations.
- [ ] `pnpm --filter @vms/api-server verify` and `pnpm --filter @vms/web-dashboard verify` pass.

---

## 06 Phase 4: Throughput scaling, documentation alignment, and shared contracts (P3)

### Task 4.1 (`Q-10`): Split-sensor decode fan-out and YOLO inference scheduling

**Problem analysis and source evidence**
- When a root camera is split into 2 to 4 logical sensor slices (`split_count > 1`), `LiveMatrixView.vue` ([apps/web-dashboard/src/views/LiveMatrixView.vue](apps/web-dashboard/src/views/LiveMatrixView.vue#L128)) mounts a separate `VideoPlayer` instance per slice, each opening its own WebRTC WHEP or HLS connection and decoding the full root stream `cam{rootId}` in the browser before applying a CSS vertical crop.
- In the Python vision worker, `StreamReader` ([services/ai-vision-worker/src/stream_reader.py](services/ai-vision-worker/src/stream_reader.py#L63)) already shares a single RTSP reader per root camera, and `worker.py` partitions bounding boxes across slices, but `YOLODetector.detect_frame` ([services/ai-vision-worker/src/detector.py](services/ai-vision-worker/src/detector.py#L180)) serializes all root cameras behind `with self._inference_lock:`, and `StreamReader` converts frames before checking queue backpressure.

**Remediation steps**
1. **Measure before changing architecture**:
   - Capture baseline browser CPU/GPU decode utilization with 1 root camera split into 4 tiles vs 4 independent cameras, and capture `ai-vision-worker` per-root dropped-frame rates and inference latency across 1, 2, and 4 concurrent streams.
2. **Optimize `StreamReader` pre-sample decode overhead ([services/ai-vision-worker/src/stream_reader.py](services/ai-vision-worker/src/stream_reader.py#L63))**:
   - Perform the sample-interval timestamp check before converting the decoded `av.VideoFrame` to a `numpy` BGR array (`frame.to_ndarray(format="bgr24")`), avoiding expensive colorspace conversion on the frames that are immediately discarded between sample intervals.
3. **Evaluate shared media stream cloning for split tiles in `LiveMatrixView.vue` / `VideoPlayer.vue`**:
   - If profiling confirms browser decode saturation when viewing 4 slices of a high-bitrate root camera simultaneously, share a single root `MediaStream` (for WHEP via `track.clone()` or shared `<video>` `captureStream()`) across visible child slice tiles on the same page while retaining independent fallback and retry controls.

**Acceptance criteria**
- [ ] `StreamReader` converts decoded PyAV frames to `numpy` BGR arrays only for frames selected by the sampling cadence, reducing CPU and memory allocation overhead on skipped frames.
- [ ] Any shared-stream optimization in `VideoPlayer.vue` is backed by before/after frame-drop and memory measurements and preserves per-slice bounding-box overlays.

**Verification steps**
1. **Python unit tests ([services/ai-vision-worker/tests/test_stream_reader.py](services/ai-vision-worker/tests/test_stream_reader.py))**:
   - Spy on `frame.to_ndarray` in `test_stream_reader.py` across a sequence of 30 frames at 30 FPS with target `sample_fps = 10`, and assert `to_ndarray` is called only for sampled frames (~10 times) rather than all 30 frames.
   - Run:
     ```powershell
     uv run --python 3.12 --directory services/ai-vision-worker --with pytest,ruff pytest
     uv run --python 3.12 --directory services/ai-vision-worker --with pytest,ruff ruff check .
     ```

**Dependencies:** Task 2.4  
**Estimated scope:** Small (2 files: `services/ai-vision-worker/src/stream_reader.py`, `services/ai-vision-worker/tests/test_stream_reader.py`)

---

### Task 4.2 (`Q-14` and `Q-15`): Documentation truth pass and cross-service contract tests

**Problem analysis and source evidence**
- **Documentation drift (`Q-14`)**:
  - [docs/CLEAN_RESTRUCTURE_VERIFICATION_REPORT.md](docs/CLEAN_RESTRUCTURE_VERIFICATION_REPORT.md#L95) states that `/vmaf` was removed, whereas [apps/web-dashboard/src/router/index.ts](apps/web-dashboard/src/router/index.ts#L61) actively serves `/vmaf` (`VmafTelemetryView.vue`).
  - [docs/VMS_BUILD_SPEC.md](docs/VMS_BUILD_SPEC.md) references `YOLO26n`, whereas [scripts/fetch-yolo-model.mjs](scripts/fetch-yolo-model.mjs), [docker-compose.yml](docker-compose.yml#L283), and [services/ai-vision-worker/src/main.py](services/ai-vision-worker/src/main.py#L215) provision and execute `yolov8n` (`yolov8n.pt`).
- **Cross-service contract duplication (`Q-15`)**:
  - Redis pub/sub payloads (`camera:changed`, `ai:toggle`, `system:config_changed`, `recording:status`, `vmaf:progress`, `system:alert`) and `system_config` section keys are produced and consumed across Node (`api-server`, `recorder`) and Python (`ai-vision-worker`, `rtsp-proxy`).

**Remediation steps**
1. **Reconcile documentation with source reality ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/VERSIONS.md](docs/VERSIONS.md), [docs/CLEAN_RESTRUCTURE_VERIFICATION_REPORT.md](docs/CLEAN_RESTRUCTURE_VERIFICATION_REPORT.md))**:
   - Add an archival header to `docs/CLEAN_RESTRUCTURE_VERIFICATION_REPORT.md` noting its historical baseline date and stating that `/vmaf` was subsequently restored under `AppLayout`.
   - Document in `docs/ARCHITECTURE.md` and `docs/VERSIONS.md` that the default shipped object detection weights are Ultralytics `yolov8n.pt` (with configurable `AI_MODEL_NAME` / `MODEL_PATH`).
2. **Add versioned cross-service wire contract fixtures**:
   - Create a shared JSON fixture file (e.g. `docs/contracts/redis-wire-fixtures.json`) containing canonical examples of `camera:changed`, `ai:toggle`, `system:config_changed`, `ai:detections`, `recording:status`, `vmaf:progress`, and `system:alert`.
   - Validate those exact JSON fixtures in both the Node test suite (`apps/api-server` and `services/media-engine/recorder`) and the Python test suites (`services/ai-vision-worker/tests/` and `services/media-engine/rtsp-proxy/`) so a schema change on one side fails CI immediately if the consumer parser disagrees.

**Acceptance criteria**
- [ ] All active routes (`/login`, `/live`, `/playback`, `/monitor`, `/vmaf`, `/configuration`) and the active default model (`yolov8n.pt`) are accurately documented in `docs/ARCHITECTURE.md` and `docs/VERSIONS.md`.
- [ ] Both Node Vitest suites and Python pytest suites validate the shared Redis pub/sub wire fixtures in `docs/contracts/redis-wire-fixtures.json`.

**Verification steps**
1. **Full monorepo verification suite**:
   ```powershell
   pnpm run verify
   node scripts/check-i18n.mjs
   node scripts/check-design-tokens.mjs
   node scripts/scan-secrets.mjs
   ```

**Dependencies:** Task 3.1, Task 3.5  
**Estimated scope:** Medium (5 files: `docs/ARCHITECTURE.md`, `docs/VERSIONS.md`, `docs/CLEAN_RESTRUCTURE_VERIFICATION_REPORT.md`, `docs/contracts/redis-wire-fixtures.json`, plus consumer test assertions)

---

### Checkpoint 4: Release verification gate

Run the complete end-to-end verification sequence before closing the remediation cycle:
- [ ] **TypeScript and ESLint gate**: `pnpm run typecheck && pnpm run lint` exits `0`.
- [ ] **Design token and i18n gate**: `node scripts/check-i18n.mjs && node scripts/check-design-tokens.mjs && node scripts/scan-secrets.mjs` exits `0`.
- [ ] **Node and Python test suites**: `pnpm run test` runs `@vms/api-server`, `@vms/web-dashboard`, `@vms/recorder`, `services/ai-vision-worker`, and `services/media-engine/rtsp-proxy` tests with `0` failures.
- [ ] **Browser E2E and accessibility gate**: `pnpm --filter @vms/web-dashboard test:e2e` passes all Playwright tests including cold reload session restoration, role restrictions, and axe-core contrast checks in both light and dark modes.
- [ ] **Hardware-dependent checks (`[HW]`)**: Run `pnpm run verify-gpu` and live ONVIF/camera soak scripts (`scripts/verify-hw-all.cjs`) on the target NVIDIA RTX / camera host, or mark `UNVERIFIED-HW` with the exact command if executed on a headless CI runner without GPU or physical cameras.

---

## 07 UI compliance and quality lock checklist

Every frontend change executed under Tasks 1.1, 1.3, 3.1, 3.2, 3.3, 3.4, and 3.5 must pass the following Web Interface Guidelines and `antislop` checks before merge:

| Rule / Guideline | Enforcement requirement in Quantis dashboard | Verification method |
|---|---|---|
| **URL and session state (`Q-01`)** | URLs reflect current route state; cold browser reload (`F5`) on any protected route preserves the path after cookie refresh without flashing `/login` or losing query/route parameters. | Playwright cold-reload test on `/live`, `/playback`, `/vmaf`, and `/configuration`. |
| **Complete UI states (`antislop` R-27)** | Every data surface (`LiveMatrixView`, `TimelineView`, `VmafTelemetryView`, `HardwareMonitorView`, `ConfigurationShell`) implements distinct loading, empty, stale, and error states with an actionable retry control on error. | Vitest component tests and manual network-offline / HTTP 500 injection in DevTools. |
| **Honest data and truncation disclosure (`antislop` R-17, R-36, R-38; `Q-07`, `Q-08`, `Q-13`)** | VMAF charts plot the effective camera or global threshold (`targetVmafMean` and `targetVmafP25`); timeline lists disclose total counts when exceeds 100 items; SNTP action labels state "Probe NTP Offset" rather than claiming host clock mutation. | Inspect DOM labels and API responses in `VmafTelemetryView.vue`, `TimelineView.vue`, and `GeneralTimeSection.vue`. |
| **Keyboard navigation and focus visibility (`antislop` R-32)** | Every control is reachable via `Tab` / `Shift+Tab`, operable via `Enter` / `Space`, modals close on `Escape` and restore focus to their trigger, and route changes focus the primary heading (`main h1`). | Keyboard-only walkthrough across all 5 authenticated routes + Playwright focus assertions. |
| **Theme parity and contrast (`antislop` R-25, R-34)** | Light, Dark, and System themes maintain >= 4.5:1 contrast for normal text and >= 3:1 for large text and interactive boundaries, using semantic CSS custom properties in `style.css`. | `@axe-core/playwright` color-contrast audit in both light and dark modes + `node scripts/check-design-tokens.mjs`. |
| **Mobile and narrow viewport reflow (`antislop` R-03)** | Zero horizontal document overflow at `320px`, `375px`, `768px`, and desktop widths; interactive tap targets meet the `44px` minimum height/width; tables scroll locally inside labeled focusable containers (`.tw`). | Viewport resize test in Chrome DevTools (`320px` to `1440px`) and `200%` browser zoom check. |
| **Copywriting hygiene (`antislop` R-02, R-15, R-16)** | Zero em dashes, zero marketing buzzwords, and specific action verbs on all buttons and error banners in both `en.json` and `id.json`. | `node scripts/check-i18n.mjs` and regex check for forbidden punctuation or placeholder text. |

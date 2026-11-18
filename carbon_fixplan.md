# Quantis Smart VMS — Master Production Implementation & Remediation Blueprint (`carbon_fixplan.md`)

> **Baseline Audited Commit**: `82c6abe`  
> **Companion Audit Document**: [carbon_report.md](file:///d:/anothervms/carbon_report.md) (`CRIT-01`–`CRIT-06`, `HIGH-01`–`HIGH-28`, `MED-01`–`MED-08`, `LOW-01`–`LOW-05`)  
> **Normative Authorities**: [VMS_BUILD_SPEC.md](file:///d:/anothervms/docs/VMS_BUILD_SPEC.md), [vms-guardrails.md](file:///d:/anothervms/.agent/rules/vms-guardrails.md), [DECISIONS.md](file:///d:/anothervms/docs/DECISIONS.md)

---

## 0. Execution Charter & Non-Negotiable Engineering Guardrails

Every task in this blueprint is sequenced by blast radius, dependency order, and architectural leverage so an engineering team or autonomous coding agent can execute it incrementally without breaking build health or forensic data integrity.

1. **Incremental Small-Steps Loop ([vms-guardrails.md](file:///d:/anothervms/.agent/rules/vms-guardrails.md#L21-L22))**: Execute **one task at a time**. After each task, run `pnpm lint && pnpm typecheck && pnpm test` (plus targeted integration/Playwright suites) and commit atomically before starting the next task. Never advance to Phase `N+1` until every non-`[HW]` gate in Phase `N` passes with captured command output in [PROGRESS.md](file:///d:/anothervms/docs/PROGRESS.md).
2. **Hardware Honesty ([vms-guardrails.md](file:///d:/anothervms/.agent/rules/vms-guardrails.md#L8-L12), [L43-L45](file:///d:/anothervms/.agent/rules/vms-guardrails.md#L43-L45))**: Any check requiring physical NVIDIA RTX 4060 NVENC/NVDEC, `libvmaf_cuda`, or TensorRT execution (`[HW]`) that cannot run in the current environment MUST report `UNVERIFIED-HW` with the exact verification command — never `PASS` via a mocked fallback branch.
3. **Zero Placeholders & Zero Silent Fallbacks ([vms-guardrails.md](file:///d:/anothervms/.agent/rules/vms-guardrails.md#L18-L20))**: No stub bodies, no commented-out blocks, no mock production fallbacks, no gamed exit-`0` scripts, and no cleartext secrets anywhere in tracked files.
4. **Strict Enforcement of Verified Spec & Schema Realities**:
   - **8-bit GPU VMAF Probes ([VMS_BUILD_SPEC.md](file:///d:/anothervms/docs/VMS_BUILD_SPEC.md#L39) §2 E7 & [§8.4](file:///d:/anothervms/docs/VMS_BUILD_SPEC.md#L273))**: `libvmaf_cuda` (v0.6 model) supports **8-bit (`yuv420p` / `nv12`) pipelines only**. All 20-second VMAF probe encodes MUST output 8-bit `nv12` (GPU) or `yuv420p` (CPU); `compression.pixelFormat` (`p010le` vs `nv12`) applies **exclusively** to final chunk encodes. Passing 10-bit `p010le` surfaces directly into `libvmaf_cuda` is strictly forbidden because it forces 100% CPU fallback.
   - **Typed `static_cq_cache` Columns ([001_initial_schema.up.sql](file:///d:/anothervms/apps/api-server/src/db/migrations/001_initial_schema.up.sql#L24-L25))**: `cameras.static_cq_cache` is `SMALLINT NULL` paired with `cameras.static_cq_cached_at DATETIME(3) NULL`. Always persist integer CQ and `UTC_TIMESTAMP(3)` into those two columns — never serialize JSON into `static_cq_cache`.
   - **Scoped Media & Stream Tickets ([VMS_BUILD_SPEC.md](file:///d:/anothervms/docs/VMS_BUILD_SPEC.md#L340) §9.6)**: Primary API `access` Bearer JWTs MUST never appear in URL query strings (`?jwt=` or `?token=`). Both recorded MP4 Range playback and MediaMTX WHEP/LL-HLS live streams MUST authenticate with short-lived, resource-scoped tickets (`media_ticket` / `stream_ticket`), injected on every LL-HLS sub-playlist and fragment request via `hls.js` `xhrSetup`.

---

## 1. Architecture & Design Principles Overview

### 1.1 Deepened Module Architecture (`codebase-design`)

Current defects cluster around **shallow modules** whose **interfaces** leak persistence details, raw Redis key conventions, HTTP retry edge cases, and subprocess flags across dozens of callers — sacrificing both **leverage** for callers and **locality** for maintainers. Applying the **deletion test**, modules such as [api.ts](file:///d:/anothervms/apps/web-dashboard/src/services/api.ts) (`35 LOC`), [outbound.ts](file:///d:/anothervms/apps/api-server/src/security/outbound.ts) (`35 LOC`), [vmaf/index.ts](file:///d:/anothervms/apps/api-server/src/vmaf/index.ts) (`4 LOC`), [app.ts](file:///d:/anothervms/apps/web-dashboard/src/app.ts) (`6 LOC`), and [Card.vue](file:///d:/anothervms/apps/web-dashboard/src/components/ui/Card.vue) (`0` callers) either pass parameters straight through or force callers to duplicate complex invariants across 5–7 files.

Conversely, [cq-search/index.ts](file:///d:/anothervms/apps/api-server/src/cq-search/index.ts) and [window-selection.ts](file:///d:/anothervms/apps/api-server/src/transcode/window-selection.ts) demonstrate the target pattern: **deep modules** with high **depth** — a large amount of domain behaviour sitting behind a small, pure **interface** placed at a clean **seam**, maximizing **leverage** for callers and **locality** for maintainers.

We restructure the backend and frontend around **10 deepened modules** (maximizing **depth** at each **interface**), introducing a port/adapter **seam** strictly where at least two concrete **adapters** exist (production transport/OS I/O vs deterministic unit-test stand-in):

| Deepened Module | Location | Dependency Category | Seam & Concrete Adapters | Small Interface & Implementation Depth | Leverage & Locality Gain |
|---|---|---|---|---|---|
| **`CameraProvisioningService`** | `apps/api-server/src/cameras/provisioning.service.ts` | *Remote-but-owned* (Ports & Adapters) | `CameraRepo` (MySQL / InMemory), `MediaRelayPort` (`MediaMtxHttpAdapter` / `FakeRelayAdapter`), `CameraBusPort` (`RedisCameraBusAdapter` / `InMemoryCameraBusAdapter`) | `createCamera`, `updateCamera`, `setClasses`, `setSplitCount`, `archiveCamera`, `purgeCamera`, `syncActiveRootCamerasOnBoot`. Enforces `parent_camera_id IS NULL AND archived_at IS NULL` for MediaMTX/RTSP registration, propagates parent settings (`enabled`, `rtsp_url_enc`, `onvif_*`, `target_vmaf*`, `preferred_encoder`) to child slices transactionally, blocks direct child-slice delete/split, and invalidates `static_cq_cache` when encoder/VMAF changes. | Replaces 6 scattered SQL + Redis + MediaMTX call sites across `index.ts`, `cameras.ts`, `onvif.ts`, and `stats.ts`. Fixes `HIGH-10`, `HIGH-21`, `HIGH-28`. |
| **`SystemConfigStore`** | `apps/api-server/src/config/store.ts` | *Local-substitutable / Remote-but-owned* | `ConfigPersistencePort` (`MysqlRedisConfigAdapter` / `InMemoryConfigAdapter`) | `getFullConfig()`, `getSection(key)`, `getPublicUiConfig()`, `updateSections(partial, actor)`, `subscribe(listener)`. Validates via `.strict()` + cross-field `.refine()` Zod schemas, deep-merges partial updates inside a SQL transaction, records `system_audit_logs`, updates in-memory caches, and publishes `system:config_changed` on Redis. | Eliminates 8 ad-hoc `JSON.parse(config_value)` SQL readers and key mismatches (`retentionGraceHours` vs `rawDeleteGraceSec`). Fixes `HIGH-18`, `HIGH-08`. |
| **`OutboundNetworkGuard`** | `apps/api-server/src/security/outbound-guard.ts` | *True external* (OS DNS & network) | `DnsResolverPort` (`NodeDnsLookupAdapter` / `StaticDnsMapAdapter`) | `assertSafeOutboundUrl(rawUrl, opts): Promise<ResolvedTarget>`. Parses URL, rejects empty hosts and integer/hex IP encodings, resolves all `A`/`AAAA` records, blocks loopback (`127.0.0.0/8`, `::1`, `::ffff:127.0.0.0/104`), link-local/cloud metadata (`169.254.0.0/16`, `fe80::/10`, `100.100.100.200`, `fd00:ec2::254`), unspecified (`0.0.0.0`, `::`), and Docker internal hostnames (`mysql`, `redis`, `mediamtx`, `api-server`, `rtsp-proxy`, `recorder`, `transcode-worker`, `ai-vision-worker`), and optionally pins `expectedHostIp` for ONVIF SOAP `XAddr` hops. | Centralizes SSRF & DNS-rebinding defense across Camera CRUD, ONVIF SOAP/WS-Discovery, NTP probe, and TCP ping. Fixes `HIGH-03`. |
| **`MediaTicketService`** | `apps/api-server/src/auth/media-ticket.ts` | *In-process* crypto + Redis revocation seam | `RevocationCheckPort` (`RedisSessionStoreAdapter` / `InMemorySessionStoreAdapter`) | `issueRecordingTicket(user, recId, durSec)`, `issueStreamTicket(user, camId, streamPath)`, `verifyRecordingTicket(token, recId)`, `verifyStreamTicket(token, streamPath)`. Signs HS256-pinned, short-lived (`120s` live, bounded playback), resource-scoped tokens carrying `sessionGen` so logout/password change revokes live stream renewals. | Removes primary `access` Bearer JWTs from every query string (`?jwt=`, `?token=`). Fixes `CRIT-02`, `HIGH-02`. |
| **`StorageDirectoryManager`** | `apps/api-server/src/config/storage-dirs.ts` | *Local-substitutable* (Filesystem) | Real temp directory under `/tmp` in tests; `/data` volume in prod | `resolveContainedSubdir(inputPath)`, `listSubdirectories()`, `validateCandidateDir(inputPath)`, `getStorageBreakdown()`. Canonicalizes `STORAGE_ROOT` (`/data`) and candidate paths with `fsp.realpath`, enforces `resolved === root || resolved.startsWith(root + path.sep)`, checks `R_OK | W_OK`, and caches recursive file/byte counts with single-flight deduplication (`10s` TTL). | Eliminates container-rootfs write hazards, path traversal, and concurrent `fsp.stat` storms. Fixes `HIGH-19`, `MED-02`. |
| **`TranscodeMediaRunner`** | `apps/api-server/src/transcode/media-runner.ts` | *True external* (`ffmpeg` / `ffprobe` OS processes) | `ProcessExecutorPort` (`ProcessGroupSpawnAdapter` / `FakeProcessExecutor`) | `probeMedia(path)`, `extractSample(opts)`, `encodeProbeSample8Bit(opts)`, `encodeFinalChunk(opts)`, `concatChunks(opts)`, `scoreVmaf(dist, ref, opts)`, `killActiveProcesses()`. Tracks active child PIDs in a process-group registry (`detached: true` on POSIX, `taskkill /T /F` fallback on Windows), enforces `-count_packets` frame counting, 8-bit probe vs `pixelFormat` final encode, and `>1080p` `1920x1080` VMAF scaling. | Shrinks `pipeline.ts` orchestration to pure state/domain steps while guaranteeing zero leaked `ffmpeg` processes. Fixes `CRIT-03`, `HIGH-06`, `HIGH-07`. |
| **`ApiClient`** | `apps/web-dashboard/src/services/apiClient.ts` | *Remote-but-owned* (Ports & Adapters) | `HttpTransportPort` (`FetchTransportAdapter` / `InMemoryTransportAdapter`) | `request<T>(path, opts): Promise<T>`. Injects `Authorization: Bearer` + `X-Requested-With: XMLHttpRequest`, coordinates single-flight `401` token refresh across callers, invokes injected `onSessionExpired()` hook (disconnecting `socketStore` and routing cleanly to `/login`), and parses structured `{ error, details }`. | Replaces shallow `services/api.ts` and raw `fetch()` calls across stores, views, and panels. Fixes `HIGH-16`, `HIGH-28`. |
| **`useSystemConfig`** | `apps/web-dashboard/src/modules/config/useSystemConfig.ts` | *Remote-but-owned* | Consumes `ApiClient` seam | `{ saved, draft, uiPublic, isLoaded, isSaving, dirtyCount, dirtySections, validationErrors, setField, save, revert, resetToFactory }`. Performs deep default-merging (never wiping `pixelFormat` or `snapshotOverlay`), structural dirty diffing, client-side cross-field invariant validation (`highWatermarkPct < criticalWatermarkPct`, `targetVmafP25 <= targetVmafMean`), and encoder-preset auto-coercion. | Extracts ~600 LOC of state/diff machinery out of `ConfigurationView.vue` into one unit-tested module. Fixes `HIGH-18`, `HIGH-20`, `HIGH-28`. |
| **`useDateTimeFormat`** | `apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts` | *In-process* | Pure `Intl.DateTimeFormat` reactive to `uiPublic.timezone` & `i18n.locale` | `{ formatDateTime(ts), formatTime(ts), formatShortDate(ts), zoneAbbr, liveServerClock }`. Maps configured IANA timezone (`Asia/Jakarta` → `WIB`, `Asia/Makassar` → `WITA`, `Asia/Jayapura` → `WIT`, `UTC` → `UTC`, fallback `shortOffset`) dynamically. | Replaces all 5 hardcoded `"Asia/Jakarta"` + `"+ ' WIB'"` formatters across views. Fixes `HIGH-18`, `HIGH-20`. |
| **`useMediaTicket`** | `apps/web-dashboard/src/modules/media/useMediaTicket.ts` | *Remote-but-owned* | Consumes `ApiClient` seam | `acquirePlaybackStream(recordingId, mode)` (sequence-guarded async ticket acquisition before `<video>` binds `:src`) and `createLiveStreamController(camId, streamPath)` (`POST /api/cameras/:id/stream-ticket` proactive renewal every `90s`, `hls.js` `xhrSetup` query/header injection, generation-guarded WHEP/HLS state machine, 5s ICE grace, bounded exponential reconnect). | Fixes LL-HLS segment `401`s, post-unmount WebRTC races, and initial Timeline playback `401`s in one testable place. Fixes `CRIT-02`, `HIGH-02`, `HIGH-17`. |

```mermaid
flowchart TD
  subgraph Browser["Web Dashboard (Vue 3.5 + Pinia + Tailwind v4 @layer base)"]
    Views["Domain Views & Focused Section Modules (under 250 LOC each)"]
    DeepFE["Deepened Frontend Modules: useSystemConfig | useMediaTicket | useDateTimeFormat"]
    ApiClient["ApiClient Module (Single-Flight 401 Refresh + CSRF Header Seam)"]
    Views --> DeepFE
    DeepFE --> ApiClient
  end

  subgraph Edge["Single-Origin Reverse Proxy (nginx-unprivileged :8080)"]
    Nginx["Nginx CSP (worker-src self + blob, self-hosted fonts, X-Forwarded-For)"]
  end

  subgraph ApiTier["API Server & Transcode Worker (UID 10001)"]
    Routes["Thin Express Routes & Socket.IO Gateway (user room revocation)"]
    CamSvc["CameraProvisioningService (Parent and Slice Invariants)"]
    CfgStore["SystemConfigStore (strict Zod + Tx Deep-Merge + Pub/Sub)"]
    NetGuard["OutboundNetworkGuard (DNS Lookup + IP and Service Blocklist)"]
    TicketSvc["MediaTicketService (HS256 Scoped stream_ticket & media_ticket)"]
    DirMgr["StorageDirectoryManager (realpath /data Sandbox)"]
    MediaRun["TranscodeMediaRunner (8-bit Probe, 1080p Scale, PID Group Kill)"]
    Routes --> CamSvc
    Routes --> CfgStore
    Routes --> NetGuard
    Routes --> TicketSvc
    Routes --> DirMgr
  end

  subgraph DataAndMedia["Internal Network Services (vms-net, Zero Host DB or Redis Ports)"]
    MySQL["MySQL 8.4 (UTC +00:00, Scoped Service Users)"]
    Redis["Redis 7.4 (BullMQ Prioritized ZSET, Config/Toggle Pub/Sub, Argon2 Cache)"]
    MediaMTX["MediaMTX (:9997 Auth Locked, Internal Webhook Secret)"]
    RtspProxy["RTSP Proxy (Query and Content-Base Preserved, RTSPS TLS :322, Send Lock)"]
    Recorder["Recorder (Node 22 Slim + FFmpeg, fileEventChain, -segment_atclocktime 1)"]
    AiWorker["AI Vision Worker (Python 3.12, TensorRT /data/models, Per-Slice Y-Band)"]
  end

  ApiClient --> Nginx
  Nginx --> Routes
  Nginx --> MediaMTX
  MediaMTX -->|"X-MediaMTX-Secret"| TicketSvc
  MediaMTX --> RtspProxy
  CamSvc --> MySQL
  CamSvc --> Redis
  CamSvc --> MediaMTX
  CfgStore --> MySQL
  CfgStore --> Redis
  MediaRun --> MySQL
  MediaRun --> Redis
  Recorder --> MediaMTX
  Recorder --> MySQL
  Recorder --> Redis
  AiWorker --> MediaMTX
  AiWorker --> MySQL
  AiWorker --> Redis
```

---

### 1.2 Target Repository & Frontend Directory Layout

```text
d:\anothervms\
├── .agent/rules/vms-guardrails.md
├── .github/workflows/ci.yml                 # PR-gated TS/Vue lint+test, Python 3.12+rtsp-proxy Ruff/pytest, MySQL+Redis integration
├── apps/
│   ├── api-server/
│   │   ├── Dockerfile                       # Multi-stage build, UID 10001:10001
│   │   ├── Dockerfile.worker                # Multi-stage on local vms-ffmpeg-cuda:8.1, UID 10001:10001
│   │   └── src/
│   │       ├── auth/                        # service.ts, routes.ts, middleware.ts, media-ticket.ts, semaphore.ts
│   │       ├── cameras/                     # provisioning.service.ts (deepened parent/slice/MediaMTX/Redis module)
│   │       ├── config/                      # validate.ts, store.ts, schemas.ts, storage-dirs.ts, ntp-probe.ts
│   │       ├── crypto/                      # credentials.ts (with #/? safe maskRtspUrl)
│   │       ├── db/migrations/               # 001..008 up/down SQL migrations
│   │       ├── mediamtx/                    # client.ts (authenticated :9997 adapter)
│   │       ├── onvif/                       # client.ts, discovery.ts (fast-xml-parser, 512 KiB cap, profile cache)
│   │       ├── security/                    # outbound-guard.ts (DNS-resolving SSRF guard)
│   │       ├── sockets/                     # gateway.ts (user:{id} rooms, recording:status, vmaf:progress, hw:stats)
│   │       ├── transcode/                   # pipeline.ts, media-runner.ts, window-selection.ts, priority.ts, watermark.ts, enqueue.ts, consolidator.ts, queue-singleton.ts, worker.ts
│   │       └── vmaf/                        # runner.ts, parser.ts (single entry, >1080p scale, 8-bit CUDA)
│   └── web-dashboard/
│       ├── Dockerfile                       # Multi-stage build -> nginxinc/nginx-unprivileged:1.27-alpine (:8080)
│       ├── nginx.conf                       # CSP worker-src 'self' blob:, self-hosted fonts, X-Forwarded-For
│       ├── public/fonts/                    # Self-hosted Urbanist-Variable.woff2 & GeistMono-Variable.woff2
│       ├── e2e/vms.spec.ts                  # Stateful cookie auth, real selectors, axe color-contrast enabled
│       └── src/
│           ├── style.css                    # @layer base resets, flat Quantis tokens, WCAG AA contrast
│           ├── services/                    # apiClient.ts, playback.ts
│           ├── modules/
│           │   ├── config/                  # useSystemConfig.ts, encoderPresets.ts
│           │   ├── datetime/                # useDateTimeFormat.ts
│           │   └── media/                   # useMediaTicket.ts
│           ├── components/
│           │   ├── ui/                      # Button.vue (with size), Switch.vue, Badge.vue, Slider.vue, Input.vue, ConfirmDialog.vue
│           │   ├── AppLayout.vue
│           │   ├── VideoPlayer.vue
│           │   ├── BboxOverlay.vue
│           │   ├── ClassTogglePanel.vue
│           │   └── CameraControlPanel.vue
│           └── views/
│               ├── LoginView.vue
│               ├── LiveMatrixView.vue
│               ├── TimelineView.vue
│               ├── HardwareMonitorView.vue
│               ├── vmaf/VmafTelemetryView.vue
│               └── configuration/
│                   ├── ConfigurationShell.vue
│                   ├── sections/            # GeneralTimeSection, CamerasOnvifSection, RecordingStreamSection, AiCompressionSection, StorageWatermarksSection, SecurityAuditSection
│                   └── modals/              # CameraFormModal, OnvifDiscoveryModal, StorageFolderPickerModal
├── deploy/mysql-init/00-least-privilege.sh  # Scoped MySQL accounts for api, recorder, transcode, ai
├── services/
│   ├── media-engine/
│   │   ├── Dockerfile.ffmpeg                # Local build: libvmaf 3.0 CUDA + FFmpeg 8.1 + libsvtav1enc0 + libnpp-12-4
│   │   ├── mediamtx.yml                     # Production config (:9997 auth enabled)
│   │   ├── mediamtx.dev.yml                 # Dev override enabling sim-cam-1..3 publishing
│   │   ├── recorder/                        # Multi-stage node:22-bookworm-slim + ffmpeg, UID 10001
│   │   └── rtsp-proxy/                      # Pinned requirements.txt, TLS :322, query/Content-Base preserved, 0 Ruff errors
│   └── ai-vision-worker/                    # Python >=3.12,<3.14, uv sync --frozen, TensorRT /data/models cache, per-slice Y-band
├── scripts/                                 # Strictly gated CI/ops scripts (check-i18n, check-design-tokens, scan-secrets, fetch-yolo-model, host-ram-publisher, honest e2e/security/soak verifiers)
└── docs/                                    # VMS_BUILD_SPEC.md, DECISIONS.md, VERSIONS.md, PROGRESS.md, BENCHMARKS.md, ARCHITECTURE.md, RUNBOOK.md
```

---

### 1.3 Explicit Product & Architecture Decisions (`docs/DECISIONS.md` Entries `D-007`–`D-012`)

Before executing Phase 3 and Phase 4 tasks, append the following binding ADR entries to [DECISIONS.md](file:///d:/anothervms/docs/DECISIONS.md) (per [vms-guardrails.md](file:///d:/anothervms/.agent/rules/vms-guardrails.md#L6)):

#### `D-007 | 2026-11-18 | Unified Flat Quantis Design System, Self-Hosted Fonts & WCAG AA Palette`
- **Context**: Three incompatible visual systems currently collide across `apps/web-dashboard`: Spec §11 Apple SwiftUI `#007AFF` (`src/components/ui/*`), `indigo-*` + emojis (`CameraControlPanel.vue`), and the warm neutral `Quantis` token palette (`style.css`) used across all 5 primary views — which also loads Google Fonts from `fonts.googleapis.com` (breaking air-gapped LAN VMS deployments) and uses `--glass` / `backdrop-filter: blur(...)` / heavy drop shadows banned by Spec §11.
- **Options Considered**:
  1. Rewrite all 5 views back to raw Tailwind `#007AFF` SwiftUI classes.
  2. Standardize on the `Quantis` semantic CSS variable architecture in `style.css`, wrap all element resets in `@layer base`, remove all glassmorphism (`backdrop-filter`, translucent `--glass`), flatten shadows to `1px` hairlines, self-host `Urbanist` and `Geist Mono` `.woff2` variable fonts under `public/fonts/`, and re-skin `src/components/ui/*`, `BboxOverlay.vue`, `ClassTogglePanel.vue`, and `CameraControlPanel.vue` onto those exact tokens with mathematically verified WCAG 2.1 AA contrast (`≥ 4.5:1`).
- **Choice**: Option 2.
- **Evidence**: Preserves the cohesive editorial layout of the 5 main views with minimal churn while achieving 100% compliance with Spec §11's anti-slop rules (flat surfaces, hairline borders, zero external font CDNs, zero emojis, zero `indigo-*` accents, `tabular-nums`, WCAG AA contrast).
- **Reversible?**: Yes (via CSS custom properties in `style.css`).

#### `D-008 | 2026-11-18 | Canonical Storage Root Containment (/data Sandbox)`
- **Context**: `ConfigurationView.vue` exposed raw text inputs for `rawDir`, `compressedDir`, `snapshotsDir`, and `tmpDir` with zero runtime consumers and zero path validation. Entering a path outside the Docker bind mount (`./data:/data`) silently writes video onto ephemeral container rootfs or allows path traversal.
- **Options Considered**:
  1. Remove directory configuration completely.
  2. Enforce canonical containment of `rawDir`, `compressedDir`, and `tmpDir` strictly inside `STORAGE_ROOT` (`/data`) via `fsp.realpath` + trailing `path.sep` prefix checks, expose a server-backed subdirectory browser/validator (`StorageDirectoryManager`), wire dynamic subdirectory resolution via `SystemConfigStore`, and remove unused `snapshotsDir` (client-side canvas export).
- **Choice**: Option 2 (host drive relocation remains an infrastructure concern in `docker-compose.yml` `.env` `VMS_DATA_MOUNT`, documented clearly in the UI card).
- **Evidence**: Guarantees container bind-mount safety and Spec §10 item 5 path containment while giving operators genuine subfolder organization and per-folder disk telemetry.
- **Reversible?**: Yes.

#### `D-009 | 2026-11-18 | Camera Deletion vs Forensic Retention (Soft-Archive Default, Explicit Purge)`
- **Context**: `cameras` has `ON DELETE CASCADE` on `recordings` and `ai_detection_events` (`001_initial_schema.up.sql:57,124`), while leaving gigabytes of `.mp4` files orphaned on `/data/raw/cam{id}` and `/data/compressed/cam{id}`. Operators had no UI toggle to disable or retire a camera without destroying forensic records.
- **Options Considered**:
  1. Hard-delete DB rows and unlink all disk media immediately on `Delete`.
  2. Soft-archive (`archived_at DATETIME(3) NULL`, `enabled = 0`) as the default operator action so historical recordings and AI events remain playable in Forensic Timeline, plus an explicit admin-only **Permanent Purge** (`DELETE /api/cameras/:id?purgeMedia=true`, requiring typed camera-name confirmation) that removes DB rows AND unlinks `/data/raw/cam{id}` + `/data/compressed/cam{id}` atomically after stopping the recorder.
- **Choice**: Option 2.
- **Evidence**: Protects forensic chain-of-custody ([vms-guardrails.md](file:///d:/anothervms/.agent/rules/vms-guardrails.md#L28)) while eliminating orphaned disk files and `reconciler.ts` `ffprobe` waste when an admin intentionally purges a test/decommissioned camera.
- **Reversible?**: Yes (`POST /api/cameras/:id/restore` unarchives soft-archived cameras; Permanent Purge is irreversible by design).

#### `D-010 | 2026-11-18 | Restoration of VMAF Telemetry Center (/vmaf)`
- **Context**: Spec §11 (`VMS_BUILD_SPEC.md:361`) mandates the **VMAF Telemetry Center** page, and all backend endpoints (`/api/vmaf/probes`, `/api/stats/vmaf-probes`, `POST /api/stats/trigger-probe`) and Pinia/Socket stores (`telemetry.ts`, `socket.ts`) already exist, but `router/index.ts:56-58` redirected `/vmaf` to `/live` without an ADR.
- **Options Considered**:
  1. Delete `/api/vmaf` and telemetry store state.
  2. Restore `/vmaf` (`src/views/vmaf/VmafTelemetryView.vue`) as a first-class top-level navigation item displaying the live transcode queue, active `transcode:probe_step` & `vmaf:progress` stream, CQ-vs-VMAF bisection curve with `mean`/`p25` threshold lines, and per-camera storage savings.
- **Choice**: Option 2.
- **Evidence**: Fulfills Spec §1 item 3 and §11 directly and activates already-built backend/store infrastructure.
- **Reversible?**: Yes.

#### `D-011 | 2026-11-18 | BullMQ Transcode Priority Formula — Shortest-Job-First Size Term`
- **Context**: Spec §8.7 (`VMS_BUILD_SPEC.md:298-299`) states *"shortest-job-first with aging to avoid head-of-line blocking"* in prose, followed by `size = min(1, raw_gb/4)` (which assigns higher score to *larger* files, contradicting shortest-job-first). `priority.ts:33` implemented `size = 1.0 - Math.min(1.0, rawGb / 4.0)`.
- **Choice**: Retain `size = 1.0 - Math.min(1.0, rawGb / 4.0)` in `priority.ts:33` so smaller recordings receive higher score (lower BullMQ priority number = served first), matching the explicit architectural intent (*shortest-job-first with aging*).
- **Evidence**: Unit-tested in `priority.test.ts`; prevents multi-GB 4K segments from starving fast 1080p segments while `age = min(1, ageHours / 48)` (`weight = 0.5`) guarantees large segments never starve past 48 hours.
- **Reversible?**: Yes.

#### `D-012 | 2026-11-18 | Formal Governance of ONVIF/PTZ, Split-Sensor Slices & Hourly Consolidator Extensions`
- **Context**: Spec §1 lists PTZ and ONVIF discovery under Non-goals, yet ONVIF discovery/PTZ/imaging (`004_onvif_support`), vertical multi-sensor splitting (`002_camera_split`), and hourly segment consolidation (`consolidator.ts`) were added to support dual-lens V380 Pro and Hikvision hardware.
- **Choice**: Retain these three extensions as governed production features subject to strict security and lifecycle invariants: (1) ONVIF/PTZ endpoints require `admin` role, DNS-resolved SSRF/IP-pinned `XAddr` checks, and non-entity-expanding XML parsing; (2) Split-sensor child rows (`parent_camera_id IS NOT NULL`) never open independent RTSP connections and are managed exclusively through `CameraProvisioningService`; (3) Hourly consolidation enforces `30_000ms` subprocess timeouts and sequential `window_index` remapping.
- **Evidence**: Preserves hardware compatibility while closing every security and state-corruption vector uncovered in the audit.
- **Reversible?**: Yes.

---

## 2. Master 1:1 Traceability Matrix (`carbon_report.md` → `carbon_fixplan.md`)

Every single finding in [carbon_report.md](file:///d:/anothervms/carbon_report.md) (`47/47` IDs: `CRIT-01`–`CRIT-06`, `HIGH-01`–`HIGH-28`, `MED-01`–`MED-08`, `LOW-01`–`LOW-05`) maps deterministically to a remediation task and verification gate below.

```mermaid
flowchart LR
  P0["Phase 0: P0 CSS Layer, Stream Tickets, Auth/SSRF/Argon2 Security & Docker Graph"] --> P1["Phase 1: Check 5/VMAF-CUDA 8-bit, Static CQ Cache, BullMQ v6 & UTC"]
  P1 --> P2["Phase 2: CameraProvisioningService, Split-Sensor, Recorder, RTSP Proxy & AI Worker"]
  P2 --> P3["Phase 3: SystemConfigStore, Storage Folder Sandbox, Honest Buttons & Config Shell"]
  P3 --> P4["Phase 4: Unified Quantis Tokens, VMAF View, View UX/Perf & Strict i18n/Token Gates"]
  P4 --> P5["Phase 5: Mandatory Security Verification Plan, De-Gamed Scripts, Playwright & CI"]
```

| Report ID | Severity | Issue Summary | Primary Target Files | Fix Task | Verification Gate |
|---|---|---|---|---|---|
| `CRIT-01` | CRITICAL | Unlayered CSS resets in `style.css` override Tailwind v4 `@layer utilities` (`BboxOverlay` `17×17px`, stripped `Button`/`Switch`) | [style.css](file:///d:/anothervms/apps/web-dashboard/src/style.css#L172-L235) | **P0.1** | `G-P0.1` (`check-design-tokens` + computed DOM box check) |
| `CRIT-02` | CRITICAL | `VideoPlayer.vue` LL-HLS per-segment `401` (no `xhrSetup`), CSP missing `worker-src`, WHEP/HLS races, hair-trigger ICE fallback & 15m stall | [VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue#L154-L324), [nginx.conf](file:///d:/anothervms/apps/web-dashboard/nginx.conf#L14) | **P0.2** | `G-P0.2` (unit + LL-HLS segment XHR auth test) |
| `CRIT-03` | CRITICAL | Transcode Check 5 double-adds `chunk.startOffsetSec` on chunks `k >= 1` | [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L717-L722) | **P1.1** | `G-P1.1` (multi-chunk Check 5 offset unit test) |
| `CRIT-04` | CRITICAL | Cleartext leaked password & tokens committed as split literals in `scripts/scan-secrets.mjs` | [scan-secrets.mjs](file:///d:/anothervms/scripts/scan-secrets.mjs#L18-L22) | **P0.3** | `G-P0.3` (`node scripts/scan-secrets.mjs` + SHA-256 self-test) |
| `CRIT-05` | CRITICAL | `/internal/mediamtx/auth` 64 MiB Argon2id OOM DoS, spoofable rate-limit key, missing webhook secret & open MediaMTX `:9997` API | [internal.ts](file:///d:/anothervms/apps/api-server/src/routes/internal.ts#L41-L141), [mediamtx.yml](file:///d:/anothervms/services/media-engine/mediamtx.yml#L25-L33) | **P0.3** | `G-P0.3` (semaphore cap `503` + `429` + `:9997` `401` test) |
| `CRIT-06` | CRITICAL | Broken fresh Docker Compose build (`recorder` `FROM vms-transcode-worker`), `libsvtav1-0`/`libnpp`, `feldjaeger` image, `COPY dist/`, `nginx` `:80`, UID `1000` vs `10001`, `depends_on` races | [Dockerfile.ffmpeg](file:///d:/anothervms/services/media-engine/Dockerfile.ffmpeg), [Dockerfile.worker](file:///d:/anothervms/apps/api-server/Dockerfile.worker), [recorder/Dockerfile](file:///d:/anothervms/services/media-engine/recorder/Dockerfile), [docker-compose.yml](file:///d:/anothervms/docker-compose.yml) | **P0.4** | `G-P0.4` (`docker compose config -q` + multi-stage build check) |
| `HIGH-01` | HIGH | `/api/auth/*` & Socket.IO flaws (`Path=/`, no `__Secure-`, hardcoded `7d` `maxAge`, no CSRF/`Origin` or rate-limit on `/refresh`+`/update-password`, unpinned `HS256`, multi-tab wipe, `/update-password` self-lockout, unrevoked sockets) | [auth/routes.ts](file:///d:/anothervms/apps/api-server/src/auth/routes.ts), [auth/service.ts](file:///d:/anothervms/apps/api-server/src/auth/service.ts), [gateway.ts](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts) | **P0.3** | `G-P0.3` & **P5.1** (auth/CSRF/multi-tab/socket revocation suite) |
| `HIGH-02` | HIGH | Primary Bearer `access` JWTs accepted in `?jwt=`/`?token=` URLs + `POST /api/recordings/:id/ticket` mints tickets for missing recordings | [auth/middleware.ts](file:///d:/anothervms/apps/api-server/src/auth/middleware.ts#L52-L80), [recordings.ts](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L198-L225), `auth/media-ticket.ts` | **P0.2** | `G-P0.2` (`?token=<accessJwt>` rejected `401`; missing rec `404`) |
| `HIGH-03` | HIGH | SSRF & ONVIF XML flaws (string-only `outbound.ts`, unchecked `cameras.ts` & SOAP `XAddr`, unbounded `res.text()`, cross-block `<XAddr>` regex, colon-only namespace bug, viewer `/controls`, unthrottled ping) | [outbound.ts](file:///d:/anothervms/apps/api-server/src/security/outbound.ts), [onvif/client.ts](file:///d:/anothervms/apps/api-server/src/onvif/client.ts), [discovery.ts](file:///d:/anothervms/apps/api-server/src/onvif/discovery.ts), [routes/onvif.ts](file:///d:/anothervms/apps/api-server/src/routes/onvif.ts#L257) | **P0.3** | `G-P0.3` & **P5.1** (DNS rebinding, XML default-NS & RBAC tests) |
| `HIGH-04` | HIGH | Unauthenticated `/api/yolo/classes`, viewer leak on `GET /api/config`, filesystem path leaks (`recordings.ts`, `events.ts`), `maskRtspUrl` `#`/`?` leak, plaintext `reset-redis.mjs`, single `GRANT ALL` DB user & exposed prod ports | [yolo.ts](file:///d:/anothervms/apps/api-server/src/routes/yolo.ts), [config.ts](file:///d:/anothervms/apps/api-server/src/routes/config.ts#L245), [credentials.ts](file:///d:/anothervms/apps/api-server/src/crypto/credentials.ts#L120), [docker-compose.yml](file:///d:/anothervms/docker-compose.yml) | **P0.3**, **P0.4**, **P1.4**, **P3.1** | `G-P0.3`, `G-P0.4`, `G-P1.4`, `G-P3.1` |
| `HIGH-05` | HIGH | BullMQ v6 `getWaiting()` no-op, retry double-`FAILED` transition collision, `trigger-probe` race & `requeue` Redis leak/status rejections | [priority.ts](file:///d:/anothervms/apps/api-server/src/transcode/priority.ts#L56), [transcode/worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L80), [stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts#L582), [recordings.ts](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L552) | **P1.3** | `G-P1.3` (`priority.test.ts` + retry & requeue tests) |
| `HIGH-06` | HIGH | Stranded lock-expired `PROBING`/`ENCODING`/`VERIFYING` rows, unkilled `ffmpeg` process groups on shutdown, untimed `consolidator.ts` spawns & `L428` `ER_DUP_ENTRY` `window_index` collision | [enqueue.ts](file:///d:/anothervms/apps/api-server/src/transcode/enqueue.ts#L58), [src/worker.ts](file:///d:/anothervms/apps/api-server/src/worker.ts), [consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L61-L103) | **P1.3** | `G-P1.3` (orphan recovery, process-group kill & consolidator tests) |
| `HIGH-07` | HIGH | `static_cq_cache` never written/invalidated, `cq-search` `initialHint` waste, 10-bit probe encode, `duration*fps` vs `-count_packets`, `vmaf/runner.ts` missing `>1080p` scale/`:n_threads=8`/quoted `log_path` & `Math.max(5)` tolerance, `chunk_id` NULL, missing `recording:status`/`vmaf:progress` | [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts), [vmaf/runner.ts](file:///d:/anothervms/apps/api-server/src/vmaf/runner.ts), [window-selection.ts](file:///d:/anothervms/apps/api-server/src/transcode/window-selection.ts), [cq-search/index.ts](file:///d:/anothervms/apps/api-server/src/cq-search/index.ts) | **P1.1**, **P1.2** | `G-P1.1`, `G-P1.2` (`vmaf/index.test.ts`, `cq-search`, `encoder_commands`) |
| `HIGH-08` | HIGH | `resolveSelectedEncoder` ignores explicit `av1_nvenc`, camera schema non-null defaults, `worker.ts` `0h -> 24h` bug, `retentionGraceHours` vs `rawDeleteGraceSec` mix-up, ignored DB watermarks & `watermark.ts` enqueuing at `critical` | [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L102-L112), [transcode/worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L125-L170), [watermark.ts](file:///d:/anothervms/apps/api-server/src/transcode/watermark.ts#L98-L128) | **P1.2**, **P1.3** | `G-P1.2`, `G-P1.3` (`audit-remediation.test.ts` + `watermark.config.test.ts`) |
| `HIGH-09` | HIGH | Cross-service MySQL UTC mismatch (`db/connection.ts`, `main.py`, `event_dedup.py`), unvalidated query params, missing `detected_at` index, squashed `activity-windows`, `Range`/`/download` bugs | [db/connection.ts](file:///d:/anothervms/apps/api-server/src/db/connection.ts#L16), [recordings.ts](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts), [events.ts](file:///d:/anothervms/apps/api-server/src/routes/events.ts), [main.py](file:///d:/anothervms/services/ai-vision-worker/src/main.py#L40) | **P1.2**, **P1.4** | `G-P1.4` (UTC round-trip, RFC 9110 Range & query validation tests) |
| `HIGH-10` | HIGH | Split-sensor end-to-end breakage (`index.ts:110` boot duplicate RTSP pulls, incomplete `syncCameraSlices`, deletable child slices, ignored child AI toggles, uncropped snapshots) | [index.ts](file:///d:/anothervms/apps/api-server/src/index.ts#L110), `cameras/provisioning.service.ts`, [worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py), [TimelineView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/TimelineView.vue#L872) | **P0.4**, **P2.1**, **P4.3** | `G-P0.4`, `G-P2.1`, `G-P4.3` |
| `HIGH-11` | HIGH | Recorder `supervisor.ts` finalization race outside `fileEventChain`, missing `-segment_atclocktime 1`, unbounded `knownFiles` & orphan camera files in `reconciler.ts` | [supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts), [reconciler.ts](file:///d:/anothervms/services/media-engine/recorder/src/reconciler.ts) | **P2.2** | `G-P2.2` (`supervisor.test.ts` + `reconciler` tests) |
| `HIGH-12` | HIGH | `rtsp-proxy/proxy.py` stripped query strings, broken `Content-Base` track `SETUP`, `rtsps://` plaintext downgrade, unlocked `sendall` + `B023`, empty-password skip, `qop="auth-int"` bug, unlocked `URL_CACHE`, import-time LAN connects | [proxy.py](file:///d:/anothervms/services/media-engine/rtsp-proxy/proxy.py), [test_digest_auth.py](file:///d:/anothervms/services/media-engine/rtsp-proxy/test_digest_auth.py) | **P2.3** | `G-P2.3` (`pytest` + `ruff check` on `rtsp-proxy` = 0 errors) |
| `HIGH-13` | HIGH | `ai-vision-worker` missing `cam:{id}:rev` read, stale `current_recording_id` on events, unlocked `EventDeduplicator` ignoring `EVENT_COOLDOWN_SEC`, ignored DB boot config/`weights`, PyTorch `yolov8n.pt` vs TensorRT `/data/models`, Python 3.14 `uv` failure | [toggle_sync.py](file:///d:/anothervms/services/ai-vision-worker/src/toggle_sync.py), [event_dedup.py](file:///d:/anothervms/services/ai-vision-worker/src/event_dedup.py), [worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py), [detector.py](file:///d:/anothervms/services/ai-vision-worker/src/detector.py), [pyproject.toml](file:///d:/anothervms/services/ai-vision-worker/pyproject.toml) | **P2.4** | `G-P2.4` (`uv run --python 3.12 pytest` + `ruff check`) |
| `HIGH-14` | HIGH | Undefined CSS tokens/classes (`LoginView.vue` `--card`, `--err`, `--go`; `LiveMatrixView.vue` `.ok`, `--border`) | [style.css](file:///d:/anothervms/apps/web-dashboard/src/style.css), [LoginView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LoginView.vue), [LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue) | **P0.1** | `G-P0.1` |
| `HIGH-15` | HIGH | `BboxOverlay.vue` non-reactive `videoWidth`/`videoHeight` misaligning non-16:9 letterbox boxes + unconditional `200ms` idle timer | [BboxOverlay.vue](file:///d:/anothervms/apps/web-dashboard/src/components/BboxOverlay.vue#L88-L215) | **P0.2** | `G-P0.2` (`BboxOverlay` unit test on `4:3` & `2304×2592` metadata) |
| `HIGH-16` | HIGH | `stores/auth.ts` + `services/api.ts` + `stores/socket.ts` orphaned socket on logout/401 & `reconnectionAttempts: 10` wall-monitor give-up | [stores/auth.ts](file:///d:/anothervms/apps/web-dashboard/src/stores/auth.ts), `services/apiClient.ts`, [stores/socket.ts](file:///d:/anothervms/apps/web-dashboard/src/stores/socket.ts) | **P0.2**, **P3.4** | `G-P0.2`, `G-P3.4` |
| `HIGH-17` | HIGH | `TimelineView.vue` playback lockout on `SKIPPED`/`FAILED`/`QUEUED`, `playPreviousSegment`, initial `<video>` `401` race, undisabled `"Mode Mentah"`, `1 GiB` ratio bars, `flex: 1` AI ribbon, `{count}` interpolation bugs, fake equalizer, `captureSnapshot`, missing shortcuts | [TimelineView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/TimelineView.vue), [playback.ts](file:///d:/anothervms/apps/web-dashboard/src/services/playback.ts), [recordings.ts](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L180) | **P4.3** | `G-P4.3` (`playback.test.ts` + `TimelineView` & `i18n.test.ts`) |
| `HIGH-18` | HIGH | `PUT /api/config` destructive section overwrite, `.passthrough()`, missing `.refine()`, missing `DEFAULT_CONFIG` keys, dead `recordAuditLog`, false `"Tamper-evident"` claim & 12+ placebo `system_config` keys | [routes/config.ts](file:///d:/anothervms/apps/api-server/src/routes/config.ts), `config/store.ts`, `modules/config/useSystemConfig.ts` | **P3.1**, **P3.4** | `G-P3.1`, `G-P3.4` |
| `HIGH-19` | HIGH | "The Folder in Configuration" (`Direktori` card 100% placebo, container rootfs/traversal hazard without `/data` `realpath` containment, missing folder browser/breakdown, false `"Pembersihan FIFO darurat"` copy) | `config/storage-dirs.ts`, `StorageWatermarksSection.vue`, `StorageFolderPickerModal.vue` | **P3.2** | `G-P3.2` (symlink/traversal escape tests + browse/validate tests) |
| `HIGH-20` | HIGH | Deceptive/broken Configuration buttons (fake `NVENC` & inverted `AI Priority` switches, static `.pill` VMAF/weights, CPU encoder locked to `p1..p7`, fake `"Sinkronkan"` NTP + `" WIB"`, mixed immediate/deferred saves, `Escape` silent `revertAll()`) | `config/ntp-probe.ts`, `src/views/configuration/**` | **P3.3**, **P3.4** | `G-P3.3`, `G-P3.4` |
| `HIGH-21` | HIGH | Camera CRUD & ONVIF Discovery modal dead-ends (missing ONVIF fields, missing `enabled` toggle forcing `ON DELETE CASCADE`, missing `target_vmaf_p25` & `"Follow Global"` encoder, ignored `isAlreadyAdded`, raw checkboxes, missing dialog ARIA) | `modals/CameraFormModal.vue`, `modals/OnvifDiscoveryModal.vue`, [routes/cameras.ts](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts) | **P2.1**, **P3.3** | `G-P2.1`, `G-P3.3` |
| `HIGH-22` | HIGH | `CameraControlPanel.vue` PTZ `@pointerleave` 4-SOAP hover spam, missing `@pointercancel`/unmount motor-runaway hazard, blocking `confirm()`/`alert()` & unchecked `/reboot` false success | [CameraControlPanel.vue](file:///d:/anothervms/apps/web-dashboard/src/components/CameraControlPanel.vue), [routes/onvif.ts](file:///d:/anothervms/apps/api-server/src/routes/onvif.ts) | **P4.3** | `G-P4.3` |
| `HIGH-23` | HIGH | Frontend RBAC gaps (`/configuration` missing `requiresAdmin`, admin controls exposed to `viewer`s in `AppLayout`, `LiveMatrixView`, `HardwareMonitorView`, `ClassTogglePanel`) | [router/index.ts](file:///d:/anothervms/apps/web-dashboard/src/router/index.ts), [AppLayout.vue](file:///d:/anothervms/apps/web-dashboard/src/components/AppLayout.vue), [LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue), [ClassTogglePanel.vue](file:///d:/anothervms/apps/web-dashboard/src/components/ClassTogglePanel.vue) | **P3.4**, **P4.3** | `G-P3.4`, `G-P4.3` (`router.test.ts` + viewer RBAC E2E) |
| `HIGH-24` | HIGH | Clash of 3 design systems, external Google Fonts, 11 WCAG AA contrast failures, hidden mobile language switcher, `/login` `overflow: hidden` clip, sub-44px targets/missing labels & undocumented `/vmaf -> /live` removal | [index.html](file:///d:/anothervms/apps/web-dashboard/index.html), [style.css](file:///d:/anothervms/apps/web-dashboard/src/style.css), `src/components/ui/*`, `src/views/vmaf/VmafTelemetryView.vue` | **P0.1**, **P4.1**, **P4.2** | `G-P4.1`, `G-P4.2`, `G-P5.3` (`axe` contrast 0 violations) |
| `HIGH-25` | HIGH | Six gamed gate scripts (`check-i18n.mjs` non-greedy `</template>` + exit `0`, `check-design-tokens.mjs` blind to `<style>`, `security-audit.mjs`, `e2e-verifier.mjs`, `clean-clone-test.sh`, `soak-test.mjs`) | [check-i18n.mjs](file:///d:/anothervms/scripts/check-i18n.mjs), [check-design-tokens.mjs](file:///d:/anothervms/scripts/check-design-tokens.mjs), [security-audit.mjs](file:///d:/anothervms/scripts/security-audit.mjs), [e2e-verifier.mjs](file:///d:/anothervms/scripts/e2e-verifier.mjs), [clean-clone-test.sh](file:///d:/anothervms/scripts/clean-clone-test.sh), [soak-test.mjs](file:///d:/anothervms/scripts/soak-test.mjs) | **P4.4**, **P5.2** | `G-P4.4`, `G-P5.2` |
| `HIGH-26` | HIGH | Self-sabotaging Playwright `e2e/vms.spec.ts`, 3 bug-masking unit tests (`audit-remediation`, `priority`, `vmaf/index`), missing ESLint/`oxlint`, omitted `rtsp-proxy` Ruff & broken `db-backed` CI ports | [vms.spec.ts](file:///d:/anothervms/apps/web-dashboard/e2e/vms.spec.ts), [ci.yml](file:///d:/anothervms/.github/workflows/ci.yml), `eslint.config.mjs` | **P1.1**–**P1.3**, **P5.3**, **P5.4** | `G-P5.3`, `G-P5.4` |
| `HIGH-27` | HIGH | Destructive `stop-vms.bat` (`wsl --shutdown`), orphaned `host-ram-publisher.mjs`, `compact-wsl.bat` `/mnt/d` hazard, broken `docker-compose.dev.yml` `sim-cam-*` & env var drift | [start-vms.bat](file:///d:/anothervms/start-vms.bat), [stop-vms.bat](file:///d:/anothervms/stop-vms.bat), [compact-wsl.bat](file:///d:/anothervms/compact-wsl.bat), [host-ram-publisher.mjs](file:///d:/anothervms/scripts/host-ram-publisher.mjs), [docker-compose.dev.yml](file:///d:/anothervms/docker-compose.dev.yml) | **P0.4**, **P5.5** | `G-P0.4`, `G-P5.5` |
| `HIGH-28` | HIGH | Monolithic god-files (`ConfigurationView.vue` 2,989 LOC, `HardwareMonitorView.vue` 1,748 LOC, `TimelineView.vue` 1,518 LOC, `pipeline.ts` 974 LOC, `cameras.ts` 879 LOC) & shallow pass-through modules | `apps/web-dashboard/src/**`, `apps/api-server/src/**` | **P1.1**, **P2.1**, **P3.1**, **P3.4**, **P4.3** | `G-P3.4`, `G-P4.3` |
| `MED-01` | MEDIUM | Fake `HardwareMonitorView` `Export` button, fabricated 60s flatline history, unclamped spline, green dot when offline, `stats.ts` mock camera fallback / `"online"` null GPU lie & hardcoded `"Disk D:"`/`"RTX 4060"` locale strings | [HardwareMonitorView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/HardwareMonitorView.vue), [telemetry.ts](file:///d:/anothervms/apps/web-dashboard/src/stores/telemetry.ts), [stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts), [en.json](file:///d:/anothervms/apps/web-dashboard/src/locales/en.json) | **P4.3** | `G-P4.3` |
| `MED-02` | MEDIUM | Backend perf bottlenecks (`stats.ts` recursive `fsp.stat`, shared `lastCpuMeasure`, unbounded `vmaf_probe_logs`, per-row `GET /api/cameras` decryption, 4 SOAP calls per PTZ click) | [stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts), [cameras.ts](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts#L78-L88), [routes/onvif.ts](file:///d:/anothervms/apps/api-server/src/routes/onvif.ts#L347-L362) | **P3.2**, **P4.3** | `G-P3.2`, `G-P4.3` |
| `MED-03` | MEDIUM | `LiveMatrixView.vue` `1×1..4×4` col labels, fake `"Online"` status (`0 !== false`), non-reactive socket room joins & nested `<button>` HTML/ARIA violations | [LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue), [AppLayout.vue](file:///d:/anothervms/apps/web-dashboard/src/components/AppLayout.vue#L129) | **P4.3** | `G-P4.3` |
| `MED-04` | MEDIUM | Miscentered `.sv` floating Save Bar (`left: calc(50% + 134px)` ignoring `.cfg-left`) | `ConfigurationShell.vue` ([ConfigurationView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/ConfigurationView.vue#L2842)) | **P3.4** | `G-P3.4` |
| `MED-05` | MEDIUM | `ui/Button.vue` ignored `size` prop, hover-only Fullscreen button & missing modal focus traps | [Button.vue](file:///d:/anothervms/apps/web-dashboard/src/components/ui/Button.vue), [VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue#L54), `modals/*` | **P4.1** | `G-P4.1` |
| `MED-06` | MEDIUM | `priority.ts:33` `size` formula spec-vs-prose drift without `DECISIONS.md` entry | [DECISIONS.md](file:///d:/anothervms/docs/DECISIONS.md) (`D-011`), [priority.ts](file:///d:/anothervms/apps/api-server/src/transcode/priority.ts#L33) | **P1.3** | `G-P1.3` |
| `MED-07` | MEDIUM | `confidence_threshold` `1.0` vs `0.95`, duplicate `/api/events/probes`, dead `"operator"` socket role & missing `X-Forwarded-For` on `/socket.io/` | [cameras.ts](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts), [events.ts](file:///d:/anothervms/apps/api-server/src/routes/events.ts#L61-L75), [gateway.ts](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts#L63), [nginx.conf](file:///d:/anothervms/apps/web-dashboard/nginx.conf#L85-L91) | **P0.2**, **P0.3**, **P1.4** | `G-P0.2`, `G-P0.3`, `G-P1.4` |
| `MED-08` | MEDIUM | Unpinned Docker installs/tags (`uv pip install`, `rtsp-proxy` `pip install`, `mediamtx:latest`) & missing container healthchecks | [ai-vision-worker/Dockerfile](file:///d:/anothervms/services/ai-vision-worker/Dockerfile), [rtsp-proxy/Dockerfile](file:///d:/anothervms/services/media-engine/rtsp-proxy/Dockerfile), [docker-compose.yml](file:///d:/anothervms/docker-compose.yml#L60) | **P0.4** | `G-P0.4` |
| `LOW-01` | LOW | 78 scripts in `scripts/` (including source-clobbering `.cjs` scripts) + personal-path `e2e/test_*.cjs` files | `scripts/*`, `apps/web-dashboard/e2e/test_*.cjs` | **P5.5** | `G-P5.5` |
| `LOW-02` | LOW | Root audit `.md`/`.png`/`configuration-export.html` clutter, duplicate `docs/3_VMS_BUILD_SPEC.md`, duplicate `tests/rtsp_proxy.py` & git-tracked `yolov8n.pt`/`.onnx` | Repo root, [.gitignore](file:///d:/anothervms/.gitignore#L53), `docs/`, `tests/` | **P5.5** | `G-P5.5` |
| `LOW-03` | LOW | Orphaned dead code (`ui/Card*.vue`, `src/app.ts`, `vmaf/index.ts`, `recorder/src/crypto.ts`, dead `recordAuditLog`, dead `export_engine`) | `ui/Card*.vue`, `src/app.ts`, `recorder/src/crypto.ts`, `detector.py` | **P0.3**, **P2.4**, **P3.1**, **P4.1** | `G-P4.1` (`knip` / zero-unused check) |
| `LOW-04` | LOW | `dotenv@17` promotional banner polluting structured stdout logs | [index.ts](file:///d:/anothervms/apps/api-server/src/index.ts#L12-L14), [worker.ts](file:///d:/anothervms/apps/api-server/src/worker.ts#L12-L14), [connection.ts](file:///d:/anothervms/apps/api-server/src/db/connection.ts#L5-L7), [client.ts](file:///d:/anothervms/apps/api-server/src/redis/client.ts#L5-L7), [migrations.integration.test.ts](file:///d:/anothervms/apps/api-server/src/db/migrations.integration.test.ts#L9), [recorder/src/main.ts](file:///d:/anothervms/services/media-engine/recorder/src/main.ts#L7-L8), [recorder.integration.test.ts](file:///d:/anothervms/services/media-engine/recorder/src/recorder.integration.test.ts#L11-L12) | **P5.4** | `G-P5.4` |
| `LOW-05` | LOW | Missing `docs/ARCHITECTURE.md` & `docs/RUNBOOK.md` + undocumented scope-creep ADRs | [DECISIONS.md](file:///d:/anothervms/docs/DECISIONS.md), `docs/ARCHITECTURE.md`, `docs/RUNBOOK.md` | **P5.5** | `G-P5.5` |

---

## 3. Phased Implementation Blueprint (Phases 0–5)

---

### Phase 0 — Emergency P0 Visual, Live Streaming, Critical Security & Docker Build Graph

**Objective**: Restore live bounding-box overlay sizing and Tailwind v4 utilities across the entire SPA (`CRIT-01`), fix LL-HLS per-segment `401` failures and WebRTC/Bbox races using scoped stream tickets (`CRIT-02`, `HIGH-02`, `HIGH-15`), close active secret/Argon2-OOM/CSRF/SSRF/XML vulnerabilities (`CRIT-04`, `CRIT-05`, `HIGH-01`, `HIGH-03`, `HIGH-04`), and make `docker compose build` reproducible and rootless from a clean checkout (`CRIT-06`, `MED-08`).

---

#### Task P0.1 — Fix Tailwind v4 `@layer base` Collision, Missing CSS Tokens & Login Scroll Clipping (`CRIT-01`, `HIGH-14`, `HIGH-24`)

- **Target Files**:
  - [style.css](file:///d:/anothervms/apps/web-dashboard/src/style.css#L5-L241)
  - [LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue#L117-L120), [L275-L317](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue#L275-L317), [L465-L473](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue#L465-L473)
- **Implementation Steps**:
  1. In [style.css](file:///d:/anothervms/apps/web-dashboard/src/style.css#L47-L57) (`:root`), [L109-L118](file:///d:/anothervms/apps/web-dashboard/src/style.css#L109-L118) (`@media (prefers-color-scheme: dark)`), and [L159-L168](file:///d:/anothervms/apps/web-dashboard/src/style.css#L159-L168) (`:root[data-theme="dark"], .dark`), define the missing custom properties referenced by [LoginView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LoginView.vue#L292-L538) and [LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue#L469), and raise dark-mode `--fa` from `#85857f` to `#9e9e97` (`≥ 4.6:1` on dark surfaces).
  2. Wrap all global element resets ([style.css](file:///d:/anothervms/apps/web-dashboard/src/style.css#L172-L236)) inside `@layer base { ... }` so Tailwind v4 `@layer utilities` (`w-full`, `h-full`, `p-3`, `px-3.5`, `bg-*`, `data-[state=checked]:bg-*`) always win by cascade layer order.
  3. Replace the global bare `svg { width: 17px; height: 17px; ... }` rule with a scoped selector targeting chrome icon slots only (`.ico svg, .nav svg, .crumb svg, .tb svg, .ch svg, .btn-ico svg`), preserving `<svg class="absolute inset-0 w-full h-full">` in [BboxOverlay.vue](file:///d:/anothervms/apps/web-dashboard/src/components/BboxOverlay.vue#L9-L13).
  4. Replace `body { overflow: hidden; }` ([style.css](file:///d:/anothervms/apps/web-dashboard/src/style.css#L196)) with `overflow-y: auto;` on `body` while scoping `overflow: hidden;` strictly to `.app-shell` in [AppLayout.vue](file:///d:/anothervms/apps/web-dashboard/src/components/AppLayout.vue) so `/login` scrolls cleanly on landscape mobile, 360px viewports, and 200% zoom.
  5. In [LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue#L117), replace undefined `class="ok"` with `class="pill ok"`, replace `var(--border)` (`L469`) with `var(--line)`, and delete the orphaned `.grid-picker` / `.grid-btn` / `.filter-btn` CSS block (`L275-317`).

```css
/* apps/web-dashboard/src/style.css — Token Additions (:root + dark blocks) & @layer base Reset */
:root {
  /* Append inside :root Legacy & Semantic Aliases (lines 48-57) */
  --card: var(--raised);
  --err: var(--crit);
  --go: var(--ac);
  --border: var(--line);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --fa: #9e9e97;
    --card: var(--raised);
    --err: var(--crit);
    --go: var(--ac);
    --border: var(--line);
  }
}

:root[data-theme="dark"], .dark {
  --fa: #9e9e97;
  --card: var(--raised);
  --err: var(--crit);
  --go: var(--ac);
  --border: var(--line);
}

@layer base {
  *, *::before, *::after {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }

  html, body, #app {
    min-height: 100%;
  }

  html {
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    padding-top: env(safe-area-inset-top, 0px);
    padding-bottom: env(safe-area-inset-bottom, 0px);
    scroll-padding-top: env(safe-area-inset-top, 0px);
    overflow-x: hidden;
  }

  body {
    background: var(--bg);
    color: var(--tx);
    font: 500 var(--fs-md)/1.5 var(--f);
    font-variant-numeric: tabular-nums;
    overflow-y: auto;
  }

  h1, h2, h3 {
    text-wrap: balance;
  }

  p {
    text-wrap: pretty;
  }

  button {
    font: inherit;
    color: inherit;
    background: none;
    border: 0;
    cursor: pointer;
  }

  :focus-visible {
    outline: 2px solid var(--iris);
    outline-offset: 2px;
  }
}

/* Scoped strictly to Quantis shell icon containers — never bare svg */
:where(.ico, .nav, .crumb, .tb, .ch, .btn-ico) > svg {
  display: block;
  width: 17px;
  height: 17px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  flex-shrink: 0;
}
```

---

#### Task P0.2 — Scoped Stream Tickets, CSP `worker-src`, Resilient `VideoPlayer.vue` & Reactive `BboxOverlay.vue` (`CRIT-02`, `HIGH-02`, `HIGH-15`, `HIGH-16`, `MED-07`)

- **Target Files**:
  - `apps/api-server/src/auth/media-ticket.ts` (new deepened `MediaTicketService` module)
  - [auth/middleware.ts](file:///d:/anothervms/apps/api-server/src/auth/middleware.ts#L52-L80)
  - [routes/recordings.ts](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L198-L225)
  - [routes/cameras.ts](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts) (`POST /api/cameras/:id/stream-ticket`)
  - [nginx.conf](file:///d:/anothervms/apps/web-dashboard/nginx.conf#L14-L112)
  - [VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue#L105-L335)
  - [BboxOverlay.vue](file:///d:/anothervms/apps/web-dashboard/src/components/BboxOverlay.vue#L80-L215)
- **Implementation Steps**:
  1. **Create `MediaTicketService` (`apps/api-server/src/auth/media-ticket.ts`)**:
     - Sign HS256-pinned `typ: "media_ticket"` (for `recId`) and `typ: "stream_ticket"` (for `camId` + `streamPath`, `120s` TTL) embedding the user's current `sessionGen` counter (`auth:session_gen:${userId}` in Redis, incremented on logout or password change) so revoked sessions cannot stream.
     - Remove `?token=<accessJwt>` support from [auth/middleware.ts](file:///d:/anothervms/apps/api-server/src/auth/middleware.ts#L68-L79) — query-authenticated media requests MUST present `?ticket=` (`typ: "media_ticket"`).
     - Fix `POST /api/recordings/:id/ticket` ([recordings.ts](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L210-L224)) to return `404` when `durRows.length === 0`.
     - Add `POST /api/cameras/:id/stream-ticket` (`authenticateToken`) verifying the camera exists and `enabled === 1` (`archived_at IS NULL`), resolving the root stream path (`cam${row.parent_camera_id ?? row.id}`), and returning `{ ticket, streamPath, expiresInSec: 120 }`.

```typescript
// apps/api-server/src/auth/media-ticket.ts
import jwt from "jsonwebtoken";
import { getJwtSecret, type UserPayload } from "./service.js";
import { getRedisClient } from "../redis/client.js";

export interface StreamTicketClaims extends UserPayload {
  typ: "stream_ticket";
  purpose: "live_stream";
  camId: number;
  streamPath: string;
  gen: number;
}

export interface RecordingTicketClaims extends UserPayload {
  typ: "media_ticket";
  purpose: "media_stream";
  recId: number;
  gen: number;
}

export async function getUserSessionGen(userId: number): Promise<number> {
  const redis = getRedisClient();
  const raw = await redis.get(`auth:session_gen:${userId}`);
  return raw ? Number(raw) || 0 : 0;
}

export async function bumpUserSessionGen(userId: number): Promise<number> {
  const redis = getRedisClient();
  return redis.incr(`auth:session_gen:${userId}`);
}

export async function issueRecordingTicket(
  user: UserPayload,
  recordingId: number,
  durationSec: number
): Promise<{ ticket: string; expiresInSec: number }> {
  const gen = await getUserSessionGen(user.userId);
  const expiresInSec = Math.max(120, Math.min(21600, Math.ceil(durationSec * 2) + 120));
  const ticket = jwt.sign(
    {
      userId: user.userId,
      username: user.username,
      role: user.role,
      recId: recordingId,
      gen,
      typ: "media_ticket",
      purpose: "media_stream",
    },
    getJwtSecret(),
    { algorithm: "HS256", expiresIn: expiresInSec }
  );
  return { ticket, expiresInSec };
}

export async function issueLiveStreamTicket(
  user: UserPayload,
  cameraId: number,
  streamPath: string,
  ttlSec = 120
): Promise<{ ticket: string; expiresInSec: number }> {
  const gen = await getUserSessionGen(user.userId);
  const expiresInSec = Math.max(30, Math.min(300, Math.floor(ttlSec)));
  const ticket = jwt.sign(
    {
      userId: user.userId,
      username: user.username,
      role: user.role,
      camId: cameraId,
      streamPath,
      gen,
      typ: "stream_ticket",
      purpose: "live_stream",
    },
    getJwtSecret(),
    { algorithm: "HS256", expiresIn: expiresInSec }
  );
  return { ticket, expiresInSec };
}

export async function verifyRecordingTicket(
  ticket: string,
  expectedRecordingId: number
): Promise<UserPayload | null> {
  try {
    const decoded = jwt.verify(ticket, getJwtSecret(), {
      algorithms: ["HS256"],
    }) as RecordingTicketClaims;
    if (decoded.typ !== "media_ticket" || decoded.purpose !== "media_stream") return null;
    if (Number(decoded.recId) !== Number(expectedRecordingId)) return null;
    const currentGen = await getUserSessionGen(Number(decoded.userId));
    if (Number(decoded.gen ?? 0) !== currentGen) return null;
    return {
      userId: Number(decoded.userId),
      username: String(decoded.username),
      role: decoded.role === "admin" ? "admin" : "viewer",
    };
  } catch {
    return null;
  }
}

export async function verifyLiveStreamTicket(
  ticket: string,
  expectedStreamPath: string
): Promise<UserPayload | null> {
  try {
    const decoded = jwt.verify(ticket, getJwtSecret(), {
      algorithms: ["HS256"],
    }) as StreamTicketClaims;
    if (decoded.typ !== "stream_ticket" || decoded.purpose !== "live_stream") return null;
    if (decoded.streamPath !== expectedStreamPath) return null;
    const currentGen = await getUserSessionGen(Number(decoded.userId));
    if (Number(decoded.gen ?? 0) !== currentGen) return null;
    return {
      userId: Number(decoded.userId),
      username: String(decoded.username),
      role: decoded.role === "admin" ? "admin" : "viewer",
    };
  } catch {
    return null;
  }
}
```

  2. **Update [nginx.conf](file:///d:/anothervms/apps/web-dashboard/nginx.conf#L14-L112)**:
     - Add `worker-src 'self' blob:; frame-ancestors 'self'; object-src 'none'; base-uri 'self';` and `Permissions-Policy "camera=(), microphone=(), geolocation=()" always;` across the server block and `/index.html`, `/assets/`, and `/` locations (and remove `https://fonts.googleapis.com` / `https://fonts.gstatic.com` once self-hosted fonts land in Task P4.1).
     - Add `proxy_set_header X-Real-IP $remote_addr;` and `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` to `location /socket.io/` (`L85-91`) and `location /stream/webrtc/` (`L106-112`).
     - Change `listen 80;` (`L7`) to `listen 8080;` for rootless `nginxinc/nginx-unprivileged:1.27-alpine` (Task P0.4).

  3. **Fix [VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue#L105-L335)**:
     - Introduce a monotonically incrementing `let streamGen = 0` + `AbortController` invalidated on `stopAll()` and `onUnmounted()`. Every async `await` in `startWhep` and `startHls` checks `if (gen !== streamGen) return;` before touching `pc`, `hls`, `videoRef.value`, or scheduling timers — preventing post-unmount stream resurrection.
     - Mint/refresh a scoped `stream_ticket` (`POST /api/cameras/${props.cameraId}/stream-ticket`, renewed proactively at `90s` TTL) instead of passing `authStore.token` in `?jwt=`.
     - Configure `hls.js` with `xhrSetup(xhr, url)` calling `xhr.open("GET", attachTicketQuery(url, path), true)` (since `hls.js` `XhrLoader` invokes `xhrSetup` with `readyState === 0` before `xhr.open` and ignores return values) plus `fetchSetup(ctx, init)` returning `new Request(attachTicketQuery(ctx.url, path), init)` so every rendition sub-playlist (`video1_stream.m3u8`) and LL-HLS fMP4 part (`video1_part*.mp4`) request carries a fresh `?ticket=` on same-origin `/stream/hls/${path}/`.
     - Replace hair-trigger ICE `"disconnected"` teardown (`L260`) with a `5_000ms` recovery timer (only falling back to HLS if `pc.iceConnectionState` stays `"disconnected"` after 5s or enters `"failed"`).
     - On fatal `Hls.Events.ERROR`, call `hls.recoverMediaError()` once for media errors; otherwise `hls.destroy()` and schedule bounded exponential-backoff reconnect (`1s -> 2s -> 4s -> 8s -> 15s` cap, periodically re-probing WHEP every 60s so wall monitors recover WebRTC + AI boxes automatically).
     - Read `iceServers` from `uiPublic.stunServer` (`[]` when empty for air-gapped LANs) and use `objectFit: "contain"` instead of `"fill"` unless vertical split-crop transform is active.

```typescript
// apps/web-dashboard/src/components/VideoPlayer.vue — Generation-Guarded WHEP + LL-HLS Ticket Auth
let streamGen = 0;
let activeAbort: AbortController | null = null;
let iceDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let ticketRefreshTimer: ReturnType<typeof setInterval> | null = null;
let activeStreamTicket = "";
let retryAttempt = 0;
let nativeMetadataHandler: (() => void) | null = null;

async function refreshStreamTicket(camId: number, signal?: AbortSignal): Promise<string> {
  const data = await apiClient.request<{ ticket: string; expiresInSec: number }>(
    `/api/cameras/${camId}/stream-ticket`,
    { method: "POST", signal }
  );
  activeStreamTicket = data.ticket;
  return data.ticket;
}

function attachTicketQuery(rawUrl: string, expectedPath: string): string {
  const u = new URL(rawUrl, window.location.origin);
  if (u.origin === window.location.origin && u.pathname.startsWith(`/stream/hls/${expectedPath}/`)) {
    u.searchParams.set("ticket", activeStreamTicket);
    return `${u.pathname}${u.search}`;
  }
  return rawUrl;
}

function createTicketAuthenticatedHls(HlsCtor: typeof import("hls.js").default, path: string) {
  return new HlsCtor({
    enableWorker: true,
    lowLatencyMode: true,
    liveSyncDurationCount: 1,
    liveMaxLatencyDurationCount: 2,
    maxBufferLength: 1,
    maxMaxBufferLength: 2,
    backBufferLength: 0,
    highBufferWatchdogPeriod: 1,
    liveDurationInfinity: true,
    xhrSetup(xhr: XMLHttpRequest, url: string) {
      xhr.open("GET", attachTicketQuery(url, path), true);
    },
    fetchSetup(context: { url: string }, initParams: RequestInit) {
      return new Request(attachTicketQuery(context.url, path), initParams);
    },
  });
}

function scheduleStreamReconnect(path: string, gen: number): void {
  if (gen !== streamGen) return;
  const delayMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(retryAttempt, 4)));
  retryAttempt++;
  reconnectTimer = setTimeout(() => {
    if (gen !== streamGen) return;
    if (!props.forceHls && retryAttempt % 4 === 0) {
      void startWhep(path);
    } else {
      void startHls(path);
    }
  }, delayMs);
}
```

  4. **Fix [BboxOverlay.vue](file:///d:/anothervms/apps/web-dashboard/src/components/BboxOverlay.vue#L80-L215)**:
     - Track `intrinsicWidth = ref(1920)` and `intrinsicHeight = ref(1080)` updated via `watch(() => props.videoElement, ...)` attaching `loadedmetadata` and `resize` listeners on the `<video>` element (reading `el.videoWidth` / `el.videoHeight` immediately if `el.readyState >= 1`), so `videoRect` recomputes accurately on `4:3` and `2304×2592` streams.
     - Replace the unconditional `200ms` `setInterval` (`L105-107`) with a demand-driven single-shot `setTimeout` armed only when `props.boxes?.length && !props.isHls` (`1005ms - age`), eliminating idle timer wakeups across 16-tile wall matrices.

```typescript
// apps/web-dashboard/src/components/BboxOverlay.vue — Reactive Intrinsic Video Dimensions
const intrinsicWidth = ref<number>(1920);
const intrinsicHeight = ref<number>(1080);

const syncVideoDimensions = () => {
  const el = props.videoElement;
  if (el && el.videoWidth > 0 && el.videoHeight > 0) {
    intrinsicWidth.value = el.videoWidth;
    intrinsicHeight.value = el.videoHeight;
  }
};

watch(
  () => props.videoElement,
  (newEl, oldEl) => {
    if (oldEl) {
      oldEl.removeEventListener("loadedmetadata", syncVideoDimensions);
      oldEl.removeEventListener("resize", syncVideoDimensions);
    }
    if (newEl) {
      syncVideoDimensions();
      newEl.addEventListener("loadedmetadata", syncVideoDimensions);
      newEl.addEventListener("resize", syncVideoDimensions);
    }
  },
  { immediate: true }
);
```

---

#### Task P0.3 — Critical Security Remediation: SHA-256 Secret Scanner, Argon2 Semaphore, MediaMTX `:9997` Auth, Cookie/CSRF/Grace & DNS-Resolving SSRF/XML (`CRIT-04`, `CRIT-05`, `HIGH-01`, `HIGH-03`, `HIGH-04`, `LOW-03`)

- **Target Files**:
  - [scan-secrets.mjs](file:///d:/anothervms/scripts/scan-secrets.mjs)
  - `apps/api-server/src/auth/semaphore.ts` (new bounded concurrency limiter)
  - [routes/internal.ts](file:///d:/anothervms/apps/api-server/src/routes/internal.ts), [mediamtx.yml](file:///d:/anothervms/services/media-engine/mediamtx.yml), [mediamtx/client.ts](file:///d:/anothervms/apps/api-server/src/mediamtx/client.ts)
  - [auth/routes.ts](file:///d:/anothervms/apps/api-server/src/auth/routes.ts), [auth/service.ts](file:///d:/anothervms/apps/api-server/src/auth/service.ts), [sockets/gateway.ts](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts), [app.ts](file:///d:/anothervms/apps/api-server/src/app.ts)
  - `apps/api-server/src/security/outbound-guard.ts` (replaces [security/outbound.ts](file:///d:/anothervms/apps/api-server/src/security/outbound.ts))
  - [onvif/client.ts](file:///d:/anothervms/apps/api-server/src/onvif/client.ts), [onvif/discovery.ts](file:///d:/anothervms/apps/api-server/src/onvif/discovery.ts), [routes/onvif.ts](file:///d:/anothervms/apps/api-server/src/routes/onvif.ts#L257), [routes/yolo.ts](file:///d:/anothervms/apps/api-server/src/routes/yolo.ts), [crypto/credentials.ts](file:///d:/anothervms/apps/api-server/src/crypto/credentials.ts#L120-L134)
  - Delete dead [services/media-engine/recorder/src/crypto.ts](file:///d:/anothervms/services/media-engine/recorder/src/crypto.ts) (`LOW-03`) and update [scripts/reset-redis.mjs](file:///d:/anothervms/scripts/reset-redis.mjs) to encrypt RTSP URLs with `CREDENTIAL_KEY`.

- **Step 1 — Replace Cleartext Literals in [scan-secrets.mjs](file:///d:/anothervms/scripts/scan-secrets.mjs) with Exact SHA-256 Digests (`CRIT-04`)**:
  - Store only `{ length, sha256 }` pairs of historically leaked credentials/tokens and hash candidate alphanumeric windows (`/[A-Za-z0-9!@#$%^&*_-]{10,64}/g`), plus rotate physical camera/admin passwords on any environment that used those credentials.

```javascript
#!/usr/bin/env node
// scripts/scan-secrets.mjs — Zero-Cleartext SHA-256 Denylist + High-Signal Secret Scanner
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";

const LEAKED_DIGESTS = [
  { length: 11, sha256: "721b431c6ff96bf97a713bf9763d968b4f0f826cffaf516ccfddc9f069b7f2e7" },
  { length: 36, sha256: "48a3182faf7e248631c8af76634090eb40f5e45a7fc58a673bbe9f1f37f6f48c" },
  { length: 36, sha256: "7edfc74ffa423f655d591f7eb6d1c3a2827dd2c864470adf16bce71038109b77" },
];

const DIGEST_MAP = new Map(LEAKED_DIGESTS.map((d) => [d.sha256, d.length]));
const CANDIDATE_LENGTHS = [...new Set(LEAKED_DIGESTS.map((d) => d.length))];

const PATTERNS = [
  { name: "private key", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { name: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: "OpenAI key", re: /\bsk-[A-Za-z0-9]{32,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "RTSP inline credentials", re: /\brtsps?:\/\/[^/\s:@]+:[^@\s*]{3,}@[^/\s]+/i },
];

const ALLOW_FILES = new Set([".env.example"]);

const TOKEN_RUN_RE = /[A-Za-z0-9!@#$%^&*_-]{11,}/g;

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function scanLineForDigests(line) {
  for (const match of line.matchAll(TOKEN_RUN_RE)) {
    const run = match[0];
    for (const len of CANDIDATE_LENGTHS) {
      if (run.length < len) continue;
      for (let i = 0; i <= run.length - len; i++) {
        const digest = sha256Hex(run.slice(i, i + len));
        if (DIGEST_MAP.has(digest)) {
          return digest.slice(0, 12);
        }
      }
    }
  }
  return null;
}

function listTracked() {
  const out = execFileSync("git", ["ls-files", "-z"], { encoding: "buffer" });
  return out.toString("utf8").split("\0").filter(Boolean);
}

const args = process.argv.slice(2);
const files = (args.length > 0 ? args : listTracked()).filter((f) => !ALLOW_FILES.has(f));

const findings = [];
for (const file of files) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    continue;
  }
  if (text.includes("\0")) continue;
  const lines = text.split(/\r?\n/);
  lines.forEach((line, idx) => {
    const matchedDigest = scanLineForDigests(line);
    if (matchedDigest) {
      findings.push({ file, line: idx + 1, name: `denylisted credential digest (${matchedDigest}…)` });
    }
    for (const { name, re } of PATTERNS) {
      if (re.test(line)) {
        findings.push({ file, line: idx + 1, name });
      }
    }
  });
}

if (findings.length > 0) {
  console.error("[scan-secrets] Secret hygiene violation(s) detected:");
  for (const f of findings) {
    console.error(`  - ${f.file}:${f.line} -> ${f.name}`);
  }
  process.exit(1);
}
```

- **Step 2 — Harden `/internal/mediamtx/auth` & Lock Down MediaMTX `:9997` (`CRIT-05`)**:
  - In [mediamtx.yml](file:///d:/anothervms/services/media-engine/mediamtx.yml#L25-L33), remove `action: api` from `authHTTPExclude` (keep only internal localhost health if needed, or empty `authHTTPExclude: []`) and set `authHTTPAddress: http://mtx_hook:${MEDIAMTX_AUTH_SECRET}@api-server:3000/internal/mediamtx/auth` (using MediaMTX env override `MTX_AUTHHTTPADDRESS` in `docker-compose.yml`).
  - Update [mediamtx/client.ts](file:///d:/anothervms/apps/api-server/src/mediamtx/client.ts#L50-L53) to authenticate against `:9997` with `Basic base64("internal_api:" + process.env.MEDIAMTX_AUTH_SECRET)`.
  - Create `AsyncSemaphore` (`apps/api-server/src/auth/semaphore.ts`, `maxConcurrent = 4`, `maxQueue = 16`, throwing `SemaphoreFullError` → `503`) shared by `/internal/mediamtx/auth`, `/api/auth/login`, and `/api/auth/update-password`.
  - In [routes/internal.ts](file:///d:/anothervms/apps/api-server/src/routes/internal.ts):
    1. Verify the caller itself presented `Authorization: Basic base64("mtx_hook:" + internalSecret)` on the HTTP webhook request before trusting `req.body.ip`.
    2. Accept `action === "api"` ONLY when `safeSecretCompare(password, internalSecret)` succeeds.
    3. Verify `?ticket=` via `verifyLiveStreamTicket(ticket, streamPath)` (`O(1)` HMAC + single Redis `GET`, no Argon2).
    4. For RTSP Basic-auth clients (`user` + `password`), enforce a strict **per-client-IP failure rate limiter** (`20 failures / 60s` in Redis `ratelimit:mtx-fail:${clientIp}`, fail-closed), check a `30s` positive verification cache (`mtx:basic_ok:${hmacSha256(internalSecret, user + ":" + password)}`), and acquire `argon2Semaphore` before calling `verifyPassword()`.

```typescript
// apps/api-server/src/auth/semaphore.ts
export class SemaphoreFullError extends Error {
  constructor() {
    super("Authentication worker queue is full");
    this.name = "SemaphoreFullError";
  }
}

export class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueue: number
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      if (this.waiters.length >= this.maxQueue) {
        throw new SemaphoreFullError();
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

export const argon2Semaphore = new AsyncSemaphore(4, 16);
```

- **Step 3 — Harden `/api/auth/*`, Multi-Tab Grace Window & Socket.IO Revocation (`HIGH-01`, `MED-07`)**:
  - **Cookie Hardening ([auth/routes.ts](file:///d:/anothervms/apps/api-server/src/auth/routes.ts#L76-L152))**:
    - Helper `refreshCookieName(isSecure)` returns `"__Secure-refreshToken"` when `isSecure` is `true`, else `"refreshToken"`.
    - Cookie options: `{ httpOnly: true, sameSite: "strict", secure: isSecure, path: "/api/auth", maxAge: tokens.refreshExpiresSec * 1000 }` (`TokenPair` in [auth/service.ts](file:///d:/anothervms/apps/api-server/src/auth/service.ts#L14-L18) extended with `refreshExpiresSec: number`).
  - **CSRF / Origin Enforcement**:
    - Remove unused `app.use(express.urlencoded({ extended: true }))` from [app.ts](file:///d:/anothervms/apps/api-server/src/app.ts#L37).
    - Add `requireSameOriginCsrf` middleware to `/api/auth/refresh` and `/api/auth/logout`: verifies `req.headers["x-requested-with"] === "XMLHttpRequest"` AND `req.headers.origin` (if present, or `Referer` origin) matches the configured `WEB_ORIGIN` / `allowedCors` allow-list.
  - **Rate Limiters & Password Rotation**:
    - Add fail-closed `refreshLimiter` (`30 req/60s` per IP) on `/api/auth/refresh` and `passwordUpdateLimiter` (`5 req/60s` per `ip:userId`) + `requireRole("admin")` + `argon2Semaphore` on `/api/auth/update-password`.
    - In `/api/auth/update-password`, after revoking existing refresh tokens and calling `bumpUserSessionGen(userId)`, immediately mint a **new** `generateTokens(req.user!)` pair, set the rotated refresh cookie, and return `{ ok: true, accessToken, expiresIn }` so the active admin tab stays seamlessly authenticated while all other tabs/sockets are revoked!
  - **HS256 Pinning & 5-Second Multi-Tab Refresh Grace ([auth/service.ts](file:///d:/anothervms/apps/api-server/src/auth/service.ts#L228-L275))**:
    - Pass `{ algorithms: ["HS256"] }` to every `jwt.verify()` call.
    - Replace `redis.del(redisKey)` with an atomic Lua check-and-grace script: when tab A rotates `jti`, store the newly minted `TokenPair` (encrypted with `getJwtSecret()` via AES-256-GCM) in `auth:refresh:grace:${userId}:${jti}` with `PX 5000`. If tab B presents the same `jti` within `5000ms`, return that cached `TokenPair` idempotently; only if neither active nor grace key exists does `rotateRefreshToken` trigger full JTI-set breach revocation!
  - **Socket.IO Session Binding ([sockets/gateway.ts](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts#L23-L109))**:
    - Store `socket.data.tokenExp = decoded.exp` and join `socket.join(\`user:${user.userId}\`)`.
    - Export `disconnectUserSockets(userId: number)` called from `/api/auth/logout` (single session or user) and `/api/auth/update-password`.
    - Check `Date.now() / 1000 < socket.data.tokenExp` on incoming client events (`ai:toggle_class`, `join:camera`, `join:system`), remove the dead `user.role !== "operator"` check (`L63`), and verify camera existence (`archived_at IS NULL`) before `socket.join(\`camera:${camId}\`)`.

- **Step 4 — Deepened `OutboundNetworkGuard`, Safe XML Parsing & Endpoint RBAC (`HIGH-03`, `HIGH-04`)**:
  - Implement `apps/api-server/src/security/outbound-guard.ts` using `node:dns/promises` (`lookup(hostname, { all: true, verbatim: true })`) and `node:net` (`BlockList`):

```typescript
// apps/api-server/src/security/outbound-guard.ts
import dns from "node:dns/promises";
import net from "node:net";

export interface DnsAddress {
  address: string;
  family: 4 | 6;
}

export type DnsResolver = (hostname: string) => Promise<DnsAddress[]>;

const INTERNAL_SERVICE_HOSTS = new Set([
  "localhost",
  "mysql",
  "vms-mysql",
  "redis",
  "vms-redis",
  "mediamtx",
  "vms-mediamtx",
  "api-server",
  "vms-api-server",
  "rtsp-proxy",
  "vms-rtsp-proxy",
  "recorder",
  "vms-recorder",
  "transcode-worker",
  "vms-transcode-worker",
  "ai-vision-worker",
  "vms-ai-vision-worker",
  "web-dashboard",
  "vms-web-dashboard",
  "metadata",
  "metadata.google.internal",
  "host.docker.internal",
]);

const BLOCKED_SUBNETS = new net.BlockList();
BLOCKED_SUBNETS.addSubnet("0.0.0.0", 8, "ipv4");
BLOCKED_SUBNETS.addSubnet("127.0.0.0", 8, "ipv4");
BLOCKED_SUBNETS.addSubnet("169.254.0.0", 16, "ipv4");
BLOCKED_SUBNETS.addAddress("100.100.100.200", "ipv4");
BLOCKED_SUBNETS.addAddress("::", "ipv6");
BLOCKED_SUBNETS.addAddress("::1", "ipv6");
BLOCKED_SUBNETS.addSubnet("fe80::", 10, "ipv6");
BLOCKED_SUBNETS.addAddress("fd00:ec2::254", "ipv6");

export function isBlockedIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (cleaned.startsWith("::ffff:")) {
    const mappedV4 = cleaned.slice(7);
    if (net.isIPv4(mappedV4)) {
      return BLOCKED_SUBNETS.check(mappedV4, "ipv4");
    }
  }
  const family = net.isIP(cleaned);
  if (family === 4) return BLOCKED_SUBNETS.check(cleaned, "ipv4");
  if (family === 6) return BLOCKED_SUBNETS.check(cleaned, "ipv6");
  return true;
}

const defaultResolver: DnsResolver = async (hostname) => {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
};

export async function assertSafeOutboundUrl(
  rawUrl: string,
  options: {
    allowedProtocols: string[];
    pinHostIp?: string;
    resolver?: DnsResolver;
  }
): Promise<{ url: URL; resolvedIps: string[] }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Malformed URL");
  }
  if (!options.allowedProtocols.includes(parsed.protocol)) {
    throw new Error(`Unsupported protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || INTERNAL_SERVICE_HOSTS.has(host) || host.endsWith(".internal")) {
    throw new Error(`Blocked outbound host: ${host || "<empty>"}`);
  }
  // Reject ambiguous octal/hex/integer IPv4 encodings (e.g., 2130706433 or 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    throw new Error(`Ambiguous numeric host encoding rejected: ${host}`);
  }

  let resolvedIps: string[];
  if (net.isIP(host)) {
    resolvedIps = [host];
  } else {
    const resolve = options.resolver ?? defaultResolver;
    const records = await resolve(host);
    if (records.length === 0) throw new Error(`Unable to resolve host: ${host}`);
    resolvedIps = records.map((r) => r.address);
  }

  for (const ip of resolvedIps) {
    if (isBlockedIpAddress(ip)) {
      throw new Error(`Outbound target resolves to blocked address: ${ip}`);
    }
    if (options.pinHostIp && ip !== options.pinHostIp) {
      throw new Error(`ONVIF XAddr IP (${ip}) diverges from camera IP (${options.pinHostIp})`);
    }
  }
  return { url: parsed, resolvedIps };
}
```

  - **Safe Bounded ONVIF XML Parsing ([onvif/client.ts](file:///d:/anothervms/apps/api-server/src/onvif/client.ts), [onvif/discovery.ts](file:///d:/anothervms/apps/api-server/src/onvif/discovery.ts))**:
    - Validate and install `fast-xml-parser` (`pnpm --filter @vms/api-server add fast-xml-parser`, verified via `scan_dependencies` / `pnpm audit`), configured with `new XMLParser({ processEntities: false, htmlEntities: false, removeNSPrefix: true, ignoreAttributes: false, parseTagValue: false })`.
    - Read HTTP SOAP responses through a `readResponseTextBounded(res, 512 * 1024)` stream reader so oversized responses abort immediately at `512 KiB` instead of buffering unbounded `await res.text()`.
    - Pin `sanitizeXAddr(rawXAddr, cameraBaseUrl)` via `assertSafeOutboundUrl(rewritten, { allowedProtocols: ["http:", "https:"], pinHostIp: cameraResolvedIp })` so SOAP-returned `<XAddr>` values can never pivot `WS-Security` POSTs to another host or internal Docker container.
    - Escape `irCutFilter` (`"ON" | "OFF" | "AUTO"` allowlist) and guard all PTZ/imaging numeric parameters with `Number.isFinite(val)` inside `onvif/client.ts`.
  - **Missing Auth, RBAC & `maskRtspUrl` Fixes**:
    - Add `yoloRouter.use(authenticateToken)` in [routes/yolo.ts](file:///d:/anothervms/apps/api-server/src/routes/yolo.ts#L4).
    - Add `requireRole("admin")` to `GET /api/onvif/camera/:id/controls` in [routes/onvif.ts](file:///d:/anothervms/apps/api-server/src/routes/onvif.ts#L257) and rate-limit `POST /api/config/test-camera-ping` (`10 req/min`).
    - Fix `maskRtspUrl` in [crypto/credentials.ts](file:///d:/anothervms/apps/api-server/src/crypto/credentials.ts#L120-L134) using regex authority splitting `^(rtsps?:\/\/)(?:[^/@]+@)?([^/?#]+)/i` **before** `new URL()` so passwords containing `#` or `?` (`rtsp://admin:1234#secret@192.168.1.1:554/live`) are always masked to `rtsp://***:***@192.168.1.1:554` and never leaked in plaintext!

```typescript
// apps/api-server/src/crypto/credentials.ts — #/?-Safe maskRtspUrl Replacement
export function maskRtspUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  const match = trimmed.match(/^(rtsps?:\/\/)([^/?#]*@)?([^/?#]+)(\/[^?#]*)?(\?[^#]*)?(#.*)?$/i);
  if (!match) {
    return "rtsp://***:***@invalid-url";
  }
  const [, scheme, userInfo, hostPort, pathname = ""] = match;
  if (!userInfo) {
    return `${scheme}${hostPort}${pathname}`;
  }
  return `${scheme}***:***@${hostPort}${pathname}`;
}
```

---

#### Task P0.4 — Self-Contained Multi-Stage Dockerfiles, Local `Dockerfile.ffmpeg`, Least-Privilege DB & Boot Sync (`CRIT-06`, `HIGH-04`, `HIGH-10`, `HIGH-27`, `MED-08`)

- **Target Files**:
  - [Dockerfile.ffmpeg](file:///d:/anothervms/services/media-engine/Dockerfile.ffmpeg#L69-L86)
  - [apps/api-server/Dockerfile](file:///d:/anothervms/apps/api-server/Dockerfile)
  - [apps/api-server/Dockerfile.worker](file:///d:/anothervms/apps/api-server/Dockerfile.worker)
  - [services/media-engine/recorder/Dockerfile](file:///d:/anothervms/services/media-engine/recorder/Dockerfile)
  - [services/media-engine/rtsp-proxy/Dockerfile](file:///d:/anothervms/services/media-engine/rtsp-proxy/Dockerfile) + `services/media-engine/rtsp-proxy/requirements.txt`
  - [services/ai-vision-worker/Dockerfile](file:///d:/anothervms/services/ai-vision-worker/Dockerfile)
  - [apps/web-dashboard/Dockerfile](file:///d:/anothervms/apps/web-dashboard/Dockerfile)
  - `deploy/mysql-init/00-least-privilege.sh`
  - [docker-compose.yml](file:///d:/anothervms/docker-compose.yml), [docker-compose.dev.yml](file:///d:/anothervms/docker-compose.dev.yml), `services/media-engine/mediamtx.dev.yml`
  - [apps/api-server/src/index.ts](file:///d:/anothervms/apps/api-server/src/index.ts#L110-L125)

- **Implementation Steps**:
  1. **Fix Local [Dockerfile.ffmpeg](file:///d:/anothervms/services/media-engine/Dockerfile.ffmpeg#L69-L78) & Build `vms-ffmpeg-cuda:8.1` Locally (Spec §2 E19 & §9.1)**:
     - In runtime stage (`FROM nvidia/cuda:12.4.1-runtime-ubuntu22.04`), replace nonexistent `libsvtav1-0` with `libsvtav1enc0` and install `libnpp-12-4` (matching `--enable-libnpp` in the builder stage so `scale_npp` / FFmpeg dynamic linking never fails with missing `.so`).
     - In `docker-compose.yml`, add a build-only `ffmpeg-cuda-base` service (`profiles: ["build-base"]`, `image: vms-ffmpeg-cuda:8.1`, `build: { context: ., dockerfile: services/media-engine/Dockerfile.ffmpeg }`) or make `Dockerfile.worker` a multi-stage build directly inheriting the FFmpeg builder stage so `ghcr.io/feldjaeger/ffmpeg-vmaf-cuda:latest` is completely removed.
  2. **Convert All Node & Nginx Dockerfiles to Self-Contained Multi-Stage Builds with UID `10001:10001`**:
     - `apps/api-server/Dockerfile`: Stage 1 (`node:22-bookworm-slim`) runs `pnpm install --frozen-lockfile` + `pnpm --filter @vms/api-server build` + `pnpm --filter @vms/api-server deploy --prod /prod/api-server`; Stage 2 (`node:22-bookworm-slim`) creates `groupadd -g 10001 appuser && useradd -u 10001 -g 10001 -m -s /usr/sbin/nologin appuser`, copies `/prod/api-server` and SQL migrations, sets `USER 10001:10001`.
     - `services/media-engine/recorder/Dockerfile`: Decoupled completely from `vms-transcode-worker:latest`! Stage 1 compiles TypeScript on `node:22-bookworm-slim`; Stage 2 uses `node:22-bookworm-slim` + `apt-get install -y --no-install-recommends ffmpeg ca-certificates`, `USER 10001:10001` (shrinking image size from ~4.5 GB to ~280 MB and fixing clean `docker compose build`).
     - `apps/web-dashboard/Dockerfile`: Stage 1 (`node:22-bookworm-slim`) runs `pnpm install --frozen-lockfile && pnpm --filter @vms/web-dashboard build`; Stage 2 uses `nginxinc/nginx-unprivileged:1.27-alpine` listening on `:8080` (`8080:8080` in compose, zero root privileges).
     - `services/ai-vision-worker/Dockerfile`: Use `uv sync --frozen --no-dev --python 3.12` against committed `uv.lock`, mount `./data:/data` in `docker-compose.yml` so `/data/models` caches TensorRT `.engine` files persistently, and run as `USER 10001:10001`.
     - `services/media-engine/rtsp-proxy/Dockerfile`: Pin `python:3.12-alpine`, install from pinned `requirements.txt` (`cryptography==44.0.2`, `redis==5.2.1`), add TCP `HEALTHCHECK` against `127.0.0.1:8555`, and pin `bluenviron/mediamtx:1.11.3` with healthcheck in `docker-compose.yml`.
  3. **Production Network Isolation & Least-Privilege MySQL Users (`HIGH-04`)**:
     - Remove host `ports:` from `mysql`, `redis`, `api-server`, and MediaMTX `:8554`/`:9997` in production [docker-compose.yml](file:///d:/anothervms/docker-compose.yml) (publishing only `web-dashboard` `8080:8080`, MediaMTX HLS `127.0.0.1:8888:8888` or via Nginx, and WebRTC `8889:8889` + `8189:8189/udp` + `8189:8189/tcp` per Spec §10 item 7).
     - In [docker-compose.dev.yml](file:///d:/anothervms/docker-compose.dev.yml), use `!override` on `ports:` (`127.0.0.1:3306:3306`, `127.0.0.1:6379:6379`, `127.0.0.1:3000:3000`) so Compose never binds duplicate `3306`+`3307` ports, and mount `services/media-engine/mediamtx.dev.yml` defining `cam1..cam3: { source: publisher }` so `sim-cam-1..3` publish cleanly!
     - Mount `deploy/mysql-init/00-least-privilege.sh` into `mysql:/docker-entrypoint-initdb.d/` creating scoped accounts: `vms_api` (migrations + CRUD), `vms_recorder` (`SELECT` on `cameras, system_config`; `SELECT, INSERT, UPDATE` on `recordings`), `vms_transcode` (`SELECT, UPDATE` on `cameras, recordings`; `SELECT, INSERT, UPDATE` on `recording_chunks, vmaf_probe_logs`; `SELECT` on `recording_activity_windows, system_config`), and `vms_ai` (`SELECT` on `cameras, recordings, system_config`; `INSERT, UPDATE` on `recording_activity_windows`; `INSERT` on `ai_detection_events` — zero access to `users`!).
     - Unify `RAW_RETENTION_SEC: ${RAW_RETENTION_SEC:-86400}` and `TEMP_DIR: /data/tmp` across `.env.example` and all services in `docker-compose.yml`.
  4. **Fix Startup Dependency Graph & Split-Camera Boot Sync ([index.ts](file:///d:/anothervms/apps/api-server/src/index.ts#L110-L125))**:
     - Gate `recorder`, `transcode-worker`, and `ai-vision-worker` on `api-server: { condition: service_healthy }` (guaranteeing SQL migrations `001`–`008` have completed before workers query tables), and gate `api-server` on `mediamtx: { condition: service_started }`.
     - Fix the boot sync query in [index.ts](file:///d:/anothervms/apps/api-server/src/index.ts#L110) to exclude split child slices (`AND parent_camera_id IS NULL AND archived_at IS NULL`) and wrap `syncCameraToMediaMTX` in a 5-attempt exponential retry loop (`500ms -> 8s`).

```typescript
// apps/api-server/src/index.ts (lines 108-132 replacement) — Root-Only Camera Boot Sync with Retry
const [enabledRootCameras] = await pool.query<any[]>(
  `SELECT id, rtsp_url_enc
   FROM cameras
   WHERE enabled = 1
     AND parent_camera_id IS NULL
     AND archived_at IS NULL`
);

for (const cam of enabledRootCameras) {
  await redis.set(`cam:${cam.id}:rtsp_url`, Buffer.from(cam.rtsp_url_enc).toString("base64"));
  let synced = false;
  for (let attempt = 1; attempt <= 5 && !synced; attempt++) {
    synced = await syncCameraToMediaMTX(cam.id, true);
    if (!synced && attempt < 5) {
      await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt - 1)));
    }
  }
}
```

#### Phase 0 Verification Gate (`G-P0`)
```bash
node scripts/scan-secrets.mjs
pnpm -r run typecheck && pnpm -r run build
pnpm --filter @vms/api-server test
pnpm --filter @vms/web-dashboard test
docker compose config -q
docker compose -f docker-compose.yml -f docker-compose.dev.yml --profile dev config -q
# [HW] Build local FFmpeg CUDA image and verify filters/encoders:
docker build -f services/media-engine/Dockerfile.ffmpeg -t vms-ffmpeg-cuda:8.1 .
docker run --rm --gpus all --entrypoint /usr/local/bin/check-ffmpeg.sh vms-ffmpeg-cuda:8.1
```

---

### Phase 1 — Transcode Pipeline, VMAF-CUDA Spec Fidelity, BullMQ v6 & Cross-Service UTC

**Objective**: Restore mathematical and Spec §8/§9 fidelity across VMAF probing, verification, static-scene caching, and BullMQ scheduling (`CRIT-03`, `HIGH-05`–`HIGH-09`, `MED-06`, `MED-07`), while standardizing every MySQL/Python/Node timestamp on UTC.

---

#### Task P1.1 — Fix Check 5 Offset Math, Check 4 `-count_packets`, 8-bit Probe vs `pixelFormat` Final Encode & `>1080p` VMAF Scaling (`CRIT-03`, `HIGH-07`, `HIGH-26`)

- **Target Files**:
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L65-L94), [L164-L235](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L164-L235), [L448-L578](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L448-L578), [L686-L766](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L686-L766)
  - `apps/api-server/src/transcode/media-runner.ts`
  - [vmaf/runner.ts](file:///d:/anothervms/apps/api-server/src/vmaf/runner.ts#L135-L255)
  - [cq-search/index.ts](file:///d:/anothervms/apps/api-server/src/cq-search/index.ts#L55-L75)
  - [db/transitions.ts](file:///d:/anothervms/apps/api-server/src/db/transitions.ts), [sockets/gateway.ts](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts#L197-L235)
  - [vmaf/index.test.ts](file:///d:/anothervms/apps/api-server/src/vmaf/index.test.ts#L130-L160)

- **Implementation Steps**:
  1. **Fix Check 5 Per-Chunk Offset Calculation ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L716-L723))**:
     - `chunk.sampleStartSec` returned by `selectProbeWindow` is an **absolute recording offset** (`chunkStartSec + relOffset`). Compute chunk-local `relOffset = chunk.sampleStartSec - chunk.startOffsetSec`, clamp to `maxOffsetInChunk` using a per-chunk `chunkVerifySec`, and add `chunk.startOffsetSec` once.
  2. **Fix `probeMedia` Frame Counting on Fragmented MP4 ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L65-L94))**:
     - Pass `-count_packets` and include `nb_read_packets` in `-show_entries` so fMP4 (`frag_keyframe+empty_moov`) always returns exact video packet/frame counts; pass `referenceFrames: refProbe.frames` directly at `L471` and `L752` (deleting the Spec-violating `Math.round(refProbe.duration * refProbe.fps)` estimate).
  3. **Separate 8-Bit Probe Encodes from `pixelFormat` Final Chunk Encodes ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L164-L235))**:
     - Add `mode: "probe_8bit" | "final"` and `pixelFormat?: "nv12" | "p010le"` to `buildEncoderArgs` and replace `-c:a copy` with `-an` across all encoders (Spec §9.3 & §9.5).
     - When `mode === "probe_8bit"`, always emit 8-bit `nv12` (`scale_cuda=format=nv12`) on NVENC or `-pix_fmt yuv420p` on CPU so `libvmaf_cuda` scores 8-bit 4:2:0 inputs per Spec §2 E7. When `mode === "final"`, apply `compression.pixelFormat` (`p010le` vs `nv12`).
  4. **Upgrade [vmaf/runner.ts](file:///d:/anothervms/apps/api-server/src/vmaf/runner.ts#L135-L234) & Update [vmaf/index.test.ts](file:///d:/anothervms/apps/api-server/src/vmaf/index.test.ts)**:
     - Scale `>1080p` inputs (`width > 1920 || height > 1080`) identically to `1920x1080` on the GPU before VMAF (`format=yuv420p,hwupload_cuda,scale_cuda=1920:1080` on CUDA per Spec §8.4; `scale=1920:1080:flags=bicubic,format=yuv420p` on CPU fallback).
     - Quote `log_path='${escapedLog}'` and append `:n_threads=8` on `libvmaf_cuda` (Spec §9.4).
     - Set default `watchdogTimeoutMs` minimum to `60_000` (`Math.max(60_000, 6 * sampleDurationSec * 1000)` per Spec §2 E6) and set frame-count `tolerance = backend === "cuda" ? 0 : 1` (removing `Math.max(5, ...)`).
  5. **Narrow `lo`/`hi` from `initialHint` in [cq-search/index.ts](file:///d:/anothervms/apps/api-server/src/cq-search/index.ts#L61-L64)** so hinted searches stay `<= 5` probes.
  6. **Insert `recording_chunks` Before `searchCq`** so `vmaf_probe_logs.chunk_id` stores the non-null `recording_chunks.id` on every probe iteration, and publish `recording:status` (from `transitionRecordingStatus`) and `vmaf:progress` (`{ recording_id, phase, percent }`) to Redis → Socket.IO `system` room (`gateway.ts`).

```typescript
// apps/api-server/src/transcode/pipeline.ts — Key Replacements (probeMedia, buildEncoderArgs, Check 5)
export async function probeMedia(
  filePath: string,
  executor?: ProcessExecutor
): Promise<{ duration: number; frames: number; width: number; height: number; size: number; fps: number }> {
  const args = [
    "-v", "error",
    "-count_packets",
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height,nb_frames,nb_read_frames,nb_read_packets,r_frame_rate,avg_frame_rate,duration",
    "-show_entries", "format=duration,size",
    "-of", "json",
    filePath,
  ];

  const stdout = await runCmd("ffprobe", args, 60_000, executor);
  const data = JSON.parse(stdout);
  const stream = data.streams?.[0];
  const format = data.format;

  const duration = parseFloat(format?.duration || stream?.duration || "0");
  const rawFrames =
    stream?.nb_frames ?? stream?.nb_read_frames ?? stream?.nb_read_packets ?? "0";
  const frames = parseInt(String(rawFrames), 10) || 0;
  const width = stream?.width ? parseInt(stream.width, 10) : 0;
  const height = stream?.height ? parseInt(stream.height, 10) : 0;
  const size = format?.size ? parseInt(format.size, 10) : 0;
  let fps = 0;
  const rate = stream?.avg_frame_rate || stream?.r_frame_rate;
  if (rate) {
    const parts = String(rate).split("/");
    if (parts.length === 2 && Number(parts[1]) > 0) fps = Number(parts[0]) / Number(parts[1]);
    else fps = Number(rate) || 0;
  }
  return { duration, frames, width, height, size, fps };
}

export function buildEncoderArgs(options: {
  encoder: string;
  preset: string;
  cqOrCrf: number;
  inputPath: string;
  outputPath: string;
  mode?: "probe_8bit" | "final";
  pixelFormat?: "nv12" | "p010le";
  startOffsetSec?: number;
  durationSec?: number;
}): string[] {
  const {
    encoder,
    preset,
    cqOrCrf,
    inputPath,
    outputPath,
    mode = "final",
    pixelFormat = "nv12",
    startOffsetSec,
    durationSec,
  } = options;
  const gpuPixFmt = mode === "probe_8bit" ? "nv12" : pixelFormat === "p010le" ? "p010le" : "nv12";
  const cpuPixFmt = mode === "probe_8bit" ? "yuv420p" : pixelFormat === "p010le" ? "yuv420p10le" : "yuv420p";

  const args: string[] = ["-hide_banner", "-y", "-loglevel", "warning"];

  if (encoder === "av1_nvenc" || encoder === "hevc_nvenc") {
    args.push("-hwaccel", "cuda", "-hwaccel_output_format", "cuda");
    if (startOffsetSec !== undefined) args.push("-ss", String(startOffsetSec));
    if (durationSec !== undefined) args.push("-t", String(durationSec));
    args.push("-i", inputPath, "-an");
    args.push("-vf", `scale_cuda=format=${gpuPixFmt}`);
    args.push("-c:v", encoder, "-preset", preset, "-tune", "hq", "-rc", "vbr");
    args.push("-cq", String(cqOrCrf), "-b:v", "0", "-spatial-aq", "1", "-temporal-aq", "0", "-g", "120");
    if (encoder === "hevc_nvenc") args.push("-tag:v", "hvc1");
    args.push("-fps_mode", "passthrough", outputPath);
    return args;
  }

  if (startOffsetSec !== undefined) args.push("-ss", String(startOffsetSec));
  if (durationSec !== undefined) args.push("-t", String(durationSec));
  args.push("-i", inputPath, "-an", "-pix_fmt", cpuPixFmt);
  if (encoder === "libx265") {
    args.push("-c:v", "libx265", "-preset", preset, "-crf", String(cqOrCrf), "-tag:v", "hvc1");
  } else {
    args.push("-c:v", "libsvtav1", "-preset", preset, "-crf", String(cqOrCrf));
  }
  args.push("-fps_mode", "passthrough", outputPath);
  return args;
}

// Check 5 per-chunk offset calculation & verification (replacing pipeline.ts lines 716-762):
for (const chunk of chunkResults) {
  const chunkVerifySec = Math.max(1, Math.min(probeSampleSec, Math.floor(chunk.durationSec)));
  const maxOffsetInChunk = Math.max(0, chunk.durationSec - chunkVerifySec);
  const relOffset = Math.max(
    0,
    Math.min(chunk.sampleStartSec - chunk.startOffsetSec, maxOffsetInChunk)
  );
  const absStart = Math.min(
    chunk.startOffsetSec + relOffset,
    Math.max(0, totalDurationSec - chunkVerifySec)
  );
  const refPath = path.join(jobTmpDir, `verify_ref_${chunk.chunkIndex}.mp4`);
  const distPath = path.join(jobTmpDir, `verify_dist_${chunk.chunkIndex}.mp4`);

  await runCmd("ffmpeg", [
    "-hide_banner", "-y", "-loglevel", "warning",
    "-ss", String(absStart),
    "-t", String(chunkVerifySec),
    "-i", rawPath,
    "-map", "0:v:0", "-c", "copy", "-an",
    refPath,
  ], 60_000, executor);

  await runCmd("ffmpeg", [
    "-hide_banner", "-y", "-loglevel", "warning",
    "-ss", String(absStart),
    "-t", String(chunkVerifySec),
    "-i", finalArtifactPath,
    "-map", "0:v:0", "-c", "copy", "-an",
    distPath,
  ], 60_000, executor);

  const refVerifyProbe = await probeMedia(refPath, executor);
  const vmaf = await runVmafWithFallback(distPath, refPath, {
    ffmpegBin: "ffmpeg",
    sampleDurationSec: chunkVerifySec,
    referenceFrames: refVerifyProbe.frames,
    dimensions: { width: refVerifyProbe.width, height: refVerifyProbe.height },
    tempDir: jobTmpDir,
    executor,
  });

  lastBackend = vmaf.backend;
  lastFramesScored = vmaf.framesScored;
  const gateMet = vmaf.mean >= targetVmafMean && vmaf.p25 >= targetVmafP25;
  recheckResults.push({ chunkIndex: chunk.chunkIndex, mean: vmaf.mean, p25: vmaf.p25, gateMet });
  if (!gateMet) failingChunks.push(chunk);
}
```

```typescript
// apps/api-server/src/vmaf/runner.ts — >1080p Scaling, Quoted log_path, n_threads=8 & Exact Frame Check
export function buildVmafArgs(
  distortedPath: string,
  referencePath: string,
  logJsonPath: string,
  backend: "cuda" | "cpu",
  dimensions?: { width?: number; height?: number }
): string[] {
  const normDist = distortedPath.replace(/\\/g, "/");
  const normRef = referencePath.replace(/\\/g, "/");
  const escapedLog = logJsonPath.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
  const needsDownscale = (dimensions?.width ?? 0) > 1920 || (dimensions?.height ?? 0) > 1080;

  if (backend === "cuda") {
    const gpuScaleSuffix = needsDownscale ? ",scale_cuda=1920:1080" : "";
    return [
      "-hide_banner",
      "-loglevel", "warning",
      "-i", normDist,
      "-i", normRef,
      "-filter_complex",
      `[0:v]format=yuv420p,hwupload_cuda${gpuScaleSuffix}[dist];[1:v]format=yuv420p,hwupload_cuda${gpuScaleSuffix}[ref];[dist][ref]libvmaf_cuda=log_path='${escapedLog}':log_fmt=json:n_threads=8`,
      "-an",
      "-f", "null",
      "-",
    ];
  }

  const cpuScalePrefix = needsDownscale ? "scale=1920:1080:flags=bicubic," : "";
  const vmafThreads = process.env.VMAF_THREADS ? Number(process.env.VMAF_THREADS) : 16;
  const vmafSubsample = getVmafSubsample();
  return [
    "-hide_banner",
    "-loglevel", "warning",
    "-i", normDist,
    "-i", normRef,
    "-filter_complex",
    `[0:v]${cpuScalePrefix}format=yuv420p[dist];[1:v]${cpuScalePrefix}format=yuv420p[ref];[dist][ref]libvmaf=log_path='${escapedLog}':log_fmt=json:n_threads=${vmafThreads}:n_subsample=${vmafSubsample}`,
    "-an",
    "-f", "null",
    "-",
  ];
}
```

---

#### Task P1.2 — Migration `008`, `static_cq_cache` (`SMALLINT`) Persistence & Per-Camera Override Precedence (`HIGH-07`, `HIGH-08`, `HIGH-09`, `HIGH-26`)

- **Target Files**:
  - `apps/api-server/src/db/migrations/008_camera_lifecycle_and_nullable_vmaf.up.sql` & `.down.sql`
  - [window-selection.ts](file:///d:/anothervms/apps/api-server/src/transcode/window-selection.ts#L25-L140)
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L102-L112), [L305-L320](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L305-L320), [L530-L545](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L530-L545)
  - [routes/cameras.ts](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts#L30-L45)
  - [audit-remediation.test.ts](file:///d:/anothervms/apps/api-server/src/audit-remediation.test.ts#L75-L85)

- **SQL Migration `008`**:
```sql
-- apps/api-server/src/db/migrations/008_camera_lifecycle_and_nullable_vmaf.up.sql
ALTER TABLE cameras
  MODIFY COLUMN target_vmaf FLOAT NULL DEFAULT NULL,
  MODIFY COLUMN target_vmaf_p25 FLOAT NULL DEFAULT NULL,
  ADD COLUMN archived_at DATETIME(3) NULL DEFAULT NULL AFTER enabled,
  ADD INDEX idx_cameras_active_root (parent_camera_id, archived_at, enabled);

ALTER TABLE ai_detection_events
  ADD INDEX idx_events_detected_at (detected_at);
```
```sql
-- apps/api-server/src/db/migrations/008_camera_lifecycle_and_nullable_vmaf.down.sql
ALTER TABLE ai_detection_events
  DROP INDEX idx_events_detected_at;

UPDATE cameras SET target_vmaf = 85.0 WHERE target_vmaf IS NULL;
UPDATE cameras SET target_vmaf_p25 = 81.0 WHERE target_vmaf_p25 IS NULL;

ALTER TABLE cameras
  DROP INDEX idx_cameras_active_root,
  DROP COLUMN archived_at,
  MODIFY COLUMN target_vmaf FLOAT NOT NULL DEFAULT 85.0,
  MODIFY COLUMN target_vmaf_p25 FLOAT NOT NULL DEFAULT 81.0;
```

- **Implementation Steps**:
  1. In [window-selection.ts](file:///d:/anothervms/apps/api-server/src/transcode/window-selection.ts), add `isStaticScene: boolean` to `WindowSelectionResult` (`true` iff `smartAiSampling && coverage >= 0.9 && maxScore === 0`).
  2. In [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L531-L540), after `searchCq` finishes on a static scene (`winResult.isStaticScene && gateMet`), persist the integer CQ and UTC timestamp into `cameras`:
     ```typescript
     if (winResult.isStaticScene && gateMet) {
       await pool.query(
         `UPDATE cameras
          SET static_cq_cache = ?, static_cq_cached_at = UTC_TIMESTAMP(3)
          WHERE id = ?`,
         [Math.round(optimalCq), cameraId]
       );
     }
     ```
  3. Whenever `preferred_encoder`, `target_vmaf`, or `target_vmaf_p25` changes on a camera (or global `compression.preferredEncoder` / `targetVmaf*` changes for cameras with `NULL` overrides), execute `UPDATE cameras SET static_cq_cache = NULL, static_cq_cached_at = NULL WHERE ...`.
  4. Fix `resolveSelectedEncoder` in [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L102-L112) so **any** non-null per-camera encoder (including `"av1_nvenc"`) overrides global config while `null` inherits global config, set `preferred_encoder`, `target_vmaf`, and `target_vmaf_p25` defaults to `null` in `createCameraSchema`, and update [audit-remediation.test.ts](file:///d:/anothervms/apps/api-server/src/audit-remediation.test.ts#L79):
     ```typescript
     export function resolveSelectedEncoder(
       cameraPreferredEncoder?: string | null,
       configuredEncoder?: string | null
     ): string {
       const camEnc = cameraPreferredEncoder?.trim() || "";
       const sysEnc = configuredEncoder?.trim() || "";
       return camEnc || sysEnc || "av1_nvenc";
     }
     ```

---

#### Task P1.3 — BullMQ v6 `prioritized` ZSET, Retry State-Machine Fix, Singleton Queue, Scheduler `0h`/Grace/Watermark & Crash/Process-Group Recovery (`HIGH-05`, `HIGH-06`, `HIGH-08`, `MED-06`, `HIGH-26`)

- **Target Files**:
  - [transcode/priority.ts](file:///d:/anothervms/apps/api-server/src/transcode/priority.ts#L55-L70), [transcode/priority.test.ts](file:///d:/anothervms/apps/api-server/src/transcode/priority.test.ts#L80-L95)
  - `apps/api-server/src/transcode/queue-singleton.ts` (new singleton BullMQ `Queue` lifecycle module)
  - [transcode/worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L70-L185), [transcode/watermark.ts](file:///d:/anothervms/apps/api-server/src/transcode/watermark.ts#L50-L130)
  - [transcode/enqueue.ts](file:///d:/anothervms/apps/api-server/src/transcode/enqueue.ts#L55-L90), [db/transitions.ts](file:///d:/anothervms/apps/api-server/src/db/transitions.ts)
  - [routes/stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts#L575-L598), [routes/recordings.ts](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L545-L578)
  - [src/worker.ts](file:///d:/anothervms/apps/api-server/src/worker.ts), [transcode/consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L61-L105), [L425-L442](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L425-L442)

- **Implementation Steps**:
  1. **BullMQ v6 Prioritized Jobs ([priority.ts](file:///d:/anothervms/apps/api-server/src/transcode/priority.ts#L56))**:
     - Replace `const waitingJobs = await queue.getWaiting();` with `const waitingJobs = await queue.getJobs(["waiting", "prioritized"]);` and update `mockQueue` in [priority.test.ts](file:///d:/anothervms/apps/api-server/src/transcode/priority.test.ts#L80-L82) from `getWaiting` to `getJobs`.
  2. **Eliminate Double-`FAILED` Retry Collision ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L950-L970) + [transcode/worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L71-L90) + [db/transitions.ts](file:///d:/anothervms/apps/api-server/src/db/transitions.ts))**:
     - Allow `PROBING | ENCODING | VERIFYING -> QUEUED` in `ALLOWED_TRANSITIONS` (`db/transitions.ts`) for retryable worker attempts and crash recovery.
     - Remove `transitionRecordingStatus(..., "FAILED")` from `pipeline.ts`'s `catch` block (keep temp/partial file cleanup in `finally`).
     - In `worker.on("failed", async (job, err) => ...)`, inspect `const maxAttempts = job?.opts?.attempts ?? 3; const isTerminal = (job?.attemptsMade ?? 1) >= maxAttempts;`. When `!isTerminal`, transition the recording back to `QUEUED` (`failure_reason: err.message`) so BullMQ's exponential retry transitions `QUEUED -> PROBING` cleanly; transition to `FAILED` only when `isTerminal` is `true`!
  3. **Singleton `Queue`, Race-Free `trigger-probe` & Fixed `requeue`**:
     - Create `getTranscodeQueue()` / `closeTranscodeQueue()` in `queue-singleton.ts`.
     - Refactor `POST /api/stats/trigger-probe` ([stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts#L575-L597)) to call `await enqueueRecording(pool, getTranscodeQueue(), rec)` (performing `RAW -> QUEUED` *before* `queue.add`).
     - Refactor `POST /api/recordings/:id/requeue` ([recordings.ts](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L552-L576)): accept `RAW`, `FAILED`, `SKIPPED`, `QUEUED`, and lock-expired `PROBING`/`ENCODING`/`VERIFYING` (verified via `const job = await queue.getJob(\`rec-${id}\`); const isActive = job ? await job.isActive() : false;` — reject `409 Conflict` if actively locked), and call `enqueueRecording` once with `getTranscodeQueue()`.
  4. **Scheduler `0h` Immediate Mode, `retentionGraceHours` & Critical Watermark Alert-Only ([transcode/worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L114-L185), [watermark.ts](file:///d:/anothervms/apps/api-server/src/transcode/watermark.ts#L98-L128))**:
     - Change `if (isNaN(compressionDelayHours) || compressionDelayHours <= 0)` (`L136`) to `if (!Number.isFinite(compressionDelayHours) || compressionDelayHours < 0)` so `compressionDelayHours === 0` runs immediate compression as designed, and remove the `L125` bug that copied `storage.retentionGraceHours` into `compressionDelayHours`.
     - Read `storage.retentionGraceHours * 3600` for `rawDeleteGraceSec` (`L167`), and use `UTC_TIMESTAMP(3)` instead of `NOW(3)` (`L181`).
     - Pass `{ highWatermarkPct, criticalWatermarkPct }` from `SystemConfigStore` into `evaluateDiskWatermark`. In [watermark.ts](file:///d:/anothervms/apps/api-server/src/transcode/watermark.ts#L98-L128), when `level === "critical"`, publish `system:alert` (`severity: "critical"`) and **return immediately without enqueuing new transcodes** (Spec §8.7: *"At `DISK_CRITICAL_PCT` alert only"* — never write temporary encode artifacts onto a ≥95% full volume).
  5. **Crash Recovery, Process-Group Kill & Consolidator Fixes**:
     - Expand `reconcileOrphanedQueued` ([enqueue.ts](file:///d:/anothervms/apps/api-server/src/transcode/enqueue.ts#L58)) to scan `status IN ('QUEUED', 'PROBING', 'ENCODING', 'VERIFYING')`; for any row whose BullMQ job `rec-${id}` is not active, clean `/data/tmp/rec_${id}` + `.partial` files, reset status to `QUEUED`, and re-add to BullMQ.
     - In [src/worker.ts](file:///d:/anothervms/apps/api-server/src/worker.ts), call `assertSecureConfig(process.env)` and wait for DB readiness at boot; maintain an `activeChildProcesses = new Set<ChildProcess>()` in `media-runner.ts` (`spawn(bin, args, { detached: process.platform !== "win32" })`), killing process groups (`process.kill(-proc.pid, "SIGKILL")` on Linux, `spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"])` on Windows) on timeout or `SIGINT`/`SIGTERM`, followed by `await closeTranscodeQueue()` and `await closeRedisClients()`.
     - In [consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L61-L103), enforce a `30_000ms` timeout with process-group kill on both `verifyTailDecodable` and `probeDurationSec`, and fix `L428-439` from `win.window_index + currentBaseWinIndex` to `const newWinIndex = currentBaseWinIndex++;` so sparse activity windows never throw `ER_DUP_ENTRY`.

---

#### Task P1.4 — Cross-Service UTC Standardization, Query/Range Hardening & Path Stripping (`HIGH-04`, `HIGH-09`, `MED-07`)

- **Target Files**:
  - [db/connection.ts](file:///d:/anothervms/apps/api-server/src/db/connection.ts#L12-L28)
  - [services/ai-vision-worker/src/main.py](file:///d:/anothervms/services/ai-vision-worker/src/main.py#L36-L48), [event_dedup.py](file:///d:/anothervms/services/ai-vision-worker/src/event_dedup.py#L44-L52)
  - [routes/recordings.ts](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L140-L185), [L240-L305](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L240-L305), [L408-L530](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L408-L530)
  - [routes/events.ts](file:///d:/anothervms/apps/api-server/src/routes/events.ts)

- **Implementation Steps**:
  1. Add `timezone: "Z"` to `mysql.createPool(...)` in [db/connection.ts](file:///d:/anothervms/apps/api-server/src/db/connection.ts#L16) (matching `recorder/src/main.ts:37`).
  2. Add `init_command="SET time_zone = '+00:00'"` to `pymysql.connect(...)` in [main.py](file:///d:/anothervms/services/ai-vision-worker/src/main.py#L40), and format UTC `detected_at` in [event_dedup.py](file:///d:/anothervms/services/ai-vision-worker/src/event_dedup.py#L47) as `datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]`.
  3. Validate `GET /api/recordings` and `GET /api/events` query parameters with `.strict()` Zod schemas (`from`/`to` ISO-8601 strings validated via `!Number.isNaN(Date.parse(v))`, `class_id` optional integer `0..79` rejecting empty strings via `z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(0).max(79).optional())`), and delete the duplicate `/api/events/probes` route (`events.ts:61-75`).
  4. Strip `raw_path`, `compressed_path`, `chunks[].compressed_path`, and `snapshot_path` from `GET /api/recordings/:id` and `GET /api/events` responses (exposing boolean `has_raw`, `has_compressed`, `has_snapshot` only).
  5. Remove the destructive offset-squashing loop in `GET /api/recordings/:id/activity-windows` (`recordings.ts:289-297`) — derive fallback duration from `ended_at - started_at` or `MAX(start_offset_sec) + 20`, never rewriting real `start_offset_sec` values into `0..59s`.
  6. Harden `/api/recordings/:id/stream` and `/download` (`recordings.ts:408-530`): reject `status === "RECORDING"` on `/download` (`409`), set `Cache-Control: private, no-store`, and parse `Range` strictly via `/^bytes=(\d*)-(\d*)$/` (returning `416 Range Not Satisfiable` with `Content-Range: bytes */${fileSize}` on multi-range, non-`bytes=` units, trailing garbage, or `start >= fileSize`).

#### Phase 1 Verification Gate (`G-P1`)
```bash
pnpm --filter @vms/api-server typecheck
pnpm --filter @vms/api-server exec vitest run \
  src/vmaf/index.test.ts \
  src/cq-search/index.test.ts \
  src/transcode/window-selection.test.ts \
  src/transcode/priority.test.ts \
  src/transcode/encoder_commands.test.ts \
  src/transcode/watermark.config.test.ts \
  src/audit-remediation.test.ts
```

---

### Phase 2 — Media Engine, Split-Sensor Parity, Universal RTSP Proxy & AI Vision Worker Deepening

**Objective**: Encapsulate camera/slice/MediaMTX/Redis invariants inside `CameraProvisioningService` (`HIGH-10`, `HIGH-28`), eliminate recorder finalization races (`HIGH-11`), harden `proxy.py` for real-world query-string/Content-Base/RTSPS cameras with zero Ruff errors (`HIGH-12`), and fix AI worker concurrency, TensorRT `/data/models` caching, and Python 3.12 pinning (`HIGH-13`).

---

#### Task P2.1 — Deepened `CameraProvisioningService` & End-to-End Split-Sensor Parity (`HIGH-10`, `HIGH-21`, `HIGH-28`)

- **Target Files**:
  - `apps/api-server/src/cameras/provisioning.service.ts` (new deepened module)
  - [routes/cameras.ts](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts) (thinned to ~220 LOC delegating to `CameraProvisioningService`)
  - [services/ai-vision-worker/src/worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L260-L355)

- **Implementation Steps**:
  1. Implement `CameraProvisioningService` owning all camera writes and enforcing parent-vs-slice invariants:
     - **Outbound Validation**: Every `createCamera` and `updateCamera` runs `assertSafeOutboundUrl(rtspUrl, { allowedProtocols: ["rtsp:", "rtsps:"] })` (rejecting empty hosts!) and, if `onvif_xaddr` is supplied, `assertSafeOutboundUrl(onvifXaddr, { allowedProtocols: ["http:", "https:"] })`.
     - **Parent → Slice Propagation**: Updating a root camera (`parent_camera_id IS NULL`) transactionally propagates `enabled`, `archived_at`, `rtsp_url_enc`, `rtsp_host`, `onvif_xaddr`, `onvif_user`, `onvif_pass_enc`, `onvif_capabilities`, `preferred_encoder`, `target_vmaf`, and `target_vmaf_p25` to all child slices (`WHERE parent_camera_id = ?`), while allowing each slice to keep its own `name`, `active_yolo_classes`, and `confidence_threshold` (`0.05..0.95` per Spec §6.1).
     - **Slice Lifecycle Guards**: Reject direct `DELETE /api/cameras/:id` or `split_count` changes when `row.parent_camera_id !== null` (`400 Bad Request: Manage sensor slices via parent camera`).
     - **Soft-Archive vs Explicit Purge (`D-009`)**:
       - `POST /api/cameras/:id/archive` sets `enabled = 0, archived_at = UTC_TIMESTAMP(3)` on parent + slices, removes MediaMTX path, deletes `cam:${id}:rtsp_url` from Redis, and publishes `camera:changed { camera_id, action: "removed" }` while preserving historical `recordings` and `ai_detection_events`.
       - `DELETE /api/cameras/:id?purgeMedia=true` additionally deletes `/data/raw/cam${id}` and `/data/compressed/cam${id}` (verified inside `STORAGE_ROOT` via `StorageDirectoryManager`) after stopping recorder streams.
  2. **Per-Slice AI Detection & Event Filtering in [worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L260-L355)**:
     - Load child slice metadata (`slice_id`, `slice_index`, `split_count`, `active_classes`, `conf_threshold`) alongside root cameras.
     - Run YOLO inference **once** on the root frame using the **union** of enabled classes (`min` confidence threshold) across the parent and its slices.
     - Partition resulting boxes by box vertical midpoint `cy = (y1 + y2) / 2` into slice band `[slice_index / split_count, (slice_index + 1) / split_count)`, filter by that slice's own `active_classes` and `conf_threshold`, remap `y` into `[0, 1]` for that slice, and publish `ai:detections` / record `ai_detection_events` per `slice_id` so toggling classes on Sensor 2 takes effect within `< 1s`!

---

#### Task P2.2 — Recorder `fileEventChain` Serialization, Clock Alignment & Active-Camera Reconciler (`HIGH-11`)

- **Target Files**:
  - [supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L150-L170), [L255-L275](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L255-L275), [L335-L355](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L335-L355)
  - [reconciler.ts](file:///d:/anothervms/services/media-engine/recorder/src/reconciler.ts#L120-L165)
  - [recorder/src/main.ts](file:///d:/anothervms/services/media-engine/recorder/src/main.ts#L14-L65)

- **Implementation Steps**:
  1. In [supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts), enqueue finalization inside `stop()` and `proc.on("exit")` onto `this.fileEventChain = this.fileEventChain.then(async () => { ... }).catch(...)` so `currentSegmentPath` is never read/cleared before an in-flight `handleNewSegment` `INSERT` completes.
  2. Pass `-segment_atclocktime`, `1` in FFmpeg segmenter args whenever `recordingConfig.clockAligned !== false` (Spec §9.2), and pass `-rtsp_transport`, `streamingConfig.defaultTransport` (`"tcp"` | `"udp"`), reloading dynamically on Redis `system:config_changed`.
  3. Cap `this.knownFiles` by pruning filenames no longer present in `fsp.readdir(camDir)` during each poll pass.
  4. In [reconciler.ts](file:///d:/anothervms/services/media-engine/recorder/src/reconciler.ts#L120-L165), fetch `SELECT id FROM cameras` into an `existingCameraIds: Set<number>` once per reconciliation pass; skip `cam{id}` directories whose `id` is not in `existingCameraIds` (logging one structured warning instead of running `ffprobe` and hitting FK errors on every orphaned file), and validate `CREDENTIAL_KEY` against all-zero keys in `recorder/src/main.ts`.

---

#### Task P2.3 — Universal RTSP Proxy (`proxy.py`) Protocol, TLS, Concurrency & Ruff Overhaul (`HIGH-12`)

- **Target Files**:
  - [proxy.py](file:///d:/anothervms/services/media-engine/rtsp-proxy/proxy.py)
  - [test_digest_auth.py](file:///d:/anothervms/services/media-engine/rtsp-proxy/test_digest_auth.py)
  - Delete import-time LAN socket scripts: [test_v380.py](file:///d:/anothervms/services/media-engine/rtsp-proxy/test_v380.py), [test_hikvision_digest.py](file:///d:/anothervms/tests/test_hikvision_digest.py), [test_hikvision.py](file:///d:/anothervms/tests/test_hikvision.py), and [test_digest.py](file:///d:/anothervms/tests/test_digest.py).

- **Implementation Steps**:
  1. **Preserve Query Strings & Camera-Native `Content-Base` Track URLs (`proxy.py:225-248, 505-516`)**:
     - Retain `target_query = f"?{parsed.query}" if parsed.query else ""` from `urlsplit(t_url)`.
     - Capture the upstream `Content-Base` (or `Content-Location`) header returned in `DESCRIBE` responses. On client requests (`DESCRIBE`, `SETUP`, `PLAY`, `TEARDOWN`, `OPTIONS`, `GET_PARAMETER`):
       - If the request URI targets the proxy alias (`/cam{id}` with optional `/trackID=1` suffix), rewrite to `{upstream_scheme}://{target_host}:{target_port}{target_path}{sub_track}{target_query}`.
       - If the request URI already uses the camera's own `Content-Base` path (e.g., Hikvision `/Streaming/Channels/101/trackID=1`), preserve that exact path and query while rewriting only `scheme://host:port`!
  2. **True `rtsps://` TLS Wrapping, Port `322` Default & Dual-Stack `getaddrinfo`**:
     - Keep `upstream_scheme = parsed.scheme.lower()` (`"rtsp"` or `"rtsps"`), default `target_port = parsed.port or (322 if upstream_scheme == "rtsps" else 554)`, connect via `socket.create_connection((target_host, target_port), timeout=connect_timeout_sec)` (supporting IPv4 + IPv6 automatically), and wrap `rtsps` sockets with `ssl.create_default_context().wrap_socket(raw_sock, server_hostname=target_host)`.
  3. **Thread-Safe `sendall`, Thread-Safe `URL_CACHE`, Empty-Password & `qop` Token Parsing**:
     - Create `cam_send_lock = threading.Lock()` per upstream session guarding every `cam_socket.sendall(...)` in both `c2s` and `s2c` (`401` Digest retry), and bind default closure arguments (`sock=cam_socket, lock=cam_send_lock`) to fix Ruff `B023`.
     - Guard `URL_CACHE` with `URL_CACHE_LOCK = threading.Lock()` and subscribe a background thread to Redis `camera:changed` to evict `cam{camera_id}` immediately on camera edits.
     - Change `if camera_user and camera_pass:` to `if camera_user != "":` so cameras with username `"admin"` and empty password `""` still compute Basic/Digest `Authorization` headers.
     - Parse `qop` tokens strictly: `qop_tokens = [t.strip().lower() for t in qop.split(",") if t.strip()]` and check `if "auth" in qop_tokens:`.

```python
# services/media-engine/rtsp-proxy/proxy.py — URI Rewrite, RTSPS TLS & qop Token Helpers
def rewrite_rtsp_request_uri(
    req_uri: str,
    cam_path: str,
    upstream_scheme: str,
    target_host: str,
    target_port: int,
    target_path: str,
    target_query: str,
    content_base_path: str | None = None,
) -> str:
    if req_uri == "*":
        return "*"
    parsed_req = urlsplit(req_uri)
    req_path = parsed_req.path or "/"
    req_query = f"?{parsed_req.query}" if parsed_req.query else ""

    alias_prefix = f"/{cam_path}"
    if req_path == alias_prefix or req_path.startswith(f"{alias_prefix}/"):
        suffix = req_path[len(alias_prefix):]
        if suffix and content_base_path:
            base = content_base_path.rstrip("/")
            final_path = f"{base}/{suffix.lstrip('/')}"
            final_query = req_query or target_query
        else:
            base = target_path.rstrip("/") if suffix else target_path
            final_path = f"{base}{suffix}" if suffix else (target_path or "/")
            final_query = req_query or target_query
    else:
        # Camera-native track URI from SDP Content-Base (e.g. /Streaming/Channels/101/trackID=1)
        final_path = req_path
        final_query = req_query or target_query

    host_fmt = f"[{target_host}]" if ":" in target_host and not target_host.startswith("[") else target_host
    return f"{upstream_scheme}://{host_fmt}:{target_port}{final_path}{final_query}"


def connect_upstream_socket(
    upstream_scheme: str,
    target_host: str,
    target_port: int,
    timeout_sec: float = 5.0,
) -> socket.socket:
    raw_sock = socket.create_connection((target_host, target_port), timeout=timeout_sec)
    if upstream_scheme == "rtsps":
        ctx = ssl.create_default_context()
        return ctx.wrap_socket(raw_sock, server_hostname=target_host)
    return raw_sock
```

---

#### Task P2.4 — AI Vision Worker Deepening: `rev` Sync, Thread-Safe Dedupe, Pub/Sub `recording_id`, TensorRT Cache & Python 3.12 Pin (`HIGH-13`, `LOW-03`)

- **Target Files**:
  - [toggle_sync.py](file:///d:/anothervms/services/ai-vision-worker/src/toggle_sync.py#L113-L155)
  - [event_dedup.py](file:///d:/anothervms/services/ai-vision-worker/src/event_dedup.py)
  - [worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py), [main.py](file:///d:/anothervms/services/ai-vision-worker/src/main.py), [detector.py](file:///d:/anothervms/services/ai-vision-worker/src/detector.py)
  - [pyproject.toml](file:///d:/anothervms/services/ai-vision-worker/pyproject.toml#L5), [package.json](file:///d:/anothervms/package.json#L6-L9), [Makefile](file:///d:/anothervms/Makefile#L6-L22), [scripts/verify.ps1](file:///d:/anothervms/scripts/verify.ps1)

- **Implementation Steps**:
  1. **Reconcile `cam:{id}:rev` ([toggle_sync.py](file:///d:/anothervms/services/ai-vision-worker/src/toggle_sync.py#L113-L152))**: Use `redis.mget(f"cam:{cam_id}:classes", f"cam:{cam_id}:conf", f"cam:{cam_id}:rev")` during startup and 5s reconciliation, passing `rev=int(raw_rev or 0)` so stale polls never overwrite newer pub/sub toggles.
  2. **Thread-Safe `EventDeduplicator` ([event_dedup.py](file:///d:/anothervms/services/ai-vision-worker/src/event_dedup.py))**: Add `self._lock = threading.Lock()` around cooldown map reads/updates, initialize `cooldown_sec=float(os.getenv("EVENT_COOLDOWN_SEC", "5.0"))`, and invoke `prune_stale_entries()` automatically every 200 checks.
  3. **Immediate `current_recording_id` Resolution & Boot `system_config` Sync ([worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py), [main.py](file:///d:/anothervms/services/ai-vision-worker/src/main.py))**:
     - Query active `SELECT id FROM recordings WHERE camera_id = %s AND status = 'RECORDING' ORDER BY started_at DESC LIMIT 1` immediately on camera pipeline start AND subscribe to Redis `recording:status` so `self.current_recording_id` updates within milliseconds of segment rollover (preventing `NULL` or previous-segment `recording_id` on `ai_detection_events`).
     - Load `system_config` (`ai_engine` including `inferenceFps`, `confidenceThreshold`, and `weights`, plus `camera_streaming.defaultTransport`) from MySQL on startup and apply `weights` dynamically inside `apply_ai_config` (`worker.py:524-548`). Fail fast in `NODE_ENV=production` if `MYSQL_PASSWORD`, `REDIS_PASSWORD`, or `MEDIAMTX_AUTH_SECRET` is missing.
  4. **Activate Cached TensorRT `.engine` Pipeline in `/data/models` ([detector.py](file:///d:/anothervms/services/ai-vision-worker/src/detector.py#L20-L175))**:
     - Default `MODEL_DIR=/data/models` and `MODEL_NAME=yolo26n` (falling back cleanly to verified `yolov8n` only if configured in `DECISIONS.md` / env). Compute a hardware/runtime fingerprint (`sha256(f"{gpu_name}:{trt_version}:{ultralytics_version}")[:12]`), export `/data/models/{model_name}_{fp}.engine` once using `model.export(format="engine", device=0)` (checking `inspect.signature` rather than deprecated `half=True` per Spec §2 E3), and load that single `.engine` instance across all camera reader threads.
  5. **Pin Python `>=3.12,<3.14` Everywhere**:
     - Set `requires-python = ">=3.12,<3.14"` in [pyproject.toml](file:///d:/anothervms/services/ai-vision-worker/pyproject.toml#L5), and pass `--python 3.12` on every `uv run` invocation in [package.json](file:///d:/anothervms/package.json#L6-L9), [Makefile](file:///d:/anothervms/Makefile#L7-L21), [scripts/verify.ps1](file:///d:/anothervms/scripts/verify.ps1), and [.github/workflows/ci.yml](file:///d:/anothervms/.github/workflows/ci.yml#L60-L65) so hosts with Python 3.14 installed never break `.venv` or PyTorch CUDA wheel resolution!

#### Phase 2 Verification Gate (`G-P2`)
```bash
pnpm --filter @vms/recorder test
pnpm --filter @vms/api-server test
uv run --python 3.12 --directory services/ai-vision-worker pytest -q
uv run --python 3.12 --directory services/ai-vision-worker ruff check .
uv run --python 3.12 --with pytest,ruff,cryptography,redis pytest services/media-engine/rtsp-proxy/test_digest_auth.py -q
uv run --python 3.12 --with ruff ruff check services/media-engine/rtsp-proxy
```

---

### Phase 3 — Configuration Overhaul: "Buttons, Folders & Deepened `SystemConfig` Module"

**Objective**: Eliminate every placebo configuration key, partial-overwrite bug, path-traversal hazard, and deceptive control in Configuration (`HIGH-04`, `HIGH-18`–`HIGH-21`, `HIGH-23`, `HIGH-28`, `MED-02`, `MED-04`, `LOW-03`) by introducing `SystemConfigStore`, `StorageDirectoryManager`, `useSystemConfig`, and decomposing the 2,989-LOC monolith into focused `<250 LOC` modules.

---

#### Task P3.1 — Deepened `SystemConfigStore`, `.strict()` + `.refine()` Schemas, Transactional Deep-Merge & `/api/config/ui-public` (`HIGH-04`, `HIGH-18`, `HIGH-28`, `LOW-03`)

- **Target Files**:
  - `apps/api-server/src/config/schemas.ts` & `apps/api-server/src/config/store.ts` (new deepened modules)
  - [routes/config.ts](file:///d:/anothervms/apps/api-server/src/routes/config.ts#L11-L405)

- **Implementation Steps**:
  1. **Lock Down `GET /api/config` & Add Sanitized `GET /api/config/ui-public`**:
     - Require `requireRole("admin")` on `GET /api/config` (`routes/config.ts:245`) so `viewer` users never see filesystem paths, internal ports, or CORS allow-lists.
     - Add `GET /api/config/ui-public` (`authenticateToken`, accessible to `viewer` and `admin`) returning strictly UI-safe display preferences: `{ timezone, language, theme, instanceName, stunServer, snapshotFormat, snapshotQuality, snapshotOverlay, highWatermarkPct, criticalWatermarkPct }`.
  2. **Strict Schemas, Complete Defaults & Cross-Field Invariants (`apps/api-server/src/config/schemas.ts`)**:
     - Populate missing `DEFAULT_CONFIG` fields (`recording.snapshotOverlay: true`, `compression.pixelFormat: "nv12"`), strip legacy unused keys (`storage.snapshotsDir`), and coerce legacy UI `compression.pixelFormat` labels (`"10-bit P010"` → `"p010le"`, `"8-bit NV12"` → `"nv12"`) when hydrating stored DB rows so existing installations upgrade cleanly without failing `.strict()` validation.
     - Replace `.passthrough()` with `.strict()` on all 9 section schemas (Spec §6.1: *"reject unknown fields"*), constrain `ai_engine.confidenceThreshold` to `0.05..0.95` (Spec §6.1), and validate **post-merge** section objects with `.superRefine()` so cross-field invariants cannot be bypassed via partial updates!
  3. **Transactional Deep-Merge, Live Audit Trail & Redis Broadcast (`apps/api-server/src/config/store.ts`)**:
     - Execute `PUT /api/config` inside `conn.beginTransaction()`: `SELECT config_key, config_value FROM system_config WHERE config_key IN (...) FOR UPDATE`, deep-merge incoming partial objects onto current stored sections, run full post-merge section schema validation, `INSERT ... ON DUPLICATE KEY UPDATE`, call `recordAuditLog(...)` inside the flow, `conn.commit()`, update `setSecurityTokenLifetimes()`, and publish `JSON.stringify({ updatedSections, timestamp: Date.now() })` on Redis channel `system:config_changed`.
     - Make `security.auditTrailEnabled` read-only `true` (`z.literal(true).optional()`) and remove the false `"Tamper-evident aktif"` UI claim (`ConfigurationView.vue:321`), replacing it with truthful `"Persistent MySQL audit log active"`.

```typescript
// apps/api-server/src/config/schemas.ts — Strict Post-Merge Section Schemas with Legacy Hydration Coercion
import { z } from "zod";

const NVENC_PRESETS = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"] as const;
const X265_PRESETS = [
  "ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow",
] as const;

export function normalizeLegacyPixelFormat(raw: unknown): "nv12" | "p010le" {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "p010le" || s.includes("p010") || s.includes("10-bit")) return "p010le";
  return "nv12";
}

export const FullCompressionConfigSchema = z
  .object({
    preferredEncoder: z.enum(["av1_nvenc", "hevc_nvenc", "libx265", "libsvtav1"]),
    encoderPreset: z.string().min(1).max(20),
    targetVmafMean: z.number().min(50).max(99),
    targetVmafP25: z.number().min(40).max(99),
    vmafBackend: z.enum(["cuda", "cpu"]),
    compressionDelayHours: z.number().min(0).max(720),
    pixelFormat: z.preprocess(normalizeLegacyPixelFormat, z.enum(["nv12", "p010le"])),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.targetVmafP25 > val.targetVmafMean) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["targetVmafP25"],
        message: "targetVmafP25 must be less than or equal to targetVmafMean",
      });
    }
    const isGpu = val.preferredEncoder === "av1_nvenc" || val.preferredEncoder === "hevc_nvenc";
    if (isGpu && !(NVENC_PRESETS as readonly string[]).includes(val.encoderPreset)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["encoderPreset"],
        message: `NVENC encoder requires preset p1..p7 (got '${val.encoderPreset}')`,
      });
    }
    if (val.preferredEncoder === "libx265" && !(X265_PRESETS as readonly string[]).includes(val.encoderPreset)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["encoderPreset"],
        message: `libx265 requires preset ultrafast..veryslow (got '${val.encoderPreset}')`,
      });
    }
    if (val.preferredEncoder === "libsvtav1") {
      const n = Number(val.encoderPreset);
      if (!Number.isInteger(n) || n < 0 || n > 13) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["encoderPreset"],
          message: `libsvtav1 requires integer preset 0..13 (got '${val.encoderPreset}')`,
        });
      }
    }
  });

export const FullStorageConfigSchema = z
  .object({
    rawDir: z.string().min(1).max(255),
    compressedDir: z.string().min(1).max(255),
    tmpDir: z.string().min(1).max(255),
    highWatermarkPct: z.number().int().min(50).max(94),
    criticalWatermarkPct: z.number().int().min(60).max(99),
    retentionGraceHours: z.number().min(0).max(720),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.highWatermarkPct >= val.criticalWatermarkPct) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["highWatermarkPct"],
        message: "High watermark (%) must be strictly lower than Critical watermark (%)",
      });
    }
    if (new Set([val.rawDir, val.compressedDir, val.tmpDir]).size < 3) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["rawDir"],
        message: "rawDir, compressedDir, and tmpDir must point to distinct subdirectories",
      });
    }
  });
```

---

#### Task P3.2 — Redesigning "The Folder in Configuration": `StorageDirectoryManager` & Subfolder Picker (`HIGH-19`, `MED-02`)

- **Target Files**:
  - `apps/api-server/src/config/storage-dirs.ts` (new deepened `StorageDirectoryManager` module)
  - [routes/config.ts](file:///d:/anothervms/apps/api-server/src/routes/config.ts) (`GET /api/config/storage/browse`, `POST /api/config/storage/validate`)
  - `apps/web-dashboard/src/views/configuration/sections/StorageWatermarksSection.vue`
  - `apps/web-dashboard/src/views/configuration/modals/StorageFolderPickerModal.vue`

- **Implementation Steps**:
  1. **Canonical `/data` Sandbox Enforcement (`apps/api-server/src/config/storage-dirs.ts`)**:
     - Resolve `STORAGE_ROOT` (`process.env.DATA_DIR || "/data"`) with `await fsp.realpath(rootDir)`.
     - Reject null bytes, Windows backslashes outside Windows dev, or paths resolving to `STORAGE_ROOT` itself (each role — `raw`, `compressed`, `tmp` — must live in a dedicated subdirectory under `STORAGE_ROOT`).
     - Walk the longest existing ancestor with `fsp.realpath` **before** `fsp.mkdir` so symlink escapes (e.g., `/data/evil_symlink -> /etc`) are caught prior to directory creation, then verify `realCandidate.startsWith(realRoot + path.sep)` and `fsp.access(realCandidate, fs.constants.R_OK | fs.constants.W_OK)`.
  2. **Single-Flight Cached Directory Breakdown**:
     - Coalesce concurrent `getStorageBreakdown()` calls behind an in-flight `Promise` + `10_000ms` TTL cache (reused by `/api/stats/storage` and `/api/config/storage/browse`), eliminating sequential `fsp.stat` storms under multi-tab polling (`MED-02`).
  3. **Wire Runtime Consumers**:
     - `recorder`, `transcode-worker`, and `api-server` (`recordings.ts` stream resolver) read active `rawDir`, `compressedDir`, and `tmpDir` from `SystemConfigStore` (refreshing on `system:config_changed`), while keeping previous canonical directories on a safe read-allowlist so historical DB rows recorded under `/data/raw` remain playable even if an admin switches new recordings to `/data/raw_tier2`!

```typescript
// apps/api-server/src/config/storage-dirs.ts — Canonical /data Subdirectory Sandbox
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export class StorageContainmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageContainmentError";
  }
}

export async function resolveContainedSubdir(
  candidateInput: string,
  storageRoot: string = process.env.DATA_DIR || "/data",
  options: { createIfMissing?: boolean } = {}
): Promise<{ canonicalPath: string; relativeName: string }> {
  const raw = String(candidateInput || "").trim();
  if (!raw || raw.includes("\0")) {
    throw new StorageContainmentError("Storage directory path cannot be empty");
  }

  await fsp.mkdir(storageRoot, { recursive: true });
  const realRoot = await fsp.realpath(storageRoot);
  const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;

  const lexicalTarget = path.isAbsolute(raw)
    ? path.resolve(raw)
    : path.resolve(realRoot, raw);

  if (!lexicalTarget.startsWith(rootWithSep)) {
    throw new StorageContainmentError(
      `Directory must reside strictly inside the mounted storage root (${realRoot})`
    );
  }

  // Verify every existing ancestor via realpath before creating missing leaf folders
  let probe = lexicalTarget;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realAncestor = await fsp.realpath(probe);
  if (realAncestor !== realRoot && !realAncestor.startsWith(rootWithSep)) {
    throw new StorageContainmentError("Symlink escape outside storage root is forbidden");
  }

  if (options.createIfMissing) {
    await fsp.mkdir(lexicalTarget, { recursive: true });
  }

  const canonicalPath = fs.existsSync(lexicalTarget)
    ? await fsp.realpath(lexicalTarget)
    : path.join(realAncestor, path.relative(probe, lexicalTarget));

  if (!canonicalPath.startsWith(rootWithSep)) {
    throw new StorageContainmentError("Resolved directory escapes storage root");
  }

  if (fs.existsSync(canonicalPath)) {
    await fsp.access(canonicalPath, fs.constants.R_OK | fs.constants.W_OK);
  }

  return {
    canonicalPath,
    relativeName: path.relative(realRoot, canonicalPath).replace(/\\/g, "/"),
  };
}
```

---

#### Task P3.3 — Redesigning "The Button in Configuration": Honest Controls, Real SNTP Probe & Complete Camera/ONVIF Modals (`HIGH-20`, `HIGH-21`)

- **Target Files**:
  - `apps/api-server/src/config/ntp-probe.ts` + [routes/config.ts](file:///d:/anothervms/apps/api-server/src/routes/config.ts#L487-L544) (`POST /api/config/test-ntp`)
  - `apps/web-dashboard/src/modules/config/encoderPresets.ts`
  - `apps/web-dashboard/src/views/configuration/sections/AiCompressionSection.vue`
  - `apps/web-dashboard/src/views/configuration/modals/CameraFormModal.vue`
  - `apps/web-dashboard/src/views/configuration/modals/OnvifDiscoveryModal.vue`

- **Implementation Steps**:
  1. **Eliminate Fake Toggle Buttons & Static Pills (`AiCompressionSection.vue`)**:
     - Remove `<button role="switch">` on **GPU NVENC** (`ConfigurationView.vue:831`) and **AI Priority** (`L1051`). Render GPU acceleration as a non-interactive capability badge (`NVENC Active` when `av1_nvenc`/`hevc_nvenc` is chosen and GPU is online; `CPU Software Mode` warning badge when `libx265`/`libsvtav1` is chosen). Fix Queue Policy description (`L1048`) to truthfully state: *"Shortest & quietest segments are encoded first to reclaim disk space rapidly while 48h aging prevents starvation."*
     - Replace static `<span class="pill n">` badges on `targetVmafMean`, `targetVmafP25`, and `ai_engine.weights.{person,vehicle,pet,other}` with labeled numeric `<Input>` + `<Slider>` controls bound to `useSystemConfig`.
     - Drive `encoderPreset` `<select>` options dynamically from `ENCODER_PRESET_OPTIONS[draft.compression.preferredEncoder]` (`p1..p7` for NVENC, `ultrafast..veryslow` for `libx265`, `0..13` for `libsvtav1`), auto-selecting default preset (`p5` / `medium` / `7`) whenever the operator switches encoder families.
  2. **Real SNTP Offset & Stratum Measurement (`apps/api-server/src/config/ntp-probe.ts`)**:
     - Validate `ntpServer` through `assertSafeOutboundUrl(\`http://${ntpServer}\`, { allowedProtocols: ["http:"] })` to block loopback/internal hostnames.
     - Send a 48-byte SNTP v4 client request (`packet[0] = 0x23`), unpack `stratum = msg[1]` and server transmit timestamp at bytes `40..47`, and return `{ reachable: true, stratum, offsetMs, rttMs, serverUtcIso }` — displayed in `GeneralTimeSection.vue` via a clearly labeled **"Test NTP Offset"** button (separate from deferred `SystemConfig` save).

```typescript
// apps/api-server/src/config/ntp-probe.ts — Genuine RFC 4330 SNTP Offset & Stratum Probe
import dgram from "node:dgram";
import { assertSafeOutboundUrl } from "../security/outbound-guard.js";

const NTP_EPOCH_DELTA_SEC = 2_208_988_800;

export interface NtpProbeResult {
  reachable: boolean;
  host: string;
  resolvedIp: string;
  stratum: number;
  offsetMs: number;
  rttMs: number;
  serverUtcIso: string;
}

export async function probeSntpOffset(host: string, timeoutMs = 3500): Promise<NtpProbeResult> {
  const { resolvedIps } = await assertSafeOutboundUrl(`http://${host.trim()}`, {
    allowedProtocols: ["http:"],
  });
  const targetIp = resolvedIps[0]!;
  const family = targetIp.includes(":") ? "udp6" : "udp4";

  return new Promise<NtpProbeResult>((resolve, reject) => {
    const socket = dgram.createSocket(family);
    const reqBuf = Buffer.alloc(48, 0);
    reqBuf[0] = 0x23; // LI = 0, VN = 4, Mode = 3 (Client)
    const t1Ms = Date.now();

    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`SNTP timeout after ${timeoutMs}ms contacting ${host}`));
    }, timeoutMs);

    socket.once("error", (err) => {
      clearTimeout(timer);
      socket.close();
      reject(err);
    });

    socket.once("message", (msg) => {
      const t4Ms = Date.now();
      clearTimeout(timer);
      socket.close();

      if (msg.length < 48) {
        reject(new Error("Truncated SNTP packet (< 48 bytes)"));
        return;
      }
      const stratum = msg.readUInt8(1);
      if (stratum === 0 || stratum > 15) {
        reject(new Error(`Unsynchronized or Kiss-o'-Death NTP stratum (${stratum})`));
        return;
      }
      const txSec = msg.readUInt32BE(40) - NTP_EPOCH_DELTA_SEC;
      const txFrac = msg.readUInt32BE(44);
      const serverTxMs = txSec * 1000 + Math.round((txFrac * 1000) / 0x1_0000_0000);
      const rttMs = Math.max(0, t4Ms - t1Ms);
      const midpointMs = t1Ms + rttMs / 2;
      const offsetMs = Math.round(serverTxMs - midpointMs);

      resolve({
        reachable: true,
        host,
        resolvedIp: targetIp,
        stratum,
        offsetMs,
        rttMs,
        serverUtcIso: new Date(serverTxMs).toISOString(),
      });
    });

    socket.send(reqBuf, 0, 48, 123, targetIp);
  });
}
```

  3. **Complete `CameraFormModal.vue` & `OnvifDiscoveryModal.vue`**:
     - `CameraFormModal.vue`: Include labeled inputs for `name`, `rtsp_url` (optional on edit when unchanged), `enabled` `<Switch>`, `split_count` (`1..4`, hidden on child slices), `preferred_encoder` (`null` = `"Follow Global Policy"`, plus `av1_nvenc`, `hevc_nvenc`, `libx265`, `libsvtav1`), optional per-camera `target_vmaf` & `target_vmaf_p25` (`target_vmaf_p25 <= target_vmaf` validated), and collapsible **ONVIF Link** section (`onvif_xaddr`, `onvif_user`, `onvif_pass`). In the cameras table, add an inline `enabled` `<Switch>` on root rows, hide `Delete`/`Split` on child slice rows, and split camera removal into **Archive** (preserves recordings) vs **Purge Camera & Disk Media** (typed-name confirmation modal).
     - `OnvifDiscoveryModal.vue`: Preserve `isAlreadyAdded` and `existingCameraName` from `/api/onvif/discover` (default `selected: !dev.isAlreadyAdded`, disabling the `<Switch>` on already-added cameras with an `"Already Added"` badge), add `role="dialog" aria-modal="true" aria-labelledby="onvif-disc-title"`, trap Tab focus, and close the modal **only** when `POST /api/onvif/add-bulk` succeeds!

---

#### Task P3.4 — Deepened Frontend Modules & Decomposing `ConfigurationView.vue` (2,989 LOC → Modular Shell) (`HIGH-16`, `HIGH-18`, `HIGH-23`, `HIGH-28`, `MED-04`)

- **Target Files**:
  - `apps/web-dashboard/src/services/apiClient.ts` (replaces shallow [services/api.ts](file:///d:/anothervms/apps/web-dashboard/src/services/api.ts))
  - `apps/web-dashboard/src/modules/config/useSystemConfig.ts`
  - `apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts`
  - `apps/web-dashboard/src/modules/media/useMediaTicket.ts`
  - [stores/auth.ts](file:///d:/anothervms/apps/web-dashboard/src/stores/auth.ts), [stores/socket.ts](file:///d:/anothervms/apps/web-dashboard/src/stores/socket.ts), [router/index.ts](file:///d:/anothervms/apps/web-dashboard/src/router/index.ts#L56-L65)
  - `apps/web-dashboard/src/views/configuration/ConfigurationShell.vue` + 6 section components + 3 modals (replacing 2,989-LOC [ConfigurationView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/ConfigurationView.vue))

- **Implementation Steps**:
  1. **Session & Socket Lifecycle (`apiClient.ts`, `stores/auth.ts`, `stores/socket.ts`)**:
     - Always send `X-Requested-With: XMLHttpRequest` on state-changing and `/api/auth/*` requests.
     - On `logout()` or terminal `401` refresh failure, call `socketStore.disconnect()`, clear Pinia stores (`auth`, `cameras`, `telemetry`, `config`), and navigate cleanly via `router.replace("/login")` (no jarring mid-SPA `window.location.href` except intentional logout cache flush).
     - In `stores/socket.ts:89`, change `reconnectionAttempts: 10` to `Infinity` with `reconnectionDelay: 1000, reconnectionDelayMax: 15000, randomizationFactor: 0.3` so 24/7 wall monitors always recover after server maintenance; if `refreshAccessToken()` fails inside `connect_error`, stop reconnecting and route to `/login`.
  2. **Admin Route Guard ([router/index.ts](file:///d:/anothervms/apps/web-dashboard/src/router/index.ts#L60-L99))**:
     - Add `meta: { requiresAuth: true, requiresAdmin: true }` to the relative child route `{ path: "configuration", name: "configuration", component: ConfigurationShell, meta: { requiresAuth: true, requiresAdmin: true } }`.
     - Enforce `requiresAdmin` inside `router.beforeEach` ([router/index.ts](file:///d:/anothervms/apps/web-dashboard/src/router/index.ts#L98)) right after user hydration (`if (to.meta.requiresAdmin && !authStore.isAdmin) { return next({ name: "live" }); }`), and hide the Configuration nav link for `viewer`s in `AppLayout.vue`.
  3. **Modular `ConfigurationShell.vue` IA, Safe `Escape` & Centered `.sv` Bar**:
     - Consolidate the artificial 9-tab `3×3` grid into **6 coherent domain sections**: `General & Time`, `Cameras & ONVIF`, `Recording & Streaming`, `AI & Smart Compression`, `Storage & Watermarks`, and `Security & Audit`.
     - Visually separate immediate operational actions (`Test NTP Offset`, `Test Host Ping`, `Export/Import Config JSON`, `Update Password`, `Camera CRUD`) into dedicated action footers/modals so they never masquerade as deferred `PUT /api/config` fields.
     - Fix `Escape` handling: if any modal (`isCameraModalOpen`, `isDiscoveryModalOpen`, `isFolderPickerOpen`, `isConfirmRevertOpen`) is open, close **only** the topmost modal; otherwise, if `dirtyCount > 0`, open `<ConfirmDialog>` asking whether to discard unsaved edits (plus `onBeforeRouteLeave` guard) — **never** silently calling `revertAll()`!
     - Center the floating `.sv` Save Bar relative to `.cfg-right` via CSS layout (`position: sticky; bottom: 20px; margin-inline: auto;` inside `.cfg-right`) instead of brittle viewport `left: calc(50% + 134px)`.

#### Phase 3 Verification Gate (`G-P3`)
```bash
pnpm --filter @vms/api-server test
pnpm --filter @vms/web-dashboard typecheck
pnpm --filter @vms/web-dashboard test
pnpm --filter @vms/web-dashboard build
```

---

### Phase 4 — Unified Design System, View UX Repairs, Accessibility & Gate Enforcement

**Objective**: Unify all UI primitives and views onto one flat, offline-capable, WCAG 2.1 AA-compliant token system (`HIGH-24`, `MED-05`, `LOW-03`), restore the VMAF Telemetry Center (`D-010`), resolve all playback/telemetry/PTZ/RBAC defects across views (`HIGH-17`, `HIGH-22`, `HIGH-23`, `MED-01`–`MED-03`), and make `check-i18n.mjs` and `check-design-tokens.mjs` strict, non-bypassable gates (`HIGH-25`).

---

#### Task P4.1 — Self-Hosted Fonts, Flat Quantis Surfaces, Accessible `ui/*` Primitives & Contrast Fixes (`HIGH-24`, `MED-05`, `LOW-03`)

- **Target Files**:
  - [index.html](file:///d:/anothervms/apps/web-dashboard/index.html#L8-L10), `apps/web-dashboard/public/fonts/{Urbanist-Variable.woff2,GeistMono-Variable.woff2}`, [nginx.conf](file:///d:/anothervms/apps/web-dashboard/nginx.conf#L14)
  - [style.css](file:///d:/anothervms/apps/web-dashboard/src/style.css)
  - [Button.vue](file:///d:/anothervms/apps/web-dashboard/src/components/ui/Button.vue), [Badge.vue](file:///d:/anothervms/apps/web-dashboard/src/components/ui/Badge.vue), [Switch.vue](file:///d:/anothervms/apps/web-dashboard/src/components/ui/Switch.vue), [Slider.vue](file:///d:/anothervms/apps/web-dashboard/src/components/ui/Slider.vue), [Input.vue](file:///d:/anothervms/apps/web-dashboard/src/components/ui/Input.vue)
  - Delete orphaned files: `apps/web-dashboard/src/components/ui/{Card,CardHeader,CardTitle,CardContent}.vue` and `apps/web-dashboard/src/app.ts` (+ `app.test.ts`).

- **Implementation Steps**:
  1. **Self-Host Variable Fonts & Purge External Google Fonts**:
     - Vendor `Urbanist-Variable.woff2` and `GeistMono-Variable.woff2` in `apps/web-dashboard/public/fonts/`, declare `@font-face` (`font-display: swap`) in `style.css`, remove `<link href="https://fonts.googleapis.com/...">` from [index.html](file:///d:/anothervms/apps/web-dashboard/index.html#L8-L10), and remove `https://fonts.googleapis.com` / `https://fonts.gstatic.com` from `nginx.conf` CSP (`style-src 'self' 'unsafe-inline'; font-src 'self' data:;`).
  2. **Flatten Glassmorphism & Heavy Shadows (`D-007`, Spec §11)**:
     - Replace `--glass: #ffffff8f` / `#ffffff0d` with opaque flat surfaces (`#fcfcfb` light / `#161615` dark), replace `--sh: ... 0 24px 48px -30px` with `0 1px 2px rgba(0,0,0,0.04)` + `1px solid var(--line)`, and remove every `backdrop-filter: blur(...)` in `TimelineView.vue` and `ConfigurationShell.vue`.
  3. **Fix All 11 WCAG 2.1 AA Contrast Failures (`≥ 4.5:1`) & Sub-44px Hit Areas**:
     - Add `size?: "sm" | "md" | "lg"` to [Button.vue](file:///d:/anothervms/apps/web-dashboard/src/components/ui/Button.vue) (`sm` uses `min-h-[36px] px-3 text-xs` with invisible `::after` hit-area expansion to `44×44px` on coarse pointers; `md` `min-h-[44px] px-4`; `lg` `min-h-[48px] px-5`).
     - Update button/badge colors to pass `4.5:1` with `#FFFFFF` or dark ink:
       - Primary action fill: `#1d5bbf` (`#FFFFFF` on `#1d5bbf` = **6.33:1**, replacing `#007AFF` 4.02:1; also used on `BboxOverlay.vue` pill labels).
       - Destructive fill: `#c42b23` (`#FFFFFF` on `#c42b23` = **5.66:1**, replacing `#FF3B30` 3.55:1).
       - Success fill: `#1c743e` (`#FFFFFF` on `#1c743e` = **5.74:1**, replacing `#34C759` 2.22:1).
       - [Badge.vue](file:///d:/anothervms/apps/web-dashboard/src/components/ui/Badge.vue): `default` `#184999` on `#e8f1fd` (**7.8:1**), `success` `#165e32` on `#e6f6ec` (**7.3:1**), `warning` `#8a3c00` on `#fff3e0` (**6.9:1**), `destructive` `#a61d17` on `#fdecea` (**7.4:1**), and light `.pill.warn` `#94361c` (**5.9:1**).
       - Replace `text-zinc-400` on light cards in `ClassTogglePanel.vue` with `text-zinc-600` (**7.0:1**) and `text-zinc-500` on dark cards in `CameraControlPanel.vue` with `text-zinc-300` (**9.8:1**).
       - Replace all `indigo-*` classes and `☀️`/`🌙` emojis in `CameraControlPanel.vue` & `LiveMatrixView.vue` with Quantis `--iris` tokens and Lucide `<Sun />` / `<Moon />` icons.
       - Make `VideoPlayer.vue` Fullscreen button visible on `:focus-visible` and `@media (hover: none)` (`opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100`, `w-11 h-11`).

---

#### Task P4.2 — Restore VMAF Telemetry Center (`/vmaf`) (`D-010`, `HIGH-24`)

- **Target Files**:
  - `apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue` (new view `<240 LOC`)
  - [router/index.ts](file:///d:/anothervms/apps/web-dashboard/src/router/index.ts#L56-L58), [router.test.ts](file:///d:/anothervms/apps/web-dashboard/src/router.test.ts#L34-L38)
  - [AppLayout.vue](file:///d:/anothervms/apps/web-dashboard/src/components/AppLayout.vue)

- **Implementation Steps**:
  1. Build `VmafTelemetryView.vue` consuming `telemetryStore` (`/api/vmaf/probes`, `/api/stats/vmaf-probes`, and live Socket.IO `transcode:probe_step`, `vmaf:progress`, and `recording:status` events):
     - **Queue & Active Worker Strip**: Shows waiting/prioritized job count, active recording ID, current phase (`PROBING`/`ENCODING`/`VERIFYING`), and progress bar (`tabular-nums`).
     - **CQ-vs-VMAF Bisection Chart**: SVG scatter/step curve of tested `CQ` (`18..48`) vs `sample_vmaf_mean` and `sample_vmaf_p25`, plotting dashed horizontal reference lines at `targetVmafMean` (`85.0`) and `targetVmafP25` (`81.0`) plus `CUDA` vs `CPU` backend pill.
     - **Forensic Savings Ledger**: Per-camera raw bytes vs compressed bytes, space saved `%`, and admin-only `"Trigger Smart Probe"` button.
  2. Replace the `path: "vmaf"` redirect child entry under `path: "/"` in [router/index.ts](file:///d:/anothervms/apps/web-dashboard/src/router/index.ts#L56-L58) with `{ path: "vmaf", name: "vmaf-telemetry", component: () => import("../views/vmaf/VmafTelemetryView.vue"), meta: { requiresAuth: true } }` (keeping relative child path `"vmaf"` without a leading `/`), add the nav link in `AppLayout.vue`, and update [router.test.ts](file:///d:/anothervms/apps/web-dashboard/src/router.test.ts#L34-L38) (`child("vmaf")`) to assert `child("vmaf")?.name === "vmaf-telemetry"` and `child("configuration")?.meta?.requiresAdmin === true`.

---

#### Task P4.3 — View-by-View Logic, Accessibility & Performance Repairs (`HIGH-17`, `HIGH-22`, `HIGH-23`, `MED-01`–`MED-03`)

- **Target Files**:
  - [TimelineView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/TimelineView.vue), [services/playback.ts](file:///d:/anothervms/apps/web-dashboard/src/services/playback.ts), [routes/recordings.ts](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L180)
  - [HardwareMonitorView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/HardwareMonitorView.vue), [stores/telemetry.ts](file:///d:/anothervms/apps/web-dashboard/src/stores/telemetry.ts), [routes/stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts)
  - [LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue), [CameraControlPanel.vue](file:///d:/anothervms/apps/web-dashboard/src/components/CameraControlPanel.vue), [ClassTogglePanel.vue](file:///d:/anothervms/apps/web-dashboard/src/components/ClassTogglePanel.vue), [AppLayout.vue](file:///d:/anothervms/apps/web-dashboard/src/components/AppLayout.vue), [routes/onvif.ts](file:///d:/anothervms/apps/api-server/src/routes/onvif.ts#L340-L370)
  - [en.json](file:///d:/anothervms/apps/web-dashboard/src/locales/en.json), [id.json](file:///d:/anothervms/apps/web-dashboard/src/locales/id.json)

- **Implementation Steps**:
  1. **`TimelineView.vue`, `playback.ts` & `recordings.ts:180` (`HIGH-17`, `HIGH-10`)**:
     - Update `playable` in `recordings.ts:180` and `isRecordingPlayable` in `playback.ts:7` to `r.status !== "RECORDING" && (Boolean(r.has_raw) || Boolean(r.has_compressed))` so `SKIPPED`, `FAILED`, `QUEUED`, `PROBING`, `ENCODING`, and `VERIFYING` segments with intact raw files play immediately (Spec §2 E9 & §8.6).
     - Add `findOlderPlayableIndex(recordings, currentIndex)` in `playback.ts` (`index + 1` scan on newest-first list) and wire `playPreviousSegment` to it.
     - Use `useMediaTicket().acquirePlaybackStream(rec.id, mode)` so `<video :src>` only updates **after** the fresh `media_ticket` resolves (aborting superseded segment clicks).
     - Disable `"Raw Mode"` (`:disabled="!activeRecording?.has_raw"`) once `raw_deleted_at` is set; auto-switch `playbackMode` to `"compressed"` when `has_raw` is `false`.
     - Compute compression bar widths relative to `const maxBytes = Math.max(rawBytes, compBytes, 1);` (`rawPct = (rawBytes / maxBytes) * 100`, `compPct = (compBytes / maxBytes) * 100`).
     - Position AI activity ribbon bars with `position: absolute; left: ${(w.start_offset_sec / durationSec) * 100}%; width: ${(20 / durationSec) * 100}%` instead of `.band-bar { flex: 1 }`.
     - Fix `en.json` / `id.json` interpolations: `timeline.eventsCount: "{filtered} / {total} events detected"` (`"{filtered} / {total} kejadian terdeteksi"`) and `timeline.activityWindows: "{count} × 20s activity windows"` (`"{count} jendela aktivitas 20 dtk"`), plus add placeholder parity checks to `i18n.test.ts`!
     - Delete the fabricated equalizer bars (`L273-289`), render unprobed `RAW` VMAF cells with neutral `var(--mu)` instead of warning orange, upgrade `captureSnapshot` to crop split slices `(0, vh * sliceIndex / splitCount, vw, vh / splitCount)` while honoring `snapshotFormat` (`image/jpeg` | `image/png` | `image/webp`), `snapshotQuality`, and optional timestamp/camera canvas overlay, and register `keydown` listeners for `F` (fullscreen) and `Alt+ArrowLeft` / `Alt+ArrowRight` (guarded against input elements) + pointer-drag scrubbing (`min-height: 36px` touch hit track).
  2. **`HardwareMonitorView.vue`, `telemetry.ts` & `stats.ts` (`MED-01`, `MED-02`)**:
     - Wire the `Export` button to download a real timestamped JSON telemetry snapshot (`Blob` + `URL.createObjectURL` + `quantis-telemetry-${iso}.json`).
     - Start `historyCpu/Gpu/Vram/Net` in `telemetry.ts:255` with `[initialValue]` (growing organically to 30 samples instead of filling 30 fake flatline points) and clamp Catmull-Rom `sm(p)` Y coordinates to `[0, 100]`.
     - Bind header `.dot` color to real health state (`ok` / `warn` / `crit`), read watermark labels from `uiPublic`, hide the `/configuration` link for `viewer`s, and delete the ~885 lines of duplicated `style.css` at the bottom of `HardwareMonitorView.vue`.
     - In `routes/stats.ts`: remove the `catch {}` hardcoded `Hikvision CCTV` / `v380 pro` mock fallback (`L173-175`); use `getMediaMtxApiBaseUrl()` instead of `MEDIAMTX_API_BASE` (`L180`); replace per-request mutable `getCpuTickDelta()` with a single background `2000ms` sampler; report `gpu.status: gpuStats ? "online" : "offline"` (`L461`); bound `vmaf_probe_logs` aggregation (`WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 30 DAY)`); stop decrypting `rtsp_url_enc` on every `GET /api/cameras` row (derive masked URL from stored `rtsp_host` + boolean `has_credentials` column or cached masked string); and emit `hw:stats` over Socket.IO every 2s per Spec §6.3!
     - Replace hardcoded `"Disk D:"`, `"/data · Drive D:\\"`, `"GPU Load · RTX 4060"`, `"Windows Host"`, and `"WSL2 MicroVM"` in `en.json` / `id.json` (`L107-138`) with dynamic `{mountPath}`, `{gpuModel}`, and `{osPlatform}` values returned by `/api/stats/hardware`.
  3. **`LiveMatrixView.vue`, `CameraControlPanel.vue`, `routes/onvif.ts` & `AppLayout.vue` (`HIGH-22`, `HIGH-23`, `MED-02`, `MED-03`)**:
     - Label grid layout controls `1 Col`..`4 Cols`, bind tile status badge to live `VideoPlayer` state (`Streaming` / `Connecting` / `Offline` / `Disabled` using `Number(c.enabled) === 1`), `watch(() => cameraIds.value, ...)` to join/leave Socket.IO `camera:{id}` rooms reactively, un-nest `<button>` inside `<router-link>` / `<div role="button">`, and hide/disable admin-only controls (`Add Camera`, `ClassTogglePanel` switches, `CameraControlPanel`) when `!authStore.isAdmin` (plus revert switch state on HTTP error in `ClassTogglePanel.vue:225`).
     - In `CameraControlPanel.vue` + `routes/onvif.ts`: cache resolved `(ptzUrl, imagingUrl, profileToken, videoSourceToken)` per camera in memory (`5m` TTL, invalidated on camera update) so PTZ moves execute in **1 SOAP call instead of 4**; track `isPtzActive = ref(false)` so `@pointerleave` only sends `stop` when a move is actually active; add `@pointercancel="stopPtz"`, `onUnmounted(() => { if (isPtzActive.value) void stopPtz(); })`, and keyboard `@keydown.enter.prevent` / `@keyup.enter`; replace WDR raw `<button>` with Reka `<Switch>`; stop `AUTO/Day/Night` clicks from pushing unapplied slider drafts; and replace native `confirm()`/`alert()` on Reboot with `<ConfirmDialog>` + `if (!res.ok) throw ...` error toast!
     - In `AppLayout.vue:418`, keep `.tb.id` (language switcher) visible on mobile viewports (`<= 860px`, compact `ID/EN` pill `min-width: 44px; min-height: 44px`).

---

#### Task P4.4 — Upgrade `check-i18n.mjs` & `check-design-tokens.mjs` to Non-Bypassable Gates (`HIGH-25`)

- **Target Files**:
  - [scripts/check-i18n.mjs](file:///d:/anothervms/scripts/check-i18n.mjs)
  - [scripts/check-design-tokens.mjs](file:///d:/anothervms/scripts/check-design-tokens.mjs)
  - `apps/web-dashboard/src/locales/{en,id}.json`

- **Implementation Steps**:
  1. **Localize All ~250+ Hardcoded Indonesian/English Strings** across `ConfigurationShell` + sections/modals, `CameraControlPanel.vue`, `ClassTogglePanel.vue`, `App.vue` (`aria-label`), `HardwareMonitorView.vue`, `LiveMatrixView.vue`, and toast helpers into structured keys in both `en.json` and `id.json`.
  2. **Rewrite [scripts/check-i18n.mjs](file:///d:/anothervms/scripts/check-i18n.mjs)**:
     - Extract the outer `<template>` block using greedy `/<template>([\s\S]*)<\/template>/` (so nested `<template v-if>` tags never truncate scanning at line 177!).
     - Scan visible text nodes, user-facing static attributes (`title="..."`, `placeholder="..."`, `aria-label="..."`), and `<script setup>` `showToast("...")` / `errorMessage.value = "..."` literals.
     - Verify identical key sets AND identical `{placeholder}` parameter sets between `en.json` and `id.json`.
     - Exit `process.exit(1)` whenever `violations.length > 0` (zero silent `[WARN]` pass-throughs!).
  3. **Rewrite [scripts/check-design-tokens.mjs](file:///d:/anothervms/scripts/check-design-tokens.mjs)**:
     - Scan both template class strings AND `<style>` / `.css` blocks across `apps/web-dashboard/src/`:
       - Fail (`exit 1`) on Tailwind forbidden classes (`bg-gradient-*`, `from-*`, `to-*`, `shadow-2xl`, `backdrop-blur*`, `indigo-*`, `purple-*`, `violet-*`).
       - Fail (`exit 1`) on raw CSS `backdrop-filter`, `linear-gradient(`, `radial-gradient(`, `conic-gradient(`, external `fonts.googleapis.com`, emoji characters in `.vue` templates, and any unlayered bare `button {` or `svg {` reset outside `@layer base` in `style.css`.

#### Phase 4 Verification Gate (`G-P4`)
```bash
node scripts/check-i18n.mjs
node scripts/check-design-tokens.mjs
pnpm --filter @vms/web-dashboard typecheck
pnpm --filter @vms/web-dashboard test
pnpm --filter @vms/web-dashboard build
```

---

### Phase 5 — Mandatory Security Verification Plan, De-Gamed Gates, E2E/CI & Repository Hygiene

**Objective**: Enforce end-to-end security verification across every layer (`mandatory-secure-web-skills` & Spec §10), purge every fabricated `"PASS"` branch from verification/soak scripts (`HIGH-25`), repair Playwright E2E and CI MySQL/Redis integration suites (`HIGH-26`, `LOW-04`), replace destructive Windows batch scripts (`HIGH-27`), and clean repository clutter (`LOW-01`, `LOW-02`, `LOW-05`).

---

#### Task P5.1 — Mandatory Dedicated Security Verification Plan (`mandatory-secure-web-skills` & Spec §10)

Every security control implemented in Phases 0–4 MUST be validated by automated assertions in `apps/api-server/src/security-verification.integration.test.ts`, `apps/web-dashboard/e2e/vms.spec.ts`, and `scripts/security-audit.mjs`. In accordance with `mandatory-secure-web-skills` Testing Rules, **all test HTTP servers, MySQL test instances, and Redis test instances MUST bind strictly to `127.0.0.1` (`localhost`) — never `0.0.0.0`**.

| Domain | Mandatory Security Control | Concrete Verification Test & Expected Outcome |
|---|---|---|
| **1. Input Validation, HTTP Methods & SQL Safety** | `.strict()` Zod validation on all REST bodies & query params; HTTP method allow-list (`TRACE`/`TRACK` -> `405`); 100% parameterized SQL (`?` / `%s`); generic error bodies hiding SQL internals. | Send unknown JSON keys (`{"extra":1}`) to `PUT /api/config`, `POST /api/cameras`, `PUT /api/cameras/:id/classes` → `400`. Send `?from=not-a-date` and `?class_id=' OR 1=1--` to `/api/events` & `/api/recordings` → `400` (zero SQL error text). Send `TRACE /api/healthz` → `405`. Static AST/grep gate confirms zero template-interpolated SQL strings. |
| **2. Frontend XSS, Quoting & Safe DOM APIs** | Vue template auto-escaping + quoted HTML attributes; zero `v-html`, `innerHTML`, `outerHTML`, `document.write`, or `insertAdjacentHTML`; zero `alert()`/`confirm()`/`prompt()`; zero `console.log` of tokens/user objects; `maskRtspUrl` PII/credential masking. | Seed camera name `<img src=x onerror=window.__xss=1>` and RTSP URL `rtsp://admin:pass#hash?q=1@192.168.1.50:554/ch1` → Playwright asserts `window.__xss === undefined`, literal escaped text rendered, API/Socket/log capture contains `rtsp://***:***@192.168.1.50:554/ch1` and zero occurrences of `pass#hash`. Static grep confirms zero `v-html`, `innerHTML`, `alert(`, `confirm(`, `prompt(` in `apps/web-dashboard/src/`. |
| **3. Storage, Cookie Hardening, CSRF & Session Lifecycle** | Zero tokens in `localStorage`/`sessionStorage`; `HttpOnly; Secure; SameSite=Strict; Path=/api/auth` cookie (`__Secure-refreshToken` when `COOKIE_SECURE=true`, dynamic `maxAge`); `Origin === WEB_ORIGIN` + `X-Requested-With: XMLHttpRequest` CSRF check; HS256 algorithm pinning (`alg: "none"` rejected); 5s multi-tab refresh grace; full state clear + Socket disconnect + `sessionGen` bump on logout & password change. | Assert `window.localStorage` has zero auth keys after login. POST `/api/auth/refresh` and `/api/auth/logout` with `Origin: https://evil.example` or without `X-Requested-With` → `403`. Fire 2 concurrent `/api/auth/refresh` requests with identical cookie within `500ms` → both return `200`; replay same cookie `6s` later → `401` and JTI set revoked. Call `/api/auth/logout` → active Socket.IO client disconnects within `500ms` and existing `stream_ticket` returns `401`. |
| **4. CSP, SRI, Clickjacking & Cache Headers** | Strict CSP with `worker-src 'self' blob:; object-src 'none'; frame-ancestors 'self'`; zero external CDNs/Google Fonts (all assets first-party locked); `X-Frame-Options: SAMEORIGIN`; `X-Content-Type-Options: nosniff`; `Permissions-Policy: camera=(), microphone=(), geolocation=()`; `Cache-Control: private, no-store` on `/api/*` & video Range responses; non-wildcard CORS. | `curl -sI http://127.0.0.1:8080/` and `GET /api/recordings/:id/stream` assert exact `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`, `Permissions-Policy`, and `Cache-Control` headers; Playwright asserts zero CSP violation `securitypolicyviolation` events while LL-HLS Web Worker runs. |
| **5. SSRF, Bounded Safe XML & Outbound Guards** | `OutboundNetworkGuard` resolves DNS and blocks `127.0.0.0/8`, `::1`, `::ffff:127.0.0.1`, `169.254.169.254`, integer/hex IPs, and Docker hostnames (`mysql`, `redis`, `mediamtx`); `fast-xml-parser` (`processEntities: false`, `512 KiB` stream cap); SOAP `XAddr` pinned to camera IP; `requireRole("admin")` on all ONVIF & config routes. | Inject mock DNS resolving `rebind.attacker.test -> 127.0.0.2` and `http://mediamtx:9997` into `POST /api/cameras`, `POST /api/config/test-camera-ping`, and SOAP `<XAddr>` → all rejected (`400`/`422`). Feed `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>` and a `1 MiB` XML stream into `onvif/client.ts` → entity unexpanded and stream aborted at `512 KiB`. Request `GET /api/config` and `GET /api/onvif/camera/1/controls` as `viewer` → `403`. |
| **6. Path Sandbox & Shell-Free Execution** | `StorageDirectoryManager` enforces `fsp.realpath` + trailing `path.sep` inside `/data`; `recordings/:id/stream` resolves strictly by integer DB ID; `spawn(bin, args, { shell: false })` with process-group timeouts; `authenticateMediaToken` rejects `?token=<accessJwt>`. | Attempt `POST /api/config/storage/validate` with `"/data/../etc"`, `"/data-malicious"`, and a symlink `/data/link -> /tmp` → all rejected (`400`). Request `/api/recordings/1/stream?token=<accessJwt>` → `401`. Static AST scan confirms zero `child_process.exec` or `shell: true` calls. |
| **7. DB Least Privilege, DoS Defense & Dependency Audit** | Scoped MySQL users (`vms_ai` cannot `SELECT` `users` or `DROP TABLE`); MySQL/Redis/RTSP/API unexposed on host in prod `docker-compose.yml`; MediaMTX `:9997` requires internal secret; `/internal/mediamtx/auth` enforces webhook secret + `20/min` IP failure limit + `AsyncSemaphore(4, 16)`; `scan-secrets.mjs` + `pnpm audit` + `pip-audit`. | Connect as `vms_ai` in integration test and execute `SELECT * FROM users` → MySQL `ER_TABLEACCESS_DENIED_ERROR` (`1142`). Fire 30 concurrent invalid Basic-auth requests at `/internal/mediamtx/auth` → bounded RAM (`<= 256 MiB` Argon2 peak) returning `429`/`503`. Run `pnpm audit --prod` and `uv run --python 3.12 --with pip-audit pip-audit` → `0` unaddressed high/critical vulnerabilities. |

> [!NOTE]
> **Explicit Security Scope Rationale (`docs/DECISIONS.md` / Spec §1 Non-Goals)**: Quantis VMS is an offline-capable single-node LAN forensic appliance where Spec §1 ([VMS_BUILD_SPEC.md](file:///d:/anothervms/docs/VMS_BUILD_SPEC.md#L25)) explicitly designates rich user management, cloud multi-node deployment, and end-user file uploads as **Non-Goals** (video enters solely via authenticated RTSP pull and JSON config imports parse strictly in memory via Zod with a `100 KiB` body limit). External OAuth2/OIDC identity providers, MFA enrollment, external HaveIBeenPwned API lookups, and user file-upload antivirus/CDR pipelines are therefore documented as intentional architectural exclusions in `docs/DECISIONS.md` (`D-012`), while local password strength (`8–128` chars, full printable Unicode, `argon2id` `64 MiB`) and internal Docker network isolation (`vms-net`) + optional MySQL TLS (`MYSQL_SSL_MODE`) are enforced.

---

#### Task P5.2 — De-Game All Four Verification & Soak Scripts (`HIGH-25`)

- **Target Files**:
  - [scripts/security-audit.mjs](file:///d:/anothervms/scripts/security-audit.mjs)
  - [scripts/e2e-verifier.mjs](file:///d:/anothervms/scripts/e2e-verifier.mjs)
  - [scripts/clean-clone-test.sh](file:///d:/anothervms/scripts/clean-clone-test.sh)
  - [scripts/soak-test.mjs](file:///d:/anothervms/scripts/soak-test.mjs)

- **Implementation Steps**:
  1. **`scripts/security-audit.mjs`**:
     - Delete every fabricated fallback (`Sec.7` `else { status: "PASS" }`, `Sec.9` hardcoded `"pnpm audit: 0 vulnerabilities"` string). Execute real `spawnSync("pnpm", ["audit", "--audit-level=high"])` and `spawnSync("uv", ["run", "--python", "3.12", "--with", "pip-audit", "pip-audit"])`, parse `docker compose config --format json` across **all** services (including `rtsp-proxy`), assert HTTP status codes (`401`/`403`/`429`) on live checks (reporting `UNVERIFIED-HW` if the stack is not running), grep `README.md` (not `VMS_BUILD_SPEC.md`) for AGPL-3.0 + FFmpeg nonfree notices (`Sec.10`), and exit `process.exit(1)` if any check is `FAIL`.
  2. **`scripts/e2e-verifier.mjs`**:
     - Replace every `catch` / `else` `{ status: "PASS" }` branch (`G6.2`, `G6.3`, `G6.4`, `G6.6`, `G6.7`) with `{ status: "FAIL", evidence: err.message }` (or `UNVERIFIED-HW` solely when NVIDIA GPU runtime is absent on `[HW]` gates), assert `sizesMatch === true` on `G6.3`, and exit `1` on any `FAIL`.
  3. **`scripts/clean-clone-test.sh`**:
     - Generate ephemeral secrets via `node scripts/gen-env.mjs`, run `docker compose up -d --build --wait`, poll `http://127.0.0.1:8080/readyz` until HTTP `200` (failing with `docker compose logs` and `exit 1` on timeout), and tear down cleanly in a `trap` handler.
  4. **`scripts/soak-test.mjs`**:
     - Default soak duration to `SOAK_DURATION_MIN=60` (`60 × 60s = 3600s` per Spec §12 Gate G7.3, configurable via `--minutes` for smoke runs while labeling `< 60m` runs `PARTIAL-SMOKE`, never `G7.3 PASS`), sampling container RSS and GPU VRAM every 60s and failing on sustained monotonic memory growth (`> 15%` slope over the second half of the soak).

---

#### Task P5.3 — Rewrite Playwright E2E Suite (`apps/web-dashboard/e2e/vms.spec.ts`) (`HIGH-26`)

- **Target Files**:
  - [apps/web-dashboard/e2e/vms.spec.ts](file:///d:/anothervms/apps/web-dashboard/e2e/vms.spec.ts)
  - [apps/web-dashboard/playwright.config.ts](file:///d:/anothervms/apps/web-dashboard/playwright.config.ts) (bind preview server strictly to `127.0.0.1`)

- **Implementation Steps**:
  1. Replace the stateless `/api/auth/refresh -> 200` `beforeEach` mock with a **stateful `isLoggedIn` fixture** (`false` initially -> `/api/auth/refresh` returns `401` so `/login` renders cleanly without `guestOnly` redirect; flips `true` when `POST /api/auth/login` succeeds; flips `false` on `POST /api/auth/logout`).
  2. Remove all dead `localStorage.setItem("vms_access_token", ...)` calls and obsolete `.card` login selectors; target semantic `getByRole` / `data-testid` selectors across `LoginView`, `LiveMatrixView`, `VmafTelemetryView`, `TimelineView`, `HardwareMonitorView`, and `ConfigurationShell`.
  3. Mock `/api/config` and `/api/config/ui-public` using the exact nested 9-section `SystemConfig` contract (verifying `viewer` role is redirected away from `/configuration` and cannot toggle admin switches).
  4. **Re-enable `color-contrast` in `@axe-core/playwright`** (removing `.disableRules(["color-contrast"])` at `L267`) and assert `expect(accessibilityScanResults.violations).toEqual([])` in both light and dark themes at `1440×900` and `360×800` viewports!

---

#### Task P5.4 — ESLint 9 Flat Config, `dotenv` Quiet Mode & PR-Gated MySQL/Redis CI Workflow (`HIGH-26`, `LOW-04`)

- **Target Files**:
  - `eslint.config.mjs` (new root flat ESLint config using `typescript-eslint` + `eslint-plugin-vue`)
  - [package.json](file:///d:/anothervms/package.json), `apps/*/package.json`, `services/media-engine/recorder/package.json`
  - [index.ts](file:///d:/anothervms/apps/api-server/src/index.ts#L12-L14), [worker.ts](file:///d:/anothervms/apps/api-server/src/worker.ts#L12-L14), [connection.ts](file:///d:/anothervms/apps/api-server/src/db/connection.ts#L5-L7), [client.ts](file:///d:/anothervms/apps/api-server/src/redis/client.ts#L5-L7), [migrations.integration.test.ts](file:///d:/anothervms/apps/api-server/src/db/migrations.integration.test.ts#L9), [recorder/src/main.ts](file:///d:/anothervms/services/media-engine/recorder/src/main.ts#L7-L8), [recorder.integration.test.ts](file:///d:/anothervms/services/media-engine/recorder/src/recorder.integration.test.ts#L11-L12)
  - [.github/workflows/ci.yml](file:///d:/anothervms/.github/workflows/ci.yml)

- **Implementation Steps**:
  1. Pass `quiet: true` in all 7 `dotenv.config({ ..., quiet: true })` entrypoints/modules (`index.ts`, `worker.ts`, `db/connection.ts`, `redis/client.ts`, `db/migrations.integration.test.ts`, `recorder/src/main.ts`, and `recorder/src/recorder.integration.test.ts`) so structured JSON logs and test stdout are never polluted by `dotenv@17` banners (`LOW-04`).
  2. Configure root `eslint.config.mjs` banning `no-eval`, `no-implied-eval`, `vue/no-v-html`, `no-alert`, and unused variables; wire `"lint": "eslint ."` in TS/Vue workspaces while keeping `"typecheck": "tsc --noEmit"` / `"vue-tsc --noEmit"`.
  3. Upgrade [.github/workflows/ci.yml](file:///d:/anothervms/.github/workflows/ci.yml) so **every push and pull request** executes:
     - **Job 1 (`lint-and-gates`)**: `pnpm lint`, `pnpm typecheck`, `pnpm build`, `node scripts/scan-secrets.mjs`, `node scripts/check-i18n.mjs`, `node scripts/check-design-tokens.mjs`.
     - **Job 2 (`python-workers`)**: `astral-sh/setup-uv@v5` with `python-version: "3.12"` + `enable-cache: true`, running `ruff check` and `pytest` across **both** `services/ai-vision-worker` and `services/media-engine/rtsp-proxy`.
     - **Job 3 (`integration-db-redis`)**: Runs on **every PR** (removing `if: github.event_name == 'workflow_dispatch'`) using GitHub Actions `services:` (`mysql:8.4` on `127.0.0.1:3306` and `redis:7.4-alpine` on `127.0.0.1:6379`, configuring `requirepass` via `redis-cli CONFIG SET` prior to running tests) to execute all 7 MySQL-backed `api-server` integration test suites (`migrations` up/down/up + `auth` + `cameras` + `onvif` + `recordings` + `vmaf` + `yolo` + `security-verification`) plus `recorder` integration tests!
     - **Job 4 (`e2e-playwright`)**: Runs Chromium Playwright E2E + `axe` accessibility contrast checks against `127.0.0.1`.

```yaml
# .github/workflows/ci.yml — PR-Gated MySQL 8.4 + Redis 7.4 Integration Job Excerpt
  integration-db-redis:
    name: API & Recorder Integration (MySQL 8.4 + Redis 7.4)
    runs-on: ubuntu-latest
    services:
      mysql:
        image: mysql:8.4
        env:
          MYSQL_ROOT_PASSWORD: ci-root-password
          MYSQL_DATABASE: vms_test
          MYSQL_USER: vms_user
          MYSQL_PASSWORD: ci-password
        ports:
          - 127.0.0.1:3306:3306
        options: >-
          --health-cmd="mysqladmin ping -h 127.0.0.1 -uroot -pci-root-password"
          --health-interval=5s
          --health-timeout=3s
          --health-retries=10
      redis:
        image: redis:7.4-alpine
        ports:
          - 127.0.0.1:6379:6379
        options: >-
          --health-cmd="redis-cli ping"
          --health-interval=5s
          --health-timeout=3s
          --health-retries=10
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with:
          version: 10
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm
      - name: Install FFmpeg & Configure Redis Auth
        if: runner.os == 'Linux'
        run: |
          sudo apt-get update && sudo apt-get install -y --no-install-recommends ffmpeg redis-tools
          redis-cli -h 127.0.0.1 -p 6379 CONFIG SET requirepass ci-redis-password
      - run: pnpm install --frozen-lockfile
      - name: Run DB & Redis Integration Suites
        env:
          NODE_ENV: test
          MYSQL_HOST: 127.0.0.1
          MYSQL_PORT: "3306"
          MYSQL_DATABASE: vms_test
          MYSQL_USER: vms_user
          MYSQL_PASSWORD: ci-password
          REDIS_HOST: 127.0.0.1
          REDIS_PORT: "6379"
          REDIS_PASSWORD: ci-redis-password
          JWT_SECRET: ci-integration-jwt-secret-32-bytes-minimum-length
          CREDENTIAL_KEY: MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=
          MEDIAMTX_AUTH_SECRET: ci-mediamtx-internal-secret-value
        run: |
          pnpm --filter @vms/api-server test
          pnpm --filter @vms/recorder test
```

---

#### Task P5.5 — Safe Windows Host Scripts, Repository Cleanup & Operations Documentation (`HIGH-27`, `LOW-01`, `LOW-02`, `LOW-05`)

- **Target Files**:
  - [start-vms.bat](file:///d:/anothervms/start-vms.bat), [stop-vms.bat](file:///d:/anothervms/stop-vms.bat), [compact-wsl.bat](file:///d:/anothervms/compact-wsl.bat)
  - [scripts/host-ram-publisher.mjs](file:///d:/anothervms/scripts/host-ram-publisher.mjs)
  - `scripts/fetch-yolo-model.mjs` (checksummed model fetcher into `/data/models`), [.gitignore](file:///d:/anothervms/.gitignore#L53)
  - `README.md`, `docs/DECISIONS.md`, `docs/ARCHITECTURE.md`, `docs/RUNBOOK.md`

- **Implementation Steps**:
  1. **Fix `start-vms.bat`, `stop-vms.bat` & `host-ram-publisher.mjs`**:
     - In `host-ram-publisher.mjs`, write `process.pid` to `.vms-host-publisher.pid` on startup (removing on `SIGINT`/`SIGTERM`) and prune `discoveredMap` entries older than `5 * 60_000ms` on every tick so disconnected ONVIF cameras expire cleanly.
     - In `start-vms.bat`, check `.vms-host-publisher.pid` before spawning so duplicate daemons never accumulate.
     - In `stop-vms.bat`, **delete `wsl --shutdown`** (`L20`) completely! Instead, terminate the tracked PID in `.vms-host-publisher.pid` (`taskkill /PID <pid> /F` after verifying command line) and run `docker compose down` — leaving the developer's other WSL2 distributions and containers untouched!
     - In `compact-wsl.bat`, require explicit `[y/N]` interactive confirmation warning that VHDX compaction shuts down WSL2, and remove the root `/mnt/d/anothervms` `docker compose up -d` auto-start (`L43`).

```bat
:: stop-vms.bat — Safe Non-Destructive Quantis Shutdown (Zero wsl --shutdown)
@echo off
setlocal
cd /d "%~dp0"
title Quantis Stopper
echo ========================================================
echo                  QUANTIS - STOPPER
echo ========================================================
echo.
echo [1/2] Stopping host telemetry publisher (if running)...
if exist ".vms-host-publisher.pid" (
    set /p PUB_PID=<".vms-host-publisher.pid"
    if defined PUB_PID (
        taskkill /PID %PUB_PID% /F >nul 2>nul
    )
    del /f /q ".vms-host-publisher.pid" >nul 2>nul
)

echo [2/2] Stopping Quantis Docker Compose services gracefully...
where docker >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    docker compose down
) else (
    wsl bash -c "docker compose down"
)

echo.
echo [OK] Quantis services stopped cleanly (WSL2 host untouched).
pause
```

  2. **Repository & `scripts/` Cleanup Manifest (`LOW-01`, `LOW-02`)**:
     - **Remove Tracked Binary Weights from Git**: Delete `services/ai-vision-worker/yolov8n.pt`, `services/ai-vision-worker/yolov8n.onnx`, and untracked root `yolov8n.pt`; remove `!services/ai-vision-worker/yolov8n.pt` from [.gitignore](file:///d:/anothervms/.gitignore#L53); add `scripts/fetch-yolo-model.mjs` verifying SHA-256 checksum into `/data/models/` during setup/container entrypoint.
     - **Remove Duplicate & Stale Files**:
       - Delete duplicate spec [docs/3_VMS_BUILD_SPEC.md](file:///d:/anothervms/docs/3_VMS_BUILD_SPEC.md) (keeping canonical [docs/VMS_BUILD_SPEC.md](file:///d:/anothervms/docs/VMS_BUILD_SPEC.md)).
       - Delete duplicate `tests/rtsp_proxy.py` and personal-path ad-hoc scripts `apps/web-dashboard/e2e/test_{accordion_and_redesign,scroll_timeline,verify_redesign}.cjs`.
       - Delete or move historical root audit dumps (`AUDIT_*.md`, `REVIEW_*.md`, root `*.png` screenshots, `configuration-export.html`) out of the repository root.
       - Prune `scripts/` from 78 files down to the 13 supported operational/CI scripts (`check-i18n.mjs`, `check-design-tokens.mjs`, `scan-secrets.mjs`, `check-ffmpeg.sh`, `check-ffmpeg.ps1`, `verify.ps1`, `gen-env.mjs`, `fetch-yolo-model.mjs`, `host-ram-publisher.mjs`, `security-audit.mjs`, `e2e-verifier.mjs`, `soak-test.mjs`, `clean-clone-test.sh`) — deleting source-clobbering scripts (`apply-hw-updates.cjs`, `update-locales.cjs`, `update-compose-ports.cjs`, and one-off `debug-*`/`fix-*`/`test-*` scripts).
  3. **Complete Spec §14 Documentation (`LOW-05`)**:
     - Author `docs/ARCHITECTURE.md` (deepened module seams and interfaces, data flow, MediaMTX/RTSP proxy topology, ticket security model) and `docs/RUNBOOK.md` (MySQL 8.4 backup/restore, credential rotation, NVIDIA Container Toolkit & RTX 4060 NVENC troubleshooting, watermark alerts), and verify `README.md` documents Ultralytics AGPL-3.0 and FFmpeg `--enable-nonfree` local-build licensing rules (Spec §2 E19 & §10 item 10).

#### Phase 5 Verification Gate (`G-P5`) & Final Release Checklist
```bash
pnpm lint
pnpm typecheck
pnpm test
node scripts/scan-secrets.mjs
node scripts/check-i18n.mjs
node scripts/check-design-tokens.mjs
pnpm --filter @vms/web-dashboard exec playwright test
uv run --python 3.12 --directory services/ai-vision-worker pytest -q
uv run --python 3.12 --directory services/ai-vision-worker ruff check .
uv run --python 3.12 --with pytest,ruff,cryptography,redis pytest services/media-engine/rtsp-proxy/test_digest_auth.py -q
uv run --python 3.12 --with ruff ruff check services/media-engine/rtsp-proxy
node scripts/security-audit.mjs
```

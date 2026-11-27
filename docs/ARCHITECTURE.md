# Quantis Architecture Document

This document describes the module boundaries, data flows, pipeline lifecycles, and security invariants of the Quantis Video Management System (VMS).

---

## 1. System Topology & Data Flow

```mermaid
flowchart TD
    subgraph Edge ["IP Cameras & ONVIF Sources"]
        Cam["RTSP / RTSPS / ONVIF Cameras\n(Basic & RFC 2617 Digest Auth)"]
    end

    subgraph MediaPlane ["Media Routing & Capture"]
        Proxy["vms-rtsp-proxy (:8555 internal)\nAES-256-GCM Credential Decrypt & Digest Relay"]
        MediaMTX["vms-mediamtx (:8554 / :8888 / :8889)\nSingle-Pull RTSP Relay + LL-HLS + WebRTC WHEP"]
        Recorder["vms-recorder\nSupervised Zero-CPU FFmpeg Segmenter\nFragmented MP4 (frag_keyframe+empty_moov)"]
    end

    subgraph ComputePlane ["GPU Analytics & Compression"]
        Vision["vms-ai-vision-worker (Python 3.12)\nYOLO26n FP16 / Fingerprinted TensorRT\nSub-Second Class Toggle & 20s Activity Indexer"]
        Transcoder["vms-transcode-worker (BullMQ v6)\n8-Bit VMAF Bisection Search (libvmaf_cuda)\nChunked NVENC AV1/HEVC + 5-Point Verification"]
    end

    subgraph DataPlane ["Persistence & Sandbox"]
        MySQL[("MySQL 8.4 (UTC +00:00)\nScoped Service Accounts\nusers / cameras / recordings / audit")]
        Redis[("Redis 7.4 (--requirepass)\nPub/Sub, Ticket Revocation, Rate Limits")]
        Disk[("/data Canonical Sandbox\n/data/raw, /data/compressed, /data/tmp, /data/models")]
    end

    subgraph ControlPlane ["API & Web Console"]
        APIServer["vms-api-server (:3000 internal)\nExpress 5 + Socket.IO + Strict Zod"]
        Dashboard["vms-web-dashboard (:8080)\nNginx Reverse Proxy + Vue 3 + Quantis Tokens"]
    end

    Cam -->|RTSP / RTSPS| Proxy
    Proxy -->|Loopback Relay| MediaMTX
    MediaMTX -->|RTSP| Recorder
    MediaMTX -->|RTSP| Vision
    MediaMTX -->|WHEP / LL-HLS via Nginx| Dashboard

    Recorder -->|Write .mp4| Disk
    Recorder -->|RECORDING -> RAW / SKIPPED| MySQL
    Vision -->|ai:detections & rev sync| Redis
    Vision -->|Activity Windows & Events| MySQL

    Transcoder <-->|Prioritized ZSET & Heartbeat| Redis
    Transcoder <-->|Transitions & Probe Logs| MySQL
    Transcoder -->|Read Raw / Write Verified MP4| Disk

    APIServer <-->|Queries & Audit Trail| MySQL
    APIServer <-->|Tickets, Sessions & Pub/Sub| Redis
    APIServer -->|Range 206 Streaming| Disk
    Dashboard <-->|HTTPS / REST / WS| APIServer
```

### Active Dashboard Routes (`apps/web-dashboard/src/router/index.ts`)

| Route | Name | Component | Layout & Access | Legacy Redirects |
|---|---|---|---|---|
| `/login` | `login` | `LoginView.vue` | Standalone (`guestOnly: true`) | — |
| `/live` | `live` | `LiveMatrixView.vue` | `AppLayout` (`requiresAuth: true`) | `/`, `/matrix`, `/:pathMatch(.*)*` |
| `/playback` | `playback` | `TimelineView.vue` | `AppLayout` (`requiresAuth: true`) | `/timeline` |
| `/monitor` | `monitor` | `HardwareMonitorView.vue` | `AppLayout` (`requiresAuth: true`) | `/hardware` |
| `/processes` | `processes` | `ProcessingMonitorView.vue` | `AppLayout` (`requiresAuth: true`) | — |
| `/configuration` | `configuration` | `ConfigurationShell.vue` | `AppLayout` (`requiresAuth: true`, `requiresAdmin: true`) | `/settings` |

---

## 2. Deepened Domain Modules

| Module | Location | Responsibility & Invariants |
|---|---|---|
| **`MediaTicketService`** | `apps/api-server/src/auth/media-ticket.ts` | Mints short-lived (`60–300s`) single-purpose HS256 `media_ticket` and `stream_ticket` tokens carrying `sessionGen`. Rejects Bearer access JWTs in URL query strings and invalidates all active tickets on logout or password rotation. |
| **`OutboundNetworkGuard`** | `apps/api-server/src/security/outbound-guard.ts` | Resolves hostnames via `dns.lookup(..., { all: true })` and rejects loopback (`127.0.0.0/8`, `::1`, `::ffff:127.0.0.1`), link-local/metadata (`169.254.0.0/16`), multicast, integer/octal/hex IP aliases, and internal container names (`mysql`, `redis`, `mediamtx`, `rtsp-proxy`, `api-server`). |
| **`CameraProvisioningService`** | `apps/api-server/src/cameras/provisioning.service.ts` | Owns camera CRUD, AES-256-GCM encryption, cached credential masking (`rtsp://***:***@host`), transactional split-sensor child slice lifecycle (`parent_camera_id`), soft-archive (`archived_at`), restore, and optional `?purgeMedia=true` disk cleanup. |
| **`SystemConfigStore`** | `apps/api-server/src/config/store.ts` | Owns the 9-section typed `SystemConfig` schema (`.strict()` + post-merge `.superRefine()` cross-field checks), transactional MySQL persistence (`FOR UPDATE`), `system_audit_logs` recording, `config:changed` Redis broadcasts, and viewer-safe `/api/config/ui-public` projection. |
| **`StorageDirectoryManager`** | `apps/api-server/src/config/storage-dirs.ts` | Enforces `fsp.realpath` + trailing `path.sep` containment inside `/data`, rejects `..` traversal and symlinks escaping `/data`, and serves singleflight-cached disk breakdowns. |

---

## 3. Core Pipelines

### A. Zero-CPU Capture & Crash-Safe Reconciliation
1. `rtsp-proxy` decrypts `cam:{id}:rtsp_url` from Redis using `CREDENTIAL_KEY`, negotiates upstream Basic or RFC 2617 Digest auth over RTSP/RTSPS, and relays a single stream per physical camera into `mediamtx`.
2. `vms-recorder` supervises one `ffmpeg -c copy -f segment -movflags frag_keyframe+empty_moov+default_base_moof` child per root camera (`parent_camera_id IS NULL`), serializing segment transitions on `fileEventChain` so finalization races never regress `RAW` rows back to `RECORDING`.
3. On startup after an unclean exit (`SIGKILL`), `reconciler.ts` inspects interrupted `RECORDING` rows: valid fragments transition to `RAW`, while 0-byte/unreadable fragments transition to `SKIPPED` (`D-006`).

### B. AI Vision & Sub-Second Class Filtering
1. `vms-ai-vision-worker` decodes frames via PyAV and runs Ultralytics object detection using default shipped weights `yolo26n.pt` (provisioned and SHA-256-verified by `scripts/fetch-yolo-model.mjs` into `/data/models/yolo26n.pt`; configurable via `AI_MODEL_NAME` / `MODEL_PATH` and `MODEL_DIR`), verifying GPU/TensorRT/Ultralytics SHA-256 engine fingerprints before loading cached `.engine` files.
2. `ToggleSync` listens to `ai:toggle` pub/sub and performs periodic `mget` revision reconciliation (`cam:{id}:rev`), updating per-camera class masks and confidence thresholds in `< 1s` without reloading model weights.
3. Detections are aggregated into 20-second `recording_activity_windows` (`person=3, vehicle=2, pet=1, other=1`) and deduplicated in `ai_detection_events`.

### C. Smart Probing & 5-Point Verified Compression
1. Eligible `RAW` segments (past `compressionDelayHours` or accelerated by `highWatermarkPct`) are enqueued into BullMQ v6 with shortest-job-first + aging + activity priority (`D-011`).
2. Each 10-minute chunk's peak 20s activity window is probed in 8-bit `yuv420p` parity via CQ bisection (`18..48`) using `libvmaf_cuda` (with bounded watchdog fallback to CPU `libvmaf`) until `targetVmafMean` and `targetVmafP25` are satisfied.
3. Before any original raw MP4 can be reclaimed after `retentionGraceHours`, all 5 verification gates must pass: (1) `ffprobe` container/stream validity, (2) per-chunk frame count parity (`<= 2 * chunks` frames), (3) full decode error check with exact 0-tolerance frame-count verification (`verifyDecodeIntegrity`), (4) post-encode sample VMAF verification at exact `start_offset_sec`, and (5) strict size reduction (`compressed < raw`, otherwise `SKIPPED`).

---

## 4. Trust Boundaries & Security Controls (Spec §10)

| Boundary | Threat | Enforced Control |
|---|---|---|
| **Browser <-> Nginx / API** | XSS, Clickjacking, Token Theft, CSRF | Zero tokens in `localStorage`; in-memory access JWT (`<= 15m`) + `HttpOnly; SameSite=Strict; Path=/api/auth` refresh cookie (`__Secure-` when TLS active) with singleflight 5s multi-tab grace and reuse revocation; `Origin` + `X-Requested-With` CSRF guard; strict CSP (`worker-src 'self' blob:; object-src 'none'; frame-ancestors 'self'`); self-hosted `.woff2` fonts. |
| **Media Streaming** | URL Token Leakage | Scoped `media_ticket` / `stream_ticket` query tokens (`sessionGen`-bound); Bearer access JWTs rejected with `401` on `?token=`. |
| **Authorization (RBAC)** | Privilege Escalation & Archived Resource Leakage | Node-wide two-tier RBAC (`D-013`): `admin` owns camera mutations, ONVIF device control, configuration, and archived-camera management; `viewer` is read-only across active (`archived_at IS NULL`) cameras (`404` on archived `GET /api/cameras/:id`). Future per-camera multi-tenancy requires `user_camera_grants(user_id, camera_id)` enforced uniformly across `GET /api/cameras`, `GET /api/cameras/:id`, `POST /api/cameras/:id/stream-ticket`, `GET /api/recordings`, `POST /api/recordings/:id/ticket`, `GET /api/events`, and Socket.IO `join:camera` (`apps/api-server/src/sockets/gateway.ts`). |
| **ONVIF / RTSP Outbound** | SSRF, DNS Rebinding, XXE | `OutboundNetworkGuard` DNS-pinning; SOAP `XAddr` pinned to camera IP; `fast-xml-parser` (`processEntities: false`, external entities rejected, `512 KiB` stream cap); `requireRole("admin")`. |
| **Database & Filesystem** | SQLi, Privilege Escalation, Path Escape | 100% `?` / `%s` parameterized SQL; scoped MySQL users (`vms_recorder`, `vms_transcode`, `vms_ai` denied `users` and `system_audit_logs`); `realpath` containment inside `/data`; `spawn(..., { shell: false })`. |
| **Internal Webhooks** | Argon2 CPU/RAM DoS | `/internal/mediamtx/auth` requires `mtx_hook` Basic secret, `20/min` IP failure limiter, `30s` HMAC cache, and `AsyncSemaphore(4, 16)` Argon2 concurrency cap. |

---

## 5. Licensing & Redistribution Notice

- **Ultralytics YOLO**: Licensed under [GNU Affero General Public License v3.0 (AGPL-3.0)](https://www.gnu.org/licenses/agpl-3.0.html).
- **FFmpeg (`--enable-nonfree`)**: Custom local FFmpeg builds linking `libvmaf_cuda` and NVIDIA CUDA/NVENC headers (`apps/api-server/Dockerfile.worker` and legacy `services/media-engine/Dockerfile.ffmpeg`) are **non-redistributable** per Spec §2 E19 and must be built locally on the deployment host rather than pushed to public container registries.

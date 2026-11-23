# Forensic-Level Project Audit, Performance Optimization & Cleanup Plan — Quantis VMS

**Target Repository:** `d:\anothervms` (WSL2 mount: `/mnt/d/anothervms`)  
**Audited Git Commit:** `8498c1458573a4fb03537a4a802b41b48e1d6986` (`main` branch, with pre-existing working-tree modifications preserved untouched)  
**Audit Date:** 2026-11-21 (Asia/Jakarta, UTC+7)  
**Audit Mode:** Strict Read-Only Forensic Audit & Planning (Zero application files modified, zero services restarted, zero files deleted)

---

## 1. Executive Summary

### 1.1 System Health & Operational Verdict

Quantis is a self-hosted, GPU-accelerated Video Management System (VMS) running on a Windows 11 Pro host (`AMD Ryzen 7 7745HX` 8C/16T, `31.29 GiB` RAM, `NVIDIA GeForce RTX 4060 Laptop GPU` `8188 MiB` VRAM) with a custom WSL2 (`Ubuntu-24.04`, kernel `6.18.54.1-microsoft-standard-WSL2`) virtual disk (`D:\anothervms\wsl\ext4.vhdx`) orchestrating 9 Docker containers (`vms-mysql`, `vms-redis`, `vms-rtsp-proxy`, `vms-mediamtx`, `vms-api-server`, `vms-recorder`, `vms-ai-vision-worker`, `vms-transcode-worker`, `vms-web-dashboard`).

Live runtime forensics across the running containers, MySQL 8.4 state, Redis 7.4 state, WSL2 virtual filesystem, and source tree confirmed that while **live camera streaming (`cam73` Hikvision 1080p H.264, `cam74` V380 Pro 2304×2592 dual-lens H.264), fMP4 segment recording, AI vision inference (`yolov8n.pt` on CUDA FP16), and the Vue 3 web dashboard are actively running and healthy**, the **background transcoding, hourly consolidation, and WSL2/9P storage subsystems are currently crippled by four active `P0`/`P1` production defects**:

1. **`BACKEND-001` / `WSL-001` (CONFIRMED, Critical / P0) — Infinite 15-Second FFmpeg Consolidation Crash Loop & 13.2 GB/hr 9P Write Amplification:**
   - `vms-transcode-worker` is running a 2-week-old Docker image (`vms-transcode-worker:latest`, image ID `ebdfc1155018`) because [docker-compose.yml](file:///d:/anothervms/docker-compose.yml#L206) pins `image: vms-transcode-worker:latest` and [start-vms.bat](file:///d:/anothervms/start-vms.bat#L41) runs `docker compose up -d` without `--build`.
   - Every 15 seconds (`SCHEDULER_INTERVAL_MS=15000`), `consolidateHourlyRecordings` merges two raw MP4 segments of `cam74` (`#2027` + `#2029`, `55,304,262` bytes / `52.74 MiB`) across the Windows/WSL2 9P mount (`drvfs`, `msize=65536`) into `/data/raw/cam74/20261121_040000_merged.mp4`, renames the output into `/data/raw/cam74/` **before** starting the MySQL transaction ([consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L383-L384)), and then crashes with `Duplicate entry '2027-0' for key 'recording_activity_windows.uq_window_recording_index'`.
   - Even in the current TypeScript source ([consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L511-L514)), when the DB transaction rolls back on `txErr`, it **fails to unlink `mergedFilePath`** (leaving an untracked 55.3 MB orphan file on disk) and **re-throws `txErr` out of the `for (const group of groups)` loop** ([consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L266-L548)), permanently head-of-line blocking all subsequent camera-hour groups while writing **~13.2 GB/hour** of redundant video data to the host SSD over 9P.

2. **`BACKEND-002` (CONFIRMED, Critical / P0) — `PROBE_INTERVAL_SEC=30` vs 1-Hour Segments (`SEGMENT_SEC=3600`) Spawns 121 Chunks & ~1,300+ FFmpeg Subprocesses per Recording:**
   - The active `.env` sets `SEGMENT_SEC=3600` (`system_config.recording.segmentDurationMin = 60`) alongside `PROBE_INTERVAL_SEC=30` and `PROBE_SAMPLE_SEC=10` (remnants of an earlier 60s test profile).
   - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L326-L331) reads `system_config.compression` for encoder, preset (`p7`), and VMAF targets, but **never scales `probeIntervalSec` to the recording duration or `system_config`** — it slices each 1-hour recording into $\lceil 3601 / 30 \rceil = \mathbf{121\text{ chunks}}$ ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L533)).
   - Each chunk executes reference extraction + `ffprobe` + 4–5 CQ bisection encodes & `libvmaf_cuda` runs + `av1_nvenc -preset p7` encode + Check 5 verification extraction & VMAF run = **~1,330 `ffmpeg`/`ffprobe` subprocesses per 1-hour recording**.
   - **Live Impact:** Probing 1 chunk takes ~17s (~34 minutes just for the `PROBING` phase of a single 1-hour file, >60 minutes total). Recording `#1891` was abandoned mid-probe at chunk 26 (`33` `PENDING` chunk rows in MySQL; `/data/tmp/rec_1891` orphaned on disk), `#1892` is currently grinding through chunk 66 (`515` files / `1.33 GB` in `/data/tmp`), `vms-transcode-worker` is burning **277.11% CPU**, and the transcode backlog has grown to **97 `QUEUED` recordings (`208.89 GB` logical)** and **352 `RAW` recordings (`134.81 GB`)**.

3. **`BACKEND-003` (CONFIRMED, High / P1) — FFmpeg Exit Code 234 (`[av1_nvenc] hw_frames_ctx must be set`) Crash on Sub-Second Tail Chunks:**
   - Four recordings in MySQL (`recordings.status = 'FAILED'`) crashed after 40+ minutes of probing/encoding with `Command failed with exit code 234: [vf#0:0] No filtered frames for output stream... [av1_nvenc] hw_frames_ctx must be set when using GPU frames as input... Error opening output file /data/tmp/rec_1887/chunk_120.mp4`.
   - When `totalDurationSec` slightly exceeds a multiple of `probeIntervalSec` (e.g. `3600.2s` → `chunkCount = 121`), chunk 120 starts at `chunkStartSec = 3600` where zero video frames exist. During probing ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L627-L652)), `if (refProbe.frames <= 1 || refProbe.duration < 0.5)` silently falls back to `-ss 0` (the start of the file!) so probing succeeds; then during final encoding ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L813)), `ffmpeg -hwaccel cuda -hwaccel_output_format cuda -ss 3600 ... -vf scale_cuda=... -c:v av1_nvenc` decodes 0 frames, causing `scale_cuda` → `av1_nvenc` to abort with exit code 234 and fail the entire 1-hour recording.

4. **`WSL-002` (CONFIRMED, High / P1) — 78.30 GB `ext4.vhdx`, 45.83 GB Docker BuildKit Cache, & 20.2 GB `smart-vms-ai-vision-worker` Image Due to `chown -R` OverlayFS Layer Duplication:**
   - `docker history smart-vms-ai-vision-worker:latest` revealed that [services/ai-vision-worker/Dockerfile](file:///d:/anothervms/services/ai-vision-worker/Dockerfile#L18-L25) creates a **6.31 GB** layer in `RUN uv sync --frozen --no-dev --python 3.12 --no-install-project` (retaining `/root/.cache/uv` because `--no-cache` is omitted) and immediately creates a **second 6.30 GB layer** in `RUN mkdir -p /data/models && chown -R 10001:10001 /app /data`, duplicating the entire `/app/.venv` PyTorch/CUDA tree in OverlayFS (inflating the image to **20.2 GB** instead of ~4.5 GB).
   - Combined with **45.83 GB** of unpruned Docker BuildKit cache and **8.57 GB** of dangling/superseded images (`smart-vms-transcode-worker:latest`, `nvidia/cuda:12.4.1-runtime-ubuntu22.04`, `python:3.12-slim`) inside WSL2, `D:\anothervms\wsl\ext4.vhdx` has bloated to **78.30 GB** on a `D:\` drive with only `96 GB` free (while `C:\` is critically full at **97% / only 19 GB free**).

### 1.2 Summary of All Audit Findings by Category & Status

| Finding ID | Title | Category | Status | Severity | Priority |
|---|---|---|---|---|---|
| **`BACKEND-001`** | Hourly Consolidator Pre-Tx Rename, Unhandled Rollback File Leak & Loop Abort (Plus Stale Container Image Running in WSL2) | Backend / Video / WSL | **CONFIRMED** | Critical | **P0** |
| **`BACKEND-002`** | `PROBE_INTERVAL_SEC=30` Unscaled for 1-Hour Segments (`SEGMENT_SEC=3600`) Causes 121 Chunks & ~1,330 FFmpeg Spawns per Recording | Backend / Video | **CONFIRMED** | Critical | **P0** |
| **`BACKEND-003`** | Sub-Second Tail Chunk (`chunk_120`) Decodes 0 Frames and Crashes `scale_cuda` → `av1_nvenc` with Exit Code 234 | Backend / Video | **CONFIRMED** | High | **P1** |
| **`BACKEND-004`** | Missing Raw/Compressed Files on Disk Cause Infinite 15s Log Spam (`#1261`) and 56 Unrecoverable `QUEUED` Jobs | Backend / Storage | **CONFIRMED** | High | **P1** |
| **`BACKEND-005`** | `FFmpegSupervisor` `MAX_KNOWN_FILES = 512` Eviction Re-Detects Old `.mp4` Files on Disk as Brand-New `RECORDING` Segments | Recorder / Media Engine | **CONFIRMED** | High | **P1** |
| **`WSL-001`** | Transcode Scratch I/O (`TEMP_DIR=/data/tmp`) & Uncleaned Probe Trial Files Traverse Windows/WSL2 9P (`drvfs`) Boundary | WSL / Storage I/O | **CONFIRMED** | High | **P1** |
| **`WSL-002`** | `ai-vision-worker/Dockerfile` `chown -R` Layer Duplication (`20.2 GB` Image) + `45.83 GB` BuildKit Cache Bloating `ext4.vhdx` to `78.30 GB` | WSL / Docker / Disk | **CONFIRMED** | High | **P1** |
| **`BACKEND-006`** | 2-Second `/api/stats` Collector Queries MySQL `system_config` Uncached (`0` TTL) and Runs 10s Recursive `fsp.stat` Across 1,000+ 9P Files | Backend / WSL / DB | **CONFIRMED** | High | **P1** |
| **`BACKEND-007`** | `ai-vision-worker` Decodes 100% of H.264 Frames in CPU Software Before FPS Sampling Check & Shares Single Locked PyMySQL Connection | AI Vision Worker | **CONFIRMED** | High | **P1** |
| **`SEC-001`** | `GET /api/cameras/:id` Leaks Archived Camera Metadata to `viewer` Role & Socket `join:camera` / `ai:toggle_class` Bypass Provisioning Invariants | Security / RBAC | **CONFIRMED** | Medium | **P1** |
| **`BACKEND-008`** | 472-Line `TranscodeMediaRunner` (`media-runner.ts`) is Half-Dead Duplicate Code; `pipeline.ts` Re-Implements Encoders & `ffprobe` Inline | Backend / Tech Debt | **CONFIRMED** | Medium | **P2** |
| **`BACKEND-009`** | `ai-vision-worker` `ToggleSynchronizer` Issues Per-Camera `MGET` in 5s Loop & Re-Parses JSON Even When `rev` Is Unchanged; `apply_ai_config` Ignores Model/Engine | AI Vision Worker | **CONFIRMED** | Medium | **P2** |
| **`FRONTEND-001`** | Split-Sensor Tiles on `LiveMatrixView` Instantiate Duplicate WebRTC/HLS Players Decoding Full Composite Stream & `useDateTimeFormat` Spawns Per-Consumer `1s` Timers | Frontend / Performance | **CONFIRMED** | Medium | **P2** |
| **`FRONTEND-002`** | `HardwareMonitorView` 2s HTTP Polling Duplicates `telemetryStore` State Without Stale-Data Indication & `useSystemConfig` Uses Repeated `JSON.parse(JSON.stringify)` | Frontend / Architecture | **CONFIRMED** | Low | **P3** |
| **`CLEANUP-001`** | Unused npm Dependencies (`pino`, `pino-pretty`, `zod` in recorder, `@fontsource-variable/*`), Duplicate `public/*.png` Assets, Orphaned `/data` Folders & Stale Reports | Cleanup / Dependencies | **CONFIRMED** | Medium | **P2** |
| **`VMAF-001`** | `/vmaf` Telemetry Page, Exclusive API Endpoints, Store State, Socket Listeners & i18n Keys Ready for Surgical Removal Without Impacting Core VMAF Transcode Engine | Feature Removal (`/vmaf`) | **CONFIRMED** | Medium | **P2** |

### 1.3 Verified Healthy Subsystems (Explicitly Confirmed `NOT AN ISSUE`)

Per the Zero-Fabrication Policy (§1.2), the following subsystems were inspected end-to-end and verified to be well-engineered and healthy:
- **Authentication, Refresh Token Rotation & Session Revocation (`NOT AN ISSUE`):** [auth/service.ts](file:///d:/anothervms/apps/api-server/src/auth/service.ts) uses Argon2id (`memoryCost: 65536`, `timeCost: 3`), HS256-pinned short-lived access JWTs, atomic Redis Lua refresh rotation (`ROTATE_REFRESH_LUA`) with a 5-second single-flight grace cache, and monotonic `sessionGen` invalidation across REST, Socket.IO, and media tickets.
- **Scoped Media & Stream Tickets (`NOT AN ISSUE`):** [auth/media-ticket.ts](file:///d:/anothervms/apps/api-server/src/auth/media-ticket.ts) and [useMediaTicket.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/media/useMediaTicket.ts) issue short-lived resource-scoped `media_ticket` and `stream_ticket` tokens (`typ: "media_ticket"` / `"stream_ticket"`), redacting `?ticket=[REDACTED]` in Nginx logs ([nginx.conf](file:///d:/anothervms/apps/web-dashboard/nginx.conf#L4-L16)) and injecting tickets via `hls.js` `xhrSetup`/`fetchSetup` ([VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue#L369-L374)).
- **WebRTC WHEP Server-Side Session Teardown (`NOT AN ISSUE`):** [VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue#L195-L215) captures the `Location` header on WHEP `POST` and sends an explicit `DELETE` (`keepalive: true`) on teardown.
- **SSRF & DNS-Rebinding Protection (`NOT AN ISSUE`):** [security/outbound-guard.ts](file:///d:/anothervms/apps/api-server/src/security/outbound-guard.ts) and [services/media-engine/rtsp-proxy/proxy.py](file:///d:/anothervms/services/media-engine/rtsp-proxy/proxy.py#L41-L152) both enforce DNS resolution checks blocking loopback, link-local, cloud metadata, and internal Docker service hostnames at provisioning time and dial time.
- **Pure CQ Bisection & Window Selection Algorithms (`NOT AN ISSUE`):** [cq-search/index.ts](file:///d:/anothervms/apps/api-server/src/cq-search/index.ts) and [transcode/window-selection.ts](file:///d:/anothervms/apps/api-server/src/transcode/window-selection.ts) are pure, deterministic, and thoroughly unit-tested.
- **Design Tokens, i18n Parity & Secret Hygiene (`NOT AN ISSUE`):** Verified via live execution: `node scripts/scan-secrets.mjs` (0 secrets), `node scripts/check-i18n.mjs` (671 symmetric keys across 29 Vue SFCs, 0 violations), `node scripts/check-design-tokens.mjs` (30 files, 0 violations), `pnpm typecheck` (3/3 workspaces clean), and `pnpm lint` (`ESLint: No issues found`).

---

## 2. Audit Methodology & Verification Standards

### 2.1 Forensic Evidence Collection Protocol

1. **Zero-Mutation Guarantee:** No source file, configuration file, database row, Redis key, container state, or git working-tree file was modified during this audit.
2. **Full Source & Config Inspection:** Every production source file across `apps/api-server`, `apps/web-dashboard`, `services/media-engine/recorder`, `services/media-engine/rtsp-proxy`, `services/ai-vision-worker`, `scripts/`, `deploy/`, and `docker-compose*.yml` was read directly.
3. **Live Runtime Inspection (Windows Host + WSL2 `Ubuntu-24.04`):**
   - Inspected Windows 11 host OS, CPU, memory, and disk utilization (`C:\`, `D:\`, `E:\`) and `.wslconfig`.
   - Inspected WSL2 kernel, memory/swap (`free -m`), mount table (`findmnt` / `/proc/mounts`), file descriptors (`ulimit -n`), and virtual disk footprint (`D:\anothervms\wsl\ext4.vhdx`).
   - Inspected Docker container status (`docker ps -a`), live resource consumption (`docker stats --no-stream`), image layers (`docker system df -v`, `docker history`), and container logs (`docker logs`).
   - Queried live MySQL (`vms-mysql`) tables (`cameras`, `recordings`, `recording_chunks`, `recording_activity_windows`, `vmaf_probe_logs`, `ai_detection_events`, `system_config`) and cross-referenced every database file path against actual files on `/mnt/d/anothervms/data`.
   - Queried live Redis (`vms-redis`) keys (`cam:*`, `bull:transcode:*`, `hw:gpu`, `system:*`).
4. **Static Gate Execution:** Executed read-only verification scripts (`scan-secrets.mjs`, `check-i18n.mjs`, `check-design-tokens.mjs`, `pnpm typecheck`, `pnpm lint`) and automated full-repository reference searches for every candidate unused file, dependency, and `/vmaf` symbol.

### 2.2 Finding Classification Standards

- **`CONFIRMED`**: Directly verified via source code line inspection, cross-file reference tracing, live MySQL/Redis/container diagnostic output, or static verification gate execution.
- **`HIGH-CONFIDENCE`**: Strong source and runtime evidence; full reproduction requires a long-running or destructive condition not executed in audit-only mode.
- **`SUSPECTED`**: Plausible under scale or edge conditions; requires targeted load testing to confirm.
- **`NOT VERIFIED`**: Could not be tested due to strict non-destructive audit-only rules.
- **`NOT AN ISSUE`**: Investigated and proven to be already fixed, healthy, or intentionally designed.

---

## 3. Complete Project Architecture & Runtime Pipeline

### 3.1 Repository Structure & Component Ownership

| Workspace / Service | Runtime / Stack | Container Name | Entry Point(s) | Core Responsibility |
|---|---|---|---|---|
| `apps/api-server` (API Mode) | Node.js 22, Express 5, Socket.IO 4.8, MySQL2, ioredis, Zod | `vms-api-server` | [src/index.ts](file:///d:/anothervms/apps/api-server/src/index.ts), [src/app.ts](file:///d:/anothervms/apps/api-server/src/app.ts) | REST API (`/api/*`), JWT/Argon2id auth, media ticket signing, MediaMTX webhook auth (`/internal/mediamtx/auth`), ONVIF discovery/PTZ/imaging SOAP client, Socket.IO gateway, 2s hardware telemetry aggregator. |
| `apps/api-server` (Worker Mode) | Node.js 22, BullMQ 6.5, `vms-ffmpeg-cuda:8.1` (`ffmpeg`, `ffprobe`, `libvmaf_cuda`, `av1_nvenc`) | `vms-transcode-worker` | [src/worker.ts](file:///d:/anothervms/apps/api-server/src/worker.ts), [src/transcode/worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts), [src/transcode/pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts) | 15s transcode scheduler tick, disk watermark evaluator, hourly fMP4 segment consolidator, BullMQ worker running 20s AI-peak CQ bisection (`libvmaf_cuda`/`libvmaf`), GPU NVENC chunk encoding, 5-point post-encode verification, and deferred raw deletion. |
| `apps/web-dashboard` | Vue 3.5, Pinia 4.1, Vue Router 5, Tailwind CSS v4, Reka UI, `hls.js`, Nginx 1.27 (`101:101`) | `vms-web-dashboard` | [src/main.ts](file:///d:/anothervms/apps/web-dashboard/src/main.ts), [nginx.conf](file:///d:/anothervms/apps/web-dashboard/nginx.conf) | Single-origin reverse proxy (`:8080`) for `/api/`, `/socket.io/`, `/stream/webrtc/`, `/stream/hls/`; SPA with 6 views (`/login`, `/live`, `/playback`, `/monitor`, `/vmaf`, `/configuration`). |
| `services/media-engine/rtsp-proxy` | Python 3.12 (`asyncio`, `cryptography`, `redis`) | `vms-rtsp-proxy` | [rtsp-proxy/proxy.py](file:///d:/anothervms/services/media-engine/rtsp-proxy/proxy.py) | Internal RTSP relay (`:8555`) reading `cam:{id}:rtsp_url` from Redis, performing RFC 2617 HTTP Digest auth + RTSP `Content-Base` track resolution + TCP interleaved RTP (`$`) forwarding + dial-time SSRF guard. |
| `services/media-engine` (MediaMTX) | MediaMTX `v1.21.3` | `vms-mediamtx` | [mediamtx.yml](file:///d:/anothervms/services/media-engine/mediamtx.yml) | Single-ingest RTSP pull from `rtsp-proxy:8555` (`onDemand: no`), fanning out WebRTC WHEP (`:8889`), LL-HLS (`:8888`), and internal RTSP (`:8554`) to `recorder` and `ai-vision-worker`. |
| `services/media-engine/recorder` | Node.js 22, TypeScript, `ffmpeg`, MySQL2, ioredis | `vms-recorder` | [recorder/src/main.ts](file:///d:/anothervms/services/media-engine/recorder/src/main.ts), [recorder/src/recorder.ts](file:///d:/anothervms/services/media-engine/recorder/src/recorder.ts), [recorder/src/supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts) | Startup crash reconciliation (`RECORDING -> RAW/SKIPPED`), per-camera `ffmpeg -c copy` fMP4 segmenter (`frag_keyframe+empty_moov+default_base_moof`), 1s directory poller tracking segment creation/finalization in MySQL. |
| `services/ai-vision-worker` | Python 3.12, Ultralytics `8.4.191` (`yolov8n.pt`), PyTorch `2.6.0+cu124`, PyAV `19.0.2`, PyMySQL, `pynvml`, Redis | `vms-ai-vision-worker` | [src/main.py](file:///d:/anothervms/services/ai-vision-worker/src/main.py), [src/worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py) | Per-camera PyAV RTSP reader, bounded frame queue (`maxsize=2`), dynamic Redis class toggle sync, CUDA FP16 YOLO inference (and vertical Y-band slicing for multi-sensor cameras), 5s event deduplication, 20s forensic activity window indexing, and 2s NVML `hw:gpu` telemetry publishing. |
| Host Publisher Daemon | Node.js 24 (Windows host) | Windows Host PID (`.vms-host-publisher.pid`) | [scripts/host-ram-publisher.mjs](file:///d:/anothervms/scripts/host-ram-publisher.mjs) | Publishes Windows host physical RAM usage (`data/host_ram.json` every 2s) and LAN L2 multicast WS-Discovery ONVIF devices (`data/discovered_onvif.json` every 25s or on `onvif_discover_trigger.json`). |

### 3.2 As-Built End-to-End Architecture & Data-Flow Diagrams

```mermaid
flowchart TB
  subgraph Host["Windows 11 Pro Host (AMD Ryzen 7 7745HX, 31.29 GiB RAM, RTX 4060 8GB)"]
    Browser["Operator Browser (http://localhost:8080)"]
    HostPub["scripts/host-ram-publisher.mjs\n(2s host_ram.json + L2 UDP 3702 WS-Discovery)"]
    Cam73["Hikvision CCTV (192.168.100.67:554)\n1080p25 H.264"]
    Cam74["V380 Pro Dual-Lens (192.168.100.16:554)\n2304x2592 H.264 (split_count=2: Slices #75, #76)"]
    WinData[("D:\\anothervms\\data (NTFS)\nMounted via 9P drvfs -> /data")]
  end

  subgraph WSL2["WSL2 Ubuntu-24.04 (ext4.vhdx = 78.30 GB on D:\\) — Docker Network vms-net"]
    Nginx["vms-web-dashboard (Nginx :8080)\nSingle-Origin Proxy + Static Vue 3 SPA"]
    API["vms-api-server (Node 22 :3000)\nREST API + Socket.IO + MediaTicket + ONVIF SOAP"]
    Proxy["vms-rtsp-proxy (Python 3.12 :8555)\nDigest Auth + TCP Interleaved RTP Relay"]
    MTX["vms-mediamtx (v1.21.3)\n:8554 RTSP | :8888 LL-HLS | :8889 WHEP | :9997 API"]
    Rec["vms-recorder (Node 22 + FFmpeg)\n-c copy fMP4 Segmenter + 1s Dir Poller"]
    AI["vms-ai-vision-worker (Python 3.12 + CUDA)\nPyAV Decode + YOLOv8n FP16 + NVML GPU Stats"]
    Worker["vms-transcode-worker (Node 22 + FFmpeg CUDA)\n15s Scheduler + Consolidator + VMAF/NVENC Pipeline"]
    MySQL[("vms-mysql (MySQL 8.4)\nUTC +00:00 | vms_db")]
    Redis[("vms-redis (Redis 7.4)\nPub/Sub + BullMQ + Cache")]
  end

  Cam73 & Cam74 -->|"RTSP over TCP"| Proxy
  Proxy -->|"rtsp://rtsp-proxy:8555/cam{id}"| MTX
  MTX -.->|"POST /internal/mediamtx/auth"| API
  MTX -->|"WHEP (:8889) / LL-HLS (:8888)"| Nginx
  Browser <-->|"HTTP :8080 + WebSocket + WebRTC ICE :8189"| Nginx
  Nginx -->|"Proxy /api & /socket.io"| API
  MTX -->|"rtsp://mediamtx:8554/cam{id}"| Rec
  MTX -->|"rtsp://mediamtx:8554/cam{id}"| AI
  Rec -->|"Write fMP4 /data/raw/cam{id}"| WinData
  Rec -->|"INSERT/UPDATE recordings"| MySQL
  AI -->|"Publish ai:detections & hw:gpu"| Redis
  AI -->|"INSERT events & UPSERT activity_windows"| MySQL
  API <-->|"CRUD & Telemetry"| MySQL
  API <-->|"Sessions, BullMQ, Pub/Sub"| Redis
  Worker <-->|"BullMQ transcode + Pub/Sub"| Redis
  Worker <-->|"Transitions, Chunks, VMAF Logs"| MySQL
  Worker <-->|"Read /data/raw, Scratch /data/tmp,\nWrite /data/compressed"| WinData
  HostPub -->|"Write host_ram.json & discovered_onvif.json"| WinData
```

### 3.3 End-to-End Runtime Lifecycle Trace

```mermaid
sequenceDiagram
  autonumber
  participant Cam as IP Camera (LAN)
  participant Proxy as vms-rtsp-proxy
  participant MTX as vms-mediamtx
  participant Rec as vms-recorder
  participant AI as vms-ai-vision-worker
  participant DB as vms-mysql
  participant Redis as vms-redis
  participant Worker as vms-transcode-worker
  participant API as vms-api-server
  participant UI as Browser (Vue 3)

  Note over API,MTX: 1. Camera Provisioning & Ingest Startup
  UI->>API: POST /api/cameras (or /api/onvif/add-bulk)
  API->>DB: INSERT parent camera (+ child slices if split_count > 1)
  API->>Redis: SET cam:{id}:rtsp_url, classes, conf, rev + PUBLISH camera:changed
  API->>MTX: POST /v3/config/paths/add/cam{id} (source: rtsp://rtsp-proxy:8555/cam{id})
  MTX->>Proxy: DESCRIBE / SETUP / PLAY rtsp://rtsp-proxy:8555/cam{id}
  Proxy->>Redis: GET cam:{id}:rtsp_url
  Proxy->>Cam: TCP Connect (SSRF checked) + Digest Auth + Interleaved RTP

  Note over MTX,UI: 2. Live Viewing & Sub-Second AI Detection Overlay
  UI->>API: POST /api/cameras/{id}/stream-ticket
  API-->>UI: { ticket (120s HS256 stream_ticket) }
  UI->>MTX: POST /stream/webrtc/cam{id}/whep?ticket=... (via Nginx)
  MTX->>API: POST /internal/mediamtx/auth (verifies stream_ticket)
  MTX-->>UI: 201 Created (SDP Answer + Location session URL)
  MTX->>AI: Internal RTSP stream (rtsp://mediamtx:8554/cam{id})
  AI->>Redis: PUBLISH ai:detections (normalized bboxes, 5-10 FPS)
  Redis-->>API: Subscribed ai:detections
  API-->>UI: Socket.IO room camera:{id} -> BboxOverlay.vue SVG

  Note over MTX,Rec: 3. Continuous fMP4 Recording & Activity Indexing
  MTX->>Rec: Internal RTSP stream
  Rec->>DB: Poll dir every 1s -> INSERT recordings (status='RECORDING')
  AI->>DB: Every 20s window -> UPSERT recording_activity_windows + INSERT ai_detection_events
  Rec->>DB: On next segment rollover -> ffprobe previous file -> UPDATE status='RAW'

  Note over Worker,DB: 4. Hourly Consolidation & Smart VMAF-CUDA Transcoding
  Worker->>DB: Every 15s tick: evaluateDiskWatermark() + consolidateHourlyRecordings()
  Worker->>DB: Enqueue eligible RAW recordings -> status='QUEUED' (BullMQ SJF priority)
  Worker->>DB: Dequeue job -> status='PROBING' -> selectPeakWindow() per chunk
  Worker->>Worker: Extract 10-20s sample -> 5-step CQ bisection [18..48] with libvmaf_cuda
  Worker->>DB: INSERT vmaf_probe_logs + PUBLISH transcode:probe_step & vmaf:progress
  Worker->>DB: status='ENCODING' -> av1_nvenc chunk encode -> concat .partial
  Worker->>DB: status='VERIFYING' -> 5-check gate (moov, duration, frames, decode, VMAF)
  Worker->>DB: Rename .partial -> /data/compressed/cam{id}/... -> status='COMPLETED', verified_at=NOW()
  Worker->>DB: After retentionGraceHours -> unlink raw file -> UPDATE raw_deleted_at=NOW()
```

1. **Boot & Schema Migration:**
   - `vms-api-server` starts at [apps/api-server/src/index.ts](file:///d:/anothervms/apps/api-server/src/index.ts#L105-L216), runs `runMigrations()` across `001`–`008.up.sql` ([migrator.ts](file:///d:/anothervms/apps/api-server/src/db/migrator.ts)), seeds the initial admin user if `users` is empty, loads `SystemConfigStore`, starts the 2-second hardware telemetry timer (`startHardwareTelemetryCollector()`), initializes the Socket.IO gateway, and calls `cameraProvisioningService.syncActiveRootCamerasOnBoot()` (with a 15s background retry loop if MediaMTX or Redis was temporarily unreachable).
2. **RTSP Ingest & Relay (`rtsp-proxy` → `mediamtx`):**
   - MediaMTX pulls `rtsp://rtsp-proxy:8555/cam{id}` using TCP (`rtspTransport: tcp`).
   - `rtsp-proxy` ([proxy.py](file:///d:/anothervms/services/media-engine/rtsp-proxy/proxy.py#L618-L775)) reads the plaintext RTSP URL from Redis (`cam:{id}:rtsp_url`), validates the camera IP with `assert_safe_camera_endpoint()`, performs RFC 2617 HTTP Digest authentication if challenged with `401`, rewrites `SETUP` headers to force `RTP/AVP/TCP;unicast;interleaved=...`, and relays bi-directional RTP frames with a 15-second socket timeout.
3. **Continuous fMP4 Recording (`vms-recorder`):**
   - On startup ([recorder/src/main.ts](file:///d:/anothervms/services/media-engine/recorder/src/main.ts#L53-L64)), `reconcileInterruptedRecordings()` queries all `status = 'RECORDING'` rows in MySQL, probes their on-disk `.mp4` files with `ffprobe`, and transitions valid files to `RAW` and 0-frame/missing files to `SKIPPED` (`D-006`).
   - `RecorderEngine` ([recorder/src/recorder.ts](file:///d:/anothervms/services/media-engine/recorder/src/recorder.ts#L60-L157)) spawns one `FFmpegSupervisor` per enabled root camera (`parent_camera_id IS NULL AND archived_at IS NULL`).
   - `FFmpegSupervisor` ([recorder/src/supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L308-L353)) runs `ffmpeg -rtsp_transport tcp -i rtsp://mediamtx:8554/cam{id} -c copy -f segment -segment_time 3600 -segment_atclocktime 1 -segment_format mp4 -movflags +frag_keyframe+empty_moov+default_base_moof /data/raw/cam{id}/%Y%m%d_%H%M%S.mp4` and polls `fsp.readdir` every 1 second to insert new `RECORDING` rows and finalize previous segments into `RAW`.
4. **AI Vision Inference & Activity Indexing (`vms-ai-vision-worker`):**
   - `AIVisionWorker` ([services/ai-vision-worker/src/worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L469-L660)) loads a single shared `YOLODetector` (`yolov8n.pt`, or TensorRT `.engine` when `AI_USE_TENSORRT=true`) and spawns one `StreamReader` thread + one ` _camera_consumer_loop` thread per physical root camera.
   - For multi-sensor vertical-split cameras (`cam74` with child slices `#75` and `#76`), `worker.py` crops the decoded frame horizontally into `split_count` Y-bands, runs YOLO inference per slice with that slice's active COCO classes and confidence threshold, publishes normalized bounding boxes to Redis `ai:detections`, deduplicates events with a 5s cooldown (`EventDeduplicator`), and flushes 20s weighted activity windows (`person=3, vehicle=2, pet=1, other=1`) into `recording_activity_windows`.

---

## 4. WSL & System Environment Audit

### 4.1 Verified Hardware, Windows Host & WSL2 Configuration Baseline

All metrics below were collected via read-only inspection of the live Windows 11 host and WSL2 `Ubuntu-24.04` instance:

| Layer / Parameter | Measured Live Value | Source / Command | Assessment |
|---|---|---|---|
| **Windows Host OS** | Microsoft Windows 11 Pro `10.0.26100` (Build `26100`) | `Get-CimInstance Win32_OperatingSystem` | Healthy |
| **Host CPU** | AMD Ryzen 7 7745HX with Radeon Graphics (8 physical cores / 16 logical threads) | `Get-CimInstance Win32_Processor` | Healthy |
| **Host Physical RAM** | `32,805,404 KB` (`31.29 GiB`) total; `29,007,072 KB` (`27.66 GiB` / `88.4%`) used; `3,798,332 KB` (`3.62 GiB`) free | `Win32_OperatingSystem` / `data/host_ram.json` | High host utilization (`88.4%`) |
| **Host GPU** | NVIDIA GeForce RTX 4060 Laptop GPU (`8188 MiB` VRAM, Driver `615.78.02`, CUDA `13.4`) | `nvidia-smi` | Healthy (`62°C`, `47.08W / 115W`, `43%` GPU util, `3681 MiB` VRAM used) |
| **`.wslconfig`** | `instanceIdleTimeout=-1`, `vmIdleTimeout=-1`, `processors=8`, `memory=12GB`, `networkingMode=nat`, `autoMemoryReclaim=dropcache`, `sparseVhd=true` | `C:\Users\ZroiK\.wslconfig` | Healthy (`dropcache` + `nat` avoids `gradual` I/O stalls) |
| **WSL2 Guest OS & Kernel** | `Ubuntu 24.04.2 LTS`, Kernel `6.18.54.1-microsoft-standard-WSL2` (`x86_64`) | `uname -a`, `/etc/os-release` | Healthy |
| **WSL2 Memory & Swap** | `11,963 MiB` total, `3,333 MiB` used, `4,663 MiB` buff/cache, `8,630 MiB` available; Swap: `3,072 MiB` total, `0 MiB` used | `free -m` inside WSL2 | Healthy (`0` swap activity, `8.6 GiB` headroom) |
| **WSL2 File Descriptor Limit** | `ulimit -n` = `10240`; `fs.file-max` = `1219412` | `ulimit -n`, `sysctl fs.file-max` | Healthy |
| **Host Drive `C:\`** | `459 GB` used / `477 GB` total (**`97%` full, only `19 GB` free**) | `df -h /mnt/c` | **CRITICAL HOST DISK WARNING** |
| **Host Drive `D:\`** | `382 GB` used / `477 GB` total (**`80%` full, `96 GB` free**) | `df -h /mnt/d` | **AT HIGH WATERMARK (`80%`)** |
| **Host Drive `E:\`** | `753 GB` used / `932 GB` total (`81%` full, `179 GB` free) | `df -h /mnt/e` | Moderate |
| **WSL2 Virtual Disk (`ext4.vhdx`)** | `D:\anothervms\wsl\ext4.vhdx` = **`78,296,121,344` bytes (`78.30 GB` / `72.92 GiB`)**; guest `df -h /` shows `66G` used of `1007G` (`7%`) | `Get-Item D:\anothervms\wsl\ext4.vhdx`, `df -h /` | **Bloated by 45.83 GB BuildKit cache + 20.2 GB duplicated image** (`WSL-002`) |
| **`/data` Bind Mount** | `/mnt/d/anothervms/data` mounted into containers at `/data` via **9P (`drvfs`)** (`rw,noatime,aname=drvfs;path=D:\;msize=65536`) | `findmnt`, `docker inspect` | **64 KiB 9P message size ceiling (`msize=65536`)** (`WSL-001`) |

### 4.2 Live Docker Container Telemetry Snapshot

Measured via `docker ps -a` and `docker stats --no-stream` inside WSL2 `Ubuntu-24.04`:

| Container Name | Image | Status / Uptime | CPU % | Memory Usage / Limit | Net I/O | Block I/O |PIDs |
|---|---|---|---|---|---|---|---|
| `vms-transcode-worker` | `vms-transcode-worker:latest` (**stale image `ebdfc1155018`, 2 weeks old**) | Up 3 hours (healthy) | **277.11%** | `428.8 MiB / 4 GiB` (`10.47%`) | `104 MB / 93.4 MB` | `46.5 MB / 379 MB` | 90 |
| `vms-ai-vision-worker` | `smart-vms-ai-vision-worker` (`20.2 GB`) | Up 3 hours (healthy) | **50.32%** | `1.132 GiB / 6 GiB` (`18.87%`) | `11.1 GB / 231 MB` | `162 MB / 137 MB` | 38 |
| `vms-mediamtx` | `bluenviron/mediamtx:1.17.1` | Up 3 hours (healthy) | **11.10%** | `43.65 MiB / 1 GiB` (`4.26%`) | `36 GB / 35.9 GB` | `17.3 MB / 0 B` | 19 |
| `vms-rtsp-proxy` | `smart-vms-rtsp-proxy` | Up 3 hours (healthy) | **11.61%** | `31.94 MiB / 256 MiB` (`12.48%`) | `25.1 GB / 25.1 GB` | `7.11 MB / 0 B` | 5 |
| `vms-recorder` | `smart-vms-recorder` | Up 3 hours (healthy) | **2.22%** | `73.79 MiB / 1 GiB` (`7.21%`) | `12.6 GB / 81.9 MB` | `53.2 MB / 136 kB` | 36 |
| `vms-mysql` | `mysql:8.4` | Up 3 hours (healthy) | **1.00%** | `454.8 MiB / 2 GiB` (`22.21%`) | `84 MB / 192 MB` | `123 MB / 348 MB` | 40 |
| `vms-api-server` | `smart-vms-api-server` | Up 3 hours (healthy) | **0.88%** | `99.43 MiB / 1 GiB` (`9.71%`) | `79.6 MB / 162 MB` | `16.3 MB / 81.9 kB` | 23 |
| `vms-redis` | `redis:7-alpine` | Up 3 hours (healthy) | **0.58%** | `11.19 MiB / 512 MiB` (`2.19%`) | `308 MB / 243 MB` | `11.1 MB / 44.3 MB` | 6 |
| `vms-web-dashboard` | `smart-vms-web-dashboard` | Up 3 hours (healthy) | **0.00%** | `12.01 MiB / 256 MiB` (`4.69%`) | `647 kB / 633 kB` | `9.29 MB / 12.3 kB` | 12 |
| `quantis-test-mysql` | `mysql:8.4` | **Exited (0) 31 hours ago** | — | — | — | Anonymous vol `427.1 MB` | — |
| `quantis-test-redis` | `redis:7-alpine` | **Exited (0) 31 hours ago** | — | — | — | Anonymous vol `84 B` | — |

### 4.3 Deep WSL2 & Cross-Filesystem (`9P` / `drvfs`) Performance Analysis

1. **Where the Repository & Media Data Live:**
   - Both the git repository (`D:\anothervms`) and the media volume (`D:\anothervms\data`) reside on the Windows NTFS filesystem (`D:\`) and are accessed by WSL2 containers through the Plan 9 (`9P` / `drvfs`) protocol (`msize=65536` bytes = 64 KiB max packet size).
   - Meanwhile, the WSL2 virtual disk (`D:\anothervms\wsl\ext4.vhdx`) is a native Linux `ext4` block device backed by a hypervisor VHDX on the same physical NVMe drive (`D:\`).
2. **Distinguishing Acceptable vs Pathological 9P Workloads:**
   - **Sequential Append (`vms-recorder` → `/data/raw`):** Writing 2 camera streams at ~18 Mbps combined (~2.25 MB/s sequential append) over 9P uses only `2.22%` CPU in `vms-recorder`. Keeping `/data/raw` and `/data/compressed` on `D:\anothervms\data` is **acceptable and desirable** so operators can inspect or back up MP4 files directly from Windows Explorer without inflating `ext4.vhdx`.
   - **Pathological Workload 1 — Transcode Scratch I/O (`TEMP_DIR=/data/tmp`, `WSL-001`):** For every 1-hour recording (`121` chunks), `vms-transcode-worker` extracts 121 reference samples, encodes 484–605 trial CQ probe MP4 files, writes 484–605 VMAF JSON log files, encodes 121 final chunk MP4s, and extracts 242 verification clips **all inside `/data/tmp` over the 64 KiB 9P bridge**, and **never deletes the intermediate trial `dist_cq*.mp4` or `ref_sample.mp4` files until the entire recording finishes** ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L666-L957)). Currently `/data/tmp` holds **515 scratch files (`1.33 GB`)** across `rec_1891` and `rec_1892`.
   - **Pathological Workload 2 — Infinite 15s FFmpeg Consolidation Loop (`BACKEND-001`):** Re-reading and re-writing a 55.3 MB MP4 file across 9P every 15 seconds generates **13.2 GB/hour** of pure wasted 9P + NTFS disk writes.
   - **Pathological Workload 3 — 10s Recursive Directory Metadata Walks (`BACKEND-006`):** Every 10 seconds, `vms-api-server` runs `measureDirRecursive()` ([storage-dirs.ts](file:///d:/anothervms/apps/api-server/src/config/storage-dirs.ts#L169-L189)) across `/data/raw` (438 files), `/data/compressed` (42 files), and `/data/tmp` (515 files) — issuing **~1,000 synchronous-style 9P `stat` round-trips every 10 seconds** (`360,000` 9P `stat` calls/hour) even though MySQL already tracks `raw_size_bytes` and `compressed_size_bytes`.

---

## 5. Confirmed Findings Register

---

### `BACKEND-001` — Hourly Consolidator Pre-Tx Rename, Unhandled Rollback File Leak, Loop Abort & Stale Container Image

- **Category:** Backend / Video Pipeline / Docker & WSL Deployment
- **Status:** **CONFIRMED**
- **Severity:** **Critical**
- **Priority:** **P0 (Immediate Blocker)**
- **Effort:** **S** (1–2 hours)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [apps/api-server/src/transcode/consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L266-L558) (specifically lines `266`, `383-384`, `485-494`, `511-514`, `548`)
  - [docker-compose.yml](file:///d:/anothervms/docker-compose.yml#L204-L210)
  - [start-vms.bat](file:///d:/anothervms/start-vms.bat#L41)
- **Evidence:**
  1. **Live Container Logs (`docker logs --tail 60 vms-transcode-worker`):**
     ```text
     [Consolidator] Merging 2 segments for Camera #74 (Hour: 2026-11-21 04:00:00, Est. Duration: 3600s)...
     [Consolidator] Failed to merge group 74_2026-11-21 04:00:00: Duplicate entry '2027-0' for key 'recording_activity_windows.uq_window_recording_index'
     [Worker] Scheduler tick error: Duplicate entry '2027-0' for key 'recording_activity_windows.uq_window_recording_index'
     ```
     This exact merge + failure repeats every **15 seconds** (`09:20:32Z`, `09:20:49Z`, `09:21:05Z`, `09:21:21Z`, `09:21:38Z`, ...).
  2. **Stale Container Image Proof:**
     - `docker ps` shows `vms-transcode-worker` uses image `vms-transcode-worker:latest` (`ebdfc1155018`, built **2 weeks ago**), whereas `smart-vms-transcode-worker:latest` (`75406b3944ab`, built 31 hours ago) is unused because [docker-compose.yml](file:///d:/anothervms/docker-compose.yml#L206) hardcodes `image: vms-transcode-worker:latest` and [start-vms.bat](file:///d:/anothervms/start-vms.bat#L41) runs `docker compose up -d` without `--build`.
     - Inspecting `/app/apps/api-server/dist/transcode/consolidator.js` inside the running `vms-transcode-worker` container confirmed it is running the old compiled JS (`UPDATE recording_activity_windows SET recording_id = ? WHERE recording_id IN (...)` with no `window_index` rebasing).
  3. **Orphaned File on Disk Proof (`ls -la /mnt/d/anothervms/data/raw/cam74`):**
     - `-rwxrwxrwx 1 root root 55304262 Nov 21 16:22 /mnt/d/anothervms/data/raw/cam74/20261121_040000_merged.mp4` (`55.30 MB`) exists on disk untracked by MySQL (`SELECT id FROM recordings WHERE raw_path LIKE '%_merged.mp4%'` returns `0` rows) and is overwritten every 15 seconds.
  4. **Current TypeScript Source Defects ([consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L383-L556)):**
     - Line `383-384`: `await fsp.rename(tempOutputFile, mergedFilePath); mergeSuccess = true;` executes **before** `const conn = await pool.getConnection(); await conn.beginTransaction();` (line `387-388`).
     - Lines `511-514`:
       ```ts
       } catch (txErr) {
         await conn.rollback();
         throw txErr;
       }
       ```
       And lines `545-556`:
       ```ts
       } catch (err: any) {
         console.error(`[Consolidator] Failed to merge group ${group.key}:`, err.message || err);
         throw err;
       } finally {
         if (!mergeSuccess) {
           try { if (fs.existsSync(tempOutputFile)) await fsp.unlink(tempOutputFile); } catch {}
         }
         ...
       }
       ```
       Because `mergeSuccess` was already set to `true` on line `384` (and `tempOutputFile` was renamed to `mergedFilePath`), when `txErr` occurs inside the DB transaction:
       1. `mergedFilePath` is **never unlinked** on rollback, leaking a 55+ MB orphan `.mp4` file in `/data/raw/cam{id}/`.
       2. `throw err` on line `548` aborts the entire `for (const group of groups)` loop (line `266`), so a single failing group permanently blocks consolidation of all other cameras and hours AND aborts `runSchedulerTick()` before `reprioritizeWaitingJobs()` can run ([worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L244-L248)).
       3. Lines `485-494` execute N+1 individual `UPDATE recording_activity_windows SET recording_id = ?, window_index = ?, start_offset_sec = ?, end_offset_sec = ? WHERE id = ?` queries in a `for` loop while holding `FOR UPDATE` locks on `recordings`.
- **Root Cause:**
  1. File publication (`fsp.rename(tempOutputFile, mergedFilePath)`) is performed before the database transaction commits, and `catch (txErr)` does not unlink `mergedFilePath`.
  2. Per-group exceptions are re-thrown out of `consolidateHourlyRecordings()`, turning a single group error into a global scheduler failure.
  3. `docker-compose.yml` specifies `image: vms-transcode-worker:latest` on `transcode-worker` while all other services use project-prefixed images, and `start-vms.bat` omits `--build`.
- **System Impact:**
  - **13.2 GB/hour** of continuous redundant disk writes across the WSL2 9P mount (`55.3 MB × 4 ticks/min × 60 min`).
  - Complete starvation of hourly consolidation for all subsequent camera hours and skipped `reprioritizeWaitingJobs()` ticks.
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [apps/api-server/src/transcode/consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L383-L556):
     - Keep `tempOutputFile` until the MySQL transaction is ready to commit, OR if renaming before commit, explicitly unlink `mergedFilePath` inside `catch (txErr)` after `await conn.rollback()` and set `mergeSuccess = false`.
     - Replace the N+1 `for (const w of rebasedWindows)` `UPDATE` loop (lines `485-494`) with a single batched `INSERT INTO recording_activity_windows (...) VALUES ... ON DUPLICATE KEY UPDATE ...` or `CASE id WHEN ... END` statement after deleting the old Secondary rows.
     - Catch per-group errors inside `for (const group of groups)` (line `545`), log the error, clean up `tempOutputFile` / `mergedFilePath`, and **continue** to the next group instead of re-throwing out of `consolidateHourlyRecordings()`.
  2. In [start-vms.bat](file:///d:/anothervms/start-vms.bat#L41): pass `--build` (or rebuild `transcode-worker` whenever source changes) so `vms-transcode-worker:latest` never drifts behind `vms-api-server`.
- **Verification Procedure:**
  - Run `pnpm --filter @vms/api-server test src/transcode/publish-recovery.test.ts`.
  - Rebuild `transcode-worker` (`docker compose up -d --build transcode-worker recorder`) and verify `docker logs --tail 30 vms-transcode-worker` shows group `74_2026-11-21 04:00:00` consolidated once with zero `Duplicate entry` errors.
- **Rollback Plan:**
  - `git checkout -- apps/api-server/src/transcode/consolidator.ts start-vms.bat`.

---

### `BACKEND-002` — `PROBE_INTERVAL_SEC=30` Unscaled for 1-Hour Segments (`SEGMENT_SEC=3600`) Causes 121 Chunks & ~1,330 FFmpeg Spawns per Recording

- **Category:** Backend / Video Processing Performance
- **Status:** **CONFIRMED**
- **Severity:** **Critical**
- **Priority:** **P0 (Immediate Blocker)**
- **Effort:** **S** (1–2 hours)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [apps/api-server/src/transcode/pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L28-L29) (`PROBE_INTERVAL_SEC`, `PROBE_SAMPLE_SEC`), [L326-L331](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L326-L331), [L404-L446](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L404-L446), [L533-L534](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L533-L534)
  - [.env.example](file:///d:/anothervms/.env.example#L105-L115)
  - [docker-compose.yml](file:///d:/anothervms/docker-compose.yml#L228-L229)
- **Evidence:**
  1. **Live Container Env (`docker inspect vms-transcode-worker`):**
     - `SEGMENT_SEC=3600` (1-hour segments), `PROBE_INTERVAL_SEC=30`, `PROBE_SAMPLE_SEC=10`.
  2. **Live MySQL `recording_chunks` Proof:**
     - `SELECT recording_id, status, COUNT(*) as chunks FROM recording_chunks GROUP BY recording_id, status`:
       - `recording_id = 1887` (`FAILED`): `120 COMPLETED`, `1 PENDING` (**121 chunks**).
       - `recording_id = 1889` (`COMPLETED`): `120 COMPLETED` (**120 chunks**).
       - `recording_id = 1890` (`COMPLETED`): `120 COMPLETED` (**120 chunks**).
       - `recording_id = 1891` (`PROBING`, abandoned): `33 PENDING`.
       - `recording_id = 1892` (`PROBING`, active): `66 PENDING` (and climbing at 1 chunk per ~17 seconds).
  3. **Live `/data/tmp` File Explosion Proof:**
     - `/mnt/d/anothervms/data/tmp` currently contains **515 files (`1,333,477,072` bytes / `1.33 GB`)** across `rec_1891` and `rec_1892` (`chunk_000` through `chunk_066`, each with `ref_sample.mp4`, `dist_cq21.mp4`, `dist_cq25.mp4`, `dist_cq33.mp4`, `dist_cq40.mp4`, `dist_cq44.mp4`, `vmaf_*.json`).
  4. **Live Transcode Backlog Proof (MySQL `recordings`):**
     - `QUEUED`: **97 recordings** (`208.89 GB` logical size).
     - `RAW`: **352 recordings** (`134.81 GB` on disk).
     - Because each 1-hour recording is sliced into 120 chunks (`30s` each) and encoded at `av1_nvenc -preset p7` with 5 VMAF bisection probes + Check 5 VMAF verification per chunk, a single 1-hour recording takes **~60+ minutes** to transcode — meaning 1 worker (`CONCURRENCY=1`) cannot even keep up with **1 camera** in real time, let alone 2+ cameras!
  5. **Spec vs Implementation Mismatch:**
     - Per [docs/VMS_BUILD_SPEC.md](file:///d:/anothervms/docs/VMS_BUILD_SPEC.md) §8.1 & [docs/BENCHMARKS.md](file:///d:/anothervms/docs/BENCHMARKS.md#L169), production chunking is **10-minute chunks (`PROBE_INTERVAL_SEC = 600`) with a 20-second sample (`PROBE_SAMPLE_SEC = 20`)** — i.e., **6 chunks per 1-hour recording** (or 1 chunk per 10–15 min segment), NOT 121 chunks of 30 seconds!
     - `PROBE_INTERVAL_SEC=30` in `.env` was a fast-profile setting for 60-second simulated test segments (`SEGMENT_SEC=60`), which was never scaled when `SEGMENT_SEC` / `segmentDurationMin` was increased to 60 minutes (`3600s`).
- **Root Cause:**
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L533) blindly uses `options?.probeIntervalSec ?? PROBE_INTERVAL_SEC` (`30s` from `.env`) without enforcing a sensible floor relative to `totalDurationSec` (or capping `MAX_CHUNKS_PER_RECORDING`, e.g., at `6`–`12` chunks for 1-hour segments when `probeIntervalSec < 600` in non-test runs).
- **System Impact:**
  - **20× transcode slowdown** (120 chunks instead of 6 chunks per hour), **~1,330 subprocess spawns per recording**, **277% continuous CPU usage**, **1.33 GB `/data/tmp` bloat**, and a **97-recording (`208.89 GB`) queue backlog** that will never drain.
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [.env.example](file:///d:/anothervms/.env.example#L109-L110) (and `.env` during deployment): set production default `PROBE_INTERVAL_SEC=600` (10-minute chunks) and `PROBE_SAMPLE_SEC=20`.
  2. In [apps/api-server/src/transcode/pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L531-L535):
     - Add an adaptive chunk-interval guard when `options?.probeIntervalSec` is not explicitly passed by a unit test: if `totalDurationSec >= 600` and `probeIntervalSec < 300`, automatically scale `effectiveProbeIntervalSec = Math.max(probeIntervalSec, Math.ceil(totalDurationSec / 6))` (capping a 1-hour recording at `6`×10-minute chunks = `600s` per chunk).
     - Also default `encoderPreset` in `system_config.compression` to `p5` (Balanced HQ, `281 FPS` per `BENCHMARKS.md`) instead of `p7` (Slowest).
- **Verification Procedure:**
  - Unit test `processRecordingTranscode` chunk calculation for a `3600s` recording and verify `chunkCount <= 6` (`600s` chunks) and probe sample duration `<= 20s`.
- **Rollback Plan:**
  - `git checkout -- apps/api-server/src/transcode/pipeline.ts .env.example`.

---

### `BACKEND-003` — Sub-Second Tail Chunk (`chunk_120`) Decodes 0 Frames and Crashes `scale_cuda` → `av1_nvenc` with Exit Code 234

- **Category:** Backend / FFmpeg CUDA Video Pipeline
- **Status:** **CONFIRMED**
- **Severity:** **High**
- **Priority:** **P1**
- **Effort:** **S** (30 minutes)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [apps/api-server/src/transcode/pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L533-L555), [L627-L653](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L627-L653), [L805-L830](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L805-L830)
- **Evidence:**
  1. **Live MySQL `recordings.failure_reason` Query Output:**
     - `SELECT COUNT(*) as cnt, LEFT(failure_reason, 220) as reason FROM recordings WHERE status='FAILED' GROUP BY LEFT(failure_reason, 220)`:
       - **4 recordings (`#1885`, `#1886`, `#1887`, `#1888`)** failed with:
         ```text
         Command failed with exit code 234: [vf#0:0 @ 0x5639c255ff00] No filtered frames for output stream, trying to initialize anyway.
         [av1_nvenc @ 0x5639c2564180] hw_frames_ctx must be set when using GPU frames as input
         [vost#0:0/av1_nvenc @ 0x5639c2586c80] [enc:av1_nvenc] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.
         Error opening output file /data/tmp/rec_1887/chunk_120.mp4.
         Error opening output files: Invalid argument
         ```
  2. **Exact Code Defect in [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L533-L820):**
     - Line `533`: `const chunkCount = Math.max(1, Math.ceil(totalDurationSec / probeIntervalSec));`
     - When `ffprobe` reports `duration = 3600.04` (which rounds to `totalDurationSec = 3600` or `3601` after `Math.round(rawProbe.duration)` at line `473`), `3601 / 30` yields `chunkCount = 121`.
     - For the last chunk `k = 120`, `chunkStartSec = 120 * 30 = 3600`, and `chunkDurationSec = 3601 - 3600 = 1` (while actual video packets in the file ended at `3600.02s`).
     - During `PROBING` (lines `627-652`), extracting at `-ss 3600` produces 0 frames (`refProbe.frames <= 1 || refProbe.duration < 0.5`). Instead of recognizing that chunk 120 is an empty sub-second tail, lines `629-652` **fall back to `-ss 0` (the very beginning of the 1-hour file!)** to extract `ref_sample.mp4`, so VMAF probing succeeds on chunk 0's frames!
     - Then during `ENCODING` (lines `805-820`), `encodeChunk` runs:
       ```text
       ffmpeg -y -hwaccel cuda -hwaccel_output_format cuda -ss 3600 -t 1 -i /data/raw/... -vf scale_cuda=format=nv12 -c:v av1_nvenc ... /data/tmp/rec_1887/chunk_120.mp4
       ```
       Because 0 frames exist at `-ss 3600`, `scale_cuda` outputs 0 frames (`No filtered frames for output stream`), leaving `av1_nvenc`'s `hw_frames_ctx` uninitialized and crashing `ffmpeg` with exit code `234` (`EINVAL`).
- **Root Cause:**
  - `Math.ceil(totalDurationSec / probeIntervalSec)` creates a trailing chunk even when the remaining tail duration is `< 2.0` seconds (or has 0 decodable frames).
- **System Impact:**
  - Causes 1-hour transcode jobs to fail completely at the very last chunk (`chunk_120`) after wasting 40–60 minutes of GPU/CPU time, and triggers 3 BullMQ retries (~3 hours of wasted GPU work per affected recording).
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [apps/api-server/src/transcode/pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L533-L558):
     - Define `const MIN_TAIL_CHUNK_SEC = 2;`
     - When `totalDurationSec > probeIntervalSec`, if the final remainder `totalDurationSec % probeIntervalSec` is `< MIN_TAIL_CHUNK_SEC` (e.g., `1s` on a `3601s` file), absorb that sub-2-second tail into the preceding chunk (`chunkCount - 1`) so its `chunkDurationSec` covers up to `totalDurationSec`.
  2. In `ENCODING` ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L805-L835)):
     - If a non-initial chunk (`chunk.chunkIndex > 0`) fails or probes with `0` frames at `chunk.startOffsetSec`, skip appending that empty tail chunk to `concat_list.txt` rather than aborting the entire recording.
- **Verification Procedure:**
  - Add a unit test in `apps/api-server/src/transcode/publish-recovery.test.ts` for `totalDurationSec = 3601` (`probeIntervalSec = 600` and `30`) verifying that the 1-second tail is merged into the final chunk (`chunkCount = 6` with last chunk duration `601s`) and no `< 2s` tail chunk is created.
- **Rollback Plan:**
  - `git checkout -- apps/api-server/src/transcode/pipeline.ts`.

---

### `BACKEND-004` — Missing Raw/Compressed Files on Disk Cause Infinite 15s Log Spam (`#1261`) and 56 Unrecoverable `QUEUED` Jobs

- **Category:** Backend / Storage & Queue Reconciliation
- **Status:** **CONFIRMED**
- **Severity:** **High**
- **Priority:** **P1**
- **Effort:** **S** (1 hour)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [apps/api-server/src/transcode/worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L121-L185) (`reconcileOrphanedQueued`), [L263-L288](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L263-L288) (deferred raw deletion loop)
  - [apps/api-server/src/transcode/pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L463-L469)
- **Evidence:**
  1. **Live Container Logs (`docker logs vms-transcode-worker`):**
     - Every 15 seconds, the worker logs:
       `[Worker] Keeping raw for #1261: compressed artifact is missing`
  2. **Live MySQL vs Filesystem Cross-Reference (Executed across all 554 `recordings` rows):**
     ```json
     {
       "totalRows": 554,
       "byStatus": {
         "SKIPPED": 16,
         "COMPLETED": 59,
         "FAILED": 30,
         "QUEUED": 97,
         "PROBING": 2,
         "RAW": 348,
         "RECORDING": 2
       },
       "missingRawByStatus": {
         "SKIPPED": 16,
         "COMPLETED": 18,
         "FAILED": 26,
         "QUEUED": 56
       },
       "missingCompByStatus": {
         "COMPLETED": 22
       },
       "rec1261": {
         "id": 1261,
         "camera_id": 65,
         "status": "COMPLETED",
         "raw_path": "/data/raw/cam65/20261105_110751.mp4",
         "compressed_path": "/data/compressed/cam65/20261105_110751_av1.mp4",
         "verified_at": "2026-11-05T04:10:01.000Z",
         "raw_deleted_at": null
       }
     }
     ```
     - For `#1261` (and 17 other `COMPLETED` rows from decommissioned cameras `cam65`/`cam66`), **neither `raw_path` nor `compressed_path` exists on disk**.
     - In [worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L263-L279):
       ```ts
       for (const rec of toDeleteRaw) {
         if (!rec.compressed_path || !fs.existsSync(rec.compressed_path)) {
           console.warn(`[Worker] Keeping raw for #${rec.id}: compressed artifact is missing`);
           continue;
         }
         if (rec.raw_path && fs.existsSync(rec.raw_path)) {
           await fsp.unlink(rec.raw_path);
         }
         await pool.query("UPDATE recordings SET raw_deleted_at = UTC_TIMESTAMP(3) WHERE id = ?", [rec.id]);
       }
       ```
       Because `!fs.existsSync(rec.compressed_path)` runs **before** checking whether `rec.raw_path` even exists on disk, `#1261` never gets `raw_deleted_at` updated, permanently occupying one of the `LIMIT 50` slots and spamming `console.warn` every 15 seconds forever!
     - Furthermore, **56 out of 97 `QUEUED` rows** point to `raw_path` files that no longer exist on disk (e.g. from earlier camera deletes/wipes), and **26 out of 30 `FAILED` rows** failed with `ENOENT: no such file or directory, access '/data/raw/cam74/...'` after BullMQ retried each missing file **3 times** (`attempts: 3`).
- **Root Cause:**
  1. In [worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L273), the deferred raw cleanup checks `compressed_path` before checking if `raw_path` is already gone.
  2. In [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L464) and [worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L121-L185), missing `raw_path` (`ENOENT`) throws an exception that BullMQ retries 3 times before marking `FAILED`, instead of transitioning missing-raw-file rows directly to `SKIPPED` (`failure_reason = 'Raw file missing on disk (ENOENT)'`).
- **System Impact:**
  - Infinite 15s log spam on `#1261`; 18 dead slots in the `LIMIT 50` raw-deletion query (which could eventually starve all 50 slots and block raw deletion for new recordings!); and 56 × 3 = **168 wasted BullMQ job attempts** ahead of real `QUEUED` recordings.
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [apps/api-server/src/transcode/worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L272-L287):
     - First check `if (!rec.raw_path || !fs.existsSync(rec.raw_path))`: if the raw file is already absent on disk, immediately set `raw_deleted_at = UTC_TIMESTAMP(3)` and `continue`.
     - Only if `rec.raw_path` *still exists* on disk and `rec.compressed_path` is missing, log the warning and keep the raw file.
  2. In [apps/api-server/src/transcode/pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L463-L469) and [apps/api-server/src/transcode/worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L130-L175):
     - If `!rec.raw_path || !fs.existsSync(rec.raw_path)`, immediately transition the recording to `SKIPPED` with `failure_reason = "Raw file missing on disk (ENOENT)"` and return cleanly without throwing into BullMQ retry backoff.
- **Verification Procedure:**
  - Add a unit test in `apps/api-server/src/transcode/publish-recovery.test.ts` verifying that `runSchedulerTick` marks `raw_deleted_at` when `raw_path` is already absent and transitions `QUEUED` rows with missing `raw_path` to `SKIPPED`.
- **Rollback Plan:**
  - `git checkout -- apps/api-server/src/transcode/worker.ts apps/api-server/src/transcode/pipeline.ts`.

---

### `BACKEND-005` — `FFmpegSupervisor` `MAX_KNOWN_FILES = 512` Eviction Bug Re-Detects Existing `.mp4` Files as Brand-New `RECORDING` Segments

- **Category:** Media Engine / Recorder Service
- **Status:** **CONFIRMED**
- **Severity:** **High**
- **Priority:** **P1**
- **Effort:** **S** (45 minutes)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [services/media-engine/recorder/src/supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L71), [L104-L112](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L104-L112), [L234-L265](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L234-L265), [L287-L305](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L287-L305)
- **Evidence:**
  1. **Source Code Inspection ([supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L71-L305)):**
     - Line `71`: `const MAX_KNOWN_FILES = 512;`
     - Lines `104-112`:
       ```ts
       private pruneKnownFiles(): void {
         while (this.knownFiles.size > MAX_KNOWN_FILES) {
           const oldest = this.knownFiles.values().next().value;
           if (!oldest) break;
           this.knownFiles.delete(oldest);
         }
       }
       ```
     - Lines `287-305`: Every **1 second** (`setInterval(..., 1000)`), `dirPoller` reads `const files = await fsp.readdir(this.config.outputDir);`, filters `.mp4` files, sorts them, and calls `this.enqueueFileCheck(file)` for every file in the directory.
     - Lines `234-265`:
       ```ts
       private async processNewFile(filename: string): Promise<void> {
         const fullPath = path.posix.join(this.config.outputDir.replace(/\\/g, "/"), filename);
         if (this.knownFiles.has(fullPath)) return;

         this.knownFiles.add(fullPath);
         this.pruneKnownFiles();

         if (this.currentSegment) {
           const prev = this.currentSegment;
           this.currentSegment = null;
           await this.finalizeSegment(prev);
         }
         ...
       ```
  2. **Trace of What Happens at File #513:**
     - Note that `/data/raw/cam73` **already has 235 raw `.mp4` files** (`52.77 GB`) and `/data/raw/cam74` **already has 202 raw `.mp4` files** (`78.10 GB`) on disk because the transcode queue is backed up.
     - The moment any camera directory reaches **513 `.mp4` files on disk**, `this.knownFiles.add(file_513)` causes `pruneKnownFiles()` to evict `file_001` from `this.knownFiles` **while `file_001` still exists on disk**.
     - On the very next 1-second `dirPoller` tick, `fsp.readdir` returns `file_001` first. Because `file_001` is no longer in `this.knownFiles`, `processNewFile(file_001)` treats `file_001` as a brand-new segment:
       1. It calls `finalizeSegment(this.currentSegment)` on the **actively recording live segment (`file_513`)**, prematurely marking the live file as `RAW` in MySQL!
       2. It adds `file_001` to `knownFiles`, which evicts `file_002` from `knownFiles`!
       3. Then in the same `for (const file of mp4s)` loop, `file_002` is now missing from `knownFiles`, so `processNewFile(file_002)` finalizes `file_001` and evicts `file_003` — cascading across **all 513 files every single second** (513 `ffprobe` spawns + 1,026 MySQL queries per second)!
- **Root Cause:**
  - `dirPoller` relies on membership in an arbitrarily capped 512-entry `Set` (`knownFiles`) to distinguish already-existing files in `outputDir` from newly created files, instead of tracking the lexicographically highest seen filename (`lastSeenFilename`) or only pruning `knownFiles` entries that no longer exist in `fsp.readdir`.
- **System Impact:**
  - Once `/data/raw/cam73` or `cam74` reaches 513 files (within ~4 days at current segment rates, or under 9 hours with 1-minute segments), `vms-recorder` will enter a catastrophic 513-file/sec `ffprobe` + MySQL storm and corrupt `RECORDING` state.
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [services/media-engine/recorder/src/supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L79-L305):
     - Since FFmpeg segment filenames are strictly monotonic UTC timestamps (`%Y%m%d_%H%M%S.mp4`), track `private latestSeenFilename: string = "";` alongside `knownFiles`.
     - In `seedExistingFiles()` and `dirPoller`, sync `knownFiles` directly with the current `mp4s` set on disk (removing from `knownFiles` only paths that are **no longer present** in `mp4s` after raw deletion), AND ignore any file `filename <= this.latestSeenFilename`.
- **Verification Procedure:**
  - Add a unit test in `services/media-engine/recorder/src/supervisor.test.ts` simulating 600 `.mp4` files in `outputDir` across two poll ticks and asserting `processNewFile` / `finalizeSegment` is called only for segment #601.
- **Rollback Plan:**
  - `git checkout -- services/media-engine/recorder/src/supervisor.ts`.

---

### `WSL-001` — Transcode Scratch I/O (`TEMP_DIR=/data/tmp`) & Uncleaned Probe Trial Files Traverse Windows/WSL2 9P (`drvfs`) Boundary

- **Category:** WSL2 / Storage & Cross-Filesystem I/O
- **Status:** **CONFIRMED**
- **Severity:** **High**
- **Priority:** **P1**
- **Effort:** **S** (1 hour)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [apps/api-server/src/transcode/pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L25), [L551](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L551), [L607](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L607), [L666-L751](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L666-L751), [L868](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L868), [L956-L1002](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L956-L1002)
- **Evidence:**
  1. **Live Mount & Scratch Directory Inspection:**
     - `/data/tmp` is on the `/mnt/d/anothervms/data` 9P (`drvfs`, `msize=65536`) mount.
     - Live inspection of `/mnt/d/anothervms/data/tmp` showed **515 files totaling `1,333,477,072` bytes (`1.33 GB`)** across `rec_1891` (abandoned mid-probe) and `rec_1892` (currently probing).
  2. **Per-Iteration File Accumulation in [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L666-L751):**
     - Inside the CQ bisection `while (true)` loop (line `659`), every iteration creates `distSamplePath = path.join(chunkTmpDir, "dist_cq" + cq + ".mp4")` and `vmafLogPath = path.join(chunkTmpDir, "vmaf_iter" + iterationNum + "_cq" + cq + ".json")`.
     - Neither `distSamplePath` nor `vmafLogPath` is unlinked after `runVmafScoring` completes; nor is `chunkTmpDir`'s `ref_sample.mp4` unlinked after the chunk's bisection finishes! They all sit in `/data/tmp/rec_{id}/chunk_{k}/` until the `finally` block at the very end of the entire recording ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L1185-L1189)).
     - Note on atomic rename safety: `pipeline.ts:868` already writes the final concatenated `.partial` file directly into `/data/compressed/cam{id}/...mp4.partial` and renames it within `/data/compressed/cam{id}/` (same filesystem), so moving per-chunk probe/encode scratch to native Linux `ext4`/`tmpfs` (or unlinking probe trials immediately) **never** triggers `EXDEV` cross-device rename errors on `finalCompressedPath`.
- **Root Cause:**
  - `TEMP_DIR` defaults to `/data/tmp` (on the 9P Windows mount) and probe trial artifacts (`dist_cq*.mp4`, `vmaf_iter*.json`, `ref_sample.mp4`, `verify_ref_*.mp4`, `verify_comp_*.mp4`) are retained across all chunks until the recording completes.
- **System Impact:**
  - High 9P I/O latency on every FFmpeg probe encode and VMAF read/write; `1.33+ GB` of lingering temporary files on `D:\` during every transcode; and orphaned `/data/tmp/rec_*` directories left behind whenever a job is abandoned (`rec_1891`).
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [apps/api-server/src/transcode/pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L666-L755):
     - Immediately unlink `distSamplePath` and `vmafLogPath` inside a `finally` block at the end of each CQ bisection iteration (after `runVmafScoring` parses the JSON and inserts `vmaf_probe_logs`).
     - Immediately unlink `refSamplePath` once the chunk's CQ bisection loop finishes.
     - Immediately unlink `verifyRefSample` and `verifyCompSample` after each chunk's Check 5 VMAF verification completes ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L956-L1002)).
  2. In [apps/api-server/src/transcode/worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L121-L185) (`reconcileOrphanedQueued` / startup cleanup):
     - Sweep `TEMP_DIR` (`/data/tmp/rec_*`) on worker startup and delete any `rec_{id}` directory whose `id` is not currently active.
  3. Optional high-leverage WSL2 optimization: use container-local Linux `ext4` `/tmp/quantis-transcode` for `chunkTmpDir` probe sample extraction and bisection trials while keeping `/data/compressed` for `.partial` concatenation.
- **Verification Procedure:**
  - Run transcode unit/integration tests and verify `chunkTmpDir` contains 0 leftover `dist_cq*.mp4` or `ref_sample.mp4` files after `PROBING`.
- **Rollback Plan:**
  - `git checkout -- apps/api-server/src/transcode/pipeline.ts apps/api-server/src/transcode/worker.ts`.

---

### `WSL-002` — `ai-vision-worker/Dockerfile` `chown -R` Layer Duplication (`20.2 GB` Image) + `45.83 GB` BuildKit Cache Bloating `ext4.vhdx` to `78.30 GB`

- **Category:** WSL2 / Docker Image Engineering / Disk Capacity
- **Status:** **CONFIRMED**
- **Severity:** **High**
- **Priority:** **P1**
- **Effort:** **S** (45 minutes)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [services/ai-vision-worker/Dockerfile](file:///d:/anothervms/services/ai-vision-worker/Dockerfile#L18-L25)
  - [compact-wsl.bat](file:///d:/anothervms/compact-wsl.bat)
- **Evidence:**
  1. **Live `docker system df` & `docker history smart-vms-ai-vision-worker:latest` Output:**
     ```text
     TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE
     Images          13        9         32.89GB   8.57GB (26%)
     Containers      11        9         21.74MB   0B (0%)
     Local Volumes   7         5         1.309GB   427.1MB (32%)
     Build Cache     172       0         45.83GB   45.83GB
     ```
     And `docker history smart-vms-ai-vision-worker:latest`:
     ```text
     CREATED BY                                                              SIZE
     RUN /bin/sh -c mkdir -p /data/models && chown -R 10001:10001 /app /data  6.3GB
     COPY . . # buildkit                                                      120kB
     RUN /bin/sh -c uv sync --frozen --no-dev --python 3.12 --no-install-…    6.31GB
     ...
     IMAGE                                         SIZE
     smart-vms-ai-vision-worker:latest             20.2GB
     ```
  2. **Why `smart-vms-ai-vision-worker:latest` Is 20.2 GB:**
     - In [services/ai-vision-worker/Dockerfile](file:///d:/anothervms/services/ai-vision-worker/Dockerfile#L18-L25):
       ```dockerfile
       RUN uv sync --frozen --no-dev --python 3.12 --no-install-project
       COPY . .
       RUN mkdir -p /data/models && chown -R 10001:10001 /app /data
       ```
     - First, `uv sync` without `--no-cache` writes both `/app/.venv` (~3.15 GB of PyTorch + CUDA libraries) AND `/root/.cache/uv` (~3.15 GB of wheel archives) into the layer = **6.31 GB**.
     - Second, running `chown -R 10001:10001 /app /data` in a separate `RUN` layer copies the entire `/app/.venv` (`3.15 GB` + PyTorch `.so` binaries) into a brand-new OverlayFS layer (**another 6.30 GB**)!
     - Combined with the base image layers, the single container image consumes **20.2 GB** of `ext4.vhdx`!
  3. **Unused Images & Exited Test Containers Inside WSL2:**
     - `smart-vms-transcode-worker:latest` (`4.62 GB`, 0 containers using it because `docker-compose.yml` uses `vms-transcode-worker:latest`).
     - `nvidia/cuda:12.4.1-runtime-ubuntu22.04` (`3.77 GB`, 0 containers using it — old base image).
     - `python:3.12-slim` (`179 MB`, 0 containers).
     - `quantis-test-mysql` & `quantis-test-redis` (exited 31 hours ago, holding `427.1 MB` anonymous volume `6b7f361...`).
     - `45.83 GB` of reclaimable Docker BuildKit cache.
- **Root Cause:**
  - Separate `RUN uv sync` (without `--no-cache`) and `RUN chown -R 10001:10001 /app` layers in `services/ai-vision-worker/Dockerfile`, plus unpruned BuildKit cache.
- **System Impact:**
  - Inflates `D:\anothervms\wsl\ext4.vhdx` to **78.30 GB** on `D:\` (which is already at 80% capacity with only 96 GB free). Reclaiming the `45.83 GB` BuildKit cache + `8.57 GB` unused images + `9.45 GB` from `ai-vision-worker` image layer deduplication frees **~63.8 GB** inside WSL2 (`ext4.vhdx` shrinks from `78.3 GB` to **~14.5 GB** after `compact-wsl.bat`).
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [services/ai-vision-worker/Dockerfile](file:///d:/anothervms/services/ai-vision-worker/Dockerfile#L14-L26):
     - Create user `10001:10001` and `mkdir -p /app /data/models && chown 10001:10001 /app /data/models` **before** `uv sync`.
     - Pass `--no-cache` to `uv sync --frozen --no-dev --no-cache --python 3.12 --no-install-project` (or `rm -rf /root/.cache/uv` in the same `RUN` command) and use `COPY --chown=10001:10001` so `chown -R /app` is never needed in a subsequent layer.
  2. When authorized to run cleanup (§15):
     - Remove exited test containers (`docker rm -v quantis-test-mysql quantis-test-redis`), prune BuildKit cache (`docker builder prune -af`), and prune unused images (`docker image prune -af`), then compact `ext4.vhdx` via `compact-wsl.bat`.
- **Verification Procedure:**
  - After rebuilding `ai-vision-worker`, run `docker history smart-vms-ai-vision-worker:latest` and verify image size drops from `20.2 GB` to `~10.5 GB` (or `~4.5 GB` with `--no-cache` and single-layer ownership).
- **Rollback Plan:**
  - `git checkout -- services/ai-vision-worker/Dockerfile`.

---

### `BACKEND-006` — 2-Second `/api/stats` Collector Queries MySQL `system_config` Uncached (`0` TTL) and Runs 10s Recursive `fsp.stat` Across 1,000+ 9P Files

- **Category:** Backend / Database / WSL 9P Performance
- **Status:** **CONFIRMED**
- **Severity:** **High**
- **Priority:** **P1**
- **Effort:** **S** (1 hour)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [apps/api-server/src/config/store.ts](file:///d:/anothervms/apps/api-server/src/config/store.ts#L173-L195) (`getFullConfig` has zero in-memory caching)
  - [apps/api-server/src/routes/stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts#L194), [L218](file:///d:/anothervms/apps/api-server/src/routes/stats.ts#L218), [L370-L385](file:///d:/anothervms/apps/api-server/src/routes/stats.ts#L370-L385)
  - [apps/api-server/src/config/storage-dirs.ts](file:///d:/anothervms/apps/api-server/src/config/storage-dirs.ts#L169-L253) (`measureDirRecursive`, `getStorageBreakdown`)
- **Evidence:**
  1. **Uncached `SystemConfigStore.getFullConfig()` ([store.ts](file:///d:/anothervms/apps/api-server/src/config/store.ts#L173-L195)):**
     - Despite the architectural comment claiming in-memory caching, `SystemConfigStore` has **no cached snapshot property**: every call to `getFullConfig()`, `getSection()`, or `getPublicUiConfig()` executes `await this.persistence.loadRawSections()` (`SELECT config_key, config_value FROM system_config`) and runs all 9 Zod `.safeParse()` schemas!
     - `collectAggregatedTelemetry()` ([stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts#L194)) runs every **2 seconds** via `setInterval` (line `378`) and calls `await systemConfigStore.getFullConfig()`, which in turn is called again inside `storageDirectoryManager.getStorageBreakdown()` ([storage-dirs.ts](file:///d:/anothervms/apps/api-server/src/config/storage-dirs.ts#L204)).
     - Moreover, `startHardwareTelemetryCollector()` ([stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts#L370-L385)) has **no `inFlight` re-entrancy guard** on the 2-second `setInterval`: if a 9P filesystem scan or MediaMTX fetch takes >2s, concurrent `collectAggregatedTelemetry()` executions overlap.
  2. **10-Second Recursive 9P Filesystem Walk ([storage-dirs.ts](file:///d:/anothervms/apps/api-server/src/config/storage-dirs.ts#L169-L191)):**
     - `BREAKDOWN_CACHE_TTL_MS = 10_000` (10 seconds).
     - Every 10 seconds, `computeBreakdown()` calls `measureDirRecursive` on `/data/raw`, `/data/compressed`, `/data/tmp`, and `/data/snapshots`.
     - Across the current `998` files in `/data`, that executes **~1,000 sequential `await fsp.stat(full)` calls over the 9P Windows mount every 10 seconds** (`360,000` 9P `stat` calls per hour), even when zero operators are viewing `/monitor` or `/configuration`!
- **Root Cause:**
  1. `SystemConfigStore` omitted an in-memory cache field invalidated on `updateSections()` / `resetToFactory()` / Redis `system:config_changed`.
  2. `startHardwareTelemetryCollector()` lacks an `isCollecting` single-flight guard and forces recursive 9P directory walks every 10s regardless of active subscribers or DB size aggregates.
- **System Impact:**
  - Constant background MySQL query + Zod parsing churn every 2s and 360,000 9P filesystem `stat` calls/hour across the Windows/WSL2 boundary.
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [apps/api-server/src/config/store.ts](file:///d:/anothervms/apps/api-server/src/config/store.ts#L155-L195):
     - Add `private cachedConfig: SystemConfig | null = null; private cacheExpiresAt = 0;` (e.g., `15_000` ms TTL) and invalidate it immediately inside `updateSections()`, `resetToFactory()`, and when `system:config_changed` is received.
  2. In [apps/api-server/src/routes/stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts#L370-L385):
     - Add an `let isCollecting = false;` guard around `collectAggregatedTelemetry()` in the 2s interval.
  3. In [apps/api-server/src/config/storage-dirs.ts](file:///d:/anothervms/apps/api-server/src/config/storage-dirs.ts#L191):
     - Increase `BREAKDOWN_CACHE_TTL_MS` from `10_000` (10s) to `60_000` (60s) and parallelize directory entry stats per folder with `Promise.all` (bounded batching) so 9P metadata traffic drops by **6×**.
- **Verification Procedure:**
  - Run `pnpm --filter @vms/api-server test src/config/config.test.ts src/routes/stats.test.ts`.
- **Rollback Plan:**
  - `git checkout -- apps/api-server/src/config/store.ts apps/api-server/src/routes/stats.ts apps/api-server/src/config/storage-dirs.ts`.

---

### `BACKEND-007` — `ai-vision-worker` Decodes 100% of H.264 Frames in CPU Software Before FPS Sampling Check & Shares Single Locked PyMySQL Connection

- **Category:** AI Vision Worker (`services/ai-vision-worker`)
- **Status:** **CONFIRMED**
- **Severity:** **High**
- **Priority:** **P1**
- **Effort:** **M** (2 hours)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [services/ai-vision-worker/src/stream_reader.py](file:///d:/anothervms/services/ai-vision-worker/src/stream_reader.py#L223-L258)
  - [services/ai-vision-worker/src/worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L76-L101), [L173](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L173), [L296](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L296), [L334](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L334)
- **Evidence:**
  1. **Live CPU Consumption (`docker stats --no-stream`):**
     - `vms-ai-vision-worker` is continuously consuming **50.32% CPU** across only 2 cameras (`cam73` 1080p25 and `cam74` 2304×2592) at `inferenceFps = 5`.
  2. **Unconditional Full-Frame Software Decode + BGR24 Conversion ([stream_reader.py](file:///d:/anothervms/services/ai-vision-worker/src/stream_reader.py#L237-L258)):**
     ```python
     for frame in container.decode(video_stream):
         if not self._running:
             break

         now = time.monotonic()
         if not self.should_sample_frame(now):
             continue

         bgr_array = frame.to_ndarray(format="bgr24")
     ```
     - Even though `bgr_array = frame.to_ndarray(format="bgr24")` is placed after `should_sample_frame(now)`, `container.decode(video_stream)` decodes **100% of incoming H.264 frames** (25 FPS on `cam73` + 15–25 FPS on `cam74` at `2304×2592` = 6 megapixels per frame) on the CPU with single-threaded software FFmpeg (`video_stream.thread_type` is not set to `"AUTO"` / `"FRAME"`, and when all active classes for a camera are toggled off `active_classes == []`, `StreamReader` still decodes 100% of frames and converts `frame.to_ndarray(format="bgr24")` at 5–10 FPS only for `worker.py:390` to discard them!).
  3. **Global Single PyMySQL Connection & Per-Query `ping(reconnect=True)` ([worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L76-L101)):**
     - `AIVisionWorker` shares **one** `pymysql.Connection` across all camera consumer threads, protected by a single `self._db_lock = threading.Lock()`.
     - Inside `_ensure_db_connected()` (line `98`), **every single database operation** (`_resolve_active_recording_id` every 5 seconds per camera, `_persist_detection_event` on every detection, and `_flush_activity_window` every 20 seconds per slice) executes a synchronous network round-trip `self.db_connection.ping(reconnect=True)` while holding `self._db_lock`!
- **Root Cause:**
  1. `StreamReader` decodes and converts BGR24 arrays even when a camera has 0 active classes, and does not enable PyAV multi-threaded/low-overhead decoding (`video_stream.thread_type = "AUTO"`).
  2. `AIVisionWorker` calls `self.db_connection.ping(reconnect=True)` on every query instead of reconnecting only on `pymysql.OperationalError` / `pymysql.InterfaceError`.
- **System Impact:**
  - `50.32%` continuous CPU burn in `vms-ai-vision-worker` for just 2 cameras, and unnecessary MySQL round-trip serialization on every AI detection and 5s recording-ID lookup.
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [services/ai-vision-worker/src/stream_reader.py](file:///d:/anothervms/services/ai-vision-worker/src/stream_reader.py#L223-L258):
     - Set `video_stream.thread_type = "AUTO"` on the PyAV video stream after `av.open()`.
     - Allow an optional `is_active_fn: Callable[[], bool]` callback on `StreamReader` so when a camera (and all its child slices) has `active_classes == []`, `StreamReader` skips `frame.to_ndarray(format="bgr24")` and queue insertion completely.
  2. In [services/ai-vision-worker/src/worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L93-L101):
     - Remove the unconditional `self.db_connection.ping(reconnect=True)` before every query; only call `ping(reconnect=True)` if `self.db_connection.open` is `False` or inside the `except pymysql.MySQLError` retry handler.
- **Verification Procedure:**
  - Run `uv run --python 3.12 --directory services/ai-vision-worker pytest -q` and `ruff check services/ai-vision-worker`.
- **Rollback Plan:**
  - `git checkout -- services/ai-vision-worker/src/stream_reader.py services/ai-vision-worker/src/worker.py`.

---

### `SEC-001` — `GET /api/cameras/:id` Leaks Archived Camera Metadata to `viewer` Role & Socket `join:camera` / `ai:toggle_class` Bypass Provisioning Invariants

- **Category:** Security / Authorization (RBAC) & State Consistency
- **Status:** **CONFIRMED**
- **Severity:** **Medium**
- **Priority:** **P1**
- **Effort:** **S** (45 minutes)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [apps/api-server/src/routes/cameras.ts](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts#L178-L192) (`GET /api/cameras/:id`)
  - [apps/api-server/src/sockets/gateway.ts](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts#L106-L137) (`join:camera`), [L144-L253](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts#L144-L253) (`ai:toggle_class`)
- **Evidence:**
  1. **Archived Camera RBAC Leak ([routes/cameras.ts](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts#L178-L192)):**
     - Per ADR `D-013` ([docs/DECISIONS.md](file:///d:/anothervms/docs/DECISIONS.md#L149)), archived cameras (`archived_at IS NOT NULL`) are admin-only (`404` for `viewer` on `GET /api/cameras/:id` and `POST /api/cameras/:id/stream-ticket`).
     - While `POST /api/cameras/:id/stream-ticket` (line `158`) properly checks `if (camera.archived_at) { res.status(404).json({ error: "Camera not found" }); return; }`, `GET /api/cameras/:id` (lines `178-192`) **omits the `camera.archived_at` check**:
       ```ts
       camerasRouter.get("/:id", async (req: Request, res: Response) => {
         try {
           const camId = Number(req.params.id);
           ...
           const camera = await cameraProvisioningService.getCameraById(camId);
           if (!camera) {
             res.status(404).json({ error: "Camera not found" });
             return;
           }
           res.json(camera);
       ```
       Any authenticated `viewer` user calling `GET /api/cameras/:id` receives full metadata for archived cameras.
  2. **Socket.IO `join:camera` & `ai:toggle_class` Bypass ([sockets/gateway.ts](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts#L112-L253)):**
     - On line `112`, `join:camera` runs `SELECT id, enabled FROM cameras WHERE id = ? LIMIT 1` **without** `AND archived_at IS NULL`, allowing viewers to join rooms of archived cameras.
     - On lines `144-253`, `socket.on("ai:toggle_class", ...)` re-implements `CameraProvisioningService.updateCameraClasses()` inline with raw SQL and individual `await redis.set(...)` calls (no DB transaction, no `redis.multi()`, no `archived_at IS NULL` check, and omits `parent_camera_id` from the published `ai:toggle` payload).
- **Root Cause:**
  - `GET /api/cameras/:id` missed the `if (camera.archived_at && req.user?.role !== "admin")` guard, and `gateway.ts` was not refactored to delegate `ai:toggle_class` to `cameraProvisioningService.updateCameraClasses()`.
- **System Impact:**
  - Violates ADR `D-013` RBAC isolation for archived cameras and risks partial Redis/MySQL state drift when toggling classes via Socket.IO (`ai:toggle_class`).
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [apps/api-server/src/routes/cameras.ts](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts#L186):
     - Add `if (!camera || (camera.archived_at && req.user?.role !== "admin")) { res.status(404).json({ error: "Camera not found" }); return; }`.
  2. In [apps/api-server/src/sockets/gateway.ts](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts#L112-L253):
     - Add `AND archived_at IS NULL` to the `join:camera` query (line `112`).
     - Replace the 75-line inline DB/Redis mutation in `ai:toggle_class` (lines `180-245`) with a direct call to `cameraProvisioningService.updateCameraClasses(cameraId, { preset_groups, custom_class_ids, active_classes, confidence_threshold })`.
- **Verification Procedure:**
  - Run `pnpm --filter @vms/api-server test src/routes/cameras.test.ts src/sockets/gateway.test.ts`.
- **Rollback Plan:**
  - `git checkout -- apps/api-server/src/routes/cameras.ts apps/api-server/src/sockets/gateway.ts`.

---

### `BACKEND-008` — 472-Line `TranscodeMediaRunner` (`media-runner.ts`) Is Half-Dead Duplicate Code; `pipeline.ts` Re-Implements Encoders & `ffprobe` Inline

- **Category:** Backend / Code Duplication & Technical Debt
- **Status:** **CONFIRMED**
- **Severity:** **Medium**
- **Priority:** **P2**
- **Effort:** **M** (1.5 hours)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [apps/api-server/src/transcode/media-runner.ts](file:///d:/anothervms/apps/api-server/src/transcode/media-runner.ts#L1-L472) (`472` lines)
  - [apps/api-server/src/transcode/pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L45-L309) (`265` lines of duplicated helpers)
- **Evidence:**
  1. **Automated Reference Search Proof:**
     - `REF [media-runner]`: imported only in `consolidator.ts:7` (`runFfmpeg`), `enqueue.ts:6` (`probeMedia`), and `worker.ts:12` (`killActiveMediaProcesses`).
     - `REF [TranscodeMediaRunner]`: referenced **0 times** outside `media-runner.ts` itself (`media-runner.ts:236`, `media-runner.ts:471`).
  2. **Exact Duplication Between `media-runner.ts` and `pipeline.ts`:**
     - `media-runner.ts` defines `resolveEncoderPreset`, `buildEncoderArgs`, `probeMedia`, `runFfmpeg`, and the 235-line `TranscodeMediaRunner` class (`extractSample`, `encodeProbeSample8Bit`, `encodeFinalChunk`, `concatChunks`, `scoreVmaf`, `verifyDecodeHealth`).
     - `pipeline.ts` (lines `45-309`) **does not import `media-runner.ts` at all**! Instead, `pipeline.ts` defines its own private copies of `runFfmpeg`, `probeMedia`, `resolveEncoderPreset`, `buildEncoderArgs`, `extractSample`, and `encodeChunk`.
     - Worse, because `pipeline.ts` uses its own private `runFfmpeg` instead of `media-runner.ts`'s `DefaultProcessExecutor` (`activeChildren` registry), calling `killActiveMediaProcesses()` in [worker.ts](file:///d:/anothervms/apps/api-server/src/worker.ts#L45) on `SIGTERM`/`SIGINT` **does not kill any `ffmpeg` process spawned by `pipeline.ts`**!
- **Root Cause:**
  - `media-runner.ts` was created during an earlier module-deepening refactor, but `pipeline.ts` was never wired to call it.
- **System Impact:**
  - ~265 lines of duplicated FFmpeg/ffprobe logic that can drift out of sync, plus `killActiveMediaProcesses()` on worker shutdown fails to terminate in-flight `pipeline.ts` FFmpeg processes (leaving orphan `ffmpeg` processes on container stop/restart).
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [apps/api-server/src/transcode/pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L45-L309):
     - Replace private `runFfmpeg`, `probeMedia`, `resolveEncoderPreset`, and `buildEncoderArgs` with imports from `./media-runner.js` so all `pipeline.ts` child processes register in `defaultProcessExecutor`'s `activeChildren` set and are terminated cleanly by `killActiveMediaProcesses()`.
  2. Delete the unused `TranscodeMediaRunner` class methods in `media-runner.ts` that are not needed once `runFfmpeg`, `probeMedia`, `resolveEncoderPreset`, and `buildEncoderArgs` are shared.
- **Verification Procedure:**
  - Run `pnpm --filter @vms/api-server typecheck && pnpm --filter @vms/api-server test`.
- **Rollback Plan:**
  - `git checkout -- apps/api-server/src/transcode/pipeline.ts apps/api-server/src/transcode/media-runner.ts`.

---

### `BACKEND-009` — `ai-vision-worker` `ToggleSynchronizer` Issues Per-Camera `MGET` in 5s Loop & Re-Parses JSON Even When `rev` Is Unchanged; `apply_ai_config` Ignores Model/Engine

- **Category:** AI Vision Worker (`services/ai-vision-worker`)
- **Status:** **CONFIRMED**
- **Severity:** **Medium**
- **Priority:** **P2**
- **Effort:** **S** (45 minutes)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [services/ai-vision-worker/src/toggle_sync.py](file:///d:/anothervms/services/ai-vision-worker/src/toggle_sync.py#L140-L208)
  - [services/ai-vision-worker/src/worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L701-L743)
- **Evidence:**
  1. **Per-Camera Redis Round-Trip & Unconditional JSON Parse ([toggle_sync.py](file:///d:/anothervms/services/ai-vision-worker/src/toggle_sync.py#L148-L205)):**
     - Every 5 seconds (`reconcile_from_redis`), `ToggleSynchronizer` loops `for cam_id in target_ids:` and issues a separate synchronous `self._redis_client.mget([classes_key, conf_key, rev_key])` per camera.
     - On lines `163-201`, it parses `json.loads(raw_classes)` and `float(raw_conf)` on every 5-second tick **even when `redis_rev == cur_rev`**, and on line `193` (`elif redis_rev == 0:`) it acquires `self._lock` and overwrites the state even when `new_classes == cur_state.active_classes and new_conf == cur_state.confidence_threshold`.
  2. **Unwired `ai_engine.model` & `engineVersion` in `apply_ai_config` ([worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L701-L743)):**
     - `apply_ai_config` reads `inferenceFps`, `confidenceThreshold`, and `weights` from `system_config.ai_engine`, but ignores `model` and `engineVersion`.
- **Root Cause:**
  - `reconcile_from_redis` was written with a per-camera `MGET` loop instead of checking `rev` first or batching keys across all cameras.
- **System Impact:**
  - Unnecessary Redis round-trips and lock contention every 5 seconds as camera/slice counts grow.
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [services/ai-vision-worker/src/toggle_sync.py](file:///d:/anothervms/services/ai-vision-worker/src/toggle_sync.py#L148-L205):
     - Short-circuit immediately when `redis_rev > 0 and redis_rev == cur_rev` before calling `json.loads(raw_classes)`.
     - When `redis_rev == 0`, only acquire `self._lock` and update state if `new_classes != cur_state.active_classes or abs(new_conf - cur_state.confidence_threshold) > 1e-6`.
- **Verification Procedure:**
  - Run `uv run --python 3.12 --directory services/ai-vision-worker pytest tests/test_toggle_sync.py`.
- **Rollback Plan:**
  - `git checkout -- services/ai-vision-worker/src/toggle_sync.py`.

---

### `FRONTEND-001` — Split-Sensor Tiles on `LiveMatrixView` Instantiate Duplicate WebRTC/HLS Players Decoding Full Composite Stream & `useDateTimeFormat` Spawns Per-Consumer `1s` Timers

- **Category:** Frontend Performance & Resource Utilization
- **Status:** **CONFIRMED**
- **Severity:** **Medium**
- **Priority:** **P2**
- **Effort:** **M** (2 hours)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [apps/web-dashboard/src/views/LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue#L104-L166)
  - [apps/web-dashboard/src/components/VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue#L118-L130)
  - [apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts#L76-L108)
- **Evidence:**
  1. **Duplicate Full-Resolution Decode for Multi-Sensor Slices ([LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue#L104-L166)):**
     - Camera `#74` (`v380 pro`, `2304×2592`, `split_count=2`) has 2 child slice rows in `cameras` (`#75` Slice 1 and `#76` Slice 2), both sharing `stream_path = "cam74"`.
     - When `GET /api/cameras` returns all active rows (`#73`, `#74`, `#75`, `#76`), `LiveMatrixView.vue` renders `<VideoPlayer>` for each tile.
     - Each slice tile opens a separate `POST /api/cameras/:id/stream-ticket`, a separate WebRTC `RTCPeerConnection` (or `hls.js` worker), and decodes the **entire `2304×2592` composite H.264 stream** in the browser GPU just to CSS-crop `height: 200%; top: -100%` ([VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue#L118-L130)).
     - Even worse, because `GET /api/cameras` returns **both** the parent camera (`#74`, `split_count=2, slice_index=0`) AND its child slices (`#75` `slice_index=0`, `#76` `slice_index=1`), `LiveMatrixView.vue` (`v-for="camera in camerasStore.cameras"`) renders **both** the parent `#74` (showing Slice 1!) and child `#75` (also showing Slice 1!) plus child `#76` (showing Slice 2) — decoding the `2304×2592` stream **3 times simultaneously** and displaying Slice 1 twice!
  2. **Per-Component `1000ms` Clock Interval in `useDateTimeFormat()` ([useDateTimeFormat.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts#L76-L108)):**
     - Every component that calls `useDateTimeFormat()` (`TimelineView.vue`, `HardwareMonitorView.vue`, `VmafTelemetryView.vue`, `GeneralTimeSection.vue`, `SecurityAuditSection.vue`) creates its own `ref(Date.now())` and registers its own `setInterval(..., 1000)` in `onMounted`, plus instantiates a new `new Intl.DateTimeFormat(...)` object on every `formatWithZone()` call (lines `49-53`), even when the caller only uses `formatDateTime()` and never renders `liveServerClock`!
- **Root Cause:**
  1. `LiveMatrixView.vue` iterates over `camerasStore.cameras` without filtering out root parent rows that have active child slices (`split_count > 1 && !camera.parent_camera_id` when child slices exist), causing Slice 1 to be rendered and decoded twice.
  2. `useDateTimeFormat.ts` allocates `nowMs` and `setInterval` per invocation instead of sharing a module-level singleton 1s clock and cached `Intl.DateTimeFormat` instances.
- **System Impact:**
  - Triples browser video decoder load and MediaMTX WebRTC fanout bandwidth for split-sensor cameras (`cam74`), and shows duplicate Slice 1 tiles in Live View.
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [apps/web-dashboard/src/views/LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue#L104):
     - Add a computed `displayCameras` that filters out any parent camera `c` where `!c.parent_camera_id && (c.split_count || 1) > 1` if child slices (`child.parent_camera_id === c.id`) are present in `camerasStore.cameras` (so a 2-split camera renders 2 slice tiles instead of 3 tiles with Slice 1 duplicated).
  2. In [apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts#L45-L108):
     - Cache `Intl.DateTimeFormat` instances in a `Map<string, Intl.DateTimeFormat>` keyed by `${locale}|${timeZone}|${JSON.stringify(options)}`.
     - Use a single reference-counted module-level `1000ms` timer for `nowMs` shared across all mounted consumers.
- **Verification Procedure:**
  - Run `pnpm --filter @vms/web-dashboard test` and verify `LiveMatrixView` renders 3 tiles total for 1 single-sensor camera + 1 dual-sensor camera (instead of 4 tiles with a duplicate slice).
- **Rollback Plan:**
  - `git checkout -- apps/web-dashboard/src/views/LiveMatrixView.vue apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts`.

---

### `FRONTEND-002` — `HardwareMonitorView` 2s Clock + Poll Redraws & `useSystemConfig` Repeated `JSON.parse(JSON.stringify)` Deep Clones

- **Category:** Frontend Performance & Code Quality
- **Status:** **CONFIRMED**
- **Severity:** **Low**
- **Priority:** **P3**
- **Effort:** **S** (45 minutes)
- **Risk of Fix:** **Low**
- **Affected Files & Lines:**
  - [apps/web-dashboard/src/views/HardwareMonitorView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/HardwareMonitorView.vue#L909-L977)
  - [apps/web-dashboard/src/modules/config/useSystemConfig.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/config/useSystemConfig.ts#L98-L100)
- **Evidence:**
  1. In [HardwareMonitorView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/HardwareMonitorView.vue#L909-L977):
     - `updateTelemetryAndChart()` calls `await telemetryStore.fetchStats()` every 2 seconds (without an in-flight guard if a request takes >2s) and calls `renderChart()` directly AND triggers `watch(() => [locale.value, activeTimezone.value, telemetryStore.historyGpu.length], () => { updateClock(); renderChart(); })` (lines `971-977`), running `renderChart()` twice on every poll tick during the first 30 samples.
  2. In [useSystemConfig.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/config/useSystemConfig.ts#L98-L100):
     - `deepClone<T>(val: T)` uses `JSON.parse(JSON.stringify(val))` and `dirtySections` (line `262`) runs `JSON.stringify(draft.value[sec]) !== JSON.stringify(saved.value[sec])` across all 9 sections on every reactive keystroke.
- **Root Cause:**
  - Duplicate imperative + watcher calls to `renderChart()` and lack of an in-flight poll guard in `HardwareMonitorView.vue`.
- **System Impact:**
  - Minor redundant SVG path recalculations every 2s on `/monitor`.
- **Recommended Best-Practice Fix & Step-by-Step Implementation Plan:**
  1. In [HardwareMonitorView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/HardwareMonitorView.vue#L909-L915), add a `let pollInFlight = false;` guard around `updateTelemetryAndChart()` and remove `telemetryStore.historyGpu.length` from the watcher (since `updateTelemetryAndChart()` already calls `renderChart()`).
- **Verification Procedure:**
  - Run `pnpm --filter @vms/web-dashboard test`.
- **Rollback Plan:**
  - `git checkout -- apps/web-dashboard/src/views/HardwareMonitorView.vue`.

---

## 6. Backend Performance & Resource Optimization Plan

| Optimization Target | Bottleneck Addressed | Current Measured Cost | Target After Fix | Exact File & Line |
|---|---|---|---|---|
| **1. Scale `probeIntervalSec` for 1-Hour Segments (`BACKEND-002`)** | 121 chunks & ~1,330 FFmpeg subprocesses per 1-hour recording | ~60+ min per 1h recording (`277%` CPU, 97 `QUEUED` backlog) | **6 chunks (`600s` each)**, ~65 FFmpeg spawns, **~3–5 min per 1h recording** (**12–20× speedup**) | [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L531-L535), `.env` |
| **2. Fix Consolidator Rollback Unlink, Batched Window Rebase & Per-Group Error Isolation (`BACKEND-001`)** | 55.3 MB FFmpeg concat re-running and failing every 15s | **13.2 GB/hr** 9P disk writes, 100% consolidation stall | **0 wasted writes**, single batched SQL rebase, independent per-group progress | [consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L383-L556) |
| **3. Absorb Sub-2s Tail Chunks (`BACKEND-003`)** | Exit code 234 crash (`av1_nvenc hw_frames_ctx`) on 0-frame tail chunk `chunk_120` | 4 failed 1-hour recordings (~3 hours wasted GPU retries each) | **0 tail-chunk crashes** | [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L533-L558) |
| **4. Immediate Unlink of Per-Iteration VMAF Probe Trials (`WSL-001`)** | 515 scratch files (`1.33 GB`) accumulated in `/data/tmp` over 9P | `1.33 GB` scratch footprint across 2 jobs | **< 50 MB** active scratch footprint per job | [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L666-L755) |
| **5. Fast-Fail Missing `raw_path` & Fix `#1261` Raw-Delete Order (`BACKEND-004`)** | 56 `QUEUED` jobs with missing raw files retried 3× by BullMQ; `#1261` log spam every 15s | 168 wasted BullMQ retries; 18 dead slots in `LIMIT 50` cleanup query | Immediate `SKIPPED` transition on `ENOENT`; 0 log spam | [worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L272-L287), [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L464) |
| **6. In-Memory `SystemConfigStore` Cache + 60s Storage Breakdown TTL (`BACKEND-006`)** | MySQL `system_config` queried + parsed every 2s; 1,000+ 9P `fsp.stat` calls every 10s | 1,800 SQL queries/hr + 360,000 9P `stat` calls/hr | **~60 SQL queries/hr (-96%)** + **60,000 9P `stat` calls/hr (-83%)** | [store.ts](file:///d:/anothervms/apps/api-server/src/config/store.ts#L173), [storage-dirs.ts](file:///d:/anothervms/apps/api-server/src/config/storage-dirs.ts#L191) |
| **7. Fix `FFmpegSupervisor` `knownFiles` Pruning (`BACKEND-005`)** | Evicting oldest file at `>512` files re-triggers `processNewFile` on existing disk files | 513 `ffprobe` + 1,026 SQL queries/sec once directory hits 513 files | $O(1)$ monotonic filename watermark check | [supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L104-L305) |
| **8. AI Vision Worker Decode & DB Ping Optimization (`BACKEND-007`, `BACKEND-009`)** | CPU decoding 100% of frames + synchronous `db.ping()` before every SQL query | `50.32%` continuous CPU for 2 cameras; extra MySQL ping on every query | `thread_type="AUTO"`, skip BGR24 when 0 active classes, remove per-query `ping()` | [stream_reader.py](file:///d:/anothervms/services/ai-vision-worker/src/stream_reader.py#L223), [worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L98) |

---

## 7. Frontend Performance & UX Optimization Plan

### 7.1 Route-by-Route & Component Audit Summary

| Route / Component | File(s) Inspected | Audit Findings & Current Health |
|---|---|---|
| `/login` (`LoginView.vue`) | [LoginView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LoginView.vue) | **Healthy (`NOT AN ISSUE`):** Labeled inputs, CapsLock detection, `aria-invalid`, password reveal toggle, reduced-motion support, zero console/axe errors. |
| `/live` (`LiveMatrixView.vue`, `VideoPlayer.vue`, `BboxOverlay.vue`, `ClassTogglePanel.vue`, `CameraControlPanel.vue`) | [LiveMatrixView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/LiveMatrixView.vue), [VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue), [BboxOverlay.vue](file:///d:/anothervms/apps/web-dashboard/src/components/BboxOverlay.vue) | **`FRONTEND-001` (CONFIRMED):** When a camera has `split_count > 1` (`cam74`), `LiveMatrixView.vue` renders both the parent row (`#74`, showing Slice 1) AND child slice rows (`#75` Slice 1, `#76` Slice 2), duplicating Slice 1 and decoding the `2304×2592` stream 3 times. `VideoPlayer.vue` WHEP teardown (`DELETE`), `hls.js` dynamic import, and `ResizeObserver` cleanup in `BboxOverlay.vue` are properly implemented. |
| `/playback` (`TimelineView.vue`) | [TimelineView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/TimelineView.vue) | **Healthy (`NOT AN ISSUE`):** Sequence-guarded `AbortController` cancellation on camera/recording switches (`recordingsAbortController`, `recordingDetailAbortController`, `cancelPendingPlayback`), server-side pagination, event truncation disclosure (`Load more detections`), and keyboard-accessible scrubber. |
| `/monitor` (`HardwareMonitorView.vue`) | [HardwareMonitorView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/HardwareMonitorView.vue) | **`FRONTEND-002` (CONFIRMED):** Pauses 2s polling when tab is hidden (`visibilitychange`), cleans up `ResizeObserver` and timers on unmount, but lacks an in-flight guard on `updateTelemetryAndChart()` and double-calls `renderChart()` via both poll completion and `historyGpu.length` watcher. |
| `/vmaf` (`VmafTelemetryView.vue`) | [VmafTelemetryView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue) | **`VMAF-001` (CONFIRMED):** Target of complete removal plan in §11. Currently functional and tested ([VmafTelemetryView.test.ts](file:///d:/anothervms/apps/web-dashboard/src/views/vmaf/VmafTelemetryView.test.ts)). |
| `/configuration` (`ConfigurationShell.vue` + 6 sections + 3 modals) | [ConfigurationShell.vue](file:///d:/anothervms/apps/web-dashboard/src/views/configuration/ConfigurationShell.vue), `sections/*`, `modals/*` | **Healthy (`NOT AN ISSUE`):** Modularized into 6 domain sections and 3 native `<dialog>` modals (`ModalDialog.vue`), keyboard accessible tablist, unsaved-changes route guard, and session-scoped ONVIF discovery/verification. |
| Shared Composables & Stores (`useDateTimeFormat.ts`, `useSystemConfig.ts`, `stores/*`) | [useDateTimeFormat.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts), [useSystemConfig.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/config/useSystemConfig.ts) | **`FRONTEND-001` (CONFIRMED):** `useDateTimeFormat()` creates a separate `1000ms` `setInterval` per consumer component and allocates a new `Intl.DateTimeFormat` on every format call. |

---

## 8. Video Pipeline, FFmpeg, Streaming & Storage Analysis

### 8.1 Stream Ingest & Recording Efficiency (`rtsp-proxy` → `mediamtx` → `recorder`)

- **Single Camera Pull:** Verified in live `MediaMTX` metrics (`cam73`: `6.43 Mbps`, `cam74`: `11.55 Mbps`, total `17.98 Mbps`). Each physical camera is pulled **once** over TCP via `vms-rtsp-proxy` and fanned out in-memory by `vms-mediamtx` to `vms-recorder`, `vms-ai-vision-worker`, and browser WebRTC/HLS viewers.
- **Zero-Transcode Capture (`-c copy`):** `vms-recorder` uses `-c copy -f segment -segment_format mp4 -movflags +frag_keyframe+empty_moov+default_base_moof`, consuming only **2.22% CPU** across both high-bitrate cameras.
- **Critical Recorder Defect Found (`BACKEND-005`):** `FFmpegSupervisor` (`supervisor.ts:71, 104-112`) caps `knownFiles` at `512` while still polling all files in `/data/raw/cam{id}` every 1 second. Must be fixed before any camera folder reaches 513 files (currently `cam73` is at 235 files and `cam74` is at 202 files).

### 8.2 Transcoding, VMAF Probing & Quality Gate Pipeline (`vms-transcode-worker`)

- **8-Bit Probe vs Final Pixel Format Guardrail:** Verified in [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L676-L685): 20s VMAF probe encodes strictly force `"nv12"` (`pixelFormat: "nv12"`) so `libvmaf_cuda` never receives 10-bit `p010le` surfaces.
- **`>1080p` Scaling Guardrail:** Verified in [vmaf/runner.ts](file:///d:/anothervms/apps/api-server/src/vmaf/runner.ts#L162-L194): `cam74` (`2304×2592`) is automatically scaled to `1920×1080` (`scale_cuda=1920:1080:format=yuv420p`) inside the VMAF filtergraph so `libvmaf_cuda` does not crash on `>1080p` surfaces.
- **Three Critical Pipeline Defects Found (`BACKEND-001`, `BACKEND-002`, `BACKEND-003`):**
  1. `consolidateHourlyRecordings` is stuck in an infinite 15-second FFmpeg concat crash loop on `cam74` hour `2026-11-21 04:00:00`.
  2. `PROBE_INTERVAL_SEC=30` slices 1-hour recordings (`3600s`) into **121 chunks** instead of **6 chunks** (`600s`).
  3. Sub-second tail chunks (`chunk_120` at `-ss 3600`) decode 0 frames and crash `scale_cuda` → `av1_nvenc` with exit code `234`.

### 8.3 Live Storage Utilization & Database-vs-Disk Discrepancies

| Storage Path | On-Disk File Count | On-Disk Size | MySQL Logical Reference State | Discrepancy / Finding |
|---|---|---|---|---|
| `/data/raw` (`D:\anothervms\data\raw`) | `438` files (`235` in `cam73`, `202` in `cam74`, `1` `.gitkeep`, plus 9 empty `cam*` dirs) | **`137,231,112,292` B (`137.23 GB`)** | `348` `RAW` + `97` `QUEUED` + `2` `PROBING` + `2` `RECORDING` | **56 `QUEUED` rows**, **26 `FAILED` rows**, **18 `COMPLETED` rows**, and **16 `SKIPPED` rows** reference `raw_path` files that no longer exist on disk (`BACKEND-004`). Also `20261121_040000_merged.mp4` (`55.30 MB`) in `cam74/` is an untracked orphan (`BACKEND-001`). |
| `/data/compressed` (`D:\anothervms\data\compressed`) | `42` files (`34` in `cam73`, `7` in `cam74`, `1` `.gitkeep`) | **`133,730,892` B (`127.54 MiB`)** | `59` `COMPLETED` rows | **22 `COMPLETED` rows** in MySQL reference `compressed_path` files from older deleted cameras (`cam65`, `cam66`) that no longer exist on disk (`BACKEND-004`). |
| `/data/tmp` (`D:\anothervms\data\tmp`) | `515` files (`rec_1891` and `rec_1892` chunks) | **`1,333,477,072` B (`1.33 GB`)** | `rec_1891` (abandoned in `PROBING`), `rec_1892` (active `PROBING`) | `rec_1891` scratch folder is orphaned; `rec_1892` retains all intermediate `dist_cq*.mp4` files across 66+ chunks (`WSL-001`, `BACKEND-002`). |
| `/data/models` | `2` files (`yolov8n.pt` + `.gitkeep`) | **`6,549,802` B (`6.25 MiB`)** | Active YOLOv8n SHA-256 verified weight | Healthy (`MUST KEEP`). |
| `/data/snapshots` | `1` file (`.gitkeep`) | `6` B | Client-side canvas snapshot export | Healthy (`MUST KEEP`). |
| `/data/testing` | `0` files (empty folder) | `0` B | Untracked test directory created during storage folder picker test | Safe to delete (`CLEANUP-001`). |

---

## 9. Database, Caching & State Management Analysis

### 9.1 Live MySQL 8.4 Schema & Table Inventory

| Table Name | Live Row Count | Purpose | Indexing & Performance Assessment |
|---|---|---|---|
| `users` | `1` (`admin`) | Operator authentication (`password_hash` Argon2id) | Healthy (`uq_users_username`). |
| `cameras` | `4` (`#73` hikvision, `#74` v380 pro parent, `#75` Slice 1, `#76` Slice 2) | Camera inventory, AES-256-GCM credentials, VMAF/encoder overrides, `static_cq_cache` | Healthy (`idx_cameras_parent_slice`, `idx_cameras_archived_at`). |
| `recordings` | `554` (`348 RAW`, `97 QUEUED`, `59 COMPLETED`, `30 FAILED`, `16 SKIPPED`, `2 PROBING`, `2 RECORDING`) | Segment lifecycle state machine (`001`–`008` migrations) | Has `idx_recordings_camera_started (camera_id, started_at)` and `idx_recordings_status_started (status, started_at)`. Note: `worker.ts:264` deferred raw deletion query `WHERE status = 'COMPLETED' AND verified_at IS NOT NULL AND raw_deleted_at IS NULL` should filter out missing files (`BACKEND-004`). |
| `recording_chunks` | `475` (`348 COMPLETED`, `127 PENDING`) | Per-chunk CQ, VMAF scores, and encode status | Bloated by `121` chunks/recording (`BACKEND-002`). |
| `recording_activity_windows` | `1,069` | 20s AI detection weighted activity scores per recording | Unique index `uq_window_recording_index (recording_id, window_index)` is triggered by `BACKEND-001` stale consolidator image; current `consolidator.ts:485-494` does N+1 `UPDATE`s inside transaction. |
| `vmaf_probe_logs` | `931` | Per-iteration CQ bisection scores (`tested_cq`, `sample_vmaf_mean`, `sample_vmaf_p25`, `backend`, `duration_ms`) | Used by both core transcode recovery (`enqueue.ts:216`) and `/vmaf` telemetry page (see §11). |
| `ai_detection_events` | `9,340` | Deduplicated YOLO object detection events (`EVENT_COOLDOWN_SEC=5`) | Has `idx_events_camera_detected (camera_id, detected_at)` and `idx_events_recording (recording_id)`. Growing by ~3,000+ rows/day; has **no automated retention/TTL pruning** once parent recordings age out. |
| `system_config` | `9` (`general`, `camera_streaming`, `ai_engine`, `recording`, `compression`, `storage`, `network`, `performance`, `security`) | JSON configuration store | Queried every 2 seconds without in-memory caching (`BACKEND-006`). |
| `system_audit_logs` | `15+` | Transactional audit trail for config & password changes | Healthy (`idx_system_audit_created`). |

### 9.2 Redis 7.4 Keyspace & Pub/Sub Audit

- **Live Redis Keys Inspected:**
  - `cam:{73,74,75,76}:{rtsp_url,classes,conf,rev,split_count,slice_index,parent_id}`: Cleanly populated for active cameras `#73`–`#76` (`0` ghost camera keys).
  - `hw:gpu`: Updated every 2s by `vms-ai-vision-worker` (`gpu_util: 43`, `vram_used_mb: 3681`, `vram_total_mb: 8188`, `gpu_temp: 62`, `enc_util: 0`, `dec_util: 0`).
  - `bull:transcode:*`: Active BullMQ v6 queue (`prioritized`, `active`, `completed`, `failed`, `stalled-check`).

---

## 10. Unused Files, Artifacts & Dependencies Inventory (`CLEANUP-001`)

Every item below was cross-checked across all source files, tests, scripts, Dockerfiles, Compose files, CI workflows, and documentation.

### 10.1 Unused Dependencies Inventory

| Package Name | Declared In | Category | Exact Reference Search Result | Why It Is Unused & Impact of Removal |
|---|---|---|---|---|
| **`pino`** (`^10.4.0`) | [apps/api-server/package.json](file:///d:/anothervms/apps/api-server/package.json#L27), [services/media-engine/recorder/package.json](file:///d:/anothervms/services/media-engine/recorder/package.json#L19) | **A. VERIFIED SAFE TO DELETE** | `0` imports across all `.ts`/`.js`/`.mjs` files (only `package.json`, `pnpm-lock.yaml`, `docs/VERSIONS.md`, `docs/VMS_BUILD_SPEC.md`) | Never imported anywhere; both services log via standard `console.*`. Removing shrinks `node_modules` and Docker build context. |
| **`pino-pretty`** (`^13.1.3`) | [apps/api-server/package.json](file:///d:/anothervms/apps/api-server/package.json#L28), [services/media-engine/recorder/package.json](file:///d:/anothervms/services/media-engine/recorder/package.json#L20) | **A. VERIFIED SAFE TO DELETE** | `0` imports across all `.ts`/`.js`/`.mjs` files | Unused companion to `pino`. Safe to remove from both `package.json` files. |
| **`zod`** (`^4.3.6`) | [services/media-engine/recorder/package.json](file:///d:/anothervms/services/media-engine/recorder/package.json#L21) | **A. VERIFIED SAFE TO DELETE** (from `recorder` only) | `0` imports in `services/media-engine/recorder/src/*` (`zod` is only imported in `apps/api-server/src/*`) | Unused dependency in `@vms/recorder` (keep in `@vms/api-server`). |
| **`@fontsource-variable/urbanist`** (`^5.2.8`) | [apps/web-dashboard/package.json](file:///d:/anothervms/apps/web-dashboard/package.json#L18) | **A. VERIFIED SAFE TO DELETE** | `0` imports in `apps/web-dashboard/src/*` or `index.html` | [apps/web-dashboard/src/style.css](file:///d:/anothervms/apps/web-dashboard/src/style.css#L5-L19) loads self-hosted `/fonts/Urbanist-Variable.woff2` from `public/fonts/`. The npm package is completely unused. |
| **`@fontsource-variable/geist-mono`** (`^5.2.8`) | [apps/web-dashboard/package.json](file:///d:/anothervms/apps/web-dashboard/package.json#L17) | **A. VERIFIED SAFE TO DELETE** | `0` imports in `apps/web-dashboard/src/*` or `index.html` | [apps/web-dashboard/src/style.css](file:///d:/anothervms/apps/web-dashboard/src/style.css#L13-L19) loads self-hosted `/fonts/GeistMono-Variable.woff2` from `public/fonts/`. The npm package is completely unused. |

*(Note: `reka-ui` is actively used by `Slider.vue` and `Switch.vue`; `lucide-vue-next` is actively used by `VideoPlayer.vue`, `LiveMatrixView.vue`, and `CameraControlPanel.vue`; `fast-xml-parser` is actively used by `onvif/client.ts` and `onvif/discovery.ts` — all three are **D. MUST KEEP**).*

### 10.2 Unused Files, Public Assets, Screenshots, Docs & Runtime Artifacts Inventory

| Exact Path | Type | Size | Git Status | Category | Evidence of Non-Use & Verification |
|---|---|---|---|---|---|
| [apps/web-dashboard/public/favicon.png](file:///d:/anothervms/apps/web-dashboard/public/favicon.png) | Static Public Asset | `98,974` B (`96.7 KiB`) | Tracked | **A. VERIFIED SAFE TO DELETE** | `0` references anywhere in repo; byte-for-byte duplicate (`98,974` B) of `public/quantis-symbol.png` (which is used in `index.html:8` and `AppLayout.vue:17`). Currently copied into `dist/` on every Vite build. |
| [apps/web-dashboard/public/quantis-dark.png](file:///d:/anothervms/apps/web-dashboard/public/quantis-dark.png) | Static Public Asset | `134,712` B (`131.6 KiB`) | Tracked | **A. VERIFIED SAFE TO DELETE** | `0` references anywhere in repo; copied into `dist/` on every Vite build. |
| [apps/web-dashboard/public/quantis-original.png](file:///d:/anothervms/apps/web-dashboard/public/quantis-original.png) | Static Public Asset | `26,769` B (`26.1 KiB`) | Tracked | **A. VERIFIED SAFE TO DELETE** | `0` references anywhere in repo; duplicate of `docs/assets/quantis.png`; copied into `dist/` on every Vite build. |
| [apps/web-dashboard/public/quantis.png](file:///d:/anothervms/apps/web-dashboard/public/quantis.png) | Static Public Asset | `138,310` B (`135.1 KiB`) | Tracked | **A. VERIFIED SAFE TO DELETE** | `0` references anywhere in repo; duplicate of `docs/assets/quantis_transparent.png`; copied into `dist/` on every Vite build. |
| [docs/assets/quantis.png](file:///d:/anothervms/docs/assets/quantis.png) | Doc Image Asset | `26,769` B (`26.1 KiB`) | Tracked | **A. VERIFIED SAFE TO DELETE** | `0` references anywhere in repo (`README.md:3` uses `docs/assets/quantis_transparent.png`). |
| [docs/assets/quantis_symbol.png](file:///d:/anothervms/docs/assets/quantis_symbol.png) | Doc Image Asset | `98,974` B (`96.7 KiB`) | Tracked | **A. VERIFIED SAFE TO DELETE** | `0` references anywhere in repo; duplicate of `apps/web-dashboard/public/quantis-symbol.png`. |
| [docs/screenshots/restructure-live.png](file:///d:/anothervms/docs/screenshots/restructure-live.png) | Historical Screenshot | `420,501` B (`410.6 KiB`) | Tracked | **A. VERIFIED SAFE TO DELETE** | `0` references anywhere in repo (even `CLEAN_RESTRUCTURE_VERIFICATION_REPORT.md` only references `restructure-live-frames.png`). |
| [tests/fixtures/hikvision_vmaf.json](file:///d:/anothervms/tests/fixtures/hikvision_vmaf.json) | Leftover Test Artifact | `260,144` B (`254.0 KiB`) | Untracked (`Ignored` / untracked) | **A. VERIFIED SAFE TO DELETE** | `0` references anywhere in repo; leftover VMAF log output from an old manual CLI test (`tests/fixtures/` is otherwise empty). |
| `data/testing/` | Empty Orphaned Directory | `0` B | Untracked (in `/data`) | **A. VERIFIED SAFE TO DELETE** | Empty directory created during a manual folder-picker validation test; not assigned to any storage role (`raw`, `compressed`, `tmp`, `models`, `snapshots`). |
| `data/raw/cam101`, `cam106`, `cam116`, `cam121`, `cam139`, `cam143`, `cam151`, `cam159`, `cam167` | 9 Empty Orphaned Camera Directories | `0` B (`0` files in each) | Untracked (in `/data/raw`) | **A. VERIFIED SAFE TO DELETE** | Leftover empty folders created by integration test runs against the dev stack (`cameras` table only contains `#73`–`#76`). |
| `data/raw/cam74/20261121_040000_merged.mp4` | Orphaned Consolidator Output | `55,304,262` B (`52.74 MiB`) | Untracked (in `/data/raw/cam74`) | **A. VERIFIED SAFE TO DELETE** (after fixing `BACKEND-001`) | Untracked file left behind on DB rollback by the `BACKEND-001` consolidation crash loop. |
| `data/tmp/rec_1891/` | Abandoned Transcode Scratch Folder | ~`400+ MB` (part of `1.33 GB` `/data/tmp`) | Untracked (in `/data/tmp`) | **A. VERIFIED SAFE TO DELETE** | Abandoned scratch directory for recording `#1891` (which stalled at chunk 26 when `#1892` took over). |
| [QUANTIS_REMEDIATION_PLAN.md](file:///d:/anothervms/QUANTIS_REMEDIATION_PLAN.md) | Historical Audit Plan | `82,094` B (`80.2 KiB`) | Untracked (`??`) | **B. CONDITIONAL DELETION** | Prior remediation plan (2026-11-20) whose tasks (`Q-01`–`Q-16`) were already implemented in the current working tree. Safe to delete or archive once working tree is committed. |
| [QUANTIS_SYSTEM_ANALYSIS.md](file:///d:/anothervms/QUANTIS_SYSTEM_ANALYSIS.md) | Historical System Analysis | `89,470` B (`87.4 KiB`) | Untracked (`??`) | **B. CONDITIONAL DELETION** | Companion analysis to `QUANTIS_REMEDIATION_PLAN.md` (referenced only by `QUANTIS_REMEDIATION_PLAN.md:4`). Safe to delete or archive together. |
| [docs/MODERN_WEB_FIXING_PLAN.md](file:///d:/anothervms/docs/MODERN_WEB_FIXING_PLAN.md) | Historical UI Audit Plan | `24,538` B (`24.0 KiB`) | Untracked (`??`) | **B. CONDITIONAL DELETION** | `0` references anywhere in repo; tasks `W01`–`W25` were already applied to the working tree. Safe to delete once reviewed. |
| [carbon_report.md](file:///d:/anothervms/carbon_report.md) & [carbon_fixplan.md](file:///d:/anothervms/carbon_fixplan.md) | Historical Audit & Fix Plan (Commit `82c6abe`) | `173,971` B + `187,965` B (`353.5 KiB` total) | Tracked | **B. CONDITIONAL DELETION** | Historical remediation reports from 2026-11-18; referenced only by each other and `docs/PROGRESS.md:287`. Safe to delete or move to an archive branch if repo cleanliness is desired. |
| [docs/ONVIF_DEVICE_MANAGER_ANALYSIS.md](file:///d:/anothervms/docs/ONVIF_DEVICE_MANAGER_ANALYSIS.md) | External Reference Research Doc | `357,585` B (`349.2 KiB`) | Tracked | **B. CONDITIONAL DELETION** | `0` references anywhere in repo; a 357 KB research essay on Synesis ONVIF Device Manager (with broken markdown image placeholders `![][image1]`). Not part of Quantis documentation. |
| [docs/CLEAN_RESTRUCTURE_VERIFICATION_REPORT.md](file:///d:/anothervms/docs/CLEAN_RESTRUCTURE_VERIFICATION_REPORT.md) + `docs/screenshots/restructure-*.png` (6 images) | Historical Verification Report & Screenshots | `22,378` B + `1,602,088` B (`1.55 MiB`) | Tracked | **B. CONDITIONAL DELETION** | Historical report from `2026-11-03` (marked with an archival notice on line 5). Deleting it together with the 6 `restructure-*.png` screenshots reclaims `1.57 MiB` from Git. |
| [docs/screenshots/vmaf-dark.png](file:///d:/anothervms/docs/screenshots/vmaf-dark.png) & [docs/screenshots/vmaf-light.png](file:///d:/anothervms/docs/screenshots/vmaf-light.png) | `/vmaf` Page E2E Screenshots | `100,442` B + `113,319` B (`208.8 KiB`) | Tracked | **B. CONDITIONAL DELETION** (Delete with `/vmaf` Removal) | Generated by `apps/web-dashboard/e2e/vms.spec.ts:789` for `/vmaf`. Delete when `/vmaf` is removed (§11). |
| [docs/contracts/redis-wire-fixtures.json](file:///d:/anothervms/docs/contracts/redis-wire-fixtures.json) | Cross-Service Contract Test Fixture | `15,419` B (`15.1 KiB`) | Untracked (`??`) | **D. MUST KEEP** (Must be committed to Git!) | Actively loaded by 4 test suites: `apps/api-server/src/contracts/redis-wire-contracts.test.ts:205`, `services/media-engine/recorder/src/redis-wire-contracts.test.ts:48`, `services/ai-vision-worker/tests/test_redis_wire_contracts.py:18`, and `services/media-engine/rtsp-proxy/test_redis_wire_contracts.py:14`. |
| `.agent/rules/vms-guardrails.md` & `.agents/rules/vms-guardrails.md` | Agent Engineering Guardrails | `3,962` B each | Tracked | **D. MUST KEEP** | Project engineering guardrails. |

---

## 11. `/vmaf` Complete Dependency & Removal Plan (`VMAF-001`)

### 11.1 Architectural Separation: `/vmaf` Telemetry UI vs Core VMAF-Guided Compression Engine

A critical architectural finding of this audit is the **strict boundary** between:
1. **The `/vmaf` Telemetry Dashboard Feature (`VmafTelemetryView.vue` and its exclusive endpoints/state)** — which displays a 30-day CQ-vs-VMAF scatter/polyline chart, a 25-row table of `vmaf_probe_logs`, and a manual `"Trigger Smart Probe"` button.
2. **The Core VMAF-Guided Transcode Pipeline (`apps/api-server/src/vmaf/*`, `src/cq-search/*`, `src/transcode/*`, `vmaf_probe_logs` DB table, `system_config.compression`, and `cameras.target_vmaf*`)** — which runs automatically inside `vms-transcode-worker` to compress aged `RAW` recordings and is configured under `/configuration?tab=ai_compression` (`AiCompressionSection.vue`) and per-camera edit modals (`CameraFormModal.vue`) and displayed on `/playback` (`TimelineView.vue` Mean VMAF badge).

```mermaid
flowchart LR
  subgraph RemoveScope["REMOVE: Exclusive to /vmaf Telemetry Page"]
    VView["apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue\n& VmafTelemetryView.test.ts"]
    VRoute["router/index.ts: /vmaf route\n(replace with redirect -> /live)"]
    VNav["AppLayout.vue: /vmaf sidebar & mobile dock link"]
    VApi1["apps/api-server/src/routes/vmaf.ts\n(GET /api/vmaf/probes) + app.ts mount"]
    VApi2["routes/stats.ts: GET /api/stats/vmaf-probes\n& POST /api/stats/trigger-probe"]
    VStore["stores/telemetry.ts: fetchVmafProbes(), triggerManualProbe(),\nhistoricalProbes, curvePoints, effectiveThresholds, probeSteps"]
    VSock["stores/socket.ts: vmafProgress & transcode:probe_step listeners"]
    VI18n["locales/en.json & id.json:\nnav.vmafTelemetry + 32 vmaf.* keys"]
    VShots["docs/screenshots/vmaf-light.png & vmaf-dark.png"]
  end

  subgraph KeepScope["MUST KEEP: Core Transcode Pipeline & Other Views"]
    CoreVmaf["apps/api-server/src/vmaf/{runner,parser,percentile}.ts\n& src/cq-search/index.ts"]
    CorePipe["apps/api-server/src/transcode/{pipeline,worker,enqueue}.ts"]
    CoreDb["MySQL vmaf_probe_logs table &\nrecordings.{vmaf_mean,vmaf_p25,optimal_cq,quality_gate_met}"]
    CoreCfg["views/configuration/sections/AiCompressionSection.vue\n& modals/CameraFormModal.vue (VMAF targets & backend config)"]
    CoreTimeline["views/TimelineView.vue:166-168, 710-725\n(Playback Mean VMAF Quality badge)"]
  end

  VView --> VStore
  VView --> VSock
  VStore --> VApi2
  VApi1 -.->|"Queries"| CoreDb
  VApi2 -.->|"Queries"| CoreDb
  CorePipe -->|"Writes & Recovers From"| CoreDb
  CorePipe -->|"Calls"| CoreVmaf
```

### 11.2 Exhaustive Inventory of All `/vmaf` References (Exclusive vs Shared)

#### Category 1: Files Dedicated Exclusively to `/vmaf` (Safe to Delete Entirely)

| File Path | Lines | Role | Action on `/vmaf` Removal |
|---|---|---|---|
| [apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue) | `1–358` (`358` lines) | `/vmaf` Vue page component | **Delete file** (and remove `apps/web-dashboard/src/views/vmaf/` directory). |
| [apps/web-dashboard/src/views/vmaf/VmafTelemetryView.test.ts](file:///d:/anothervms/apps/web-dashboard/src/views/vmaf/VmafTelemetryView.test.ts) | `1–262` (`262` lines) | Unit tests for `VmafTelemetryView.vue` | **Delete file**. |
| [apps/api-server/src/routes/vmaf.ts](file:///d:/anothervms/apps/api-server/src/routes/vmaf.ts) | `1–40` (`40` lines) | Legacy `GET /api/vmaf/probes` router (`vmafRouter`) — not even called by `VmafTelemetryView.vue` (which calls `/api/stats/vmaf-probes`) | **Delete file** and remove `app.use("/api/vmaf", requireAuth, vmafRouter)` from [apps/api-server/src/app.ts](file:///d:/anothervms/apps/api-server/src/app.ts#L8,L70). |
| [docs/screenshots/vmaf-light.png](file:///d:/anothervms/docs/screenshots/vmaf-light.png) & [docs/screenshots/vmaf-dark.png](file:///d:/anothervms/docs/screenshots/vmaf-dark.png) | Binary PNGs (`208.8 KiB`) | E2E screenshots of `/vmaf` | **Delete both files**. |

#### Category 2: Shared Files Containing `/vmaf`-Exclusive Blocks (Edit Surgically)

| File Path | Exact Lines / Symbols | Exclusive to `/vmaf`? | Required Edit |
|---|---|---|---|
| [apps/web-dashboard/src/router/index.ts](file:///d:/anothervms/apps/web-dashboard/src/router/index.ts#L11,L61-L65) | Line `11`: `const VmafTelemetryView = () => import("../views/vmaf/VmafTelemetryView.vue");`<br>Lines `61-65`: `{ path: "vmaf", name: "vmaf", component: VmafTelemetryView, meta: { titleKey: "nav.vmafTelemetry" } }` | **Yes** | Delete line `11`, and replace lines `61-65` with `{ path: "vmaf", redirect: "/live" }` (matching the legacy redirects on lines `74-77`). |
| [apps/web-dashboard/src/router.test.ts](file:///d:/anothervms/apps/web-dashboard/src/router.test.ts#L10-L43) | Assertions checking `name === "vmaf"` and `nav.vmafTelemetry` | **Yes** | Update route table test to assert `/vmaf` redirects to `/live` and primary routes are `["live", "playback", "monitor", "configuration"]`. |
| [apps/web-dashboard/src/components/AppLayout.vue](file:///d:/anothervms/apps/web-dashboard/src/components/AppLayout.vue#L56-L65) | Lines `56-65`: `<router-link to="/vmaf" ...>{{ t('nav.vmafTelemetry') }}</router-link>` | **Yes** | Remove the 10-line `/vmaf` `<router-link>` block from the navigation bar. |
| [apps/web-dashboard/src/stores/telemetry.ts](file:///d:/anothervms/apps/web-dashboard/src/stores/telemetry.ts#L1-L361) | `VmafProbeStep`, `HistoricalVmafProbe`, `VmafCurvePoint`, `EffectiveVmafThresholds` interfaces (lines `4-40`), state refs `probeSteps`, `historicalProbes`, `curvePoints`, `effectiveThresholds`, `vmafProbesLoading`, `vmafProbesError`, `isTriggeringProbe` (lines `149-156`), and methods `addProbeStep`, `clearProbeSteps`, `fetchVmafProbes`, `triggerManualProbe` (lines `270-361`) | **Yes** (Cross-checked: `HardwareMonitorView.vue` only uses `hwStats`, `queueStatus`, `savingsSummary`, `historyCpu/Gpu/Vram/Net`, and `fetchStats()`) | Remove the VMAF-page-only interfaces, refs, and methods from `telemetry.ts` (and update `apps/web-dashboard/src/stores.test.ts` if needed) while **keeping** `hwStats`, `queueStatus`, `savingsSummary`, `history*`, and `fetchStats()`. |
| [apps/web-dashboard/src/stores/socket.ts](file:///d:/anothervms/apps/web-dashboard/src/stores/socket.ts#L45,L160-L202) | `vmafProgress` ref (line `45`), `socket.on("transcode:probe_step", ...)` (lines `160-177`), `socket.on("vmaf:progress", ...)` (lines `192-202`) | **Yes** (Consumed only by `VmafTelemetryView.vue:281` and `telemetryStore.addProbeStep`) | Remove `vmafProgress` and the two socket listeners from `socket.ts` (or keep backend Redis/Socket emission if contract tests assert them, while removing dead frontend listeners). |
| [apps/web-dashboard/src/locales/en.json](file:///d:/anothervms/apps/web-dashboard/src/locales/en.json#L549,L567-L603,L652-L655) & [apps/web-dashboard/src/locales/id.json](file:///d:/anothervms/apps/web-dashboard/src/locales/id.json#L549,L567-L603,L652-L655) | `nav.vmafTelemetry` (line `549`) + 32 `vmaf.*` keys (lines `567-603`, `652-655`) | **Yes** (Verified 0 references outside `VmafTelemetryView.vue` and `AppLayout.vue`) | Delete `nav.vmafTelemetry` and all 32 `vmaf.*` keys symmetrically from both `en.json` and `id.json`. (**Keep** `timeline.vmafBased`, `timeline.vmafQuality`, `cfg.cameras.vmaf*`, `cfg.compression.*vmaf*`, `cfg.errors.vmafOrder`). |
| [apps/web-dashboard/e2e/vms.spec.ts](file:///d:/anothervms/apps/web-dashboard/e2e/vms.spec.ts#L225-L253,L522-L527,L739,L789) | Route mock `**/api/stats/vmaf-probes**` (lines `225-253`), step 5 `/vmaf` click (lines `522-527`), axe scan `/vmaf` entry (line `739`), screenshot `/vmaf` entry (line `789`) | **Yes** | Remove `/vmaf` navigation step, axe route entry, screenshot entry, and mock from `e2e/vms.spec.ts`. |
| [apps/api-server/src/app.ts](file:///d:/anothervms/apps/api-server/src/app.ts#L8,L70) | Line `8`: `import { vmafRouter } from "./routes/vmaf.js";`<br>Line `70`: `app.use("/api/vmaf", requireAuth, vmafRouter);` | **Yes** | Remove import and route mount. |
| [apps/api-server/src/routes/stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts#L486-L652) & [apps/api-server/src/routes/stats.test.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.test.ts#L1-L135) | `GET /api/stats/vmaf-probes` (lines `486-590`) and `POST /api/stats/trigger-probe` (lines `592-652`) | **Yes** (`GET /api/stats/vmaf-probes` and `POST /api/stats/trigger-probe` are called exclusively by `telemetryStore.fetchVmafProbes` / `triggerManualProbe` for `VmafTelemetryView.vue`. Note: `recordings.test.ts:202,289` also tests `/api/stats/trigger-probe` alongside `/api/recordings/:id/requeue`) | Remove `GET /api/stats/vmaf-probes` (and optionally `POST /api/stats/trigger-probe`, updating `stats.test.ts` and `recordings.test.ts`). |

#### Category 3: Shared Core VMAF Pipeline Components (`D. MUST KEEP` — Do NOT Delete!)

- **`apps/api-server/src/vmaf/runner.ts`, `parser.ts`, `percentile.ts` & `src/cq-search/index.ts`**: Core VMAF scoring and CQ bisection engine used by `vms-transcode-worker`.
- **MySQL `vmaf_probe_logs` table**: Written during transcode `PROBING` ([pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L575,L694,L1133)), queried by crash recovery `recoverVerifyingRecording` ([enqueue.ts](file:///d:/anothervms/apps/api-server/src/transcode/enqueue.ts#L216)) and `GET /api/recordings/:id` ([recordings.ts](file:///d:/anothervms/apps/api-server/src/routes/recordings.ts#L339)), and cleaned up on hourly consolidation ([consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L500)).
- **Redis `transcode:probe_step` & `vmaf:progress` channels**: Published by `pipeline.ts` and validated by cross-service contract tests ([redis-wire-contracts.test.ts](file:///d:/anothervms/apps/api-server/src/contracts/redis-wire-contracts.test.ts#L507-L870) and [docs/contracts/redis-wire-fixtures.json](file:///d:/anothervms/docs/contracts/redis-wire-fixtures.json#L462)). Keep backend Redis publication intact so contract tests pass without breaking wire compatibility.
- **Configuration & Playback UI**: `AiCompressionSection.vue`, `CameraFormModal.vue`, `CamerasOnvifSection.vue`, and `TimelineView.vue` (Mean VMAF badge on recordings).

---

## 12. Security, Reliability & Operational Risks

### 12.1 Security Posture Assessment

1. **Authentication, Cryptography & Transport (`HEALTHY`):**
   - Passwords hashed with Argon2id (`m=65536, t=3, p=1`).
   - Camera RTSP and ONVIF passwords encrypted at rest with AES-256-GCM (`[12B IV][16B AuthTag][Ciphertext]`) under 32-byte `CREDENTIAL_KEY` and masked as `rtsp://***:***@host` in all API responses and logs.
   - Refresh tokens stored in `HttpOnly; SameSite=Strict; Path=/api/auth` cookies with CSRF origin/header verification (`requireSameOriginCsrf`) and atomic Lua rotation.
   - MediaMTX webhook `/internal/mediamtx/auth` protected by `X-MediaMTX-Secret` for internal publishers, bounded Argon2 concurrency semaphore (`max 4`) + 60s Redis positive auth cache, and short-lived HS256 `stream_ticket` tokens.
2. **RBAC & Room Isolation Gap (`SEC-001` — `CONFIRMED`):**
   - `GET /api/cameras/:id` (`cameras.ts:178-192`) and Socket.IO `join:camera` (`gateway.ts:112`) fail to check `archived_at IS NULL` for `viewer` users, and `ai:toggle_class` in `gateway.ts:144-253` bypasses `CameraProvisioningService`.
3. **Database Least-Privilege Verification (`HEALTHY`):**
   - [deploy/mysql-init/00-least-privilege.sh](file:///d:/anothervms/deploy/mysql-init/00-least-privilege.sh) and [apps/api-server/src/db/privileges.ts](file:///d:/anothervms/apps/api-server/src/db/privileges.ts) provision a restricted `vms_ai` MySQL principal for `ai-vision-worker` with zero access to `users`, `system_config`, or `cameras.rtsp_url_enc`.

### 12.2 Operational & Reliability Risks

1. **Host `C:\` Drive at 97% Capacity (`19 GB` free) & `D:\` Drive at 80% Capacity (`96 GB` free):**
   - Even though WSL2 lives on `D:\anothervms\wsl\ext4.vhdx`, Windows temporary files, pagefile, and Docker/WSL host temp operations use `C:\`.
   - Meanwhile on `D:\`, `D:\anothervms\data\raw` (`137.23 GB`) + `D:\anothervms\wsl\ext4.vhdx` (`78.30 GB`) consume **215.53 GB** (nearly half of the entire `477 GB` drive).
   - Because `BACKEND-001` and `BACKEND-002` have stalled transcoding and raw file reclamation (`raw_deleted_at`), `data/raw` is growing by **~194 GB/day** (`17.98 Mbps` across `cam73` + `cam74`) and **will hit the 90% critical disk watermark on `D:\` within ~12 hours of continuous recording** if `BACKEND-001`, `BACKEND-002`, and `WSL-002` are not remediated!
2. **`ai_detection_events` Unbounded Table Growth (`SUSPECTED` / Long-Term Risk):**
   - `ai_detection_events` currently holds `9,340` rows and grows by ~3,000+ rows/day. While `ON DELETE CASCADE` deletes events when a camera is purged, there is no scheduled cleanup for events older than e.g. 90 days when old recordings are deleted.

---

## 13. Best-Practice Target Architecture

```mermaid
flowchart TB
  subgraph Ingestion["1. Resilient Single-Ingest Media Plane"]
    Proxy["vms-rtsp-proxy\n(Dial-time SSRF Guard + Digest Auth + TCP Interleaved RTP)"]
    MTX["vms-mediamtx\n(1 Pull per Root Camera -> WHEP, LL-HLS, Internal RTSP)"]
    Rec["vms-recorder\n(-c copy fMP4 + Monotonic Filename Watermark Poller)"]
    Proxy --> MTX --> Rec
  end

  subgraph Vision["2. Low-Overhead AI Vision Plane"]
    Reader["StreamReader\n(PyAV thread_type=AUTO + Active-Class Gate before BGR24)"]
    YOLO["YOLODetector\n(CUDA FP16 / TensorRT + Per-Slice Y-Band Inference)"]
    Sync["ToggleSynchronizer\n(Fast rev Short-Circuit + Redis Pub/Sub)"]
    Reader --> YOLO
    Sync --> YOLO
  end

  subgraph Transcode["3. High-Throughput VMAF-CUDA Transcode Plane"]
    Sched["15s Scheduler & Watermark Engine\n(Fast ENOENT -> SKIPPED + Raw-First Deferred Cleanup)"]
    Consol["Hourly Consolidator\n(Post-Tx Rename + Rollback Unlink + Batched SQL Rebase + Per-Group Try/Catch)"]
    Pipe["Transcode Pipeline (Shared media-runner.ts)\n(Adaptive 600s Chunks [max 6/hr] + >=2s Tail Absorption +\nImmediate Probe Trial Unlink + 5-Check Verification Gate)"]
    Sched --> Consol --> Pipe
  end

  subgraph Control["4. Cached Control Plane & Lean 4-Route Dashboard"]
    Cfg["SystemConfigStore (15s In-Memory Cache + Redis Invalidation)"]
    DirMgr["StorageDirectoryManager (60s Cached Breakdown + realpath Sandbox)"]
    UI["Vue 3 Dashboard (/login, /live, /playback, /monitor, /configuration)\n(Filtered Split-Sensor Tiles + Shared 1s Clock + /vmaf Redirected to /live)"]
  end
```

Key architectural principles enforced by the target state:
1. **Bounded Work per Recording:** Every 1-hour recording is processed in **at most 6 chunks (`600s` each)** with sub-2-second tails absorbed into the final chunk, reducing FFmpeg process spawns by **20×** (`~1,330` → `~65`) and allowing a single RTX 4060 worker to transcode 1 hour of 1080p/5MP footage in **3–5 minutes**.
2. **Crash-Consistent File Publication:** Both `consolidator.ts` and `pipeline.ts` guarantee that any rollback or error unlinks temporary/merged files on disk, and per-group consolidation failures never block other cameras or scheduler tasks.
3. **Minimal 9P Cross-Filesystem Traffic:** Per-iteration probe trial files (`dist_cq*.mp4`, `vmaf_iter*.json`, `ref_sample.mp4`) are unlinked immediately after each VMAF score, `SystemConfigStore` serves reads from in-memory cache, and recursive `/data` directory walks are cached for 60 seconds with a single-flight lock.
4. **Lean Container Layers:** `ai-vision-worker/Dockerfile` uses `uv sync --no-cache` and pre-created `10001:10001` ownership, eliminating the 6.3 GB duplicate `chown -R` layer and cutting image size by >50%.

---

## 14. Prioritized Implementation Roadmap

### Phase 1 — Immediate P0 Stabilization (Unblock Transcoding, Stop 13.2 GB/hr 9P Writes & Reclaim 60+ GB WSL Disk)

| Step | Finding ID | Action Summary | Dependencies | Effort | Expected Impact |
|---|---|---|---|---|---|
| **1.1** | `BACKEND-001` | Fix `consolidator.ts` rollback unlink of `mergedFilePath`, batch `recording_activity_windows` rebase SQL, isolate per-group errors in `for (const group of groups)`, delete orphan `/data/raw/cam74/20261121_040000_merged.mp4`, and add `--build` to `start-vms.bat`. | None | 1 hr | Stops **13.2 GB/hr** 9P write loop immediately; unblocks hourly consolidation across all cameras. |
| **1.2** | `BACKEND-002` | Update `.env.example` / `.env` (`PROBE_INTERVAL_SEC=600`, `PROBE_SAMPLE_SEC=20`) and add adaptive chunk interval scaling (`effectiveProbeIntervalSec >= Math.ceil(totalDurationSec / 6)` for `>=600s` recordings) in `pipeline.ts`. | Step 1.1 | 1 hr | Cuts chunks per 1-hour recording from **121 to 6** (**20× fewer FFmpeg processes**); unblocks the 97-recording transcode queue. |
| **1.3** | `BACKEND-003` | Absorb trailing remainder chunks `< 2.0s` (`MIN_TAIL_CHUNK_SEC = 2`) into the final chunk in `pipeline.ts`. | Step 1.2 | 30 min | Eliminates `exit code 234` (`av1_nvenc hw_frames_ctx`) crashes on 1-hour recordings. |
| **1.4** | `BACKEND-004` | Fix `worker.ts` deferred raw deletion loop to check `!fs.existsSync(rec.raw_path)` first (resolving `#1261` log spam) and fast-transition `QUEUED` rows with missing `raw_path` (`ENOENT`) to `SKIPPED`. | Step 1.2 | 45 min | Clears 56 dead `QUEUED` rows and 18 dead `COMPLETED` cleanup rows; stops 15s `#1261` warning spam. |
| **1.5** | `WSL-002` | Fix `services/ai-vision-worker/Dockerfile` (`uv sync --no-cache` + pre-created `10001:10001` ownership), rebuild `vms-transcode-worker` & `vms-ai-vision-worker`, prune 45.83 GB BuildKit cache & unused images, and compact `ext4.vhdx`. | Steps 1.1–1.4 | 45 min | Reclaims **~63.8 GB** inside WSL2 (`ext4.vhdx` shrinks from `78.30 GB` to `~14.5 GB`). |

### Phase 2 — High-Impact P1 Reliability, Security & WSL 9P I/O Optimization

| Step | Finding ID | Action Summary | Dependencies | Effort | Expected Impact |
|---|---|---|---|---|---|
| **2.1** | `BACKEND-005` | Replace `MAX_KNOWN_FILES = 512` eviction in `recorder/src/supervisor.ts` with monotonic `latestSeenFilename` tracking + on-disk set sync. | None | 45 min | Prevents catastrophic 513-file/sec `ffprobe` storm when `/data/raw/cam*` exceeds 512 files. |
| **2.2** | `WSL-001` | Unlink `dist_cq*.mp4`, `vmaf_iter*.json`, `ref_sample.mp4`, and `verify_*.mp4` immediately after each iteration/chunk in `pipeline.ts`, and sweep orphaned `/data/tmp/rec_*` folders on worker startup. | Phase 1 | 45 min | Reduces active `/data/tmp` scratch footprint from `1.33+ GB` to `< 50 MB`. |
| **2.3** | `BACKEND-006` | Add 15s in-memory cache to `SystemConfigStore`, single-flight `isCollecting` guard to `stats.ts` 2s collector, and 60s TTL to `StorageDirectoryManager.getStorageBreakdown()`. | None | 1 hr | Reduces background `system_config` SQL queries by **96%** and 9P `fsp.stat` traffic by **83%**. |
| **2.4** | `BACKEND-007` & `BACKEND-009` | Enable `video_stream.thread_type = "AUTO"` and active-class gating in `stream_reader.py`, remove per-query `db.ping(reconnect=True)` in `worker.py`, and short-circuit unchanged `rev` in `toggle_sync.py`. | None | 1.5 hr | Significantly lowers `vms-ai-vision-worker` CPU usage (currently `50.32%`) and MySQL lock contention. |
| **2.5** | `SEC-001` | Enforce `archived_at` admin-only check in `GET /api/cameras/:id`, add `archived_at IS NULL` to `join:camera`, and delegate `ai:toggle_class` in `gateway.ts` to `cameraProvisioningService.updateCameraClasses()`. | None | 45 min | Closes archived-camera viewer RBAC leak (`D-013`) and unifies class toggle state projection. |

### Phase 3 — P2/P3 Codebase Consolidation, Frontend Optimization, `/vmaf` Removal & Safe Cleanup

| Step | Finding ID | Action Summary | Dependencies | Effort | Expected Impact |
|---|---|---|---|---|---|
| **3.1** | `BACKEND-008` | Wire `pipeline.ts` to use shared `runFfmpeg`, `probeMedia`, `resolveEncoderPreset`, and `buildEncoderArgs` from `media-runner.ts` and remove duplicate code. | Phase 1 | 1 hr | Eliminates ~265 lines of duplicated FFmpeg code and ensures `killActiveMediaProcesses()` terminates active pipeline subprocesses on shutdown. |
| **3.2** | `FRONTEND-001` & `FRONTEND-002` | Filter parent root cameras from `LiveMatrixView.vue` when child slices exist, share a single module-level 1s clock + cached `Intl.DateTimeFormat` in `useDateTimeFormat.ts`, and guard `HardwareMonitorView.vue` polling. | None | 1.5 hr | Eliminates duplicate Slice 1 tile and cuts `cam74` browser video decode load by **33%**. |
| **3.3** | `VMAF-001` | Execute the surgical `/vmaf` Telemetry page removal plan (§11): delete `VmafTelemetryView.vue`, `VmafTelemetryView.test.ts`, `routes/vmaf.ts`, `vmaf-*.png`, redirect `/vmaf -> /live`, clean `AppLayout.vue`, `telemetry.ts`, `socket.ts`, `stats.ts`, `en.json`/`id.json`, and `e2e/vms.spec.ts`. | None | 1.5 hr | Cleanly removes `/vmaf` UI and ~800+ LOC of dead telemetry code while keeping core VMAF-CUDA transcoding 100% intact. |
| **3.4** | `CLEANUP-001` | Remove unused dependencies (`pino`, `pino-pretty`, `zod` in recorder, `@fontsource-variable/*`), unreferenced `public/*.png` & `docs/assets/*.png` duplicates, `tests/fixtures/hikvision_vmaf.json`, and empty orphaned `/data` directories (§15). | Step 3.3 | 45 min | Shrinks production frontend bundle (`-389 KiB`), `node_modules`, and repository clutter. |

---

## 15. Safe Cleanup & Deletion Plan

> **IMPORTANT:** Do **NOT** execute any deletion until Phase 1–3 code edits are ready to be applied and a clean backup/checkpoint is confirmed.

### Stage 1: Zero-Risk Runtime & Scratch Cleanup (Orphaned Empty Folders & Abandoned Scratch)

1. **Pre-Check:** Verify `rec_1891` is not an active job (`SELECT status FROM recordings WHERE id = 1891`) and verify the 9 `cam101`..`cam167` folders and `data/testing` contain `0` files.
2. **Commands (PowerShell on Host):**
   ```powershell
   # Remove empty untracked test directory and empty orphaned test camera folders
   Remove-Item -LiteralPath "d:\anothervms\data\testing" -Force
   foreach ($dir in @("cam101","cam106","cam116","cam121","cam139","cam143","cam151","cam159","cam167")) {
     $target = "d:\anothervms\data\raw\$dir"
     if ((Test-Path $target) -and ((Get-ChildItem $target -Force).Count -eq 0)) {
       Remove-Item -LiteralPath $target -Force
     }
   }
   # Remove leftover untracked CLI fixture output
   Remove-Item -LiteralPath "d:\anothervms\tests\fixtures\hikvision_vmaf.json" -Force
   ```
3. **Post-Check:** `pnpm test` passes with 0 regressions.

### Stage 2: Verified Unused Static Assets & Unused npm Dependencies

1. **Pre-Check:** Confirm `node scripts/check-design-tokens.mjs` and `pnpm build` pass.
2. **Commands:**
   ```powershell
   # Remove 4 unreferenced duplicate PNGs from apps/web-dashboard/public/ (keeps quantis-symbol.png and fonts/)
   Remove-Item -LiteralPath `
     "d:\anothervms\apps\web-dashboard\public\favicon.png", `
     "d:\anothervms\apps\web-dashboard\public\quantis-dark.png", `
     "d:\anothervms\apps\web-dashboard\public\quantis-original.png", `
     "d:\anothervms\apps\web-dashboard\public\quantis.png", `
     "d:\anothervms\docs\assets\quantis.png", `
     "d:\anothervms\docs\assets\quantis_symbol.png", `
     "d:\anothervms\docs\screenshots\restructure-live.png" -Force

   # Remove unused npm dependencies across workspaces
   pnpm --filter @vms/api-server remove pino pino-pretty
   pnpm --filter @vms/recorder remove pino pino-pretty zod
   pnpm --filter @vms/web-dashboard remove @fontsource-variable/urbanist @fontsource-variable/geist-mono
   ```
3. **Post-Check:** Run `pnpm typecheck && pnpm lint && pnpm build && pnpm test`.

### Stage 3: `/vmaf` Feature Removal (`VMAF-001`)

1. **Pre-Check:** Complete the code edits in `router/index.ts`, `router.test.ts`, `AppLayout.vue`, `stores/telemetry.ts`, `stores/socket.ts`, `locales/en.json`, `locales/id.json`, `e2e/vms.spec.ts`, `apps/api-server/src/app.ts`, and `apps/api-server/src/routes/stats.ts` per §11.2.
2. **Files to Delete:**
   ```powershell
   Remove-Item -LiteralPath `
     "d:\anothervms\apps\web-dashboard\src\views\vmaf\VmafTelemetryView.vue", `
     "d:\anothervms\apps\web-dashboard\src\views\vmaf\VmafTelemetryView.test.ts", `
     "d:\anothervms\apps\api-server\src\routes\vmaf.ts", `
     "d:\anothervms\docs\screenshots\vmaf-light.png", `
     "d:\anothervms\docs\screenshots\vmaf-dark.png" -Force
   Remove-Item -LiteralPath "d:\anothervms\apps\web-dashboard\src\views\vmaf" -Force
   ```
3. **Post-Check:** Run `node scripts/check-i18n.mjs && node scripts/check-design-tokens.mjs && pnpm typecheck && pnpm lint && pnpm test`.

### Stage 4: WSL2 Docker Cache, Exited Test Containers & Virtual Disk Compaction (`WSL-002`)

1. **Pre-Check:** Ensure all needed base images (`vms-ffmpeg-cuda:8.1`) are tagged and active containers are running.
2. **Commands (Inside WSL2 `Ubuntu-24.04`):**
   ```bash
   # 1. Remove exited test containers and their anonymous volumes (reclaims 427 MB)
   docker rm -v quantis-test-mysql quantis-test-redis

   # 2. Prune 45.83 GB of Docker BuildKit build cache
   docker builder prune -af

   # 3. Remove unused superseded images (smart-vms-transcode-worker:latest, nvidia/cuda:12.4.1-runtime-ubuntu22.04, python:3.12-slim)
   docker image rm smart-vms-transcode-worker:latest nvidia/cuda:12.4.1-runtime-ubuntu22.04 python:3.12-slim

   # 4. Trim free ext4 blocks inside WSL2 before compacting VHDX
   sudo fstrim -av
   ```
3. **Host VHDX Compaction:** When maintenance downtime permits, run `compact-wsl.bat` as Administrator to shrink `D:\anothervms\wsl\ext4.vhdx` from `78.30 GB` down to `~14.5 GB`.

---

## 16. Verification, Benchmarking & Regression Test Plan

Every phase of implementation must be verified with the following non-bypassable command suite:

### 16.1 Static, Type, Lint & Security Gates

```powershell
# 1. Secret hygiene scan (0 cleartext secrets or denylisted SHA-256 digests)
node scripts/scan-secrets.mjs

# 2. i18n key parity, placeholder parity & zero hardcoded template/toast strings
node scripts/check-i18n.mjs

# 3. Design token & CSS layer integrity scan
node scripts/check-design-tokens.mjs

# 4. Workspace TypeScript & Vue SFC typechecking (api-server, recorder, web-dashboard)
pnpm typecheck

# 5. Workspace ESLint & Python Ruff static analysis
pnpm lint
uv run --python 3.12 --directory services/ai-vision-worker ruff check .
uv run --python 3.12 --with ruff ruff check services/media-engine/rtsp-proxy
```

### 16.2 Automated Unit, Contract & Integration Test Suites

```powershell
# 1. Node/Vue unit & integration suites (api-server, web-dashboard, recorder)
pnpm test

# 2. Python 3.12 unit & wire-contract suites (ai-vision-worker & rtsp-proxy)
uv run --python 3.12 --directory services/ai-vision-worker pytest -q
uv run --python 3.12 --with pytest,cryptography,redis pytest services/media-engine/rtsp-proxy -q

# 3. Playwright E2E + axe-core WCAG 2.1 AA accessibility & color-contrast audit (Desktop + 360px Mobile)
pnpm --filter @vms/web-dashboard exec playwright test
```

### 16.3 Live Runtime & Performance Benchmark Assertions (Post-Fix)

1. **Consolidation Loop Resolution (`BACKEND-001`):**
   - Inspect `docker logs --tail 50 vms-transcode-worker` over 3 consecutive 15s ticks: confirm `0` `Duplicate entry '2027-0'` errors and confirm `/data/raw/cam74/20261121_040000_merged.mp4` is tracked in `recordings` with rebased `recording_activity_windows`.
2. **Transcode Chunk & Throughput Benchmark (`BACKEND-002`, `BACKEND-003`, `WSL-001`):**
   - Query `SELECT recording_id, COUNT(*) FROM recording_chunks GROUP BY recording_id ORDER BY recording_id DESC LIMIT 5`: confirm new 1-hour (`3600s`) recordings generate **at most 6 chunks** (`600s` each) with zero `< 2s` tail chunks and complete end-to-end (`PROBING -> ENCODING -> VERIFYING -> COMPLETED`) in **< 6 minutes** on RTX 4060 with `0` exit-code-234 failures.
3. **WSL2 Disk Footprint Benchmark (`WSL-002`):**
   - Confirm `docker system df` reports `< 1 GB` BuildKit cache, `smart-vms-ai-vision-worker:latest` image size `<= 10.5 GB` (down from `20.2 GB`), and `D:\anothervms\wsl\ext4.vhdx` shrinks by **> 50 GB** after `compact-wsl.bat`.

---

## 17. Risk Matrix & Rollback Strategy

| Risk Scenario | Likelihood | Impact | Preventive Mitigation | Exact Rollback Command |
|---|---|---|---|---|
| **Consolidator transaction change leaves partial rows if interrupted mid-rebase** | Low | High | All `DELETE`/`UPDATE`/`INSERT` queries in `consolidateHourlyRecordings` run inside a single `conn.beginTransaction()` with `FOR UPDATE` locks; file rename occurs only on commit (or is unlinked in `catch (txErr)`). | `git checkout -- apps/api-server/src/transcode/consolidator.ts && docker compose up -d --build transcode-worker` |
| **Scaling `probeIntervalSec` to 600s affects unit tests expecting 30s default** | Medium | Low | Only apply adaptive `Math.ceil(totalDurationSec / 6)` scaling when `options?.probeIntervalSec` is not explicitly passed AND `totalDurationSec >= 600`. All 20s/60s test fixtures continue using their exact interval. | `git checkout -- apps/api-server/src/transcode/pipeline.ts` |
| **Removing `/vmaf` breaks an i18n check or a shared `telemetryStore` caller** | Low | Medium | Keep `hwStats`, `queueStatus`, `savingsSummary`, `history*`, and `fetchStats()` in `telemetryStore` (used by `HardwareMonitorView.vue`), and run `node scripts/check-i18n.mjs && pnpm typecheck && pnpm test` immediately after edit. | `git checkout -- apps/web-dashboard apps/api-server` |
| **In-memory `SystemConfigStore` cache serves stale config after `PUT /api/config`** | Low | Medium | Invalidate `this.cachedConfig = null` synchronously inside `updateSections()`, `resetToFactory()`, and the Redis `system:config_changed` subscriber across both `api-server` and `transcode-worker`. | `git checkout -- apps/api-server/src/config/store.ts` |
| **Filtering parent split-sensor camera in `LiveMatrixView.vue` hides a camera whose child slices haven't loaded** | Low | Medium | Only filter out a parent camera (`!c.parent_camera_id && c.split_count > 1`) when `camerasStore.cameras.some(child => child.parent_camera_id === c.id)` is `true`. | `git checkout -- apps/web-dashboard/src/views/LiveMatrixView.vue` |

---

## 18. Appendix: Evidence Log, Commands Executed & File Inventory

### 18.1 Read-Only Diagnostic Commands Executed & Verified Outputs

1. **Git Status & Branch Check:**
   - Command: `git status -s ; git branch -a ; git log -n 5 --oneline`
   - Output: Branch `main` at `8498c14 fix: harden phases 2-5 after adversarial review and update docs`. Pre-existing modified (`M`) and untracked (`??`) files in working tree left 100% untouched.
2. **Windows Host & GPU Inspection:**
   - Command: `Get-CimInstance Win32_OperatingSystem`, `Get-CimInstance Win32_Processor`, `Get-Content C:\Users\ZroiK\.wslconfig`, `nvidia-smi`
   - Output: Windows 11 Pro Build `26100`; AMD Ryzen 7 7745HX (8C/16T); `31.29 GiB` RAM (`3.62 GiB` free); RTX 4060 Laptop GPU (`8188 MiB` VRAM, `3681 MiB` used, `43%` GPU util, `62°C`).
3. **WSL2 Guest, Mounts & Virtual Disk Inspection:**
   - Command: `wsl -l -v`, `uname -a`, `free -m`, `df -h`, `findmnt`, `Get-Item D:\anothervms\wsl\ext4.vhdx`
   - Output: `Ubuntu-24.04` (WSL2), kernel `6.18.54.1-microsoft-standard-WSL2`; `11,963 MiB` RAM (`3,333 MiB` used, `0` swap); `C:\` 97% full (`19G` free), `D:\` 80% full (`96G` free); `ext4.vhdx` = `78,296,121,344` bytes (`78.30 GB`); `/mnt/d` mounted via `9p` (`drvfs`, `msize=65536`).
4. **Docker Runtime, Image Layers & Logs Inspection:**
   - Command: `docker ps -a`, `docker stats --no-stream`, `docker system df -v`, `docker history smart-vms-ai-vision-worker:latest`, `docker logs --tail 60 vms-transcode-worker`
   - Output: 9 active healthy containers + 2 exited test containers (`quantis-test-mysql`, `quantis-test-redis`); `45.83 GB` BuildKit cache; `20.2 GB` `smart-vms-ai-vision-worker` image (`6.31 GB` `uv sync` + `6.30 GB` `chown -R` duplicate layer); `vms-transcode-worker` at `277.11%` CPU running stale image `ebdfc1155018` failing every 15s on `Duplicate entry '2027-0' for key 'recording_activity_windows.uq_window_recording_index'` and logging `Keeping raw for #1261: compressed artifact is missing`.
5. **Live MySQL 8.4 & Filesystem Cross-Reference:**
   - Command: Read-only SQL queries via `docker exec vms-mysql mysql ...` + WSL `/mnt/d/anothervms/data` file existence checks.
   - Output: `554` total recordings (`348 RAW`, `97 QUEUED`, `59 COMPLETED`, `30 FAILED`, `16 SKIPPED`, `2 PROBING`, `2 RECORDING`); `56` `QUEUED` rows missing `raw_path` on disk; `22` `COMPLETED` rows missing `compressed_path` on disk (`#1261` missing both); `4` `FAILED` rows with `exit code 234` (`av1_nvenc hw_frames_ctx`) on `chunk_120`; `120–121` chunks per 1-hour recording in `recording_chunks`.
6. **Static Verification Gates Executed:**
   - `node scripts/scan-secrets.mjs` → `Secret scan PASSED: zero cleartext secrets or high-risk credential patterns found.`
   - `node scripts/check-i18n.mjs` → `[PASS] check-i18n verified 671 symmetric keys + placeholders across 29 Vue components (0 violations).`
   - `node scripts/check-design-tokens.mjs` → `[PASS] check-design-tokens scanned 30 frontend files (0 violations).`
   - `pnpm typecheck` → `apps/api-server Done`, `services/media-engine/recorder Done`, `apps/web-dashboard Done` (Exit `0`).
   - `pnpm lint` → `ESLint: No issues found` (Exit `0`).

### 18.2 Complete Audited Source File Inventory

- **Root & Deployment (`18` files):** `package.json`, `pnpm-workspace.yaml`, `tsconfig.json`, `eslint.config.mjs`, `docker-compose.yml`, `docker-compose.dev.yml`, `.env.example`, `.gitignore`, `.dockerignore`, `.gitattributes`, `Makefile`, `start-vms.bat`, `stop-vms.bat`, `compact-wsl.bat`, `README.md`, `.github/workflows/ci.yml`, `.githooks/pre-commit`, `deploy/mysql-init/00-least-privilege.sh`.
- **Backend (`apps/api-server`, `56` files):** `Dockerfile`, `Dockerfile.worker`, `package.json`, `src/index.ts`, `src/app.ts`, `src/worker.ts`, `src/healthcheck.ts`, `src/db/{connection,migrator,privileges,camera-family,transitions}.ts`, `src/db/migrations/001..008.{up,down}.sql`, `src/redis/client.ts`, `src/auth/{media-ticket,middleware,routes,semaphore,service}.ts`, `src/cameras/provisioning.service.ts`, `src/config/{ntp-probe,schemas,storage-dirs,store,validate}.ts`, `src/crypto/credentials.ts`, `src/cq-search/index.ts`, `src/mediamtx/client.ts`, `src/onvif/{client,discovery}.ts`, `src/security/outbound-guard.ts`, `src/sockets/gateway.ts`, `src/transcode/{consolidator,enqueue,media-runner,pipeline,priority,queue-singleton,watermark,window-selection,worker}.ts`, `src/vmaf/{parser,percentile,runner}.ts`, `src/yolo/classes.ts`, `src/routes/{cameras,config,events,internal,onvif,recordings,stats,vmaf,yolo}.ts`.
- **Media Engine (`services/media-engine`, `15` files):** `Dockerfile.ffmpeg`, `mediamtx.yml`, `mediamtx.dev.yml`, `rtsp-proxy/{Dockerfile,requirements.txt,proxy.py}`, `recorder/{Dockerfile,package.json}`, `recorder/src/{main,index,recorder,supervisor,reconciler,probe,healthcheck}.ts`.
- **AI Vision Worker (`services/ai-vision-worker`, `13` files):** `Dockerfile`, `pyproject.toml`, `src/{main,worker,stream_reader,detector,activity_indexer,event_dedup,toggle_sync,gpu_stats,classes,benchmark,healthcheck}.py`.
- **Frontend Dashboard (`apps/web-dashboard`, `48` files):** `Dockerfile`, `nginx.conf`, `package.json`, `vite.config.ts`, `playwright.config.ts`, `index.html`, `src/{main.ts,App.vue,style.css}`, `src/router/index.ts`, `src/i18n/index.ts`, `src/locales/{en,id}.json`, `src/data/cocoClasses.ts`, `src/services/{apiClient,playback}.ts`, `src/stores/{auth,cameras,config,socket,telemetry,theme}.ts`, `src/modules/config/{encoderPresets,useSystemConfig}.ts`, `src/modules/datetime/useDateTimeFormat.ts`, `src/modules/media/useMediaTicket.ts`, `src/components/{AppLayout,VideoPlayer,BboxOverlay,CameraControlPanel,ClassTogglePanel}.vue`, `src/components/ui/{Badge,Button,ConfirmDialog,Input,ModalDialog,Skeleton,Slider,Switch}.vue`, `src/views/{LoginView,LiveMatrixView,TimelineView,HardwareMonitorView}.vue`, `src/views/vmaf/{VmafTelemetryView.vue,VmafTelemetryView.test.ts}`, `src/views/configuration/ConfigurationShell.vue`, `src/views/configuration/modals/{CameraFormModal,OnvifDiscoveryModal,StorageFolderPickerModal}.vue`, `src/views/configuration/sections/{AiCompressionSection,CamerasOnvifSection,GeneralTimeSection,RecordingStreamSection,SecurityAuditSection,StorageWatermarksSection}.vue`, `e2e/vms.spec.ts`.
- **Scripts & Documentation (`27` files):** `scripts/{check-design-tokens.mjs,check-ffmpeg.ps1,check-ffmpeg.sh,check-i18n.mjs,clean-clone-test.sh,e2e-verifier.mjs,fetch-yolo-model.mjs,gen-env.mjs,host-ram-publisher.mjs,scan-secrets.mjs,security-audit.mjs,soak-test.mjs,verify.ps1}`, `docs/{ARCHITECTURE,BENCHMARKS,CLEAN_RESTRUCTURE_VERIFICATION_REPORT,DECISIONS,GITHUB_PUBLISHING_GUIDE,MODERN_WEB_FIXING_PLAN,ONVIF_DEVICE_MANAGER_ANALYSIS,PROGRESS,RUNBOOK,VERSIONS,VMS_BUILD_SPEC,WSL_OPTIMIZATION_AUDIT}.md`, `docs/contracts/redis-wire-fixtures.json`.

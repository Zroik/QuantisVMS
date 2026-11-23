# Quantis system analysis

**Audit date** 22 November 2026, Asia/Jakarta  
**Baseline** Working tree at commit 8498c1458573a4fb03537a4a802b41b48e1d6986, including existing local edits and untracked project files.  
**Evidence** Working-tree source, read-only deployment observations and disposable image tests on the deployment GPU. The original architecture inventory dates to 20 November. Sections 02, 07, 13, 18 and 22 identify the evidence for this revision.

## Contents

1. [Executive summary](#01-executive-summary)
2. [Technology stack](#02-technology-stack)
3. [Repository and directory structure](#03-repository-and-directory-structure)
4. [System architecture](#04-system-architecture)
5. [Application lifecycle](#05-application-lifecycle)
6. [Feature implementation analysis](#06-feature-implementation-analysis)
7. [Video streaming and processing pipeline](#07-video-streaming-and-processing-pipeline)
8. [Frontend architecture](#08-frontend-architecture)
9. [Backend architecture](#09-backend-architecture)
10. [API and communication architecture](#10-api-and-communication-architecture)
11. [Database and data architecture](#11-database-and-data-architecture)
12. [End-to-end execution flows](#12-end-to-end-execution-flows)
13. [AI and video analytics pipeline](#13-ai-and-video-analytics-pipeline)
14. [Security architecture](#14-security-architecture)
15. [Performance and scalability](#15-performance-and-scalability)
16. [Infrastructure and deployment](#16-infrastructure-and-deployment)
17. [Testing and quality assurance](#17-testing-and-quality-assurance)
18. [Technical debt and risk assessment](#18-technical-debt-and-risk-assessment)
19. [Feature completeness matrix](#19-feature-completeness-matrix)
20. [Recommendations and future roadmap](#20-recommendations-and-future-roadmap)
21. [System mental model](#21-system-mental-model)
22. [Investigation coverage and limitations](#22-investigation-coverage-and-limitations)

## 01 Executive summary

Quantis is a self-hosted video management system for live monitoring of IP cameras, review of recorded footage, and local object detection. It records source video using stream copy and separately tries to reduce storage consumption through sampled Video Multi-Method Assessment Fusion (VMAF) quality checks and media integrity validation. A Compose deployment links the SPA, control API, media relay, recorder, vision worker, transcode worker, and shared storage. [Deployment](docker-compose.yml) · [Capture arguments](services/media-engine/recorder/src/supervisor.ts) · [Compression](apps/api-server/src/transcode/pipeline.ts)

The working tree implements camera provisioning and archival, ONVIF discovery and device controls, WebRTC/HLS live viewing, continuous recording, playback, detection overlays, configuration and operator telemetry. User administration beyond the initial account and password rotation, motion-triggered recording, and external alert delivery have no reachable implementation in the inspected application. Section 07 reports the codecs and GPU paths exercised. Camera firmware and browser compatibility remain deployment-specific.

The installation has two enabled root cameras and one configured transcode worker slot. AV1 and HEVC NVENC both encoded on the RTX 4060 Laptop GPU. The current worker image attempted CUDA quality scoring, failed to load a libvmaf GPU kernel and completed the measurements on CPU. Historical SQL rows record successful CUDA scoring on an earlier run. Live vision loaded YOLOv8n on CUDA. A disposable copy of the vision image also ran YOLO26n with the same detector code. The first changes to prioritize are final-artifact integrity on retries and restoration of CUDA scoring. [Bench results](#gpu-scoring-and-transcode-cost) · [Improvement and migration plan](QUANTIS_SYSTEM_IMPROVEMENT_PLAN.md)

## 02 Technology stack

| Layer | Declared technology | Role in Quantis |
|---|---|---|
| Dashboard | Vue 3, Vue Router, Pinia, TypeScript, Vite, Tailwind, Reka UI, Lucide, local Urbanist and Geist Mono | SPA, shared state, controls and rendering |
| Browser media | WebRTC WHEP, hls.js/native HLS, HTML video and Canvas | Live playback, MP4 playback, detection overlays and still export |
| Control plane | Node 22 images, Express 5, Zod, Helmet, CORS, dotenv, fast-xml-parser | HTTP requests, validation, ONVIF SOAP, media authorization |
| Durable metadata | MySQL 8.4, mysql2, PyMySQL, versioned SQL | Users, cameras, recordings, analytics, probe data and audit |
| Coordination | Redis 7.4, ioredis and redis-py, BullMQ, Socket.IO | State projection, sessions, rate limits, queues, pub/sub and browser rooms |
| Camera and relay | Python RTSP/RTSPS proxy, MediaMTX image tag 1.21.3, RTP, WS-Discovery and SOAP | Stream routing, device discovery and control |
| Media processing | FFmpeg/ffprobe, fMP4, NVENC HEVC/AV1, x265/SVT-AV1, libvmaf and libvmaf_cuda | Capture, remux, encode, quality assessment |
| Analytics | Python 3.12 image, PyAV, NumPy, Ultralytics YOLOv8n default, PyTorch, CUDA/FP16, optional TensorRT, NVML | Decode, sampling, inference and GPU metrics |
| Identity | Argon2, HS256 JWT, HttpOnly refresh cookie, Redis session state, AES-256-GCM | Password protection, sessions, media access and camera secret encryption |
| Delivery and QA | Docker Compose, Nginx, pnpm, uv, ESLint, Ruff, Vitest, pytest, Playwright and GitHub Actions | Builds, local deployment, static checks and tests |
| Network integrations | Cameras, configured STUN, NTP diagnostic, optional host RAM publisher | ICE discovery, time diagnostics and host metrics |

The stack table summarizes repository declarations. [API manifest](apps/api-server/package.json) · [Dashboard manifest](apps/web-dashboard/package.json) · [Recorder manifest](services/media-engine/recorder/package.json) · [Vision manifest](services/ai-vision-worker/pyproject.toml) · [Version notes](docs/VERSIONS.md)

### Installed media and inference software

| Consumer | Version evidence on 22 November | Consequence |
|---|---|---|
| Running transcode worker, image `ad2b452b109c` | FFmpeg and ffprobe **n8.1.1**. Worker builds FFmpeg tag `n8.1.1`, Netflix libvmaf `v3.0.0` with CUDA enabled, nv-codec-headers `n12.2.72.0`, CUDA devel/runtime **12.6.3** on Ubuntu 24.04. The installed library includes `libvmaf.so.3.0.0`. | Owns CQ probes, final AV1/HEVC encode, CPU/CUDA scoring and integrity checks. Both filters were listed. Execution results appear in section 07. [Worker image](apps/api-server/Dockerfile.worker) |
| Running recorder, image `638411b1d132` | Debian FFmpeg/ffprobe **5.1.9-0+deb12u1**. Its Bookworm Dockerfile installs the distribution package without pinning its revision. | Used for stream copy and segment inspection. Rebuilding at a different date can pick a different package revision. [Recorder image](services/media-engine/recorder/Dockerfile) |
| Optional build and simulator | Standalone `vms-ffmpeg-cuda:8.1` recipe also selects FFmpeg `n8.1.1` and libvmaf 3.0.0, with CUDA **12.4.1** on Ubuntu 22.04. Dev simulator image tag is **6.1-alpine**. Windows host binary reports **8.1.1-full_build-www.gyan.dev**. | These are distinct execution environments. The worker uses the binaries copied by its own Dockerfile. [Standalone recipe](services/media-engine/Dockerfile.ffmpeg) · [Simulator](docker-compose.dev.yml) |
| Vision image `c1ec16c1ef48` | Python 3.12 image, Ultralytics **8.4.191**, torch **2.6.0+cu124**, torchvision **0.21.0+cu124**, PyAV **19.0.2** with linked libavcodec **63.1.102**. CUDA available to torch, TensorRT Python package absent. | PyAV decodes using its linked libraries. PyTorch uses its CUDA 12.4 build. TensorRT export requires a compatible installation and separate validation. [Vision lock](services/ai-vision-worker/uv.lock) · [Image](services/ai-vision-worker/Dockerfile) |

The host reported **NVIDIA GeForce RTX 4060 Laptop GPU**, driver **617.14**, **8,188 MiB** VRAM. Capture, VMAF, NVENC and inference run in different processes. An image tag, the CUDA version shown by a host utility and a successful NVENC encode each answer a different version or capability question.

## 03 Repository and directory structure

~~~text
.
├── apps/
│   ├── api-server/
│   │   ├── src/index.ts, app.ts             HTTP boot and Express factory
│   │   ├── src/worker.ts                    Independent transcode worker/scheduler
│   │   ├── src/auth/, crypto/, security/    Tokens, credentials and outbound guards
│   │   ├── src/cameras/, onvif/, mediamtx/  Camera lifecycle, SOAP and relay control
│   │   ├── src/routes/, sockets/, redis/   REST and realtime coordination
│   │   ├── src/config/, db/                Settings, storage, migrations and grants
│   │   └── src/transcode/, cq-search/, vmaf/, yolo/
│   │                                        Scheduling, encoding, scoring and class metadata
│   └── web-dashboard/
│       ├── index.html, src/main.ts          Browser entry and plugin setup
│       ├── src/router/, stores/, services/ Navigation, shared state, HTTP and playback
│       ├── src/views/, components/         Operator screens, player and UI primitives
│       ├── src/modules/, i18n/, locales/   Config editing, media tickets, dates and language
│       └── nginx.conf, vite.config.ts      Production gateway and dev tooling
├── services/
│   ├── media-engine/
│   │   ├── mediamtx*.yml                   Base and simulator relay configs
│   │   ├── rtsp-proxy/proxy.py              Python relay and RTSP framing
│   │   ├── recorder/src/main.ts             Capture entry and FFmpeg supervision
│   │   └── Dockerfile.ffmpeg, scripts/     Standalone CUDA FFmpeg build and checks
│   └── ai-vision-worker/
│       ├── src/main.py                     Vision entry, health and Redis consumers
│       ├── src/{worker,stream_reader,detector}.py
│       │                                    Camera pipelines, decode and inference
│       ├── src/{classes,toggle_sync,event_dedup,activity_indexer,gpu_stats}.py
│       │                                    Analytics policy, indexing and metrics
│       └── tests/, src/benchmark.py        Python verification and benchmarks
├── deploy/mysql-init/                     Database principal and initial grant setup
├── scripts/                               Setup, QA, diagnostics and runtime verification
├── data/{raw,compressed,tmp,snapshots,models}/
│                                           Placeholders for separately stored runtime assets
├── docs/                                  Spec, ADRs, runbook, historical reports and images
├── .github/workflows/, .githooks/          CI and local pre-commit entry
└── docker-compose*.yml, .env.example, Makefile, *.bat
                                            Runtime topology and operational entry points
~~~

The API and transcode worker share a package and DB helpers while running independently. Recorder and vision share SQL, Redis and filesystem contracts across independently built packages. The standalone FFmpeg image and the worker’s own FFmpeg build stage coexist. The recorder package barrel, API health helpers, historical screenshots, simulator overlay and benchmarks have different roles from deployed process entry points. Router legacy redirects are referenced by the active router and support existing bookmarks. [Workspace](pnpm-workspace.yaml) · [Worker image](apps/api-server/Dockerfile.worker) · [Recorder entry](services/media-engine/recorder/Dockerfile) · [Router](apps/web-dashboard/src/router/index.ts)

## 04 System architecture

~~~mermaid
flowchart LR
  Camera["IP cameras"] -->|RTSP or RTSPS| Proxy["Python RTSP proxy"]
  Proxy -->|RTSP relay| MTX["MediaMTX"]
  Browser["Vue dashboard"] -->|REST and Socket.IO| Nginx["Nginx"]
  Browser <-->|WebRTC media via ICE| MTX
  Nginx -->|WHEP SDP and HLS HTTP| MTX
  Nginx --> API["Express and socket gateway"]
  API -->|ONVIF SOAP and discovery| Camera
  API -->|Control API| MTX
  MTX -->|Auth webhook| API
  MTX -->|RTSP| Rec["Recorder and FFmpeg"]
  MTX -->|RTSP| AI["Vision worker and PyAV"]
  API <--> SQL[("MySQL")]
  Rec --> SQL
  AI <--> SQL
  API <--> Redis[("Redis and BullMQ")]
  Proxy <--> Redis
  Rec <--> Redis
  AI <--> Redis
  Redis <--> Worker["Transcode worker"]
  Worker <--> SQL
  Rec --> Media[("Shared media files")]
  Worker <--> Media
  Media -->|MP4 bytes| API
~~~

MySQL is authoritative for persistent camera and recording metadata. Redis carries projected camera connection/class state, sessions, jobs and asynchronous notifications. Video bytes live on the shared filesystem or travel through the media relay. MediaMTX fans out one root ingest to recorder, vision and viewers. HTTP control requests synchronously await their handlers and applicable service calls. Capture, vision, queue processing and telemetry run independently. Camera state projection is a distributed operation with no shared atomic commit. The ADRs document local processing, storage containment and soft archive for forensic retention. [ADRs](docs/DECISIONS.md) · [Provisioning](apps/api-server/src/cameras/provisioning.service.ts) · [Gateway locations](apps/web-dashboard/nginx.conf)

## 05 Application lifecycle

| Stage | Actual sequence and error behavior |
|---|---|
| Infrastructure | Compose starts SQL and Redis with health checks and private service networking. MySQL init provisions principals on a fresh volume. Proxy and relay have separate health checks. Dependent containers follow their declared Compose checks. |
| API | index.ts loads dotenv from working directory and two parents, validates secrets, and retries MySQL up to 15 times. It runs migrations, attempts service grants, reads runtime settings, seeds an admin if the user table is empty and projects active root cameras into Redis and the relay. The camera sync path can warn and continue. Production exits on explicitly handled DB connection/migration/seed failure. |
| HTTP and sockets | createApp is wrapped in an HTTP server. setupSocketGateway attaches Redis subscription and socket handlers before listen. Hardware telemetry starts on a two-second cadence. Liveness is shallow by default. Readiness checks MySQL, Redis and bounded MediaMTX API access. |
| Recorder | startRecorder validates secrets, connects to SQL/Redis, resolves contained raw storage, reconciles orphan records, and registers enabled roots. Pub/sub controls per-root capture and updates applicable stream and recording settings. |
| Vision | main.py resolves the model/device, backing services, settings, active roots and slices. It starts per-camera pipelines, toggle and camera listeners, heartbeat and supervision. |
| Transcode | startWorker loads scheduler interval and concurrency from env and persisted settings, creates queue and worker, sweeps stale consolidation artifacts, then runs a tick before scheduling subsequent work. The config listener can adjust cadence and concurrency. |
| Browser | The router refreshes an empty in-memory session, fetches the user and applies the role guard. A valid refresh response restores the token. Logout or a newer auth epoch invalidates stale responses. |
| Shutdown | API stops telemetry, socket and HTTP, then queue, Redis and SQL. A timer bounds HTTP shutdown. Recorder stops watchers and child processes and attempts segment finalization before closing clients. Transcode clears scheduling and signals active media subprocesses before closing worker, queue and backing clients. Vision uses signal-driven stop events and thread joins. A forced kill bypasses these paths. |

[API boot](apps/api-server/src/index.ts) · [Recorder boot](services/media-engine/recorder/src/main.ts) · [Capture stop](services/media-engine/recorder/src/supervisor.ts) · [Vision boot](services/ai-vision-worker/src/main.py) · [Worker boot](apps/api-server/src/worker.ts) · [Dashboard boot](apps/web-dashboard/src/main.ts)

## 06 Feature implementation analysis

| Capability | Entry, behavior and limits |
|---|---|
| Manual provisioning | The form or ONVIF bulk route provisions SQL camera identities and encrypted credentials. Redis/relay projection follows commit. Failures can produce warnings. Pending IDs and a periodic SQL-driven reconciler support recovery. |
| Camera lifecycle | Updates handle name, source, enablement and overrides. Split creates up to four logical sections of a root view. Archive disables the family and tears down routing while retaining history. Restore projects root state. Purge cascades SQL data and attempts contained file cleanup. |
| Discovery | OnvifDiscoveryModal uses discovery, verify and bulk-add endpoints. Discovery combines multicast WS-Discovery and LAN probing. Verify exposes capabilities/profiles and a masked primary URI. Bulk operation reports per-device failures. |
| Device controls | CameraControlPanel reads capabilities and calls admin ONVIF SOAP operations for continuous move/stop, imaging and reboot. Unsupported, unavailable and upstream failure paths are handled in the route/client. Physical behavior depends on device firmware. |
| Live matrix | LiveMatrixView selects grid density and an active camera, mounts per-tile players and subscribes to camera rooms. Shared root paths serve split views, with browser crops and slice-aware detections. |
| Recording | RecorderService owns one FFmpegSupervisor per enabled root. While the global recording switch is enabled, capture is continuous and video-only, with keyframe-bound cut points and optional clock alignment. FFprobe enriches finalized metadata. |
| Playback | Timeline pages through camera-family recordings, obtains scoped playback/download tickets and loads additional pages of events for the selected recording. Playback includes raw/compressed preference and client-side snapshots. |
| Quality telemetry | Recording detail returns chunk and probe rows. Compression settings select the metric backend. The dashboard has playback quality badges. The former dedicated VMAF screen and its probe-trigger endpoints have been removed. |
| Analytics | Vision applies configurable class selection and confidence, emits overlay boxes, persists deduplicated events and indexes activity. No persistent object identities or physical motion-to-recording workflow was found. |
| Alerts | System, recorder and compression warnings reach connected clients via socket telemetry. Events are queryable. No email/SMS/webhook delivery or durable acknowledgement queue was found. |
| Identity | Login, refresh, logout, current user and own admin password rotation are implemented. Admin and viewer roles restrict operations. No user CRUD or per-camera ACL is exposed. |
| Settings | Admin pages cover cameras, general/time, recording/streaming, AI/compression, storage and audit. Some settings drive runtime consumers and some express deployment intent. |
| Storage and health | Storage APIs browse/validate directories and report usage. Scheduler manages consolidation, watermarks and optional verified-raw retirement. Hardware monitor, application checks and worker heartbeat keys expose workload and service signals. No general age-based expiry policy or automatic backup job was found. |

[Camera routes](apps/api-server/src/routes/cameras.ts) · [ONVIF](apps/api-server/src/routes/onvif.ts) · [Matrix](apps/web-dashboard/src/views/LiveMatrixView.vue) · [Timeline](apps/web-dashboard/src/views/TimelineView.vue) · [Configuration](apps/web-dashboard/src/views/configuration/ConfigurationShell.vue) · [Stats](apps/api-server/src/routes/stats.ts)

## 07 Video streaming and processing pipeline

~~~mermaid
flowchart TD
  Source["Camera encoded video"] --> Proxy["Resolve encrypted source and relay RTSP"]
  Proxy --> MTX["MediaMTX root camN"]
  MTX --> Live["WHEP WebRTC or low-latency HLS"]
  MTX --> Capture["FFmpeg stream-copy fMP4"]
  MTX --> Decode["PyAV decode and sampled YOLO frames"]
  Capture --> Raw["Raw media and metadata"]
  Decode --> Score["Activity windows and detection events"]
  Decode --> Overlay["Redis and Socket.IO overlay"]
  Raw --> Scheduler["Delay and priority scheduling"]
  Score --> Scheduler
  Scheduler --> Encode["Probe CQ, encode and concatenate"]
  Encode --> Verify{"Integrity, VMAF and size checks"}
  Verify -->|"Published candidate"| Compressed["Compressed artifact"]
  Verify -->|"Failed or no gain"| Preserved["Keep raw and record failure or skip"]
  Compressed -->|"Quality and retention permit"| Retire["Retire raw after grace"]
  Raw --> Playback["Express MP4 stream or download"]
  Compressed --> Playback
~~~

### Acquisition and live delivery

1. Provisioning stores the encrypted root source in Redis and patches/adds camN through the MediaMTX Control API with the Python proxy as upstream. Managed paths are eager. The base wildcard instead requests on-demand sourcing. Children resolve to the same root stream. [Provisioning](apps/api-server/src/cameras/provisioning.service.ts) · [Path sync](apps/api-server/src/mediamtx/client.ts) · [Relay config](services/media-engine/mediamtx.yml)
2. The proxy resolves the camera ID, reads and decrypts the Redis target, establishes RTSP or TLS-wrapped RTSPS upstream, and rewrites RTSP URIs and response bases. It handles supported Digest challenges and forwards RTSP messages and interleaved RTP. Header and body bounds, timeouts and a bounded connection semaphore constrain each session. Camera/config events invalidate cached mapping. Missing mappings, invalid source or socket failure end the attempt. The path implements TCP forwarding. The API forces TCP on the MediaMTX-to-proxy hop. Test UDP separately on configurable downstream readers. [Mapping](services/media-engine/rtsp-proxy/proxy.py) · [Framing](services/media-engine/rtsp-proxy/proxy.py) · [Relay session](services/media-engine/rtsp-proxy/proxy.py)
3. VideoPlayer requests a scoped ticket through useMediaTicket. The shared WHEP pool creates the peer connection and exchanges SDP through Nginx and WHEP. WebRTC media flows over ICE. Signaling errors, failed ICE or a no-frame watchdog can move the tile to HLS. hls.js and native playback have separate paths. Relay packaging is configured for one-second HLS segments, 200 ms parts and seven segments. Source GOP, network buffering and browser behavior determine actual latency. [HLS player](apps/web-dashboard/src/components/VideoPlayer.vue) · [WHEP pool](apps/web-dashboard/src/modules/whep/sharedWhepPool.ts) · [Ticket helper](apps/web-dashboard/src/modules/media/useMediaTicket.ts) · [Relay config](services/media-engine/mediamtx.yml)
4. Tiles subscribe by stream path. The last WHEP subscriber releases the peer and triggers best-effort HTTP DELETE of a known session URL. Auth reset also disposes pooled peers. Each tile manages its own video element and HLS fallback. [Shared pool](apps/web-dashboard/src/modules/whep/sharedWhepPool.ts) · [Player](apps/web-dashboard/src/components/VideoPlayer.vue)

~~~mermaid
sequenceDiagram
  participant V as VideoPlayer
  participant A as Express
  participant N as Nginx
  participant M as MediaMTX
  V->>A: POST camera stream-ticket
  A-->>V: Ticket and root path
  V->>N: POST WHEP SDP and ticket
  N->>M: Forward WHEP
  M->>A: Read authorization webhook
  A-->>M: Authorize scoped path
  M-->>V: SDP answer through gateway
  alt ICE and video ready
    M-->>V: WebRTC media
  else WHEP unavailable
    V->>N: Request HLS playlist and media
    N->>M: Forward HLS requests
    M-->>V: Playlist, parts and segments
  end
~~~

### Capture and recovery

FFmpegSupervisor.buildFfmpegArgs maps the first video stream, drops audio, and copies encoded video into date-named fragmented MP4 segments. Timestamp reset and optional wall-clock alignment affect file boundaries. The directory watcher and polling fallback serialize file events. Detection of the next file closes the preceding segment, and shutdown attempts to close the last one. Recorder writes an in-progress row, probes the closed file, updates duration/size/end time and publishes recording status. Startup reconciliation deals with incomplete rows and artifacts. Repeated FFmpeg failure can generate an alert, and restart delay increases from one second up to 30 seconds. [File watcher](services/media-engine/recorder/src/supervisor.ts) · [FFmpeg arguments](services/media-engine/recorder/src/supervisor.ts) · [Recorder persistence](services/media-engine/recorder/src/recorder.ts) · [Reconciliation](services/media-engine/recorder/src/reconciler.ts)

Optional hourly consolidation groups ended RAW segments in prior clock hours. A process guard and Redis lease limit overlapping attempts. The worker concatenates media, checks duration and tail decode, then locks source rows and keeps one row while transferring activity and event associations. It removes superseded SQL rows in the transaction and attempts source file cleanup afterward. [Consolidator](apps/api-server/src/transcode/consolidator.ts) A consolidation journal records the intended transition so recovery can check committed SQL state and finish cleanup.

### Compression, verification and retrieval

~~~mermaid
sequenceDiagram
  participant R as Recorder
  participant D as MySQL
  participant S as Scheduler
  participant Q as BullMQ
  participant W as Transcode worker
  participant F as Shared storage
  R->>F: Write stream-copy segment
  R->>D: Mark ended recording RAW after probe
  S->>D: Select ended RAW by policy and activity
  S->>D: Transition to QUEUED
  S->>Q: Submit stable recording job
  Q->>W: Deliver job
  W->>D: Read policy and activity windows
  W->>F: Read raw and create encoded candidate
  W->>W: Check size, integrity and VMAF
  alt Publishable candidate
    W->>F: Rename verified candidate
    W->>D: Persist completion and gate result
    opt Gate and retirement policy permit
      S->>F: Retire raw after grace
      S->>D: Store deletion timestamp
    end
  else Failed check or no gain
    W->>D: Store FAILED or SKIPPED
  end
~~~

- **Dispatch.** runSchedulerTick reads settings, evaluates disk thresholds, recomputes priorities, runs optional consolidation and retention, and queues ended RAW recordings based on age from started_at. The priority function weighs age, size and low activity. enqueueRecording uses a deterministic job ID and attempts to return SQL state to RAW on queue failure. Reconciliation looks for jobs missing or terminal while SQL still shows work in progress. [Scheduler](apps/api-server/src/transcode/worker.ts) · [Priority](apps/api-server/src/transcode/priority.ts) · [Enqueue](apps/api-server/src/transcode/enqueue.ts)
- **Probe.** processRecordingTranscode reads effective camera/global policy, probes the input and divides it into chunks. selectProbeWindow uses an activity peak at sufficient coverage, a midpoint for sparse or disabled indexing, or a time-bounded static-scene CQ cache. Constant-quality (CQ) search encodes and scores candidates against mean and 25th-percentile targets. The VMAF runner supports CUDA with CPU fallback. Probe iterations and selected CQ are persisted. [Pipeline](apps/api-server/src/transcode/pipeline.ts) · [Window selection](apps/api-server/src/transcode/window-selection.ts) · [CQ search](apps/api-server/src/cq-search/index.ts) · [VMAF runner](apps/api-server/src/vmaf/runner.ts)
- **Encode and verify.** The worker encodes full chunks to temporary media, concatenates, checks size and integrity and reruns VMAF at multiple sample positions. A failed recheck can cause lower-CQ re-encoding. It saves verification metadata and destination while VERIFYING, renames the candidate, then marks the recording COMPLETED. A compressed result may be published with an unmet quality gate and the original retained. A candidate without space gain is skipped. Failures clean scratch files where possible. [Encode](apps/api-server/src/transcode/pipeline.ts) · [Final verification](apps/api-server/src/transcode/pipeline.ts)
- **Retain and deliver.** Raw retirement requires completed verification, a met gate and deletion policy. The deferred path checks the grace window and compressed artifact existence. API metadata strips internal media paths, and playback selects a file within permitted roots. Streaming accepts a single Range request and uses a file stream. [Deferred retirement](apps/api-server/src/transcode/worker.ts#L223) · [Streaming](apps/api-server/src/routes/recordings.ts#L398)

### GPU scoring and transcode cost

**Deployment snapshot.** The `smart-vms` worker started at 13:29:02 WIB on 22 November. Its saved compression policy requested `cuda`, `av1_nvenc`, preset `p7`, and legacy value `10-bit P010` (normalized to `p010le`). Both enabled roots selected AV1. Global mean/P25 targets were 85/81 and concurrency was one. Factory settings in source are AV1, `p5`, `nv12`, CUDA and 85/81. An individual camera can override encoder and targets. [Policy schema](apps/api-server/src/config/schemas.ts) · [Effective policy](apps/api-server/src/transcode/pipeline.ts)

**Which backend scored the footage?** At 16:09 WIB on 22 November, all 29,279 persisted rows in `vmaf_probe_logs` were tagged `cuda`. The newest was **22 November 00:57:10 WIB**, before this worker start. No score rows from this start existed at that observation. A row is a CQ attempt or a final summary, and several rows can belong to one recording. For a multi-chunk summary, the implementation writes the last sampled backend. Use per-iteration rows and per-chunk verification progress to investigate mixed scoring. Recording detail includes the probes. [Score writes](apps/api-server/src/transcode/pipeline.ts) · [Recording detail](apps/api-server/src/routes/recordings.ts)

**What the current binary did.** In a disposable, network-isolated instance of the same worker image on this GPU, `TranscodeMediaRunner` encoded 100 frames of generated 1280×720, 25 fps H.264 video to 10-bit HEVC and AV1, using `p5`, CQ 32 and no audio. Both passed decode and had 100 frames and a four-second duration. For each file the application's CUDA-first scorer tried `libvmaf_cuda` twice. Both attempts aborted in libvmaf's CUDA ADM feature initialization. A separate 1920×1080 self-comparison with unbuffered output exposed **CUDA_ERROR_INVALID_PTX (218)** at GPU module load. PTX is the GPU program the driver compiles. The driver/build incompatibility or malformed module responsible for that error still needs isolation. [Scorer](apps/api-server/src/vmaf/runner.ts#L321) · [Pinned libvmaf CUDA source](https://github.com/Netflix/vmaf/blob/v3.0.0/libvmaf/src/feature/cuda/integer_adm_cuda.c#L1026)

| Encoded candidate | CUDA-first result | Mean / P25 | Scoring time including retries | Explicit CPU control |
|---|---|---|---:|---:|
| HEVC NVENC | CPU, 50 frames | 93.63 / 92.64 | 5.910 s | 0.637 s, same score |
| AV1 NVENC | CPU, 50 frames | 98.47 / 97.99 | 5.487 s | 0.555 s, same score |

These are single short runs on synthetic content. The timing covers scoring and process startup. CPU defaults to 16 threads and every second frame. CUDA expects every frame. Exit status, parsed JSON and expected count govern acceptance, with one frame of tolerance on CPU and zero on CUDA when a reference count is supplied. Selecting CPU bypasses both CUDA attempts. Two failed attempts cost roughly five seconds per score on these inputs. This directly establishes one avoidable bottleneck on the tested image. It also explains how a completed job can coexist with broken GPU quality scoring. [Backend selection and frame validation](apps/api-server/src/vmaf/runner.ts)

| Stage | Where the work happens | Effect on sustained throughput |
|---|---|---|
| Capture | Recorder copies the first video stream to fragmented MP4. | No video re-encode during capture. Demux, mux, file writes and segment probes still use host resources. |
| Search and encode | For AV1/HEVC the command requests CUDA hardware decode, CUDA output frames, `scale_cuda=format=nv12` for probes or the selected final format, then NVENC. Software encoders have separate command paths. | The video encode path already keeps frames on device for supported inputs. A per-chunk search can encode several sample files before the full chunk. A static CQ cache can avoid a search. [Encoder arguments](apps/api-server/src/transcode/media-runner.ts#L194) |
| Score | Both inputs enter a separate FFmpeg process, with seek/timebase alignment, software decode and 8-bit `format=yuv420p`. CUDA mode explicitly uploads both inputs and can downscale above 1080p. CPU fallback performs the filter on the host. | Even a working CUDA scorer incurs decode/upload work. The probe and final 10-bit streams are assessed through this 8-bit metric path. Replacing it needs frame alignment and score parity tests. [Metric graph](apps/api-server/src/vmaf/runner.ts#L228) |
| Publish and verify | ffprobe counts packets, sample counting inspects decoded frame timestamps, concat stream-copies chunks with faststart to a destination-side partial MP4, and FFmpeg runs a full software decode. Each chunk receives a final sampled score. Failed chunks may be encoded again up to twice. | File scans, CPU decode, seeking and subprocess startup continue while NVENC is idle. Base Compose puts chunk scratch on /scratch but final reads/writes touch /data. Full decode currently precedes the retry loop. [Media operations](apps/api-server/src/transcode/media-runner.ts) · [Retry and final checks](apps/api-server/src/transcode/pipeline.ts#L1043) |

**Throughput verdict.** NVENC is active. End-to-end compression is not fully optimized on this build. CUDA retries are measured overhead. The remaining candidates require stage timing under the two-root workload before changing preset, worker count, or I/O placement. Historical standalone FPS cannot size the queue. [Measurement and acceptance plan](QUANTIS_SYSTEM_IMPROVEMENT_PLAN.md)


## 08 Frontend architecture

- **Routing and shell.** The history-mode router lazy-loads /login and AppLayout children /live, /playback, /monitor and /configuration. The last route requires an admin. Legacy /matrix, /timeline, /hardware and /settings redirect, and unmatched paths go to /live. The shell owns navigation and shared status. Route changes update localized document titles and move focus to a heading or main element. The error handler reloads after a failed lazy import. [Router](apps/web-dashboard/src/router/index.ts) · [Shell](apps/web-dashboard/src/components/AppLayout.vue)
- **State and transport.** Pinia holds auth, cameras, configuration, socket rooms/detections, hardware telemetry and theme. apiClient adds the bearer token and centralizes the refresh/retry and expired-session path. The auth store coalesces refresh requests and uses a generation counter to reject stale completions. Socket store tracks room intents across reconnect and handles authentication lifecycle. Scoped media tickets have their own acquisition and caching logic because the video element and HLS requests differ from ordinary JSON fetches. [API client](apps/web-dashboard/src/services/apiClient.ts) · [Auth store](apps/web-dashboard/src/stores/auth.ts) · [Socket store](apps/web-dashboard/src/stores/socket.ts) · [Ticket helper](apps/web-dashboard/src/modules/media/useMediaTicket.ts)
- **Content and interaction.** LiveMatrixView pairs layout and per-tile status with VideoPlayer, BboxOverlay, ClassTogglePanel and CameraControlPanel. TimelineView uses a native video element, activity/event data, controls and download/snapshot actions. Its request fencing and cleanup prevent older selections from overwriting newer state across async fetches. The configuration shell groups sections and modal workflows around useSystemConfig. ModalDialog and ConfirmDialog support configuration/control flows. Locale and date formatting code applies preferences to operator-facing text. [Matrix composition](apps/web-dashboard/src/views/LiveMatrixView.vue) · [Timeline selection](apps/web-dashboard/src/views/TimelineView.vue) · [Config composable](apps/web-dashboard/src/modules/config/useSystemConfig.ts) · [Locales](apps/web-dashboard/src/i18n/index.ts)
- **States and performance.** Live has connecting, offline/disabled and retry states. Playback distinguishes empty/failed fetches, unavailable media and playback errors. Configuration surfaces validation, saving and probe outcomes. Route splitting defers code, ticket reuse avoids some calls, and independent players and overlay updates still scale with visible tile count. Split tiles share a WHEP stream by root path. HLS fallback instances remain per tile. [Player](apps/web-dashboard/src/components/VideoPlayer.vue) · [Timeline](apps/web-dashboard/src/views/TimelineView.vue) · [Configuration](apps/web-dashboard/src/views/configuration/ConfigurationShell.vue)

## 09 Backend architecture

createApp builds the Express request pipeline: method allowlist, proxy trust setup, Helmet, origin-based CORS, JSON body limit, API cache policy, resource routers, API 404 and error handler. The resource routers perform auth and parsing, then either call a domain service or run SQL directly. The camera service owns lifecycle transactions. The system config store hydrates with defaults, validates merged sections, persists changes and audit metadata, applies runtime settings, and publishes change events. Several resource handlers contain persistence, transformation and error mapping inline. [App factory](apps/api-server/src/app.ts) · [Config store](apps/api-server/src/config/store.ts) · [Database pool](apps/api-server/src/db/connection.ts)

The HTTP process handles camera and content operations, credential and media authorization, stats collection and Socket.IO fan-out. SQL uses parameterized values for the common resource queries. Handler-specific catches produce validation, upstream failure and state conflict responses. The general error handler masks server error text. The transcode process handles scheduling, recovery, queue consumption and FFmpeg, while recorder and vision have their own process-level error handling. Logging is primarily console/service output, Docker logs and a persisted configuration/security audit trail. The recorder and worker publish status and warnings for operator views. [API errors](apps/api-server/src/app.ts) · [Gateway](apps/api-server/src/sockets/gateway.ts) · [Worker](apps/api-server/src/worker.ts)

Persisted config has nine sections: general, camera_streaming, ai_engine, recording, compression, storage, network, performance and security. Full defaults and validation come from schemas.ts. Live consumers include auth expiration/origins, relay transport, recorder segmentation, vision settings, and transcode limits and policy. Compose and Nginx own actual bind/publish settings. A saved port setting alone does not rewrite their configuration. The NTP route probes offset/reachability and does not change the server clock. Storage setup canonicalizes subdirectories under the data root and can create a directory when requested. [Schemas and defaults](apps/api-server/src/config/schemas.ts) · [Runtime projection](apps/api-server/src/config/store.ts) · [Storage containment](apps/api-server/src/config/storage-dirs.ts) · [NTP route](apps/api-server/src/routes/config.ts)

## 10 API and communication architecture

**Auth column.** Public means no access JWT. Cookie means the refresh cookie and the route’s same-origin CSRF check. User means a valid access token and applicable session checks. Admin adds a role check. Media means the recording-media middleware, which accepts an appropriately scoped ticket or qualifying bearer authentication. Path IDs are route parameters. GET endpoints may receive implicit Express HEAD handling. Shared 401/403, malformed JSON/unsupported methods and generic server errors can occur before route-specific checks. The table groups endpoints by their mounted path prefix and uses the source file as the handler reference.

### Auth, app health and internal

| Method and path | Auth | Request and result | Handler and failure paths |
|---|---|---|---|
| POST /api/auth/login | Public | username/password → accessToken, expiry, user and refresh cookie | Login limiters, users/Argon2. 400 validation, 401 invalid credentials, 429 limits, 503 auth capacity/dependencies. [Handler](apps/api-server/src/auth/routes.ts#L133) |
| POST /api/auth/refresh | Cookie | Refresh cookie → rotated cookie and access token/expiry | Redis-backed rotation, rate limit and CSRF. Missing, invalid or reused session fails. [Handler](apps/api-server/src/auth/routes.ts#L194) |
| POST /api/auth/logout | Cookie/CSRF | Optional refresh cookie or body refreshToken → ok and cleared cookies | Revocation and session/socket cleanup. [Handler](apps/api-server/src/auth/routes.ts#L221) |
| GET /api/auth/me | User | No input → user identity and role | Auth middleware and token claims. [Handler](apps/api-server/src/auth/routes.ts#L241) |
| POST /api/auth/update-password | Admin | currentPassword and password or newPassword → success and rotated credentials | Validation, verify current password, SQL update and session invalidation. Handles invalid password and rate limiting. [Handler](apps/api-server/src/auth/routes.ts#L253) |
| GET /healthz | Public | Optional check=deps → liveness and dependency status if requested | MySQL/Redis failure during dependency check gives 503. [Handler](apps/api-server/src/app.ts#L77) |
| GET /readyz | Public | No input → readiness for DB, Redis and MediaMTX API | 503 if dependency or configured media authorization is unavailable. [Handler](apps/api-server/src/app.ts#L94) |
| POST /internal/mediamtx/auth | Service webhook | MediaMTX action, path, credentials and query → HTTP allow/deny | Optional/enforced webhook caller authentication depends on config. Service credentials authorize internal operations. Scoped live ticket or permitted Basic auth supports read. Invalid fields, denied action, rate limits and service unavailability have distinct responses. [Handler](apps/api-server/src/routes/internal.ts#L75) |

### Camera routes under /api/cameras

| Method and suffix | Auth | Request and result | Handler and failure paths |
|---|---|---|---|
| GET / | User | Optional include_archived only effective for admins → sanitized camera array | listCameras queries SQL. [Handler](apps/api-server/src/routes/cameras.ts#L151) |
| POST / | Admin | Required name and rtsp_url, optional enable, confidence, VMAF targets, encoder and smart sampling, split/classes and ONVIF data → created camera (201), possible warning | createCamera validates, persists and provisions. 400 for invalid input, service failures mapped in router. [Handler](apps/api-server/src/routes/cameras.ts#L161) |
| GET /:id | User | Camera ID → sanitized camera | getCameraById. 400/404. Viewers receive 404 for archived rows. [Handler](apps/api-server/src/routes/cameras.ts#L178) |
| PATCH or PUT /:id | Admin | Partial mutable camera fields → updated camera, possible relay warning | handleUpdateCamera invokes updateCamera. 400 invalid, 404 absent, state conflicts where applicable. [PATCH](apps/api-server/src/routes/cameras.ts#L253) · [PUT](apps/api-server/src/routes/cameras.ts#L254) · [Handler](apps/api-server/src/routes/cameras.ts#L231) |
| POST /:id/stream-ticket | User | Camera ID → ticket, streamPath, expiresInSec | Root path derived from SQL family metadata. 400/404, 409 disabled or archived. [Handler](apps/api-server/src/routes/cameras.ts#L195) |
| POST /:id/split | Admin | split_count (1–4) → success, message and cameras | splitCamera transaction and projection. Invalid ID/count, absent or inappropriate camera state. [Handler](apps/api-server/src/routes/cameras.ts#L257) |
| POST /:id/archive | Admin | ID → ok, archived_ids, purged=false | archiveCamera handles family and live routing. Invalid/missing/invalid lifecycle target. [Handler](apps/api-server/src/routes/cameras.ts#L280) |
| POST /:id/restore | Admin | ID → ok, restored_ids, camera, optional relay warning | restoreCamera. Invalid/missing/invalid lifecycle target. [Handler](apps/api-server/src/routes/cameras.ts#L302) |
| POST /:id/purge | Admin | ID → ok, deleted_ids, purged=true, files_deleted | purgeCamera cascades SQL and cleans media. Invalid/missing/invalid lifecycle target. [Handler](apps/api-server/src/routes/cameras.ts#L324) |
| DELETE /:id | Admin | Optional purge or purgeMedia=true/1 → archive by default, explicit purge returns file count | Uses the same lifecycle operations. [Handler](apps/api-server/src/routes/cameras.ts#L341) |
| PUT /:id/classes | Admin | Active IDs/aliases or preset/custom IDs and optional confidence → class state and revision | Updates state, publishes AI change, emits class state. Validation and missing camera errors. [Handler](apps/api-server/src/routes/cameras.ts#L374) |
| PUT /:id/compression-policy | Admin | Optional target_vmaf, target_vmaf_p25, preferred_encoder, smart_ai_sampling → updated camera | Camera service. Nullable overrides permit inheritance. 400 invalid policy, missing or unsuitable camera error. [Handler](apps/api-server/src/routes/cameras.ts#L432) |

### Recordings under /api/recordings, events and model classes

| Method and path | Auth | Request and result | Handler and failure paths |
|---|---|---|---|
| GET /api/recordings | User | camera_id, status, from/to, page, limit → total/page/limit/recordings | Family expansion, SQL count/list, filesystem playability. 400 invalid filter. [Handler](apps/api-server/src/routes/recordings.ts#L165) |
| GET /api/recordings/recording-state | User | Returns the global requested capture state from Redis. Missing key defaults to enabled. | [Handler](apps/api-server/src/routes/recordings.ts#L244) |
| PUT /api/recordings/recording-state | Admin | Stores the boolean and publishes recording:control. recorder_acknowledged reports a Redis subscriber count above zero. Actual capture/finalization follows asynchronously. | [Handler](apps/api-server/src/routes/recordings.ts#L255) |
| POST /api/recordings/:id/ticket | User | ID → ticket, expiresIn | SQL duration/state and scoped ticket. 400/404, 409 active recording. [Handler](apps/api-server/src/routes/recordings.ts#L277) |
| GET /api/recordings/:id | User | ID → sanitized recording, playable flags, chunks, probes | SQL and containment/file checks. 400/404. [Handler](apps/api-server/src/routes/recordings.ts#L311) |
| GET /api/recordings/:id/activity-windows | User | ID → windows and windows_source | Indexed windows or event-derived fallback with its source marked in the response. 400/404. [Handler](apps/api-server/src/routes/recordings.ts#L357) |
| GET /api/recordings/:id/stream | Media | ID, optional mode=raw/compressed and single Range → MP4 200/206 | Chooses artifact with fallback and canonical storage checks. 400/403/404/409 and 416 range failure. [Handler](apps/api-server/src/routes/recordings.ts#L438) |
| GET /api/recordings/:id/download | Media | ID, optional mode → MP4 attachment | Resolves path, checks state and containment. 400/403/404/409. [Handler](apps/api-server/src/routes/recordings.ts#L580) |
| POST /api/recordings/:id/requeue | Admin | ID → ok and QUEUED | Eligibility/path checks and enqueue. 400/404/409 or enqueue failure. [Handler](apps/api-server/src/routes/recordings.ts#L647) |
| GET /api/events | User | camera_id, class_id, from/to, page, limit → total/page/limit/events with has_snapshot | SQL family filter and safe projection. 400 invalid filter. [Handler](apps/api-server/src/routes/events.ts#L29) |
| GET /api/yolo/classes | User | No input → class catalog and preset groups | Static COCO definitions. [Handler](apps/api-server/src/routes/yolo.ts#L19) |

### Configuration and stats

| Method and path | Auth | Request and result | Handler and failure paths |
|---|---|---|---|
| GET /api/config/ui-public | User | No input → success, uiPublic | Sanitized shared UI configuration. Degraded/default behavior in handler. [Handler](apps/api-server/src/routes/config.ts#L69) |
| GET /api/config | Admin | No input → success, config | Store hydration. 500 fetch failure. [Handler](apps/api-server/src/routes/config.ts#L82) |
| PUT /api/config | Admin | Strict section patches or reset payload → success and effective config | Transactional config/audit update or reset, runtime apply then events. 400 invalid fields/reset, 500 persistence failure. [Handler](apps/api-server/src/routes/config.ts#L96) |
| GET /api/config/audit-logs and /api/config/audit | Admin | No query parameters → up to 50 logs, source, degraded and success | handleGetAuditLogs and DB/memory path. [Audit-logs](apps/api-server/src/routes/config.ts#L179) · [Audit alias](apps/api-server/src/routes/config.ts#L180) |
| GET /api/config/storage/browse | Admin | No input → contained directory listing and storage metadata | Config and filesystem. Can fail on read/availability. [Handler](apps/api-server/src/routes/config.ts#L183) |
| POST /api/config/storage/validate | Admin | path, optional createIfMissing → valid, posixPath, relativeName | resolveContainedSubdir. 400 for malformed or inaccessible/outside storage. [Handler](apps/api-server/src/routes/config.ts#L219) |
| POST /api/config/test-ntp and /api/config/sync-ntp | Admin | Optional server → SNTP reachability, offset/RTT | handleTestNtp. 400 invalid/blocked target, 502 probe failure. [Test NTP](apps/api-server/src/routes/config.ts#L324) · [Sync alias](apps/api-server/src/routes/config.ts#L325) · [Handler](apps/api-server/src/routes/config.ts#L324) |
| POST /api/config/test-camera-ping | Admin | host and optional port → bounded TCP diagnostic and latency/error | Outbound guard, limiter and audit. 400 invalid/blocked target, 429 limiter or diagnostic result on connection failure. [Handler](apps/api-server/src/routes/config.ts#L335) |
| GET /api/stats | User | No input → aggregate hardware/storage/camera/service telemetry | collectAggregatedTelemetry. 500 collection failure. [Handler](apps/api-server/src/routes/stats.ts#L425) |
| GET /api/stats/storage | User | No input → mount, raw/compressed and usage summary | Disk stats. [Handler](apps/api-server/src/routes/stats.ts#L435) |
| GET /api/stats/hardware | User | No input → CPU, memory and GPU stats | OS/cgroup/Redis. GPU data may be absent. [Handler](apps/api-server/src/routes/stats.ts#L464) |

### ONVIF routes under /api/onvif

All seven handlers require admin. Device callbacks and SOAP responses are untrusted inputs.

| Method and suffix | Request and result | Handler and failure paths |
|---|---|---|
| GET /discover | No request parameters → devices, including registered-device matching | Writes best-effort host discovery trigger, merges discovery sources and SQL identities. 500 on unhandled discovery error. [Handler](apps/api-server/src/routes/onvif.ts#L88) |
| POST /verify | xaddr and optional username/password → capabilities, profiles, masked primaryStreamUri | ONVIF service client. Invalid/unsafe endpoint or upstream failure. [Handler](apps/api-server/src/routes/onvif.ts#L140) |
| POST /add-bulk | cameras array with name, xaddr and optional credentials and camera fields → count, addedIds, errors | Resolves and provisions each entry. Invalid batch or per-entry failure. [Handler](apps/api-server/src/routes/onvif.ts#L217) |
| GET /camera/:id/controls | ID → supported, hasPtz, hasImaging, profiles, imagingSettings | SQL + cached capabilities and SOAP. Missing record, unsupported endpoint and 502 upstream. [Handler](apps/api-server/src/routes/onvif.ts#L315) |
| POST /camera/:id/ptz | action move/stop and optional normalized x/y/zoom → success, action | Capability/profile checks and SOAP. 400 malformed, errors for unavailable camera or upstream failure. [Handler](apps/api-server/src/routes/onvif.ts#L382) |
| POST /camera/:id/imaging | Optional IR filter, brightness, contrast, saturation, sharpness, wdr → success, updated | SOAP imaging settings. Validation, capability, and upstream errors. [Handler](apps/api-server/src/routes/onvif.ts#L460) |
| POST /camera/:id/reboot | No additional payload → success/message when command accepted | Device reboot SOAP. Invalid/missing/unsupported camera or 502. [Handler](apps/api-server/src/routes/onvif.ts#L515) |

### Realtime and internal channels

| Channel | Producer and consumer |
|---|---|
| Socket.IO /socket.io/ | Handshake takes access JWT. Clients join/leave camera rooms or join system, then receive camera-specific or system events. ai:toggle_class is an admin mutation with acknowledgment and publishes class state. User rooms support session invalidation. |
| ai:detections and ai:class_state | Vision publishes detection frames through Redis to camera rooms. API HTTP/Socket.IO process emits class state to camera rooms when settings change. |
| camera:changed | Camera service publishes lifecycle/configuration notifications. Recorder, vision and proxy update their active workers or invalidate cached sources. |
| ai:toggle and camera class keys | API mutation publishes revised class state. Vision reconciles revision, classes and confidence with Redis. |
| system:config_changed | Store publishes the effective changes. Recorder, vision, transcode and proxy subscribe for their relevant settings. |
| recording:status | Recorder and transcode publish state. Vision uses recorder lifecycle data and the gateway forwards status to system listeners. |
| recording:control and recording:state | API publishes the requested global recording state. Recorder serializes transitions and the gateway forwards the state to clients. |
| transcode:probe_step, vmaf:progress, system:alert, hw:stats | Gateway bridges Redis topics to system rooms. API telemetry collection also emits hw:stats, using component heartbeats and OS/storage signals. |
| Media and host IPC | MediaMTX Control API and auth webhook are distinct HTTP interfaces. WHEP/HLS use Nginx routes. RTP/RTSP is between media services. Child processes use arguments/stderr and shared files. Windows helper exchanges host RAM and ONVIF discovery trigger/cache files through the data mount. |

Redis pub/sub is transient. A disconnected subscriber has no message replay. BullMQ jobs are persisted by Redis and reconciled with SQL separately. [Gateway](apps/api-server/src/sockets/gateway.ts) · [Redis client](apps/api-server/src/redis/client.ts) · [Host helper](scripts/host-ram-publisher.mjs) · [Vision subscriber](services/ai-vision-worker/src/main.py)

## 11 Database and data architecture

~~~mermaid
erDiagram
  CAMERAS o|--o{ CAMERAS : parent
  CAMERAS ||--o{ RECORDINGS : captures
  CAMERAS ||--o{ AI_DETECTION_EVENTS : detects
  RECORDINGS o|--o{ AI_DETECTION_EVENTS : associated
  RECORDINGS ||--o{ RECORDING_CHUNKS : divides
  RECORDINGS ||--o{ RECORDING_ACTIVITY_WINDOWS : indexes
  RECORDINGS ||--o{ VMAF_PROBE_LOGS : scores
  RECORDING_CHUNKS o|--o{ VMAF_PROBE_LOGS : attributed
  USERS {
    int id PK
    string username UK
    string role
  }
  SYSTEM_CONFIG {
    string config_key PK
    json config_value
  }
  SYSTEM_AUDIT_LOGS {
    int id PK
    string action
  }
~~~

| Table | Key state and access |
|---|---|
| users | Unique username, password hash and role. Startup seeds the initial admin if empty; auth reads identity and updates the hash on rotation. There is no camera grant join table. |
| cameras | Physical/camera-slice identities, encrypted source and ONVIF fields, class/compression policy, lifecycle and self-FK. Services typically query enabled, unarchived roots. |
| recordings | Unique raw_path, camera FK, raw/compressed sizes and paths, times, duration, status and verification fields. Indexes cover status/start and camera/start. |
| recording_chunks | Per-recording unique chunk index, time range, encoding status, sample/CQ and quality metadata. |
| recording_activity_windows | Unique index per recording/window, offsets, sampled activity counts and weighted score. |
| vmaf_probe_logs | Iterations and final summaries, recording FK and nullable chunk FK. Stores CQ, score statistics, backend and timing. |
| ai_detection_events | Camera, optional recording, class/confidence, box payload, optional snapshot path and occurrence time. Indexes support camera/time, class/time and time queries. |
| system_config and system_audit_logs | JSON keyed settings and audit records with timestamp index. Store merges defaults and validates sections. Main config mutations write audit with the changes. |
| schema_migrations | Migrator records applied migrations and applies tracked up/down SQL. Migrations 002–008 add slices, JSON config, ONVIF, encoder/nullable overrides, audit and lifecycle/index changes. |

Deletion cascades from cameras into recordings/events and from recordings into their owned chunks, probes and windows. Event recording references and probe chunk references can become null. MySQL stores UTC-oriented metadata while UI date formatting applies a configured locale/timezone. The recording state helper locks the row and enforces transitions. The normal chain runs RECORDING → RAW → QUEUED → PROBING → ENCODING → VERIFYING → COMPLETED, with separate SKIPPED/FAILED and applicable retry paths. Recorder/Python and maintenance paths also issue SQL directly across service boundaries. [Initial schema](apps/api-server/src/db/migrations/001_initial_schema.up.sql) · [Lifecycle migration](apps/api-server/src/db/migrations/008_camera_lifecycle_and_nullable_vmaf.up.sql) · [Migrations](apps/api-server/src/db/migrations) · [Transitions](apps/api-server/src/db/transitions.ts)

Files in raw/compressed/tmp back the metadata. SQL and disk mutations have separate commit points. A database backup cannot recover media bytes. A raw/verified flag or a stored path also does not guarantee file existence. Runtime validation uses path containment and probes for particular reads and transitions. Redis persistence protects coordination data across some restarts, while SQL is required to reconstruct durable camera and recording state. [Playback file inspection](apps/api-server/src/routes/recordings.ts) · [Runbook](docs/RUNBOOK.md)

## 12 End-to-end execution flows

| Trigger | Execution chain and visible result |
|---|---|
| Open the app | Router attempts cookie refresh when memory is empty. The store accepts the returned access token for the current auth epoch, fetches the user and then grants or redirects according to the route. |
| Login | LoginView → auth store POST → rate limit and validation → user lookup/Argon2 → Redis-backed access/refresh issue and HttpOnly cookie → Pinia identity → live route and socket connection. |
| Add a camera | Configuration modal → camera POST or ONVIF bulk route → validate/resolve device → encrypt source → SQL create including slices → Redis mapping/class state and camera event → relay provision/readiness → dashboard refreshes the list. |
| Open or switch live video | Matrix reads camera data and sets selection → ticket helper obtains ticket/root path → WHEP signaling and ICE, else HLS → video element and detection overlay. Changing tile/source runs lifecycle cleanup and scopes async callbacks to the new generation. |
| Record and index | Recorder supervises root FFmpeg → writes segment → file events → SQL start/finalize and ffprobe metadata → Redis status → vision can link windows/events to the recording → timeline can play eligible media. |
| Compress a recording | Scheduler checks thresholds and age → SQL QUEUED and BullMQ job → probe/encode/verify → durable artifact and SQL final status → socket monitoring → conditional raw retirement after grace. |
| Play past footage | Timeline queries camera family → select playable row → scoped media ticket → native video GET/Range → flags/window/event details populate timeline → next/previous selects the next playable row, or download uses a scoped attachment URL. |
| Camera disconnects | Proxy/relay session loses camera → streams stop receiving packets → recorder exits/restarts and tries to finalize usable media → vision reconnects and replaces stale frames → browser falls back/retries → system warning may appear. Startup orphan recovery repairs some interrupted recording metadata. |
| Detect an object | PyAV decoded frame → sample → YOLO frame boxes → root/slice mapping and thresholds → Redis camera topic and browser overlay → cooldown-gated SQL event plus activity-window score → later timeline/quality probing. |
| Notify an operator | Recorder, watermark or quality condition → Redis system:alert/status → Socket.IO system room → socket store → App.vue displays the current alerts while connected. Event queries provide preserved detection metadata, and system alert delivery is transient. |
| Remove or restore a camera | Admin UI → archive or restore API → SQL family state → Redis/relay side effects → consumers stop or start → camera list refresh. Purge invokes a separate cascading SQL/file cleanup route. |

[Login](apps/api-server/src/auth/routes.ts) · [Camera service](apps/api-server/src/cameras/provisioning.service.ts) · [Capture](services/media-engine/recorder/src/recorder.ts) · [Vision consumer](services/ai-vision-worker/src/worker.py) · [Timeline](apps/web-dashboard/src/views/TimelineView.vue)

## 13 AI and video analytics pipeline

~~~mermaid
flowchart LR
  RTSP["MediaMTX root path"] --> Decode["PyAV decode and frame sampling"]
  Decode --> Queue["Bounded latest-frame queue"]
  Queue --> Predict["Locked shared YOLO prediction"]
  Predict --> Split["Normalize and map boxes to root and slices"]
  Split --> Live["Redis detection messages"]
  Split --> Event["Camera/class cooldown and event insert"]
  Split --> Index["Weighted activity windows by recording"]
  Live --> Overlay["Socket.IO and BboxOverlay"]
  Event --> Timeline["Timeline events"]
  Index --> Timeline
  Index --> Probe["Compression probe selection"]
~~~

- **Model and backend.** The running worker logged `/data/models/yolov8n.pt`, `cuda:0`, PyTorch and 80 classes. The local file is 6,549,796 bytes and its SHA-256 is `f59b3d833e2ff32e194b5bb8e08d211dc7c5bdf144b90d2c8412c47ccfc83b36`, matching the provisioner. `MODEL_PATH` takes precedence over `MODEL_NAME`. The API and UI model labels are separate from worker initialization. [Vision entry](services/ai-vision-worker/src/main.py) · [Detector](services/ai-vision-worker/src/detector.py) · [Provisioner](scripts/fetch-yolo-model.mjs)
- **YOLO26n feasibility.** An isolated vision container ran the digest-verified checkpoint on CUDA. A blank 640×640 input produced the expected empty result. On Ultralytics’ packaged bus image, with person/bus filters and confidence 0.35, v8n returned three people and one bus, and 26n returned four people and one bus. Both returned correctly ordered normalized boxes, preserved the supplied capture timestamp and matched all 80 Python catalog entries. One unlabelled image cannot establish which detector is more accurate. [Detector](services/ai-vision-worker/src/detector.py) · [YOLO26n migration](QUANTIS_SYSTEM_IMPROVEMENT_PLAN.md#yolov8n-to-yolo26n) · [Official model](https://docs.ultralytics.com/models/yolo26/)
- **Acquisition, scheduling and throughput.** Each active root gets a reader and consumer. With active classes, PyAV decodes video, samples by configured rate, converts selected frames to arrays and puts them into a small deque. At pressure it discards older frames, trading coverage for latency. Inactive readers demux without decoding and resume at a keyframe. Active readers still pay decode cost before sampling. The shared detector’s inference lock serializes predictions even when there are multiple camera consumers. Reader retries with capped backoff and manager supervision can restart dead pipelines. [Stream reader](services/ai-vision-worker/src/stream_reader.py) · [Inference lock](services/ai-vision-worker/src/detector.py) · [Supervision](services/ai-vision-worker/src/worker.py)
- **Detections and slices.** process_single_frame resolves the configured class union/threshold, runs inference, normalizes boxes and partitions/remaps boxes for logical slices. ToggleSynchronizer updates state from pub/sub and periodically reconciles Redis revisions. Bounding boxes carry class, confidence and normalized geometry with frame timestamp and sequence. Overlay delivery is realtime data rather than a server-rendered video layer. No durable object ID or tracking stage appears on this execution path. [Frame processing](services/ai-vision-worker/src/worker.py) · [Slice mapping](services/ai-vision-worker/src/worker.py) · [Toggle synchronization](services/ai-vision-worker/src/toggle_sync.py)
- **Persistence and visualization.** EventDeduplicator applies a per-camera/class cooldown. SQL event insert failure can roll that cooldown back. ActivityIndexer groups samples into weighted windows, associates them with the active recording and flushes to SQL. Window buffering is bounded and under prolonged outage/index lag some samples can be lost. Camera-native motion subscriptions and persistent tracking are outside this path. A nullable snapshot path appears in schema and payload, but the inspected per-frame pipeline does not render and save event images. Playback’s separate client canvas snapshot is reachable. GPU publishing uses NVML and a fallback path. [Event dedup](services/ai-vision-worker/src/event_dedup.py) · [Activity index](services/ai-vision-worker/src/activity_indexer.py) · [SQL flush](services/ai-vision-worker/src/worker.py) · [Snapshot UI](apps/web-dashboard/src/views/TimelineView.vue) · [GPU collector](services/ai-vision-worker/src/gpu_stats.py)


## 14 Security architecture

| Boundary | Current control | Residual exposure or dependency |
|---|---|---|
| Browser → Nginx/API | CSP and common headers, CORS origin policy, JSON size cap, method allowlist, private/no-store API defaults, JWT on protected routes | The included Nginx listener serves HTTP. TLS termination and deployment-specific proxy trust need verification. Origin policy complements server authorization. |
| Operator identity → SQL/Redis | Argon2 password verification with bounded worker concurrency, login/refresh limiters, typed HS256 JWTs, a rotating HttpOnly refresh cookie, CSRF checks on cookie actions, Redis session/revocation state | Redis integrity/availability affects session continuity. The bootstrap password may be stored in a restricted first-run file. Delivery, rotation and removal of that file are operator concerns. |
| Viewer and admin roles | Middleware and socket handlers enforce privileged mutations. Dashboard gates admin navigation for usability. | The data model and read routes grant broad access to authenticated viewers. No per-site or per-camera authorization boundary is expressed. |
| Browser → media | Different signed ticket claims and lifetimes for live and recording resources, scoped to a relay path or recording ID with session generation. Primary access tokens are excluded from intended media URLs. | Tickets are bearer credentials. URL queries can enter logs and should be redacted or omitted from access logging. Verify that revoked sessions and initialized media sessions converge as expected under the actual relay. |
| Relay → webhook and internal readers | Hook validates supported actions/path format. Shared service secret and configured hook authentication cover internal actions. Read-only alternatives include scoped ticket and rate-limited password verification. | Internal traffic and shared secret distribution depend on network isolation. The fallback Basic reader model grants read access based on the account rather than a per-camera grant. |
| API → camera LAN | Zod at entry, protocol/address checks in the outbound guard, ONVIF operation capability checks, RTSP proxy limits | Camera hosts and SOAP service addresses are untrusted network destinations. Review execution-time destination policy across services and isolate camera egress. Plain RTSP/ONVIF HTTP can carry sensitive material on the camera network. |
| Files, credentials and backing services | AES-256-GCM camera secret envelope, path containment via canonical paths, path masking in API responses, different SQL service principals and Redis auth | Container processes with the key and data access are trusted. Media at rest uses normal filesystem permissions. Validate effective grants, encrypted backups, deployment permissions and shared-volume provenance. |

Source checks establish these controls and residual design risks. No live requests, active security tests, or dependency-advisory scan were performed. Package manifests, lockfiles and images expose supply-chain dependencies across Node, Python, native media libraries and GPU drivers. A version declaration alone gives no evidence of patch status. [Middleware](apps/api-server/src/auth/middleware.ts) · [Sessions](apps/api-server/src/auth/service.ts) · [Tickets](apps/api-server/src/auth/media-ticket.ts) · [Encryption](apps/api-server/src/crypto/credentials.ts) · [Outbound guard](apps/api-server/src/security/outbound-guard.ts) · [Service grants](apps/api-server/src/db/privileges.ts) · [Webhook](apps/api-server/src/routes/internal.ts)

## 15 Performance and scalability

| Resource | Scaling behavior and possible contention |
|---|---|
| Camera ingress and egress | One relay path per root can share camera ingress. Viewer egress still scales with each rendition/session consumed. Recorder and vision add RTSP consumers. The Python proxy has a configured client cap and thread/socket cost per session. Concurrent source churn is a separate load from viewer fan-out. |
| CPU and browser | Capture stream copy still incurs network, mux, disk and ffprobe work. Active PyAV readers decode before sampling. Split WHEP tiles reuse a stream. Rendering, overlays and per-tile HLS fallback still consume browser resources. |
| GPU | Main contention is inference, FFmpeg encoding and VMAF, plus hardware decode where used. One detector lock serializes model calls and cap-limited queues shed frames. Multiple transcode workers can increase utilization and scratch size together. CPU fallback can substantially change throughput. |
| Memory and processes | Each active root owns a recorder child and vision reader/consumer. Video queues are bounded, while ffmpeg, browser buffers, DB connections and per-client overlays scale with active workloads. Shared vision SQL locking can serialize indexing work. |
| Disk | Raw capture, remux, probes, candidates, playback and DB traffic can overlap. At 4 Mb/s, one continuous camera generates approximately 43.2 GB/day before overhead and savings. Multiply by active roots and retention days, then include temp working space and the grace period for verified raw. This is an arithmetic scenario. |
| Database and queue | Recording/event queries use count plus offset, and recency indexes help common filters. Recording lists also do per-row filesystem checks in batches. Scheduler scans RAW records joined to activity and recomputes queue priorities. Large archives, slow storage and backlog can amplify these costs. |
| Single-node scaling | The default path assumes a shared data mount and Redis/SQL services. More API replicas do not by themselves increase media throughput. Cross-process ownership, Socket.IO routing, overlapping schedulers and safe filesystem access require explicit design before horizontal scaling. |

Historical numbers in docs/BENCHMARKS.md include a reported 281 FPS AV1 NVENC throughput and 186 FPS CUDA VMAF on an RTX 4060 Laptop baseline. That table also reports a four-stream VRAM footprint and model-specific inference figures. They are hardware-specific historical observations and were not reproduced in this audit. They cannot establish current concurrent camera capacity or service-level latency. Valuable deployment measurements are dropped-frame rate per root, live time-to-first-frame, capture segment gaps, queue age, sustained CPU/GPU load, peak scratch use and recovery time under controlled failure. [Historical measurements](docs/BENCHMARKS.md) · [Recorder lifecycle](services/media-engine/recorder/src/recorder.ts) · [Vision queue](services/ai-vision-worker/src/stream_reader.py) · [Filesystem batching](apps/api-server/src/routes/recordings.ts)

## 16 Infrastructure and deployment

| Aspect | Repository implementation |
|---|---|
| Provision | .env.example defines environment knobs. gen-env creates secrets and fetch-yolo-model downloads and verifies weights. Use the runbook for deployment-specific prerequisites and initial account handling. Node/pnpm and Python/uv support local development. |
| Production-shaped topology | Base Compose defines MySQL, Redis, proxy, MediaMTX, API, recorder, transcode worker, vision worker and dashboard. The standalone CUDA FFmpeg base build is profile-scoped. Host ports default to 8080 for dashboard, loopback-only 8888 HLS and 8889 WHEP, and 8189 UDP/TCP ICE. DB/Redis/API/RTSP/control API lack ordinary host publishing in the base. |
| Development | docker-compose.dev.yml binds DB, Redis, API and control/stream endpoints to loopback where declared, uses the dev MediaMTX config, and optionally runs simulated sources. The Vite server has a development proxy. start-vms.bat launches the host helper and stack, while stop-vms.bat handles shutdown. compact-wsl.bat is separate maintenance. |
| Builds and accelerators | Node images compile TS and Vite assets. Nginx serves the dashboard. Worker media binaries are built in CUDA stages with FFmpeg extras. Vision uses a Python slim image and configured model path. GPU reservations in Compose and CUDA versions require a compatible host stack. CPU fallback for an algorithm does not remove the GPU requirement from an unchanged Compose service definition. |
| Persistence | MySQL and Redis have named volumes. Recorder and worker share raw/compressed media under /data. Base Compose separately mounts transcode_scratch at /scratch. On this WSL deployment statfs identifies /data as v9fs and /scratch as a Linux ext-family filesystem. |
| Operations | /healthz and /readyz expose API status. Container healthchecks and Redis heartbeats feed service state. Nginx serves static assets and proxies REST, websocket and media signaling. Logs and operator dashboards expose failures, with no checked-in external observability collector or alert receiver tied to production. |
| CI/CD | GitHub Actions runs frozen install, source gates, lint/typecheck/build, Compose syntax validation, Python checks, SQL/Redis integration and browser tests. No production deployment workflow appears in .github/workflows. |
| Backup and restore | The runbook describes MySQL dump/restore and rotation, and the recorder/worker reconcile some crash states. It contains operational procedures rather than a scheduled, tested coordinated backup of DB, Redis, config/keys and files. |

The optional Windows host helper publishes RAM and discovery state via the shared data directory. It acts as a bridge when container multicast visibility is limited. The API’s discovery route writes a trigger consumed by the helper and merges advertised devices with its own scanning paths. This creates a shared-file freshness and permissions dependency in addition to LAN topology. [Base Compose](docker-compose.yml) · [Dev Compose](docker-compose.dev.yml) · [Host helper](scripts/host-ram-publisher.mjs) · [Discovery merge](apps/api-server/src/onvif/discovery.ts) · [Runbook](docs/RUNBOOK.md) · [CI](.github/workflows/ci.yml)

## 17 Testing and quality assurance

| Test surface | Checked-in evidence and limits |
|---|---|
| API units/routes | App, auth/token types/RBAC, camera and recording routes, socket gateway, credential crypto, outbound guard, config, ONVIF discovery, VMAF parsing, CQ search, transitions and worker utilities. Cases use mocks/injected ports in several areas. |
| DB/queue/recorder integration | Migrations, security verification, recorder and opt-in pipeline integration touch service state or media fixtures. CI provides SQL and Redis for selected suites. Pipeline integration has an explicit environment gate. |
| Vision and proxy | Python tests cover classes, sampling/queue, worker pipeline, event dedup, toggle sync, activity indexing, GPU paths and proxy Digest/RTSP behavior. That evidence does not establish compatibility with every camera, hardware backend or sustained stream. |
| Browser | Vitest covers router, stores, components, playback logic, i18n, config and media tickets. Playwright includes stateful route traversal, viewer restrictions, HLS UI and axe contrast, plus screenshots. The suite contains network mocks and a screenshot-writing test. |
| Operations | e2e-verifier, soak-test, check-ffmpeg, clean-clone-test, verify.ps1 and security-audit target specific environments or gather runtime evidence. Their presence does not establish a current pass or safe execution against this workspace. |

The i18n gate passed for 629 keys and 28 Vue components. The design-token gate passed for 29 files. Base Compose configuration validated. Four dashboard suites passed 36 tests. Four API suites covering VMAF, encoder arguments, chunking and publish recovery passed 61 tests. The nine watermark tests initially lacked a test database and then passed against disposable migrated MySQL 8.4 and Redis 7.4. The five guarded real-FFmpeg integration cases also passed on the Windows host binary. The hardware observations in section 07 came from separate real FFmpeg executions. [API suites](apps/api-server/src/transcode) · [Dashboard suites](apps/web-dashboard/src) · [CI](.github/workflows/ci.yml)

Remaining verification gaps include sustained camera ingest while vision and compression share the GPU, physical-disk exhaustion during long chunks, actual capture gaps at pause/resume, and restoration of media and metadata from a coordinated backup.

## 18 Technical debt and risk assessment

The 20 November finding IDs below are retained for comparison. Closed findings describe verified changes in the working tree. The ranked open findings and execution order follow in the separate plan.

| ID | Status or residual severity | Evidence and impact | Recommended remediation |
|---|---|---|---|
| Q-01 | Closed in source | Valid cold refresh stores a token, guarded by auth epoch. [Auth store](apps/web-dashboard/src/stores/auth.ts) | Keep cold-load and logout-race coverage. |
| Q-02 | Prior scheduler defect closed | Critical watermark pauses the queue and returns before normal enqueue/consolidation. Manual requeue and worker admission also check disk. [Scheduler](apps/api-server/src/transcode/worker.ts) · [Requeue](apps/api-server/src/routes/recordings.ts) | Measure physical and scratch free space separately during a backlog. |
| Q-03 | Mitigated | Projection follows SQL commit. Pending IDs and periodic SQL-driven reconciliation repair Redis and relay state. [Projection service](apps/api-server/src/cameras/provisioning.service.ts) · [Periodic reconciliation](apps/api-server/src/index.ts) | Measure time to convergence after an outage. |
| Q-04 | Partially closed | Publish persists verification metadata before rename, and restart recovery checks the candidate. Consolidation has a journal. Permanent camera purge still commits metadata deletion before relay/file cleanup. [Recovery](apps/api-server/src/transcode/enqueue.ts) · [Purge](apps/api-server/src/cameras/provisioning.service.ts) | Preserve a retriable record of pending cleanup. |
| Q-05 | Deployment-dependent | Base HLS and WHEP HTTP ports bind to loopback. Dashboard HTTP and ICE TCP/UDP are host-published. Nginx uses a redacted access log. [Compose](docker-compose.yml) · [Gateway](apps/web-dashboard/nginx.conf) | Verify external TLS and intended network reachability on the installed site. |
| Q-06 | Managed proxy hop corrected | MediaMTX forces TCP for managed rtsp-proxy sources and honors configurable transport elsewhere. [Transport selection](apps/api-server/src/mediamtx/client.ts) | Test each reader hop against its real source. |
| Q-07 | Old chart removed | API, router and stats routes omit the dedicated VMAF dashboard, probe curve and trigger. Per-recording probe history remains. [App](apps/api-server/src/app.ts) · [Stats](apps/api-server/src/routes/stats.ts) | Use probes and effective thresholds for support. |
| Q-08 | Closed in UI | Timeline includes recording pagination and event load-more. Large SQL offsets and per-record path checks still cost work. [Timeline](apps/web-dashboard/src/views/TimelineView.vue) | Measure deep history before changing query strategy. |
| Q-09 | Closed in source | The shared pool deletes known WHEP session URLs on disposal and releases them when auth is cleared. [WHEP pool](apps/web-dashboard/src/modules/whep/sharedWhepPool.ts) | Retain the final-subscriber and logout tests. |
| Q-10 | Partially mitigated | WHEP peers are pooled by root path. Per-tile HLS fallback and serialized detector calls still scale with workload. [Player](apps/web-dashboard/src/components/VideoPlayer.vue) · [Detector](services/ai-vision-worker/src/detector.py) | Measure event coverage and dropped samples before concurrency changes. |
| Q-11 | Medium, high for contract | Existing role-level reads cover broad camera/recording access. There is no per-camera policy model. This limits deployment into trust-separated operator groups. [Camera access](apps/api-server/src/routes/cameras.ts) · [Schema](apps/api-server/src/db/migrations/001_initial_schema.up.sql) | Define the product’s access model and enforce any narrower policy consistently at metadata, ticket, stream and socket boundaries. |
| Q-12 | Dial-time checks implemented | The Python proxy validates resolved addresses and connects to a validated address. [Proxy](services/media-engine/rtsp-proxy/proxy.py) | Keep API and relay policy tests aligned. |
| Q-13 | Low, high | The configuration model includes network/hardware fields whose actual behavior depends on Compose and worker consumers. sync-ntp is an offset probe. A user can infer runtime changes that the form alone does not perform. [Config schema](apps/api-server/src/config/schemas.ts) · [NTP aliases](apps/api-server/src/routes/config.ts) | Mark setting ownership and distinguish live, restart-required, diagnostic and informational values. |
| Q-14 | Documentation drift confirmed | The application removed the dedicated VMAF route. The installed worker loads v8n despite YOLO26n references in the build spec. [Router](apps/web-dashboard/src/router/index.ts) · [Provisioner](scripts/fetch-yolo-model.mjs) | Record weight digest, image ID and loaded backend when rolling out 26n. |
| Q-15 | Partially addressed | Cross-language contract fixtures now exist. [Redis wire fixtures](docs/contracts/redis-wire-fixtures.json) | Extend fixtures only when a real producer or consumer changes. |
| Q-16 | Closed in source | Direct metadata lookup hides archived cameras from viewers. Admin detail remains available. [Camera routes](apps/api-server/src/routes/cameras.ts) | Keep role-specific detail and ticket coverage. |

Two additional findings affect media quality and speed. The post-concat retry can replace the bytes that passed the full decode, and the installed libvmaf CUDA module failed on both tested encoders. Section 07 gives the measured results. The plan ranks these findings alongside purge recovery and recording-state feedback. [Implementation plan](QUANTIS_SYSTEM_IMPROVEMENT_PLAN.md)

## 19 Feature completeness matrix

| Feature | Implementation Status | Related Modules | Evidence | Limitations |
|---|---|---|---|---|
| Manual camera create/edit and enablement | Implemented | CameraFormModal, cameras router, provisioning service | POST/PATCH and root relay sync | Post-commit projection can lag until reconciliation |
| Soft archive and restore | Implemented | Provisioning, cameras UI | Archive/restore and retained history | Projection consistency needs verification |
| Permanent camera/media purge | Implemented | Provisioning, storage containment | DB cascade plus file cleanup | File cleanup is after commit |
| Logical split sensors | Implemented | Provisioning, matrix, vision | Self-FK and crop/remapped boxes | Root recording and shared media path |
| ONVIF discovery and bulk import | Implemented | Discovery, host helper, ONVIF routes/UI | Multicast, LAN scan and host cache | Network/firmware compatibility varies |
| Physical PTZ, imaging and reboot | Requires runtime verification | CameraControlPanel, ONVIF client | Admin SOAP paths and capability checks | Device SOAP capabilities and timing matter |
| WebRTC/WHEP live | Implemented | VideoPlayer, Nginx, MediaMTX | Offer/answer and ICE | Browser codec and network dependent |
| LL-HLS fallback | Implemented | VideoPlayer, hls.js, MediaMTX | Watchdog/fallback and playlist player | Browser/native codec and ticket behavior |
| Multi-camera matrix and overlays | Implemented | LiveMatrixView, VideoPlayer, socket, BboxOverlay | Grid controls and normalized box payloads | Pooled WHEP, per-tile HLS and rendering cost |
| RTSP transport selection | Implemented per hop | MediaMTX client, proxy and readers | Managed proxy paths force TCP | Downstream UDP compatibility depends on camera/network topology |
| RTMP as product ingest workflow | Not implemented | Relay config and camera schema | Camera provisioning accepts RTSP(S) | Upstream library defaults are not proof of a product feature |
| Continuous capture and orphan recovery | Implemented | Recorder, supervisor, reconciler | fMP4, ffprobe and startup recovery | Video only, cut timing depends on source |
| Hourly split-segment consolidation | Implemented | Consolidator and scheduler | FFmpeg remux and DB remap | File/DB crash consistency |
| Timeline and activity history | Implemented | TimelineView, events and recordings | Recording pagination and incremental event pages | Deep history costs include SQL offset and filesystem checks |
| Playback and MP4 download | Implemented | TimelineView, ticket helper, recordings router | Scoped tickets and HTTP byte ranges | Codec and artifact existence |
| Playback frame snapshot | Implemented | TimelineView | Canvas export with configured settings | Client-side still |
| Automatic event snapshots | Placeholder | Event schema, dedup payload | Nullable snapshot path and has_snapshot | No reachable frame-to-file writer found |
| Sampled object detection | Implemented | PyAV, YOLODetector, worker | Bounded sample queue and normalized boxes | Hardware-dependent coverage |
| TensorRT and real GPU throughput | Requires runtime verification | Detector, worker images, benchmark | Conditional engine build/cache and CUDA path | Driver, GPU, weights and memory capacity |
| Per-camera class and confidence controls | Implemented | ClassTogglePanel, cameras/socket, toggle_sync | Revisioned Redis class state | Reconciliation required after missed changes |
| Object identity tracking | Not implemented | Vision worker/detector | Per-frame boxes and cooldown only | No durable track identity |
| Physical motion / event-triggered recording | Not implemented | Recorder, ONVIF | Continuous capture and device controls | No motion subscription or trigger path |
| Event browsing and live system alerts | Partially implemented | events, gateway, telemetry stores | Persisted detections and socket warnings | No durable warning inbox/acknowledgement |
| External notifications | Not implemented | Gateway and deployment | Realtime dashboard delivery only | No mail/SMS/webhook connector |
| VMAF-gated compression and raw retirement | Implemented | BullMQ, pipeline, worker, VMAF | Probe, encode, verification, grace policy | Tested runtime qualities depend on backend |
| Storage pressure protection | Implemented with limits | Watermark, scheduler, queue worker and pipeline | Critical data-volume usage gates scratch-producing work | Separate scratch capacity and the physical WSL host need independent observation |
| Login, logout and password rotation | Implemented | Auth routes/store | Argon2, token rotation and epoch checks | Cookie policy depends on deployment |
| Browser session restoration | Implemented | Router, auth store | Valid cold refresh stores token before loading user | Full deployed browser journey outside this run |
| User provisioning and granular ACLs | Partially implemented | Seed and RBAC | Admin/viewer enforcement and initial admin | No user CRUD or per-camera ACL |
| Config, language, theme and audit | Implemented | Config store, sections, locale/theme, audit | JSON settings and audit log | Mixed live/deployment ownership |
| NTP diagnostic and clock adjustment | Partially implemented | NTP probe/config route | Reachability, offset and RTT probe | No host clock adjustment |
| Health, hardware and queue telemetry | Implemented | Stats, heartbeat, hardware monitor, recording detail | HTTP, Redis and socket metrics | Controller/worker reachability differs from media quality |
| Coordinated backups and restore rehearsal | Not implemented | Runbook and deployment | Manual DB guidance | No automated cross-store workflow found |
| Deployed capacity | Partially verified | Runtime images, service inventory, SQL and GPU | Two enabled roots, targeted synthetic GPU tests | Sustained camera, storage and queue capacity requires replay under load |

## 20 Recommendations and future roadmap

| Horizon | Recommendation | Rationale, dependencies and risks |
|---|---|---|
| First | Protect final artifact verification across retries and restore working CUDA VMAF in the worker image. | A failed quality-score backend adds repeated latency. A retry can replace the file that passed full decode. |
| Next | Baseline two-camera throughput, qualify YOLO26n in PyTorch, then roll out vision independently of codec tuning. | The plan specifies source files, evidence, acceptance and rollback. [Implementation plan](QUANTIS_SYSTEM_IMPROVEMENT_PLAN.md) |
| Medium term | Add safe isolated integration scenarios for power loss, storage pressure, relay outages, codec fallback and backup restore. Capture latency, queue age, loss and resource metrics with workload/build identifiers. | Converts operational assumptions into evidence. Use disposable storage, test credentials and a representative GPU/camera matrix. Define acceptable footage gaps and recovery objectives before testing. |
| Long term | Define media/control failure domains and any finer access boundary before scaling to multiple nodes. Evaluate shared player decode, media partitioning and queue ownership only from measured bottlenecks. | Preserves forensic integrity and access consistency as sites and users grow. Changes to routing/storage require migration and a compatibility strategy for existing camera and recording IDs. |

## 21 System mental model

A root camera is a SQL identity linked to an encrypted source. Provisioning projects that source into Redis and configures a MediaMTX path that reads through the Python proxy. The relay delivers live video to the dashboard and separately feeds the recorder and vision worker. A split camera is a logical view of that root, with its own displayed crop and detection/class context.

The recorder writes raw video and tells MySQL what files exist. Vision writes detections and activity windows and tells the dashboard what boxes to draw. The transcode worker uses those windows to choose quality samples, writes a smaller candidate where possible, and marks the quality evidence that governs raw retirement. The API reads authoritative metadata, checks media access and file containment, and serves playback bytes. Redis connects operations and realtime events. During an outage, ask which of these three states is stale or unavailable: SQL metadata, Redis coordination, or media on disk and in the relay.

## 22 Investigation coverage and limitations

| Coverage | Scope reviewed |
|---|---|
| Architecture inventory, 20–22 November | Working-tree inventory, manifests and lockfile presence, Compose base/dev, Nginx, Docker build entry points, env key names, operational scripts and CI |
| ✓ Backend | Entry, middleware, all mounted routers, auth/tickets, provisioning, ONVIF discovery/client, outbound baseline, config/audit/storage, stats, socket and Redis contracts |
| ✓ Database | Up migration chain, schema relationships/indexes, migrator and transition helper, grant provisioning, recording and event queries |
| ✓ Media | Proxy framing and lifecycle, MediaMTX paths, recorder and reconciler, capture arguments, scheduler, consolidation, probe selection, CQ/VMAF paths, encoding verification, playback and retirement |
| ✓ Vision | Python entry and health, readers, detector, model setup, slice mapping, class updates, dedup, indexing, SQL/Redis publication and telemetry |
| ✓ Dashboard | Entry and routes, layout, main views, state stores, media/config/date/i18n modules, players, controls, configuration sections/modals and test inventory |
| Existing documentation | README, architecture, build spec, runbook and historical audits describe different build dates. Current source and measured image identity take precedence. |
| Verification on 22 November | Compose validation, source gates and targeted suites in section 17. Worker/recorder binary versions, GPU and vision dependencies, aggregate SQL settings/history, model digests and isolated media/model runs in sections 02, 07 and 13. |
| Deferred | Sustained production queue/camera benchmark, labeled surveillance accuracy, TensorRT export, full CI/browser journey, power-loss/restore drill and deployment-specific TLS verification. |
| Data boundary | GPU media tests used generated video. Detector checks used a blank frame and the image packaged with Ultralytics. Production observations used service metadata, selected settings, aggregate counts and startup messages. |

The architecture inventory covers the working tree. The runtime results identify specific images and test inputs. Production timings, accuracy and camera capacity require the workload described in the [improvement plan](QUANTIS_SYSTEM_IMPROVEMENT_PLAN.md).


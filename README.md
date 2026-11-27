<div align="center">

<img src="docs/assets/quantis_transparent.png" alt="Quantis Logo" width="180"/>

# Quantis VMS
### Offline-Capable AI Video Management System with VMAF-Gated NVENC Compression

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-1d5bbf.svg)](https://www.typescriptlang.org/)
[![Vue 3](https://img.shields.io/badge/Vue-3.5-1c743e.svg)](https://vuejs.org/)
[![NVIDIA CUDA](https://img.shields.io/badge/NVIDIA-CUDA_12.4-76B900.svg)](https://developer.nvidia.com/cuda-toolkit)
[![License](https://img.shields.io/badge/License-AGPL--3.0-b5421b.svg)](LICENSE)

*Zero-CPU Fragmented MP4 Capture · Sub-Second YOLO26n Class Filtering · AI-Guided VMAF-Verified AV1/HEVC Compression · Hardened LAN Appliance*

</div>

---

## Key Capabilities

- **Zero-CPU Crash-Safe RTSP Capture**: Pulls each camera stream once through `rtsp-proxy` + `MediaMTX` into fragmented MP4 segments (`frag_keyframe+empty_moov+default_base_moof`) playable immediately while recording and automatically reconciled after crashes (`D-006`).
- **Real-Time YOLO26n Vision & Forensic Activity Indexing**: Runs CUDA/TensorRT inference at configurable FPS, streams live bounding boxes over authenticated Socket.IO rooms, supports `< 1s` per-camera COCO class toggling without model reload, and indexes 20-second weighted activity windows.
- **AI-Guided, VMAF-Verified NVENC Compression**:
  - Selects peak forensic activity windows per chunk and runs 8-bit parity CQ bisection (`18..48`) using `libvmaf_cuda` (with automatic CPU `libvmaf` fallback) to meet perceptual targets (`Mean >= 85.0`, `P25 >= 81.0`).
  - Enforces a 5-point verification contract (`ffprobe`, per-chunk frame parity within `2 * chunks` frames, exact 0-tolerance full-decode frame verification via `verifyDecodeIntegrity`, sample VMAF re-check, and size reduction) before any raw segment becomes eligible for post-grace cleanup.
- **Hardened Security Architecture**: AES-256-GCM encrypted camera credentials at rest, short-lived `sessionGen`-bound media/stream tickets, `HttpOnly; SameSite=Strict` refresh cookies with CSRF protection, DNS-pinned SSRF & bounded safe XML guards on ONVIF/RTSP endpoints, `/data` `realpath` storage sandboxing, and self-hosted fonts for air-gapped LAN operation.
- **Accessible Bilingual Console (`ID` / `EN`)**: Responsive desktop/mobile Vue 3 interface (`Live Matrix`, `Forensic Playback`, `System Monitor`, `Processing Queue`, and admin-only `System Configuration`) verified to WCAG 2.1 AA contrast (`0` `axe-core` violations in light and dark themes).

---

## Architecture Overview

| Service | Container | Exposure (Prod `docker-compose.yml`) | Role |
| :--- | :--- | :--- | :--- |
| **Web Dashboard** | `vms-web-dashboard` | `:8080` (HTTP + Reverse Proxy) | Nginx SPA host, CSP/security headers, `/api`, `/socket.io`, `/stream` proxy |
| **MediaMTX** | `vms-mediamtx` | `:8888` (HLS), `:8889` / `:8189` (WHEP/ICE) | Low-latency WebRTC WHEP & LL-HLS relay with webhook ticket auth |
| **API Server** | `vms-api-server` | Internal (`vms-net`) | Express 5 REST API, Socket.IO gateway, migrations, RBAC, config & audit |
| **RTSP Proxy** | `vms-rtsp-proxy` | Internal (`vms-net`) | Decrypts camera credentials from Redis; handles RTSP/RTSPS Basic & Digest auth |
| **Recorder** | `vms-recorder` | Internal (`vms-net`) | Supervised FFmpeg `-c copy` segmenter & startup crash reconciler |
| **Transcode Worker** | `vms-transcode-worker` | Internal (`vms-net`, GPU) | BullMQ v6 CQ bisection, NVENC AV1/HEVC encode, 5-point VMAF verification |
| **AI Vision Worker** | `vms-ai-vision-worker` | Internal (`vms-net`, GPU) | Python 3.12 PyAV + YOLO26n CUDA/TensorRT inference & NVML telemetry |
| **MySQL 8.4** | `vms-mysql` | Internal (`vms-net`) | UTC transactional store with least-privilege per-service DB accounts |
| **Redis 7.4** | `vms-redis` | Internal (`vms-net`) | Authenticated (`--requirepass`) BullMQ broker, pub/sub bus, and rate-limit store |

*(For local host development, `docker-compose.dev.yml` binds MySQL, Redis, API, and RTSP ports strictly to `127.0.0.1`.)*

---

## Quick Start

### 1. Prerequisites
- Docker Engine + Docker Compose v2, NVIDIA Driver (`>= 550`) + NVIDIA Container Toolkit (for GPU NVENC/`libvmaf_cuda`/CUDA).
- Node.js 22 LTS + `pnpm` 10+, and `uv` (Python 3.12) for local development/testing.

### 2. Initialize Secrets, Model Weights & Build
```bash
# Generate cryptographically random secrets in .env
pnpm env

# Fetch and SHA-256 verify yolo26n.pt into ./data/models/
node scripts/fetch-yolo-model.mjs

# Install dependencies and verify build
pnpm install --frozen-lockfile
pnpm build
```

### 3. Start Quantis
```bash
docker compose up -d
```
Open **`http://localhost:8080`**. On first boot with an empty database (when `INITIAL_ADMIN_PASSWORD` is unset), `vms-api-server` writes the generated initial `admin` password to `/data/.initial_admin_password` (`0600`); rotate it immediately under **Configuration -> Security & Audit**.

---

## Verification & Quality Gates

```bash
pnpm lint                                                     # ESLint (TS/Vue) + Ruff (Python 3.12)
pnpm typecheck                                                # tsc --noEmit + vue-tsc --noEmit
pnpm test                                                     # Vitest (API, Recorder, Web) + Pytest (AI & RTSP Proxy)
node scripts/scan-secrets.mjs                                 # Cleartext credential & key leak gate
node scripts/check-i18n.mjs                                   # Strict EN/ID key, placeholder & template literal gate
node scripts/check-design-tokens.mjs                          # Flat Quantis token & anti-slop CSS gate
pnpm --filter @vms/web-dashboard exec playwright test         # Chromium + 360px Mobile E2E & WCAG AA axe-core audit
node scripts/security-audit.mjs                               # Spec §10 security & dependency audit verifier
```

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/RUNBOOK.md`](docs/RUNBOOK.md), [`docs/DECISIONS.md`](docs/DECISIONS.md), and [`docs/VMS_BUILD_SPEC.md`](docs/VMS_BUILD_SPEC.md) for detailed design specifications and operational procedures.

---

## Licensing & Legal Compliance

- **Ultralytics YOLO (`AGPL-3.0`)**: The AI Vision Worker uses Ultralytics YOLO26n under the [GNU Affero General Public License v3.0 (AGPL-3.0)](https://www.gnu.org/licenses/agpl-3.0.html). Network-accessible deployments or modifications must comply with AGPL-3.0 source availability requirements (or hold a separate commercial license from Ultralytics).
- **FFmpeg Nonfree Local Build (`--enable-nonfree`)**: Building `apps/api-server/Dockerfile.worker` (and legacy `services/media-engine/Dockerfile.ffmpeg`) with `--enable-nonfree` (linking NVIDIA CUDA/NVENC headers alongside `libvmaf_cuda`) produces binaries that are **non-redistributable**. Build these images locally on the target host and never publish compiled `--enable-nonfree` FFmpeg images to public registries.

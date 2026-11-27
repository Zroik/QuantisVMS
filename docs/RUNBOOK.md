# Quantis Operations Runbook

This runbook documents deployment, secret rotation, MySQL backup/restore, GPU verification, storage watermark handling, and incident recovery for Quantis VMS.

---

## 1. Initial Provisioning & Service Management

### First-Time Setup
```bash
# 1. Generate strong random secrets in .env (refuses to overwrite without --force)
pnpm env

# 2. Download and SHA-256 verify YOLO26n weights into ./data/models/yolo26n.pt
node scripts/fetch-yolo-model.mjs

# 3. Install dependencies and build workspace bundles
pnpm install --frozen-lockfile
pnpm build

# 4. Launch production stack (Nginx :8080 and WebRTC ICE :8189 published; MediaMTX HLS :8888 / WHEP :8889 bound to 127.0.0.1)
docker compose up -d
```

On Windows hosts, `start-vms.bat` launches the singleton host RAM/ONVIF publisher (tracked via `.vms-host-publisher.pid`) and starts Docker Compose. `stop-vms.bat` stops the tracked publisher, runs `docker compose down`, and shuts down WSL2.

### Full factory reset

Use **Reset system settings** in Configuration → Security & Audit to restore global settings. The adjacent **Full factory reset** button prepares a host command after you choose how to handle footage and type the confirmation. Copy the command before stopping Quantis with `stop-vms.bat`, then run it in the installation folder on the host. You can also stop Quantis and open `reset-vms.bat` on the Windows host to use the standalone confirmation window.

- Choose **Keep video in a separate archive** and type `RESET QUANTIS` to preserve video files under a new `quantis-video-archive-*` directory next to `data`. The fresh installation starts with an empty recordings library. The archive retains the original directory layout and can be accessed directly.
- Choose **Permanently delete video** and type `RESET QUANTIS AND DELETE VIDEO` to remove video in the active `data` directory along with other local app files. Existing archives and backups outside that directory are independent.

The full reset replaces the active Compose project's MySQL, Redis, and transcode scratch volumes. Accounts, cameras, settings, SQL history and ID sequences, and the job queue are initialized fresh on startup. The launcher provisions the model and uses the installation's existing `.env` and bootstrap credentials. Software images and deployment secrets remain available for reuse. This operation removes active application data through Docker and the filesystem. It provides no physical disk erasure.

If reset stops partway through, leave Quantis stopped and inspect `.quantis-reset-in-progress` and any archive before recovering or retrying. The starter blocks while the staging directory exists. Run the tool from the installation checkout that owns the Compose project and `./data`.

### Health & Readiness Checks
```bash
# Container states and healthchecks across all 9 services
docker compose ps

# Liveness & full dependency readiness (MySQL + Redis + MediaMTX) via Nginx :8080
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
```

---

## 2. Database Backup & Restore (MySQL 8.4)

### Full Consistent Backup
```bash
set -a; . ./.env; set +a
mkdir -p ./backups
BACKUP_FILE="./backups/vms_backup_$(date -u +%Y%m%dT%H%M%SZ).sql"

docker exec -e MYSQL_PWD="${MYSQL_ROOT_PASSWORD}" vms-mysql mysqldump \
  -u root \
  --single-transaction \
  --quick \
  --routines \
  --triggers \
  "${MYSQL_DATABASE:-vms_db}" > "${BACKUP_FILE}"
```

### Restore Procedure
```bash
set -a; . ./.env; set +a
docker compose stop api-server recorder transcode-worker ai-vision-worker

docker exec -i -e MYSQL_PWD="${MYSQL_ROOT_PASSWORD}" vms-mysql \
  mysql -u root "${MYSQL_DATABASE:-vms_db}" < "${BACKUP_FILE}"

docker compose start api-server recorder transcode-worker ai-vision-worker
```

---

## 3. Credential & Secret Rotation

1. **Administrator Password Rotation**:
   - Sign in as `admin`, open **Configuration -> Security & Audit**, and submit **Rotate Administrator Password**.
   - Quantis hashes the new password with `argon2id` (`64 MiB`), increments `sessionGen`, disconnects other active Socket.IO sessions, and revokes prior refresh tokens while keeping the current session active.
2. **JWT Secret Rotation (`JWT_SECRET`)**:
   - Update `JWT_SECRET` (`>= 32` random bytes) in `.env` and run `docker compose up -d api-server transcode-worker`. All active browser sessions and media tickets re-authenticate cleanly.
3. **Camera Credential Key (`CREDENTIAL_KEY`)**:
   - `CREDENTIAL_KEY` encrypts `cameras.rtsp_url_enc` and `cameras.onvif_pass_enc` (AES-256-GCM). Keep a secure offline backup of `.env`; if rotated, re-enter camera RTSP/ONVIF credentials in **Configuration -> Cameras & ONVIF** so ciphertexts are re-encrypted under the new key and republished to `rtsp-proxy`.

---

## 4. NVIDIA GPU, NVENC & `libvmaf_cuda` Maintenance

### Building the Local CUDA FFmpeg Image (Spec Â§2 E19)
```bash
docker build -f apps/api-server/Dockerfile.worker --target ffmpeg-cli -t vms-ffmpeg-cuda:9.1 .
docker run --rm --gpus all --entrypoint /usr/local/bin/check-ffmpeg.sh vms-ffmpeg-cuda:9.1
```
*(Reminder: `--enable-nonfree` binaries link NVIDIA headers + `libvmaf_cuda` and must never be pushed to public registries.)*

### Diagnosing GPU / NVENC Fallbacks
- **Symptom**: Transcode jobs report CPU `libvmaf` scoring instead of `libvmaf_cuda`.
  - Run `docker exec vms-transcode-worker nvidia-smi` to verify NVIDIA Container Toolkit passthrough.
  - Check `docker compose logs transcode-worker` for `[VMAF CUDA Warning]` timeouts; the worker automatically falls back to CPU `libvmaf` for that segment without failing the job.
- **Symptom**: TensorRT engine rebuilds on `ai-vision-worker` startup.
  - Expected after a GPU driver, TensorRT, or Ultralytics upgrade: `detector.py` validates a SHA-256 hardware/version `.meta.json` sidecar and automatically rebuilds stale `.engine` artifacts.

---

## 5. Storage Watermarks & Forensic Data Safety

- **High Watermark (`highWatermarkPct`, default `80â€“85%`)**:
  - `watermark.ts` enqueues eligible `RAW` recordings oldest-first immediately, bypassing `compressionDelayHours` to reclaim space safely through verified compression.
- **Critical Watermark (`criticalWatermarkPct`, default `90â€“95%`)**:
  - Emits a `critical` `system:alert` banner to connected operators and pauses new transcode scratch writes so `/data/tmp` cannot exhaust the volume.
  - **Hard Guardrail**: Unverified `RAW` recordings (`verified_at IS NULL`) are **never** deleted automatically, even at critical disk usage. Operators should expand `/data` storage, archive verified segments, or explicitly purge decommissioned test cameras (`DELETE /api/cameras/:id?purgeMedia=true`).

---

## 6. Production TLS Termination & Port Isolation

`web-dashboard` (Nginx) listens on plain HTTP `:8080` inside the Compose network. In production, terminate TLS on an upstream reverse proxy (Caddy, Nginx, or Traefik) on the host or ingress edge and keep internal media signaling ports isolated:

1. **Loopback-bind the dashboard gateway in `.env`**:
   - Set `WEB_PORT=127.0.0.1:8080` so `docker-compose.yml` publishes `127.0.0.1:8080:8080` instead of `0.0.0.0:8080`.
   - `mediamtx` HLS (`8888`) and WHEP (`8889`) HTTP endpoints are already bound strictly to `127.0.0.1` in `docker-compose.yml`; browser playback routes exclusively through the single-origin Nginx gateway (`/stream/hls/` and `/stream/webrtc/`). Only `8189/udp` and `8189/tcp` remain published for WebRTC ICE media transport.
2. **Enable `COOKIE_SECURE=true` and `HTTPS` origin in `.env`**:
   - Set `WEB_ORIGIN=https://<your-domain>` and `COOKIE_SECURE=true` before running `docker compose up -d`.
   - When `NODE_ENV=production` (set in `docker-compose.yml`) and `COOKIE_SECURE=true`, `api-server` issues `__Secure-refreshToken` with `HttpOnly; Secure; SameSite=Strict; Path=/api/auth`.
   - Leave `COOKIE_SECURE=false` only when serving plain HTTP on `localhost` / trusted LAN development, because browsers reject `Secure` cookies over non-HTTPS connections (except `localhost` in some engines).
3. **Upstream reverse proxy headers & ticket log redaction**:
   - Configure the TLS terminator to forward `Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto` (`https`), and WebSocket `Upgrade` / `Connection` headers to `127.0.0.1:8080`.
   - Quantis Nginx forwards `X-Forwarded-Proto` to `api-server` and `mediamtx`, emits `Strict-Transport-Security` only when `X-Forwarded-Proto` is `https`, and redacts `?ticket=...` query parameters (`ticket=[REDACTED]`) in `quantis_redacted` access logs. Ensure any upstream TLS proxy access log also omits or redacts query strings on `/stream/` and `/api/recordings/`.

   Example Caddy snippet:
   ```caddyfile
   vms.example.com {
       reverse_proxy 127.0.0.1:8080
   }
   ```

   Example host Nginx snippet:
   ```nginx
   server {
       listen 443 ssl http2;
       server_name vms.example.com;

       location / {
           proxy_pass http://127.0.0.1:8080;
           proxy_http_version 1.1;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection "upgrade";
           proxy_set_header Host $host;
           proxy_set_header X-Real-IP $remote_addr;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
       }
   }
   ```

---

## 7. Image Rebuilds, Buildx & Storage Safety

### Rebuilding Images
- Default start (`start-vms.bat`) runs `docker compose up -d` and reuses existing images.
- After code or dependency changes run `start-vms.bat --build` (equivalent to `docker compose up -d --build`). The `transcode-worker` image is built from `apps/api-server/Dockerfile.worker`; Compose names it automatically, so no pinned `image:` tag overrides a rebuild.
- Dockerfiles use `pnpm install --frozen-lockfile`; update `pnpm-lock.yaml` together with any `package.json` change or the build fails.
- Validate Compose syntax without touching containers: `docker compose config --quiet`.
- Docker Buildx: if the build cache grows large, `docker buildx du` shows usage. Prune only build cache (`docker buildx prune`), never volumes.

### Transcode Tuning
- `MAX_CHUNKS_PER_RECORDING` (default 12) caps chunk splitting per recording; `TRANSCODE_SCRATCH_DIR` optionally moves scratch files.

### Storage Safety
- Never delete anything under `./data` by hand and never run `docker volume prune`, `docker rm -v`, or `docker compose down -v`; they destroy recordings and MySQL data.

### WSL2 Offline Maintenance
1. Stop the stack cleanly (`docker compose stop`) during a maintenance window.
2. Run `wsl --shutdown` and compact the VHDX only while Docker is stopped.
3. Restart with `start-vms.bat` and confirm health via `/readyz` on `:8080`.

# Quantis Operations Runbook

This runbook documents deployment, secret rotation, MySQL backup/restore, GPU verification, storage watermark handling, and incident recovery for Quantis VMS.

---

## 1. Initial Provisioning & Service Management

### First-Time Setup
```bash
# 1. Generate strong random secrets in .env (refuses to overwrite without --force)
pnpm env

# 2. Download and SHA-256 verify YOLOv8n weights into ./data/models/yolov8n.pt
node scripts/fetch-yolo-model.mjs

# 3. Install dependencies and build workspace bundles
pnpm install --frozen-lockfile
pnpm build

# 4. Launch production stack (only Nginx :8080 and MediaMTX WHEP/HLS ports published)
docker compose up -d
```

On Windows hosts, `start-vms.bat` launches the singleton host RAM/ONVIF publisher (tracked via `.vms-host-publisher.pid`) and starts Docker Compose. `stop-vms.bat` stops the tracked publisher PID and runs `docker compose down` **without** shutting down WSL2.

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

### Building the Local CUDA FFmpeg Image (Spec §2 E19)
```bash
docker build -f services/media-engine/Dockerfile.ffmpeg -t vms-ffmpeg-cuda:8.1 .
docker run --rm --gpus all --entrypoint /usr/local/bin/check-ffmpeg.sh vms-ffmpeg-cuda:8.1
```
*(Reminder: `--enable-nonfree` binaries link NVIDIA headers + `libvmaf_cuda` and must never be pushed to public registries.)*

### Diagnosing GPU / NVENC Fallbacks
- **Symptom**: `/vmaf` Telemetry Center badge shows `CPU Reference` instead of `CUDA Accelerated`.
  - Run `docker exec vms-transcode-worker nvidia-smi` to verify NVIDIA Container Toolkit passthrough.
  - Check `docker compose logs transcode-worker` for `[VMAF CUDA Warning]` timeouts; the worker automatically falls back to CPU `libvmaf` for that segment without failing the job.
- **Symptom**: TensorRT engine rebuilds on `ai-vision-worker` startup.
  - Expected after a GPU driver, TensorRT, or Ultralytics upgrade: `detector.py` validates a SHA-256 hardware/version `.meta.json` sidecar and automatically rebuilds stale `.engine` artifacts.

---

## 5. Storage Watermarks & Forensic Data Safety

- **High Watermark (`highWatermarkPct`, default `80–85%`)**:
  - `watermark.ts` enqueues eligible `RAW` recordings oldest-first immediately, bypassing `compressionDelayHours` to reclaim space safely through verified compression.
- **Critical Watermark (`criticalWatermarkPct`, default `90–95%`)**:
  - Emits a `critical` `system:alert` banner to connected operators and pauses new transcode scratch writes so `/data/tmp` cannot exhaust the volume.
  - **Hard Guardrail**: Unverified `RAW` recordings (`verified_at IS NULL`) are **never** deleted automatically, even at critical disk usage. Operators should expand `/data` storage, archive verified segments, or explicitly purge decommissioned test cameras (`DELETE /api/cameras/:id?purgeMedia=true`).

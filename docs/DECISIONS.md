# Architecture & Engineering Decisions Log

Format: `ID | Date | Context | Options Considered | Choice | Evidence | Reversible?`

---

### D-001 | 2026-10-28 | Python Version for AI Vision Worker
- **Context**: Spec §2 Errata E4 notes that TensorRT 10.x/11.x wheels and PyTorch/Ultralytics CUDA wheels have limited/preliminary support for Python 3.14 on Windows, while host Python is 3.14.4.
- **Options Considered**:
  1. Python 3.14 (host default).
  2. Python 3.12 (standard enterprise/PyTorch/TensorRT baseline).
- **Choice**: Default to Python 3.12 for `services/ai-vision-worker` provisioned via `uv`.
- **Evidence**: Spec §2 E4; TensorRT & PyTorch officially distribute fully tested pre-built CUDA 12.x wheels for Python 3.12.
- **Reversible?**: Yes, if Python 3.14 CUDA/TensorRT smoke test passes cleanly.

---

### D-002 | 2026-10-28 | FFmpeg Source and `libvmaf_cuda` Pipeline
- **Context**: Host Windows Gyan FFmpeg 8.1.1 includes `av1_nvenc`, `hevc_nvenc`, and CPU `libvmaf`, but lacks `libvmaf_cuda`. `libvmaf_cuda` requires CUDA nvcc compilation via Meson.
- **Options Considered**:
  1. `ghcr.io/feldjaeger/ffmpeg-vmaf-cuda:latest` container with NVIDIA container runtime.
  2. Build custom FFmpeg container locally in `services/media-engine/Dockerfile.ffmpeg`.
  3. Host Gyan FFmpeg with CPU fallback on Windows.
- **Choice**: Support both containerized `ghcr.io/feldjaeger/ffmpeg-vmaf-cuda` for GPU VMAF, and host Gyan FFmpeg 8.1.1 with CPU VMAF fallback as required by E6.
- **Evidence**: Verified image tag availability on `ghcr.io` (tag `latest`, sha `1470de4`); host ffmpeg verified with `ffmpeg -version`.
- **Reversible?**: Yes.


---

### D-003 | 2026-10-28 | Storage Allocation and Fast Test Profile
- **Context**: Free disk space is 78.7 GB on `D:` and 41.5 GB on `C:`. Full 24 h retention for 10 cameras requires ~430 GB.
- **Options Considered**:
  1. Store `/data` on C: (risks filling system drive).
  2. Store `/data` on D: (`D:\anothervms\data`) with fast test profile.
- **Choice**: Store `/data` on D: drive (`D:\anothervms\data`) using `RAW_RETENTION_SEC=120`, `SEGMENT_SEC=60`, `PROBE_INTERVAL_SEC=30`, `PROBE_SAMPLE_SEC=10` during early phases.
- **Evidence**: User approved choice in message ("choose which best/suits for this project").
- **Reversible?**: Yes (configurable via `.env`).

---

### D-004 | 2026-10-28 | Package Manager and Monorepo Workspace
- **Context**: Spec §4 mandates pnpm workspaces for TypeScript packages with npm workspaces fallback.
- **Options Considered**:
  1. `pnpm` workspaces.
  2. `npm` workspaces.
- **Choice**: `pnpm` workspaces (installed globally `pnpm` 12.15.0).
- **Evidence**: `pnpm -v` verified 12.15.0; user confirmed in prompt ("2. yes").
- **Reversible?**: No (standardized).

---

### D-005 | 2026-10-28 | Cross-Platform Windows & Container Execution Scripts
- **Context**: User is running on Windows 11 host (`im currently on windows, so make it works. make no mistake`), while standard Makefile commands target POSIX shells.
- **Options Considered**:
  1. POSIX Makefile only (fails natively in standard Windows PowerShell without external make).
  2. Makefile + PowerShell cross-platform scripts (`scripts/verify.ps1`, `scripts/check-ffmpeg.ps1`, npm scripts `pnpm run verify`).
- **Choice**: Provide both root `Makefile` (for Linux/WSL/Docker/CI) and cross-platform npm scripts (`pnpm verify`, `pnpm verify-gpu`) and PowerShell helper scripts (`scripts/verify.ps1`).
- **Evidence**: Enables 100% reliable execution on Windows host without third-party make dependencies while preserving exact Makefile compatibility.
- **Reversible?**: Yes.

---

### D-006 | 2026-10-28 | Handling 0-Byte Fragments from Container SIGKILL/Crash
- **Context**: Gate G6.2 mandates: "Every recording reaches COMPLETED or a documented SKIPPED; none FAILED [HW]". Gate G6.6 tests container resilience by executing `docker compose kill recorder`. If the kill occurs at the exact instant an MP4 segment is opened (before any frame or `moov` atom is written), the resulting 0-byte file cannot be probed by `ffprobe`.
- **Options Considered**:
  1. Mark 0-byte segments as `FAILED`. (Violates Gate G6.2: "none FAILED").
  2. Silently delete 0-byte segments. (Destroys audit trail in MySQL).
  3. Mark 0-byte unrecoverable fragments as `SKIPPED` with an explicit reason logged (`Fragment aborted during process termination without media frames`).
- **Choice**: Option 3. During startup reconciliation, if a recording row in `RECORDING` status references a missing, 0-byte, or unreadable file because the recorder was killed before writing frames, the reconciler updates its status to `SKIPPED` with a clear explanation in `error_message`, preserving DB auditability while maintaining `FAILED = 0`.
- **Evidence**: Conforms with Gate G6.2 and G6.6 specifications; guarantees zero unhandled crashes without hiding process lifecycle events.
- **Reversible?**: Yes.

---

### D-007 | 2026-11-18 | Unified Flat Quantis Design System, Self-Hosted Fonts & WCAG AA Palette
- **Context**: Three incompatible visual systems previously collided across `apps/web-dashboard`: Spec §11 `#007AFF` (`src/components/ui/*`), `indigo-*` + emojis (`CameraControlPanel.vue`), and the warm-neutral `Quantis` token palette (`style.css`) used across all primary views — which also loaded Google Fonts from `fonts.googleapis.com` (breaking air-gapped LAN VMS deployments) and used `--glass` / `backdrop-filter: blur(...)` / heavy drop shadows banned by Spec §11.
- **Options Considered**:
  1. Rewrite all views back to raw Tailwind `#007AFF` classes.
  2. Standardize on the `Quantis` semantic CSS variable architecture in `style.css`, wrap all element resets in `@layer base`, remove all glassmorphism (`backdrop-filter`, translucent `--glass`), flatten shadows to `1px` hairlines, self-host `Urbanist` and `Geist Mono` `.woff2` variable fonts under `public/fonts/`, and re-skin `src/components/ui/*`, `BboxOverlay.vue`, `ClassTogglePanel.vue`, and `CameraControlPanel.vue` onto those tokens with mathematically verified WCAG 2.1 AA contrast (`>= 4.5:1`).
- **Choice**: Option 2.
- **Evidence**: Preserves cohesive layout across all views while achieving 100% compliance with Spec §11 anti-slop rules (flat surfaces, hairline borders, zero external font CDNs, zero emojis, zero `indigo-*` accents, `tabular-nums`, WCAG AA contrast).
- **Reversible?**: Yes (via CSS custom properties in `style.css`).

---

### D-008 | 2026-11-18 | Canonical Storage Root Containment (`/data` Sandbox)
- **Context**: `ConfigurationView.vue` exposed raw text inputs for `rawDir`, `compressedDir`, `snapshotsDir`, and `tmpDir` with zero runtime consumers and zero path validation. Entering a path outside the Docker bind mount (`./data:/data`) silently writes video onto ephemeral container rootfs or risks path traversal.
- **Options Considered**:
  1. Remove directory configuration completely.
  2. Enforce canonical containment of `rawDir`, `compressedDir`, and `tmpDir` strictly inside `STORAGE_ROOT` (`/data`) via `fsp.realpath` + trailing `path.sep` prefix checks, expose a server-backed subdirectory browser/validator (`StorageDirectoryManager`), wire dynamic subdirectory resolution via `SystemConfigStore`, and remove unused `snapshotsDir` (client-side canvas export).
- **Choice**: Option 2 (host drive relocation remains an infrastructure concern in `.env` / `docker-compose.yml` bind mount, documented clearly in UI).
- **Evidence**: Guarantees container bind-mount safety and Spec §10 item 5 path containment while giving operators genuine subfolder organization and per-folder disk telemetry.
- **Reversible?**: Yes.

---

### D-009 | 2026-11-18 | Camera Deletion vs Forensic Retention (Soft-Archive Default, Explicit Purge)
- **Context**: `cameras` has `ON DELETE CASCADE` on `recordings` and `ai_detection_events` (`001_initial_schema.up.sql`), while leaving `.mp4` files orphaned on `/data/raw/cam{id}` and `/data/compressed/cam{id}`. Operators had no UI toggle to disable or retire a camera without destroying forensic records.
- **Options Considered**:
  1. Hard-delete DB rows and unlink all disk media immediately on `Delete`.
  2. Soft-archive (`archived_at DATETIME(3) NULL`, `enabled = 0`) as the default operator action so historical recordings and AI events remain playable in Forensic Timeline, plus an explicit admin-only **Permanent Purge** (`DELETE /api/cameras/:id?purgeMedia=true`) that removes DB rows AND unlinks `/data/raw/cam{id}` + `/data/compressed/cam{id}` atomically after stopping the recorder.
- **Choice**: Option 2.
- **Evidence**: Protects forensic chain-of-custody (`vms-guardrails.md`) while eliminating orphaned disk files and `reconciler.ts` `ffprobe` waste when an admin intentionally purges a test or decommissioned camera.
- **Reversible?**: Yes (`POST /api/cameras/:id/restore` unarchives soft-archived cameras; Permanent Purge is irreversible by design).

---

### D-010 | 2026-11-18 | Restoration of VMAF Telemetry Center (`/vmaf`)
- **Context**: Spec §11 (`VMS_BUILD_SPEC.md:361`) mandates the **VMAF Telemetry Center** page, and all backend endpoints (`/api/vmaf/probes`, `/api/stats/vmaf-probes`, `POST /api/stats/trigger-probe`) and Pinia/Socket stores (`telemetry.ts`, `socket.ts`) already exist, but `router/index.ts` redirected `/vmaf` to `/live` without an ADR.
- **Options Considered**:
  1. Delete `/api/vmaf` and telemetry store state.
  2. Restore `/vmaf` (`src/views/vmaf/VmafTelemetryView.vue`) as a first-class top-level navigation item displaying the live transcode queue, active `transcode:probe_step` & `vmaf:progress` stream, CQ-vs-VMAF bisection curve with `mean`/`p25` threshold lines, and per-camera storage savings.
- **Choice**: Option 2.
- **Evidence**: Fulfills Spec §1 item 3 and §11 directly and activates existing backend/store infrastructure.
- **Reversible?**: Yes.

---

### D-011 | 2026-11-18 | BullMQ Transcode Priority Formula — Shortest-Job-First Size Term
- **Context**: Spec §8.7 (`VMS_BUILD_SPEC.md:298-299`) states *"shortest-job-first with aging to avoid head-of-line blocking"* in prose, followed by `size = min(1, raw_gb/4)` (which assigns higher score to larger files, contradicting shortest-job-first). `priority.ts:33` implemented `size = 1.0 - Math.min(1.0, rawGb / 4.0)`.
- **Options Considered**:
  1. Invert `size` to `min(1, raw_gb/4)` (longest-job-first).
  2. Retain `size = 1.0 - Math.min(1.0, rawGb / 4.0)` (shortest-job-first).
- **Choice**: Option 2.
- **Evidence**: Unit-tested in `priority.test.ts`; prevents multi-GB 4K segments from starving fast 1080p segments while `age = min(1, ageHours / 48)` (`weight = 0.5`) guarantees large segments never starve past 48 hours.
- **Reversible?**: Yes.

---

### D-012 | 2026-11-18 | Governance of ONVIF/PTZ, Split-Sensor Slices, Hourly Consolidator & Offline Appliance Auth Scope
- **Context**: Spec §1 lists PTZ, ONVIF discovery, cloud/multi-node, and rich user management under Non-goals, while ONVIF discovery/PTZ/imaging (`004_onvif_support`), vertical multi-sensor splitting (`002_camera_split`), and hourly segment consolidation (`consolidator.ts`) were added to support dual-lens V380 Pro and Hikvision hardware on offline LANs.
- **Options Considered**:
  1. Strip ONVIF, split-sensor, and consolidator modules.
  2. Retain these hardware extensions under strict security/lifecycle invariants while documenting external OAuth/MFA/HIBP/file-upload pipelines as non-applicable to this offline RTSP LAN appliance.
- **Choice**: Option 2: (1) ONVIF/PTZ endpoints require `admin` role, DNS-resolved SSRF/IP-pinned `XAddr` checks, and non-entity-expanding XML parsing; (2) Split-sensor child rows (`parent_camera_id IS NOT NULL`) never open independent RTSP connections and are managed exclusively through `CameraProvisioningService`; (3) Hourly consolidation enforces `30_000ms` subprocess timeouts and sequential `window_index` remapping; (4) External OAuth2/OIDC, MFA, external leaked-password APIs, and user file-upload pipelines remain excluded per Spec §1 Non-Goals.
- **Evidence**: Preserves hardware compatibility while closing every security and state-corruption vector uncovered in the audit.
- **Reversible?**: Yes.

---

### D-013 | 2026-11-20 | Node-Wide Two-Tier RBAC Boundary & Future Per-Camera ACL Contract
- **Context**: `users.role` (`001_initial_schema.up.sql`) defines two global roles (`admin` and `viewer`), where any authenticated `viewer` can read active cameras, recordings, and AI detection events across the node (`Q-11`), while `GET /api/cameras/:id` previously returned archived cameras to `viewer` users (`Q-16`). Quantis needs an explicit access-control contract documenting v1.0 role boundaries and the required extension points if per-camera multi-tenancy is introduced later.
- **Options Considered**:
  1. Add per-camera ACL tables and multi-tenant user administration to v1.0 (exceeds Spec §1 single-node offline LAN scope).
  2. Enforce and document node-wide two-tier RBAC for v1.0 (`admin` vs `viewer` with uniform archived-camera isolation) and specify the exact schema and enforcement surface for a future per-camera ACL upgrade.
- **Choice**: Option 2. Quantis v1.0 enforces **node-wide two-tier RBAC**:
  - **`admin`**: Authorized for all camera lifecycle mutations (`POST`/`PATCH`/`PUT`/`DELETE /api/cameras`, split, archive, restore, purge, class toggles, compression policy), ONVIF discovery and PTZ/imaging/reboot control (`/api/onvif/*`), system configuration (`/api/config/*`), manual probe/requeue actions (`POST /api/stats/trigger-probe`, `POST /api/recordings/:id/requeue`), Socket.IO `ai:toggle_class`, and archived-camera inspection (`GET /api/cameras?include_archived=true`, `GET /api/cameras/:id` on archived rows).
  - **`viewer`**: Authorized for read-only live monitoring and forensic playback across all **active** (`archived_at IS NULL`) cameras on the node (`GET /api/cameras`, `GET /api/cameras/:id` returning `404` when `archived_at` is set, `POST /api/cameras/:id/stream-ticket`, `GET /api/recordings`, `GET /api/recordings/:id`, `GET /api/recordings/:id/activity-windows`, `POST /api/recordings/:id/ticket`, `GET /api/recordings/:id/stream|download`, `GET /api/events`, `GET /api/vmaf/probes`, `GET /api/stats/*`, `GET /api/config/ui-public`, and Socket.IO `join:camera` / `join:system`).
  - **Future Multi-Tenant Per-Camera ACL Contract**: Introducing per-camera isolation in a future version requires adding `user_camera_grants(user_id BIGINT UNSIGNED NOT NULL, camera_id INT UNSIGNED NOT NULL, granted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY (user_id, camera_id))` (with `ON DELETE CASCADE` FKs to `users(id)` and `cameras(id)`) and enforcing the grant predicate uniformly across all camera-scoped entry points:
    1. `GET /api/cameras` and `GET /api/cameras/:id` (`apps/api-server/src/routes/cameras.ts`)
    2. `POST /api/cameras/:id/stream-ticket` (`apps/api-server/src/routes/cameras.ts`)
    3. `GET /api/recordings`, `GET /api/recordings/:id`, `GET /api/recordings/:id/activity-windows`, `POST /api/recordings/:id/ticket`, and `/api/recordings/:id/(stream|download)` (`apps/api-server/src/routes/recordings.ts`)
    4. `GET /api/events` (`apps/api-server/src/routes/events.ts`)
    5. Socket.IO `join:camera` room authorization in `apps/api-server/src/sockets/gateway.ts`
- **Evidence**: Enforced via `requireRole("admin")` in `apps/api-server/src/auth/middleware.ts`, route handlers (`cameras.ts`, `recordings.ts`, `events.ts`, `onvif.ts`, `config.ts`, `stats.ts`), and `gateway.ts`; verified by `apps/api-server/src/auth/rbac.test.ts` and `apps/api-server/src/security-verification.integration.test.ts`.
- **Reversible?**: Yes (additive schema migration and shared authorization helper).







---

### D-014 | 2026-11-21 | Removal of `/vmaf` Web View; Offline VMAF CQ Bisection Preserved
- **Context**: The `/vmaf` Telemetry Center page duplicated data available from transcode job records and was a maintenance and RBAC surface that served no live-operations need. The quality-targeting logic it visualised (VMAF-driven CQ bisection in the transcode worker) is core to compression and must remain.
- **Options Considered**:
  1. Keep the `/vmaf` web view and its API routes.
  2. Remove the web view and its legacy route (now `404`), keeping the offline VMAF CQ bisection pipeline, `libvmaf_cuda` path with CPU fallback, and persisted per-segment scores unchanged.
- **Choice**: Option 2. Only the UI surface was removed; the transcode pipeline, scoring, and fixtures (`tests/fixtures/hikvision_vmaf.json`) are untouched.
- **Evidence**: `apps/api-server/src/routes/stats.test.ts` asserts the legacy VMAF route returns `404`; transcode tests still cover bisection.
- **Reversible?**: Yes (re-add the page; data is still stored).

---

### D-015 | 2026-11-21 | Shared WHEP Stream Pool for Split Multi-Sensor Cameras, Mount-Aware Recovery & Storage Caching
- **Context**: Split multi-sensor cameras opened one WHEP/WebRTC session per sensor slice, multiplying decoder load and ICE sessions. Recovery after a bind-mount loss and slow WSL2 9P directory walks also caused stale state and slow storage stats.
- **Options Considered**:
  1. Keep one session per slice and raise limits.
  2. Share one WHEP stream per physical source across slices (`apps/web-dashboard/src/modules/whep/sharedWhepPool.ts`), make recovery mount-aware, and cache the storage breakdown for a fixed TTL.
- **Choice**: Option 2. Slices crop from a pooled stream; recovery re-checks the data mount before resuming; `getStorageBreakdown` results are cached for `STORAGE_CACHE_TTL_MS` (60 s, a constant in `storage-dirs.ts`) with bounded stat concurrency (`MAX_STAT_CONCURRENCY`).
- **Evidence**: `sharedWhepPool.test.ts`, `apps/api-server/src/config/storage-dirs.ts`, `store.cache.test.ts`, `stats.test.ts`.
- **Reversible?**: Yes (configuration and code-level, no schema change).

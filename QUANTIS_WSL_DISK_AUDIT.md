# Audit: `D:\anothervms` + `wsl/ext4.vhdx`

**Scope:** disk footprint of the WSL2 appliance and what can be removed without breaking the stack.
**Result:** read-only. Nothing was deleted, no prune and no compaction was run.
**Date:** 2026-11-22. **Distro:** `Ubuntu-24.04`, WSL2, stopped at end of audit.

Before the findings, two measurements that frame the rest:

- `wsl/ext4.vhdx` is **72.9 GB on disk** while the guest only uses **19 GB**. **53.9 GB of that file is dead space** left behind by deleted Docker layers — compaction alone gives back ~54 GB and nothing else in this report comes close.
- `containerd` stores every image **twice** (5.49 GB blob store + 10.95 GB extracted snapshots = 16.45 GB). Any image you delete frees about double its listed size. Any image you keep costs double.

**What this repo does:** a self-hosted video management appliance (Quantis VMS) — RTSP proxy, MediaMTX, an ffmpeg recorder, a CUDA transcode worker, a YOLOv8n detection worker, MySQL, Redis, and a dashboard, all in one WSL2 docker-compose stack started by `start-vms.bat` and stopped by `stop-vms.bat`.

**Load assumed:** one developer on one LAN box, offline appliance, no concurrent users. Disk correctness judged against one full rebuild + run cycle.

Current state: distro **stopped**, 0 containers, 0 build cache, 9 images (17.64 GB, 98 % marked reclaimable), 3 volumes (327 MB). `D:` has 260 GB free.

---

## Must fix

### 1. 54 GB of dead blocks are baked into the VHDX
`wsl/ext4.vhdx`, 72.9 GB file vs 19 GB of files

- **What this is:** WSL never gives space back when a file is deleted inside Linux. The blocks stay allocated in the `.vhdx` on Windows and only `compact vdisk` releases them.
- **Problem:** The file was last compacted long before the current layer churn; 73.9 % of it maps to nothing. Every image rebuild, every layer replace, adds more dead blocks. This is the whole problem, not a side effect of it.
- **Fix:** Delete what you don't need first (findings 2–10), then run `compact-wsl.bat` as Administrator. It already does the correct sequence: `wsl --shutdown`, sparse off, `diskpart compact vdisk`, sparse on.
- **If we skip it:** You trim 3 GB of images and the file on disk stays 72.9 GB. The win is invisible.

### 2. 17.64 GB of images for 0 running containers
`docker system df`: 98 % reclaimable

- **What this is:** Nine built images sit resident with nothing using them, doubled to ~35 GB on disk by containerd.
- **Problem:** They are all reproducible from Dockerfiles in the tree. Keeping them costs ~35 GB and buys only saved download time. The three big ones are 10.5 GB, 4.51 GB and 995 MB.
- **Fix:** `docker image prune -a -f` after a verified rebuild. Not `docker system prune -a --volumes` — see finding 11.
- **If we skip it:** The floor of this disk stays ~19 GB of guest content and compaction gives back far less.

### 3. The working tree can't be trusted to rebuild right now
109 modified, 33 untracked, 7 staged files

- **What this is:** Pruning is only safe if `docker compose build` succeeds from the current tree.
- **Problem:** A large in-progress refactor is uncommitted, and BuildKit cache is 0 B, so the rebuild is a full cold build (~7 GB of downloads: 2.14 GB CUDA base, torch/cu124 wheels, uv). If the tree does not build, you have no images and no way back.
- **Fix:** Commit or stash first, then build **before** pruning, then smoke-test. Order: build → test → prune → compact.
- **If we skip it:** A broken build after a prune leaves the appliance with no working stack and nothing to roll back to.

---

## Should fix

### 4. The AI worker installs `ffmpeg` it never calls
`services/ai-vision-worker/Dockerfile:L10-16`

- **What this is:** `apt install ffmpeg` pulls `libavcodec61`, `libavfilter10`, `libcodec2` and friends: **72 MB** (53 MB of libs, 16.5 MB of `libcodec2`, 2.6 MB of meta-package). There is no `/usr/bin/ffmpeg` in the image and no `ffmpeg`/`ffprobe` call in `src/` or `tests/`.
- **Problem:** Decoding goes through PyAV, which ships its own FFmpeg: `/app/.venv/.../av.libs` is 102 MB of private `libav*`. The apt copy is a second, unused set.
- **Fix:** Drop `ffmpeg` from the apt list, keep `libgl1` and `libglib2.0-0` (finding 7 explains why). Three lines.
- **If we skip it:** 72 MB per layer generation, and the illusion that stripping it would break decoding.

### 5. `UV_COMPILE_BYTECODE=1` writes 141 MB of `.pyc` into the venv
`services/ai-vision-worker/Dockerfile:L5`

- **What this is:** 906 `__pycache__` dirs and 148,379,353 bytes of bytecode inside a 5.9 GB virtualenv.
- **Problem:** It buys start-up time once, on a long-running worker, and pays for it in the image forever. The layer is already the problem layer at 6.3 GB.
- **Fix:** Set `UV_COMPILE_BYTECODE=0`. One line.
- **If we skip it:** 141 MB of duplicated source text per build.

### 6. The recorder spends a 475 MB apt layer on two binaries
`services/media-engine/recorder/Dockerfile:L23`

- **What this is:** Debian's full `ffmpeg` package, to run `spawn("ffmpeg")` (`supervisor.ts:L376`) and `ffprobe` (`probe.ts:L48`).
- **Problem:** 995 MB image, of which 475 MB is that single layer. Static builds do the same job in ~85 MB with no apt, no dependency tree.
- **Fix:** `COPY --from=mwader/static-ffmpeg:8.1 /ffmpeg /ffprobe /usr/local/bin/` in the runtime stage, drop the apt line. Cuts the image roughly in half.
- **If we skip it:** Half a gigabyte for two executables.

### 7. `libgl1` drags 165 MB of Mesa and LLVM into a headless worker
`services/ai-vision-worker/Dockerfile:L12`, `pyproject.toml:L9`

- **What this is:** `libgl1` → `mesa-libgallium` (41 MB) → `libllvm20` (124 MB) + `libglx-mesa0`. It is only there because `ultralytics` installs `opencv-python` (non-headless), which `dlopen`s `libGL.so.1`.
- **Problem:** Nothing in `src/` calls `cv2.*`, `imshow` or `namedWindow`; the frames are decoded by PyAV. The GL stack serves one `dlopen`.
- **Fix:** Force `opencv-python-headless` via `[tool.uv] override-dependencies` in `pyproject.toml`, then drop `libgl1` and `libglib2.0-0` from the apt list. Verify `python -c "import cv2"` afterwards.
- **If we skip it:** 165 MB and a Mesa stack with no display to serve.

### 8. `triton` still ships at 701 MB although `torch.compile` is never used
`services/ai-vision-worker/pyproject.toml`, installed transitively via torch

- **What this is:** `torch` declares `triton` on Linux. Nothing in `src/` uses `torch.compile`, dynamo, or AMP (grep: only the word "Dynamically" in a docstring).
- **Problem:** 701 MB for a JIT compiler that never runs. Unlike `nccl` and `cusparseLt`, which `libtorch_cuda.so` links directly (confirmed with `ldd`), triton is imported lazily — removing the directory does not break `import torch`.
- **Fix:** `RUN rm -rf /app/.venv/lib/python3.12/site-packages/triton` after `uv sync`, then assert `python -c "import torch; torch.zeros(4).cuda().sum().item()"` on a GPU box.
- **If we skip it:** 701 MB stays for a code path you don't take.

### 9. Journald is uncapped at 110 MB
`/var/log/journal`

- **What this is:** Persistent journal, 110 MB of the 121 MB in `/var/log`.
- **Problem:** On an appliance nobody reads old boots; it grows until it hits the default 10 % of disk.
- **Fix:** `sudo journalctl --vacuum-size=20M` once, and `SystemMaxUse=50M` in `/etc/systemd/journald.conf`.
- **If we skip it:** Slow unbounded growth and 90 MB of noise in every future compaction.

### 10. `snapd` uses 105 MB with zero snaps installed
`/usr/lib/snapd`

- **What this is:** `snapd` is enabled, `/var/lib/snapd` is 344 K, nothing is installed as a snap.
- **Problem:** Nothing in the project depends on it — packages come from apt and Docker.
- **Fix:** `sudo apt purge -y snapd` (removes snapd + 4 auto packages: `fuse3`, `libfuse3-3`, `liblzo2-2`, `squashfs-tools`). Also delete `/usr/lib/snapd`.
- **If we skip it:** 105 MB of packages that never run.

### 11. `docker system df` calls `mysql_data` 100 % reclaimable, but it is live
327 MB volume

- **What this is:** With no containers running, every volume counts as unused. `mysql_data` holds the actual database.
- **Problem:** `docker volume prune` (or `system prune --volumes`) silently deletes the DB and the next `up` starts an empty one.
- **Fix:** Dump first (`mysqldump` to `D:\backup`), then prune volumes, or leave the volume alone. `redis_data` (88 KB) and `transcode_scratch` (0 B) are genuinely disposable.
- **If we skip the dump:** First start after pruning shows an empty camera/config database.

### 12. 49 MB of docs and man pages in a container host
`/usr/share/doc` 29 MB, `/usr/share/man` 20 MB

- **What this is:** Stock Ubuntu doc trees.
- **Problem:** Nobody reads `man` inside the guest; docs are superseded by `README.md`.
- **Fix:** `sudo rm -rf /usr/share/doc/* /usr/share/man/*` (keep the directories, or apt complains).
- **If we skip it:** 49 MB and a longer full `du`.

---

## Nice to have

### 13. Caches you can drop for 9 MB
`/var/cache`: swcatalog 7.8 MB, snapd 4.8 MB, apt 3.6 MB — `apt-get clean`, `rm -rf /var/lib/swcatalog /var/lib/snapd/cache`, plus 344 K of `/var/lib/snapd` after finding 10.

### 14. 47 MB of icon themes
`/usr/share/icons` — headless guest; `Adwaita` alone is most of it. Delete if no GUI tools get installed later.

### 15. `compact.txt` is a stale duplicate
It repeats the diskpart block already inline in `compact-wsl.bat:L42-47` — delete the file or make the batch read it, not both.

### 16. The transcode worker's 291 MB apt layer installs NodeSource `nodejs` (~100 MB) next to a `node:22` builder stage
A `COPY --from=app-builder` of the Node runtime would remove the repo setup, `gnupg`, and the apt refresh. Only worth it if you touch that file anyway.

---

## Implementation plan (in order)

**Step 0 — protect (10 min).** `wsl --export Ubuntu-24.04 D:\backup\ubuntu-precompact.tar` (19 GB; `D:` has 260 GB free). Commit the 109 changes or `git stash`. Dump the DB into `D:\backup`. Confirm no unsaved work you care about.

**Step 1 — edit, don't build.** Findings 4, 5, 6, 8, 13–15 as file edits. Do 7 only if you accept re-testing `import cv2`.

**Step 2 — build and test while the old images still exist.** `docker compose build`, then `docker compose up -d`, then verify: `/readyz` returns 200, a recording lands in `data/raw`, one transcode job reaches COMPRESSED, AI worker logs a detection. Do not proceed if any of that fails.

**Step 3 — prune.** `docker image prune -a -f`, `docker volume prune -f` (only with the dump from Step 0), then `docker system df` to confirm `Images 0`.

**Step 4 — guest hygiene.** Findings 9, 10, 13, plus `/usr/share/doc` and `/usr/share/man`.

**Step 5 — compact.** `stop-vms.bat`, then `compact-wsl.bat` **as Administrator**. Then check `(Get-Item D:\anothervms\wsl\ext4.vhdx).Length` and `wsl -d Ubuntu-24.04 -- df -h /`.

**Rollback:** `wsl --unregister Ubuntu-24.04` → `wsl --import Ubuntu-24.04 D:\anothervms\wsl D:\backup\ubuntu-precompact.tar`, and `git reset --hard`.

**Ongoing:** keep images between normal stop/start — deleting on every `stop-vms.bat` would force a 7 GB redownload each start. Prune only when versions change, and compact monthly (or whenever the file exceeds ~30 GB).

Expected: **72.9 GB → ~17–19 GB** physical. The `_content` + snapshot duplication means post-prune and pre-rebuild the guest drops to ~2.5 GB, so the compacted file can come out well under 20 GB even after the rebuild.

---

**Verdict:** healthy code, pathological disk. Prune and compact first; findings 1–3 carry almost all of the win.

**Lean:** −1 file, −~900 MB of image weight (72 MB dead apt libs, 141 MB bytecode, 475 MB recorder layer, 165 MB Mesa/LLVM, 701 MB triton), 0 project dependencies.

**Not checked:** `apps/api-server/src` and `apps/web-dashboard` in depth (disk, not correctness, was the target); no build was run; the slim images are unverified; `libnpp-12-6`, `nccl` and `cusparseLt` were confirmed as hard `DT_NEEDED` links and left alone; apt has no install candidate for `ffmpeg` in the guest (mirror lists absent), so guest-side package work must run offline or after `apt-get update`.

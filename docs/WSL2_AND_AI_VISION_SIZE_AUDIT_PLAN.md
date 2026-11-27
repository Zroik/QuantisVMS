# WSL2 & AI Vision Worker Size Audit and Optimization Plan

**Verified on 2026-11-25 WIB.** The audit checked Windows, Ubuntu 24.04 on WSL2, Docker, and the running Quantis workers. Actual cleanup savings, the trimmed image build, and offline compaction are pending.

## 1. Verified baseline

GiB and MiB are binary units. Docker reports decimal GB and MB. Windows directory sizes are sums of file lengths, which can count hard-linked data more than once.

| Item | Verified result |
|---|---|
| `D:\anothervms\wsl\ext4.vhdx` | Sparse file. **92.67 GiB** file length (99,506,716,672 bytes), **91.97 GiB** NTFS allocation (98,751,676,416 bytes). Registered to `Ubuntu-24.04`. |
| Ubuntu root filesystem | **90.46 GiB** used (97,132,929,024 bytes). Docker uses the same filesystem. |
| Docker images | 29 images, 9 active, **61.02 GB** total, **31.64 GB** marked reclaimable. |
| BuildKit | 139 records, **46.31 GB** total, **37.38 GB shared**, **8.93 GB private**. `docker system df` reports **8.93 GB** reclaimable for cache. |
| Docker containers | 17 total, 9 running and healthy. Writable layers use **183.8 MB**, of which **157.6 MB** belongs to 8 exited VFR test containers. |
| Docker volumes | Six linked volumes, **761.9 MB** total. Three anonymous test volumes total about **412.7 MB**. Production uses `smart-vms_mysql_data` (349.2 MB), `smart-vms_redis_data` (90.76 kB), and `smart-vms_transcode_scratch` (0 B at audit time). |
| Vision image `6529875eb3fa` | Docker reports **20 GB disk usage** and **7.53 GB content size**. Image history reports about **12 GB** for the dependency layer. |
| Live vision | **YOLO26n, TensorRT 10.16.1.11, FP16, `cuda:0`**, RTX 4060 Laptop GPU with compute capability **8.9** (`sm89`). Engine `/data/models/yolo26n_sm89_21e8d2cc6440_fp16.engine`. |
| Live transcoding | The worker reports **FFmpeg 9.1**. |
| `D:\anothervms\data` | **15.65 GiB** of file lengths, including footage and models. Original recordings #2389 and #2390 were present at **4,901,745,279** and **2,556,480,795** bytes respectively. |
| Windows vision `.venv` | **8.08 GiB**, including **4.34 GiB** in PyTorch and **3.16 GiB** in TensorRT libraries. |
| Old Windows caches on `C:` | `%LOCALAPPDATA%\uv` **7.20 GiB**, `%LOCALAPPDATA%\pip` **2.77 GiB**. Both have a `cache` subdirectory. |
| Active Windows caches on `D:` | `uv cache dir` resolves to `D:\projectVMSS\cache\uv` (**27.17 GiB** of file lengths). `python -m pip cache dir` resolves to `D:\projectVMSS\cache\pip` (**6.47 MB**). |

Image and build-cache figures overlap. Pruning shared cache records can leave the underlying image layers on disk. Multiple tags can point to the same image. Measure guest usage and Windows free space after each phase before estimating further recovery. [Docker BuildKit accounting](https://docs.docker.com/reference/cli/docker/buildx/du/) · [Docker containerd image store](https://docs.docker.com/engine/storage/containerd/)

### AI Vision dependency breakdown

| TensorRT files in image `6529875eb3fa` | Verified apparent size |
|---|---:|
| All 20 regular files in `tensorrt_libs/` | 6,568,453,105 bytes (**6.12 GiB**) |
| 8 Windows-target cross-compilation resources | 2,925,152,176 bytes (**2.72 GiB**) |
| 7 other Linux builder resources, including PTX | 2,655,965,752 bytes (**2.47 GiB**) |
| Runtime, parser, plugins and `sm89` builder resources | 987,335,177 bytes (**0.92 GiB**) |

The 15 targeted files total **5.20 GiB** unpacked. The actual image savings and fresh TensorRT export remain to be measured. Repeat the export test when changing the GPU, model, or TensorRT version. [NVIDIA TensorRT engine compatibility](https://docs.nvidia.com/deeplearning/tensorrt/latest/inference-library/engine-compatibility.html)

Keep PyTorch `2.6.0+cu124` for the current Ultralytics inference and fallback paths. `torch/` is **1.45 GiB**, `nvidia/` is **2.68 GiB**, and `cusparselt/` is **203 MiB**. OpenCV uses **187 MiB** across `cv2/` and `opencv_python.libs/`. PyAV and its bundled libraries use **125 MiB**. Ultralytics `8.4.191` requires `opencv-python!=4.13.0.90,>=4.7.0` and the image uses `5.0.0.93`. Keep the existing OpenCV wheel and `libgl1` in this candidate. Evaluate headless OpenCV separately with a lockfile that resolves only the intended OpenCV package. Validate `import cv2`, fresh export, cached loading, and inference before removing `libgl1`. A uv version override cannot rename the dependency. [uv dependency overrides](https://docs.astral.sh/uv/reference/settings/#override-dependencies)

## 2. Record a fresh baseline

In **Windows PowerShell**, define and run this helper before cleanup. Run `Get-QuantisDiskUsage` after each storage change. In a new shell, load the helper again.

```powershell
Set-Location -LiteralPath 'D:\anothervms'
$quantisVhd = 'D:\anothervms\wsl\ext4.vhdx'
if (-not ('QuantisDiskSize' -as [type])) {
    Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
public static class QuantisDiskSize {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern uint GetCompressedFileSizeW(string path, out uint high);
}
"@
}

function Get-QuantisDiskUsage {
    $disk = Get-Item -LiteralPath $quantisVhd -ErrorAction Stop
    [uint32] $upper = 0
    $lower = [QuantisDiskSize]::GetCompressedFileSizeW($disk.FullName, [ref]$upper)
    $nativeError = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($lower -eq [uint32]::MaxValue -and $nativeError -ne 0) {
        throw "VHDX allocation query failed with Win32 error $nativeError."
    }
    [pscustomobject]@{
        FileLengthBytes = $disk.Length
        NTFSAllocatedBytes = ([uint64]$upper * 4294967296 + [uint64]$lower)
        Sparse = [bool]($disk.Attributes -band [IO.FileAttributes]::SparseFile)
    } | Format-List
    Get-Volume -DriveLetter C,D | Format-Table DriveLetter,SizeRemaining
}

Get-QuantisDiskUsage
uv cache dir
python -m pip cache dir
```

In **WSL Bash**, save the following output for comparison after maintenance.

```bash
cd /mnt/d/anothervms
docker compose config --quiet
docker compose ps
docker system df -v
docker buildx du --builder default
df -B1 /
docker image ls --tree smart-vms-ai-vision-worker:latest
docker exec vms-transcode-worker ffmpeg -version | head -n 1
stat -c '%s %n' data/raw/cam177/20261123_040117_1_2.mp4 data/raw/cam177/20261123_054258_1_14.mp4
```

Use this **WSL Bash** command for the live vision baseline and after rollout or restart. It reads the heartbeat with the worker's existing Redis connection settings.

```bash
docker exec -i -e PYTHONDONTWRITEBYTECODE=1 vms-ai-vision-worker python - <<'PY'
import json
import os
import time

import redis

client = redis.Redis(
    host=os.getenv("REDIS_HOST", "redis"),
    port=int(os.getenv("REDIS_PORT", "6379")),
    password=os.getenv("REDIS_PASSWORD"),
    socket_timeout=3,
)
raw = client.get("ai:heartbeat")
assert raw, "Missing AI heartbeat"
heartbeat = json.loads(raw)
assert time.time() * 1000 - heartbeat["ts_ms"] < 20000, "Stale AI heartbeat"
expected = {"model": "yolo26n", "backend": "tensorrt", "precision": "fp16",
            "device": "cuda:0", "tensorrt_version": "10.16.1.11"}
for key, value in expected.items():
    assert heartbeat[key] == value, (key, heartbeat[key])
print(json.dumps({key: heartbeat[key] for key in (*expected, "engine_path")}))
PY
```

## 3. Tier 1 | Reclaim selected disk space

Preserve `D:\anothervms\data`, the three production volumes, and production image tags. Keep the `pre-*` release tags, `quantis-ai-vision:rollback-pytorch-fp32` (9.02 GB), `quantis-worker:rollback-20261122T183919Z` (4.51 GB), and `vms-ffmpeg-cuda:9.1` by default. The FFmpeg image is still defined by the Compose `build-base` profile. Frigate had zero referencing containers and reports **16 GB** total, **15.9 GB** unique. Retire it only if it is no longer needed.

### 3.1 Remove reviewed VFR test artifacts

Use **WSL Bash**. Save any test logs, generated files, or test DB state you need first. The five test workers bind-mount the original recordings. Removing the containers does not delete those host files.

```bash
cd /mnt/d/anothervms
vfr_containers=(
  quantis-vfr-final quantis-vfr-decoded quantis-vfr-verified
  quantis-vfr-exact quantis-vfr-replay quantis-vfr-mysql
  quantis-vfr-test-mysql quantis-vfr-test-redis
)
docker inspect --format '{{.Name}} {{.State.Status}}{{range .Mounts}} {{.Type}}:{{.Source}}:{{.Destination}}{{end}}' \
  "${vfr_containers[@]}"
```

Proceed after all eight show `exited` and the three listed volumes still belong only to the test database containers. Remove those volumes explicitly.

```bash
docker rm "${vfr_containers[@]}" &&
docker volume rm \
  272ea332fc05a5f62426f2566c93926fccc3209dbc3d553e75f5342fb6165926 \
  c19a515fc336b7475d3c3655866d01562ea0331b028f1a7ef886026dd569dabb \
  4b58353e76189760ddf26ae9590fb3426d73d9a9a0741d750ea7c49528b18a07
docker image ls -a --filter dangling=true
```

Remove the verified VFR test images that still appear as dangling. If any ID is missing or tagged, leave it out of the command. Docker's normal in-use checks remain active.

```bash
docker image rm 7c16dfd32224 be1939cc5c6f f72f01051b65 d71d88a2344d
docker system df
df -B1 /
```

### 3.2 Remove old build tags and selected BuildKit cache

In **WSL Bash**, inspect the image list before removing the five build-only tags. Keep the rollback and build-base tags listed above. If running Tier 2 in the same maintenance session, finish its build and validation before pruning cache.

```bash
docker image ls
docker image rm \
  quantis-configuration-build:local \
  quantis-reset-button-build:local \
  quantis-reset-web-before:local \
  quantis-reset-api-build:local \
  quantis-reset-web-build:local

docker buildx ls
docker buildx du --builder default
docker buildx prune --builder default --filter 'until=24h'
docker buildx du --builder default
docker system df
df -B1 /
```

`until=24h` preserves recently used cache by default. Pruning can slow the next build. Recheck the guest allocation and Windows free space before deciding whether to remove more. Use the listed container, image, and volume targets to keep cleanup scoped. [BuildKit prune filters](https://docs.docker.com/reference/cli/docker/buildx/prune/)

### 3.3 Clear the selected Windows caches

In **Windows PowerShell**, run the group for the cache you intend to clear. Shared cache cleanup can require other projects to download their dependencies again.

```powershell
# Old cache directories on C:
$oldUvCache = Join-Path $env:LOCALAPPDATA 'uv\cache'
$oldPipCache = Join-Path $env:LOCALAPPDATA 'pip\cache'
if (Test-Path -LiteralPath $oldUvCache -PathType Container) {
    uv cache clean --cache-dir $oldUvCache
    if ($LASTEXITCODE -ne 0) { throw 'Old uv cache cleanup failed.' }
}
if (Test-Path -LiteralPath $oldPipCache -PathType Container) {
    python -m pip --cache-dir $oldPipCache cache purge
    if ($LASTEXITCODE -ne 0) { throw 'Old pip cache cleanup failed.' }
}
Get-QuantisDiskUsage
```

```powershell
# Verified cache directories on D:. Review the current paths first.
uv cache dir
python -m pip cache dir
uv cache clean --cache-dir 'D:\projectVMSS\cache\uv'
if ($LASTEXITCODE -ne 0) { throw 'Active uv cache cleanup failed.' }
python -m pip --cache-dir 'D:\projectVMSS\cache\pip' cache purge
if ($LASTEXITCODE -ne 0) { throw 'Active pip cache cleanup failed.' }
Get-QuantisDiskUsage
```

If retiring the Windows vision environment, close its Python processes first. The vision Docker build excludes `.venv`. To recreate the native environment later, run `uv sync --frozen` from `services\ai-vision-worker`.

```powershell
$visionVenvPath = 'D:\anothervms\services\ai-vision-worker\.venv'
foreach ($path in @('D:\anothervms', 'D:\anothervms\services',
                    'D:\anothervms\services\ai-vision-worker', $visionVenvPath)) {
    $directory = Get-Item -LiteralPath $path -ErrorAction Stop
    if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Inspect the reparse point before removing .venv: $path"
    }
}
Remove-Item -LiteralPath $visionVenvPath -Recurse -Force -ErrorAction Stop
Get-QuantisDiskUsage
```

## 4. Tier 2 | Build and test a smaller TensorRT image

### 4.1 Trim only the builder resources

In `services/ai-vision-worker/Dockerfile`, replace the current `RUN uv sync` block with this one. Keep the existing lockfile, OpenCV, and system libraries. Remove the resource files in the same layer that installs them. The count guard makes a future wheel layout change fail the build for review.

```dockerfile
RUN set -eu; \
    uv sync --frozen --no-dev --no-cache --python 3.12 --no-install-project; \
    rm -rf /app/.venv/lib/python3.12/site-packages/triton; \
    trt_libs=/app/.venv/lib/python3.12/site-packages/tensorrt_libs; \
    test -f "$trt_libs/libnvinfer_builder_resource_sm89.so.10.16.1"; \
    set -- "$trt_libs"/libnvinfer_builder_resource_*.so.10.16.1; \
    test "$#" -eq 16; \
    find "$trt_libs" -maxdepth 1 -name 'libnvinfer_builder_resource_*.so*' \
      ! -name 'libnvinfer_builder_resource_sm89.so*' -delete; \
    test -f "$trt_libs/libnvinfer_builder_resource_sm89.so.10.16.1"
```

Build in **WSL Bash** under a separate tag. Schedule the GPU tests for a maintenance window or use an equivalent test GPU. Exporting on the production host shares GPU resources with the running workers.

```bash
cd /mnt/d/anothervms
candidate=quantis-ai-vision:audit-sm89
docker build -t "$candidate" services/ai-vision-worker &&
docker image ls --tree "$candidate"
docker image ls --tree smart-vms-ai-vision-worker:latest
```

### 4.2 Prove a fresh build and a cached-engine load

After a successful build, run this block in the same **WSL Bash** session. It copies only the weights from a read-only mount into a fresh Docker volume. The test has no connection to production Redis or MySQL and never uses the production engine cache.

```bash
(
  set -euo pipefail
  image_id="$(docker image inspect --format '{{.Id}}' "$candidate")"
  weights="$(realpath data/models/yolo26n.pt)"
  test -s "$weights"
  cache_volume="$(docker volume create "quantis-trt-audit-$(date +%s)-$$")"
  trap 'docker volume rm "$cache_volume"' EXIT
  cache_mount="type=volume,src=$cache_volume,dst=/data/models"

  docker run --rm --network none --user 0:0 \
    --mount "$cache_mount" \
    --mount "type=bind,src=$weights,dst=/tmp/yolo26n.pt,readonly" \
    "$image_id" sh -ec \
    'chown 10001:10001 /data/models && install -o 10001 -g 10001 -m 0644 /tmp/yolo26n.pt /data/models/yolo26n.pt'

  model_env=(
    -e MODEL_NAME=yolo26n
    -e MODEL_PATH=/data/models/yolo26n.pt
    -e MODEL_CACHE_DIR=/data/models
    -e ENABLE_TENSORRT=true
    -e REQUIRE_TENSORRT=true
    -e TENSORRT_FP16=true
    -e YOLO_AUTOINSTALL=false
  )

  docker run --rm --network none --gpus all \
    --mount "$cache_mount" "${model_env[@]}" "$image_id" \
    sh -ec 'test -z "$(find /data/models -maxdepth 1 -name "*.engine" -print)" && exec python -m src.export_trt'

  docker run --rm -i --network none --gpus all \
    --mount "$cache_mount,readonly" "${model_env[@]}" "$image_id" python - <<'PY'
import logging
from pathlib import Path

import cv2
import ultralytics

from src.detector import YOLODetector

logging.basicConfig(level=logging.INFO)
detector = YOLODetector(
    model_path="/data/models/yolo26n.pt", enable_tensorrt=True, require_tensorrt=True,
)
assert detector.backend_format == "tensorrt", detector.backend_format
assert detector.precision == "fp16", detector.precision
assert detector.device == "cuda:0", detector.device
assert detector.tensorrt_version == "10.16.1.11", detector.tensorrt_version
assert Path(detector.effective_model_path).is_file(), detector.effective_model_path
frame = cv2.imread(str(Path(ultralytics.__file__).parent / "assets" / "bus.jpg"))
assert frame is not None, "Missing Ultralytics bus.jpg fixture"
result = detector.detect_frame(camera_id=1, frame=frame, active_classes=[0, 5])
assert result["boxes"], "Expected at least one person or bus detection"
print(f"Cached FP16 inference passed with {len(result['boxes'])} detections")
PY

  printf 'Tested image ID: %s\n' "$image_id"
)
```

Accept the candidate only if the first container logs a fresh engine export, the second logs `Using cached TensorRT engine` and detects objects, and the image is smaller than the baseline. The second cache mount is read-only so a cache miss cannot be resolved by rebuilding. Save both logs and the tested image ID. The previous **2.48 ms p50** is a historical benchmark. To verify performance, benchmark the same clip and settings with each image under comparable GPU load. [YOLO26n migration benchmark](checkpoints/yolo26n-tensorrt-fp16-migration-report.md)

The current image includes `onnx` and `onnxslim` but has no ONNX Runtime wheel. Ultralytics checks for an ONNX Runtime variant during ONNX simplification. This test disables runtime installation to keep the result reproducible. Review any simplifier warning before accepting the candidate. If export needs a missing package, resolve it in the lockfile as a separate dependency change and rebuild the test image.

### 4.3 Roll out and retain a rollback image

After the isolated test passes and rollout is approved, run in **WSL Bash**. When prompted, paste the full image ID printed by the passing test. Preserve the current image under a rollback tag before reassigning the Compose tag.

```bash
cd /mnt/d/anothervms
read -r -p 'Tested image ID (sha256:...): ' tested_image
rollback="quantis-ai-vision:pre-trim-$(date +%Y%m%d%H%M%S)"
if [[ "$tested_image" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  docker image tag "$(docker inspect --format '{{.Image}}' vms-ai-vision-worker)" "$rollback" &&
  docker image tag "$tested_image" smart-vms-ai-vision-worker:latest &&
  docker compose up -d --no-deps --no-build --pull never --wait --wait-timeout 300 ai-vision-worker &&
  docker inspect --format '{{.Image}} {{.State.Health.Status}}' vms-ai-vision-worker
else
  echo 'Expected the full image ID from the isolated test.' >&2
fi
```

Confirm the running image ID matches the test. Run the heartbeat command in section 2 and verify live camera inference. If health, heartbeat, or inference regresses, run this from the same shell and repeat those checks.

```bash
docker image tag "$rollback" smart-vms-ai-vision-worker:latest &&
docker compose up -d --no-deps --no-build --pull never --wait --wait-timeout 300 ai-vision-worker
```

### 4.4 Optional Windows dependency reduction

If TensorRT is supported only under WSL for this installation, add `; sys_platform == 'linux'` inside each of the three `tensorrt-cu12*` requirement strings in `services/ai-vision-worker/pyproject.toml`. Keep this change separate from the image trim. From the service folder, regenerate the lock once, then run the sync and tests on Windows and Linux.

```text
uv lock
uv sync --frozen
uv run --no-sync pytest
```

Verify native Windows PyTorch still works and repeat the Linux image export and inference test.

## 5. Tier 3 | Return freed WSL space to Windows

Schedule a recording outage. Verify recoverable backups of the production database, configuration, and any required footage before offline disk work. A WSL VHD export covers the guest disk. The footage and models under `D:\anothervms\data` are bind-mounted from Windows and require their own backup.

### 5.1 Stop Compose and trim while Ubuntu is running

In **Windows PowerShell**, run the following. `stop-vms.bat` runs `docker compose down` and shuts down WSL immediately, so use the explicit sequence to keep Ubuntu running for trim.

```powershell
wsl.exe -d Ubuntu-24.04 --cd /mnt/d/anothervms -- docker compose stop
if ($LASTEXITCODE -ne 0) { throw 'Compose stop failed. Check service states before trimming.' }

$running = @(wsl.exe -d Ubuntu-24.04 --cd /mnt/d/anothervms -- docker compose ps --quiet --status running)
if ($LASTEXITCODE -ne 0 -or $running.Count -ne 0) {
    throw 'Could not verify that all Quantis services stopped.'
}

wsl.exe -d Ubuntu-24.04 -u root -- fstrim -v /
if ($LASTEXITCODE -ne 0) { throw 'Trim failed. Check the reported error before compacting.' }

Get-QuantisDiskUsage
```

If trim returns enough space, continue to section 5.3. Otherwise shut down WSL for offline compaction. This stops every WSL distribution. Close programs that might relaunch WSL.

```powershell
wsl.exe --shutdown
if ($LASTEXITCODE -ne 0) { throw 'WSL shutdown failed.' }
wsl.exe --list --running
```

### 5.2 Compact offline if needed

WSL **3.0.3.0** on this host exposes native `--compact`. In an elevated **Windows PowerShell** window under the same Windows account, verify the running list is empty and then run:

```powershell
wsl.exe --list --running
wsl.exe --manage Ubuntu-24.04 --compact
if ($LASTEXITCODE -ne 0) { throw 'WSL compaction failed. Check the reported error.' }
```

Run `Get-QuantisDiskUsage` from section 2 again before restarting. The existing `compact-wsl.bat` prints its completion banner even if a sparse-mode or DiskPart operation fails. Use the actual command result and NTFS allocation to verify compaction. [WSL command implementation](https://github.com/microsoft/WSL/blob/3.0.3/src/windows/common/WslClient.cpp)

On a host without native compaction, use elevated `diskpart.exe` with all WSL distributions stopped. Confirm the registered path before running these DiskPart commands. A dynamic VHD can be compacted while detached.

```text
select vdisk file="D:\anothervms\wsl\ext4.vhdx"
detail vdisk
compact vdisk
exit
```

Check the result of each command before continuing. If Windows rejects the sparse VHDX or another operation, stop the fallback and diagnose the error. [Microsoft DiskPart compact documentation](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/compact-vdisk)

### 5.3 Restart and verify production

In **Windows PowerShell**, start without `--build` so Compose uses the existing production images.

```powershell
Set-Location -LiteralPath 'D:\anothervms'
.\start-vms.bat
wsl.exe -d Ubuntu-24.04 --cd /mnt/d/anothervms -- docker compose ps
wsl.exe -d Ubuntu-24.04 -- docker volume ls --filter name=smart-vms_
wsl.exe -d Ubuntu-24.04 -- docker exec vms-transcode-worker ffmpeg -version | Select-Object -First 1
wsl.exe -d Ubuntu-24.04 -- df -B1 /
Get-QuantisDiskUsage
```

Wait for all nine services to show healthy. Repeat the heartbeat and footage-size checks from section 2. Verify live recording, playback, and transcode queue processing. Record the change in guest used bytes, VHDX allocated bytes, and each Windows drive's free space.

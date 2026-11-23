# Quantis migration plan for FFmpeg 9.1

Upgrade the transcode worker from FFmpeg **n8.1.1 to 9.1** and restore first-attempt CUDA VMAF scoring on the deployment RTX 4060 Laptop. Ship the same media build in the standalone CLI image. The release decision depends on processing real footage with the candidate image. FFmpeg published 9.1 on **20 November 2026**. [Official release](https://ffmpeg.org/download.html#releases)

This is the execution plan derived from *Migrasi dan Kompilasi FFmpeg 9.1*. On 22 November the installed worker could encode HEVC and AV1 with NVENC. Its CUDA scorer aborted with `CUDA_ERROR_INVALID_PTX` (218) and retried before falling back to CPU. On the four-second fixture this took 5.49–5.91 s. Upstream changed how libvmaf embeds CUDA kernels. Whether that resolves this host's failure is the first hardware test below. [Quantis audit](QUANTIS_SYSTEM_ANALYSIS.md) · [Upstream CUDA fix](https://github.com/Netflix/vmaf/pull/1397)

## 1. Pin the inputs and capture the rollback image

| Input | Production candidate | Verification |
|---|---|---|
| FFmpeg and ffprobe | Build both from the official `ffmpeg-9.1.tar.xz` | SHA-256 `1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433`. The detached signature verified with fingerprint `FCF986EA15E6E293A5644F10B4322F04D67658D8`. Enforce the digest in the build. [Release files and key](https://ffmpeg.org/download.html#releases) |
| NVIDIA codec headers | `n13.1.15.0` release asset `nv-codec-headers-13.1.15.0.tar.gz` | SHA-256 `52532ceade3d5c1af62624986f13cf01b63c910576b08c0c278756c5e4b41ad0`. Driver minimum 610.0, audited host 617.14. [Asset digest](https://api.github.com/repos/FFmpeg/nv-codec-headers/releases/tags/n13.1.15.0) · [Driver requirement](https://github.com/FFmpeg/nv-codec-headers/blob/n13.1.15.0/README) |
| Netflix libvmaf | `v3.2.1` at `f85a853692a8c730d0270cd733c8bb30b5b93b7c` | Verify the checked-out commit. This tag reports `3.2.0` through Meson, so save the source revision in the build metadata. [Tagged build file](https://github.com/Netflix/vmaf/blob/v3.2.1/libvmaf/meson.build) |
| NVIDIA CUDA images | `nvidia/cuda:12.8.1-{devel,runtime}-ubuntu24.04`, Linux amd64 | Pin the manifest-list digests after the corresponding tag. Devel `sha256:520292dbb4f755fd360766059e62956e9379485d9e073bbd2f6e3c20c270ed66`, runtime `sha256:ebef3c171eeef0298e4eb2e4be843105edf3b8b0ac45e0b43acee358e8046867`. [NVIDIA image tags](https://hub.docker.com/r/nvidia/cuda/tags) |

Run the Bash blocks from the repo root in the WSL distro that owns the live Compose project. Use the same shell for cutover and rollback, and record the resolved values somewhere available after a disconnect.

```bash
set -eu
cid=$(docker compose ps -q transcode-worker)
test -n "$cid"
old_id=$(docker inspect -f '{{.Image}}' "$cid")
live_ref=$(docker inspect -f '{{.Config.Image}}' "$cid")
rollback="quantis-worker:rollback-$(date -u +%Y%m%dT%H%M%SZ)"
candidate="quantis-worker:ffmpeg-9.1-rc1"
docker image tag "$old_id" "$rollback"
test "$(docker image inspect -f '{{.Id}}' "$rollback")" = "$old_id"
printf 'live=%s\nrollback=%s\nimage=%s\n' "$live_ref" "$rollback" "$old_id"
docker compose exec -T transcode-worker ffmpeg -version
docker compose exec -T transcode-worker nvidia-smi
```

Record the effective encoder, preset, pixel format, VMAF targets and backend, worker count, retention settings and queue age. The November audit observed AV1 p7, P010, mean/P25 targets 85/81 and one worker. Save a consistent MySQL backup and protected copies of the canary inputs. Check free space on the Windows data disk, WSL Docker storage and scratch for both images and retained footage. Build from an identified source snapshot and review its diff against the deployed application. This working tree already contains unrelated changes. [Backup procedure](docs/RUNBOOK.md) · [Baseline and benchmark fixture](QUANTIS_SYSTEM_IMPROVEMENT_PLAN.md#repeat-the-short-worker-test)

## 2. Build one media runtime with two targets

Use one local media build for the rootless worker and standalone CLI. Apply the Dockerfile blocks in order, then build and test the two targets in step 4. [Project distribution policy](README.md)

### 2.1 Install the build dependencies and codec headers

Replace the media builder in [Dockerfile.worker](apps/api-server/Dockerfile.worker) with this block. Keep the existing Node app-builder stage and place it after the CLI target in step 2.4. Execute the commands inside Docker using the build commands in step 4.

```dockerfile
# syntax=docker/dockerfile:1
FROM nvidia/cuda:12.8.1-devel-ubuntu24.04@sha256:520292dbb4f755fd360766059e62956e9379485d9e073bbd2f6e3c20c270ed66 AS ffmpeg-builder
ENV PATH="/usr/local/cuda/bin:$PATH"
ENV PKG_CONFIG_PATH=/usr/local/lib/pkgconfig
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates clang llvm curl git meson ninja-build \
    nasm pkg-config python3 xxd xz-utils \
    libdav1d-dev libgnutls28-dev libnuma-dev libopus-dev \
    libsvtav1enc-dev libx264-dev libx265-dev zlib1g-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN curl -fsSL --retry 3 -o headers.tar.gz \
      https://github.com/FFmpeg/nv-codec-headers/releases/download/n13.1.15.0/nv-codec-headers-13.1.15.0.tar.gz \
    && echo '52532ceade3d5c1af62624986f13cf01b63c910576b08c0c278756c5e4b41ad0  headers.tar.gz' | sha256sum -c - \
    && mkdir headers && tar -xzf headers.tar.gz -C headers --strip-components=1 \
    && make -C headers PREFIX=/usr/local install \
    && pkg-config --exact-version=13.1.15.0.1 ffnvcodec \
    && test -f /usr/local/include/ffnvcodec/dynlink_cuda.h \
    && test -f /usr/local/include/ffnvcodec/dynlink_loader.h
```

### 2.2 Compile libvmaf with NVIDIA CUDA

Append this block to the same builder. Meson calls NVCC and uses NVIDIA's bin2c to embed the kernels. Install the shared library before running FFmpeg configure. [Tagged libvmaf build logic](https://github.com/Netflix/vmaf/blob/v3.2.1/libvmaf/src/meson.build)

```dockerfile
RUN command -v nvcc && command -v bin2c && command -v xxd \
    && git clone --depth 1 --branch v3.2.1 https://github.com/Netflix/vmaf.git \
    && test "$(git -C vmaf rev-parse HEAD)" = f85a853692a8c730d0270cd733c8bb30b5b93b7c \
    && cd vmaf/libvmaf \
    && meson setup build --prefix=/usr/local --libdir=lib \
         --default-library=shared --buildtype=release \
         -Denable_cuda=true -Denable_nvcc=true -Denable_float=true \
         -Dbuilt_in_models=true -Denable_tests=false -Denable_docs=false \
    && ninja -C build && ninja -C build install \
    && ldconfig \
    && pkg-config --modversion libvmaf \
    && test -f /usr/local/include/libvmaf/libvmaf_cuda.h
```

### 2.3 Configure and compile FFmpeg and ffprobe

Append this block in the builder. Clang compiles FFmpeg's CUDA filters. The explicit sm_75 target supplies PTX for the Ada host. The configure step enables CUDA VMAF by detecting the installed header and symbol. Check each generated component before compiling. [FFmpeg 9.1 configure](https://github.com/FFmpeg/FFmpeg/blob/n9.1/configure)

```dockerfile
RUN curl -fsSL --retry 3 -o ffmpeg.tar.xz \
      https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz \
    && echo '1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433  ffmpeg.tar.xz' | sha256sum -c - \
    && tar -xJf ffmpeg.tar.xz \
    && cd ffmpeg-9.1 \
    && (./configure --prefix=/usr/local \
         --enable-gpl --enable-version3 \
         --enable-cuda-llvm --disable-cuda-nvcc \
         --nvccflags='--cuda-path=/usr/local/cuda --cuda-gpu-arch=sm_75 -O2' \
         --enable-ffnvcodec --enable-nvenc --enable-nvdec --enable-cuvid \
         --enable-libvmaf --enable-libx264 --enable-libx265 --enable-libsvtav1 \
         --enable-libdav1d --enable-libopus --enable-gnutls \
         --disable-doc --disable-debug --disable-ffplay \
         || { tail -n 100 ffbuild/config.log; exit 1; }) \
    && for component in LIBVMAF_FILTER LIBVMAF_CUDA_FILTER SCALE_CUDA_FILTER \
         HWUPLOAD_CUDA_FILTER AV1_NVENC_ENCODER HEVC_NVENC_ENCODER; do \
         grep -Fx "#define CONFIG_$component 1" config_components.h || exit 1; \
       done \
    && make -j"$(nproc)" && make install
```

### 2.4 Assemble the CLI and worker images

Add these stages before the existing Node app-builder. Runtime dependencies come from Ubuntu 24.04. NVIDIA injects the host CUDA and video driver libraries at container launch.

```dockerfile
FROM nvidia/cuda:12.8.1-runtime-ubuntu24.04@sha256:ebef3c171eeef0298e4eb2e4be843105edf3b8b0ac45e0b43acee358e8046867 AS media-runtime
ENV NVIDIA_DRIVER_CAPABILITIES=compute,utility,video
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates libdav1d7 libgnutls30t64 libnuma1 libopus0 \
    libsvtav1enc1d1 libx264-164 libx265-199 zlib1g \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10001 appuser \
    && useradd -u 10001 -g 10001 -m -s /usr/sbin/nologin appuser
COPY --from=ffmpeg-builder /usr/local/bin/ffmpeg /usr/local/bin/ffprobe /usr/local/bin/
COPY --from=ffmpeg-builder /usr/local/lib/libvmaf.so* /usr/local/lib/
COPY scripts/check-ffmpeg.sh /usr/local/bin/check-ffmpeg.sh
RUN chmod +x /usr/local/bin/check-ffmpeg.sh \
    && ldconfig \
    && ldd /usr/local/bin/ffmpeg /usr/local/bin/ffprobe /usr/local/lib/libvmaf.so.3 > /tmp/media-ldd \
    && cat /tmp/media-ldd \
    && ! grep -F 'not found' /tmp/media-ldd \
    && rm /tmp/media-ldd \
    && /usr/local/bin/check-ffmpeg.sh

FROM media-runtime AS ffmpeg-cli
USER 10001:10001
ENTRYPOINT ["ffmpeg"]
```

After the existing Node app-builder, replace the old final stage with this block.

```dockerfile
FROM media-runtime AS worker
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends curl gnupg \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL -o /tmp/nodesource.asc https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    && gpg --batch --dearmor -o /etc/apt/keyrings/nodesource.gpg /tmp/nodesource.asc \
    && rm /tmp/nodesource.asc \
    && echo 'deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main' > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app/apps/api-server
COPY --from=app-builder --chown=10001:10001 /prod/api-server ./
RUN mkdir -p /data/raw /data/compressed /data/tmp /data/models /scratch \
    && chown -R 10001:10001 /app /data /scratch
USER 10001:10001
ENTRYPOINT []
CMD ["node", "dist/worker.js"]
```

Replace the standalone build service in [docker-compose.yml](docker-compose.yml) with this entry. The normal worker build already selects the last stage in Dockerfile.worker. Update the docs and direct build callers before removing the duplicate Dockerfile.

```yaml
  ffmpeg-cuda-base:
    profiles: ["build-base"]
    image: vms-ffmpeg-cuda:9.1
    build:
      context: .
      dockerfile: apps/api-server/Dockerfile.worker
      target: ffmpeg-cli
    entrypoint: ["/usr/local/bin/check-ffmpeg.sh"]
```


## 3. Preserve the scoring and CLI contracts

- Pin `model=version=vmaf_v0.6.1` on **both** filter graphs and add assertions to the existing argument tests. Quantis currently inherits this model from FFmpeg. Preserve distorted input first, aligned time bases and timestamps, 8-bit score inputs, downscaling, exact CUDA frame checks and CPU fallback. Keep quality thresholds and production subsampling settings through the rollout. [Runner](apps/api-server/src/vmaf/runner.ts) · [Tests](apps/api-server/src/vmaf/index.test.ts) · [FFmpeg model default](https://github.com/FFmpeg/FFmpeg/blob/n9.1/libavfilter/vf_libvmaf.c)
- Make every rejected CUDA attempt visible in the existing worker warning log. Process failures already log; a frame-count mismatch or unreadable score JSON can silently trigger attempt two today. Include attempt number and reason, and test a rejected first attempt followed by success. This gives the canary a way to prove first-attempt success without changing retries or the DB schema.
- Scan runnable files for removed options with the command below. Both Dockerfiles currently contain `--enable-libnpp`. Review actual argument arrays and candidate encoder help (`ffmpeg -h encoder=av1_nvenc` and `hevc_nvenc`) before editing a caller. Preserve AAC, audio copy, concat and seek behavior. [Command builder](apps/api-server/src/transcode/media-runner.ts) · [Consolidator](apps/api-server/src/transcode/consolidator.ts)

```bash
git grep --untracked -nIE -e '-vsync|-filter_complex_script|-qphist|-adrift_threshold|(^|[^[:alnum:]_-])-(top|cbr)\b|--enable-libnpp|[[:alnum:]_]+_npp\b|vbr_hq|cbr_(ld_)?hq|vbr_minqp|ll_2pass|vbr_2pass|-2pass' -- apps/api-server services scripts docker-compose*.yml || test "$?" -eq 1
```

- Put Gyan's **9.1** `ffmpeg.exe` and `ffprobe.exe` together at the front of the Windows **test session's** PATH. The published `ffmpeg-9.1-full_build.7z` SHA-256 is `1a86f2c8b51b4990ae9a0b0f8bd4f345f5c79389d293ac3fda128a58ec507b16`. Verify both versions and CPU `libvmaf` before running the command below. The real-media suite has early returns when features are missing. Host tests cover CLI behavior. Linux GPU acceptance is step 4. [Windows release](https://github.com/GyanD/codexffmpeg/releases/tag/9.1) · [Guarded real-media suite](apps/api-server/src/transcode/ffmpeg-real.integration.test.ts)

```text
pnpm --filter @vms/api-server exec vitest run --fileParallelism=false src/vmaf/index.test.ts src/transcode/encoder_commands.test.ts src/transcode/pipeline-chunking.test.ts src/transcode/publish-recovery.test.ts src/transcode/ffmpeg-real.integration.test.ts
```

The recorder stays on its audited Debian 5.1.9 stream-copy build for this wave. Qualify capture continuity and fragmented MP4 recovery separately if migrating it later. The 6.1-alpine dev simulator and the vision worker's PyAV libraries have independent lifecycles. Keep the current vision model for the soak so its GPU load is comparable.

## 4. Qualify the candidate on the deployment GPU

```bash
docker compose --profile build-base config -q
docker build --target worker -f apps/api-server/Dockerfile.worker -t "$candidate" .
candidate_id=$(docker image inspect -f '{{.Id}}' "$candidate")
docker build --target ffmpeg-cli -f apps/api-server/Dockerfile.worker -t vms-ffmpeg-cuda:9.1 .
docker run --rm --pull=never --network none --gpus all \
  -e NVIDIA_DRIVER_CAPABILITIES=compute,utility,video \
  --entrypoint /usr/local/bin/check-ffmpeg.sh "$candidate_id"
```

Run the capability check on the CLI target too. Confirm `ffmpeg` and `ffprobe` report 9.1, libavcodec 63.24.100 and libavfilter 12.8.100. Run this first hardware check as the worker UID. It exercises the filter that previously aborted, with no CPU fallback.

```bash
docker run -i --rm --pull=never --network none --gpus all \
  -e NVIDIA_DRIVER_CAPABILITIES=compute,utility,video \
  --entrypoint bash "$candidate_id" -se <<'GPU_SMOKE'
ffmpeg -hide_banner -v error \
  -f lavfi -i testsrc2=size=1920x1080:rate=25:duration=2 \
  -f lavfi -i testsrc2=size=1920x1080:rate=25:duration=2 \
  -filter_complex '[0:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p,hwupload_cuda[d];[1:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p,hwupload_cuda[r];[d][r]libvmaf_cuda=model=version=vmaf_v0.6.1:log_fmt=json:log_path=/tmp/score.json' \
  -an -f null -
node --input-type=module <<'CHECK'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseVmafJson } from './dist/vmaf/parser.js';
const score = parseVmafJson(readFileSync('/tmp/score.json', 'utf8'));
assert.equal(score.framesScored, 50);
assert.ok(Number.isFinite(score.mean) && Number.isFinite(score.p25));
console.log(score);
CHECK
GPU_SMOKE
```

Run the application-level codec test below after the direct GPU test. The executor counts each CUDA scorer subprocess, including attempts that return invalid scores and retry internally. The test image runs with no network and uses container-local files.

```bash
docker run -i --rm --pull=never --network none --gpus all \
  -e NVIDIA_DRIVER_CAPABILITIES=compute,utility,video \
  --entrypoint node "$candidate_id" --input-type=module - <<'CODEC_TEST'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { TranscodeMediaRunner } from './dist/transcode/media-runner.js';
import { defaultProcessExecutor } from './dist/vmaf/runner.js';

let cudaAttempts = 0;
const media = new TranscodeMediaRunner(async (command, args, timeout) => {
  if (args.some(arg => arg.includes('libvmaf_cuda='))) cudaAttempts++;
  return defaultProcessExecutor(command, args, timeout);
});

const ref = '/tmp/reference.mp4';
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
  'testsrc2=size=1280x720:rate=25:duration=4', '-c:v', 'libx264',
  '-threads', '2', '-pix_fmt', 'yuv420p', ref], { stdio: 'inherit' });

for (const encoder of ['hevc_nvenc', 'av1_nvenc']) {
  const outputPath = '/tmp/' + encoder + '.mp4';
  await media.encodeFinalChunk({ encoder, preset: 'p5', cqOrCrf: 32, inputPath: ref,
    outputPath, startOffsetSec: 0, durationSec: 4, pixelFormat: 'p010le', audioMode: 'none' });
  execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', outputPath,
    '-map', '0:v:0', '-f', 'null', '-'], { stdio: 'inherit' });

  const options = { sampleDurationSec: 4, referenceFrames: 100,
    dimensions: { width: 1280, height: 720 }, tempDir: '/tmp' };
  cudaAttempts = 0;
  const gpu = await media.scoreVmaf(outputPath, ref, { ...options, cudaEnabled: true });
  assert.equal(gpu.backend, 'cuda');
  assert.equal(cudaAttempts, 1);
  assert.equal(gpu.framesScored, 100);

  process.env.VMAF_SUBSAMPLE = '1';
  const cpu = await media.scoreVmaf(outputPath, ref, { ...options, cudaEnabled: false });
  assert.equal(cpu.backend, 'cpu');
  assert.equal(cpu.framesScored, 100);
  console.log({ encoder, gpu, cpu });
  for (const metric of ['mean', 'p25']) {
    assert.ok(Math.abs(gpu[metric] - cpu[metric]) <= 0.2, encoder + ' ' + metric);
  }

  process.env.VMAF_SUBSAMPLE = '2';
  const sampled = await media.scoreVmaf(outputPath, ref, { ...options, cudaEnabled: false });
  assert.equal(sampled.backend, 'cpu');
  assert.equal(sampled.framesScored, 50);
  console.log({ encoder, sampled });
}
CODEC_TEST
```


For the remaining tests use disposable storage, read-only fixture copies and isolated SQL/Redis where the pipeline needs them. Record image ID, per-attempt backend, frames, mean, P25, elapsed time and output bytes.

| Test | Pass condition |
|---|---|
| Exercise camera footage and the final MP4 | Replay matching day/night or high-motion clips on both images at site settings. Include p7/P010, an 8-bit output, audio, a non-keyframe seek, multi-chunk concat/retry and an input above 1080p if available. Check frame counts, durations, A/V sync, stream/profile/pixel format, seekability and effective quality-gate decisions. Fully decode the **last** output with `ffmpeg -v error -xerror -i final.mp4 -map 0:v:0 -map '0:a?' -f null -`. Exercise the software encoders and normal fallback path. Investigate any gate decision flip before promotion. |
| Quantify the gain | Repeat the same clips on old and new images after warm-up, with equal model, settings and vision load. Record median scoring and end-to-end job time, including retries. Require first-attempt GPU scoring faster than the measured old retry/fallback path and no repeatable end-to-end regression. Keep 4-second fixture results separate from camera-hour throughput. |

**Raw-retention gate.** The current pipeline fully decodes the first concat *before* a quality retry can replace it. Deliver the existing final-artifact verification fix as a separately tested change before enabling normal raw retirement with 9.1. Inject corruption outside the scored sample in the last retry output and prove the worker retains the raw, rejects the candidate and never publishes it. For a canary ahead of that fix, retain protected originals for every affected job, set the worker's `DELETE_RAW_AFTER_VERIFY=false` and the effective `system_config.storage.autoDeleteRaw=false`, and limit the canary to the storage headroom available. The stored setting takes precedence in the deferred deletion pass. [Pipeline](apps/api-server/src/transcode/pipeline.ts) · [Deferred deletion](apps/api-server/src/transcode/worker.ts) · [Existing fix plan](QUANTIS_SYSTEM_IMPROVEMENT_PLAN.md)

## 5. Cut over one worker and observe

1. Record the UTC time and `SELECT COALESCE(MAX(id),0) FROM vmaf_probe_logs`. Choose an idle window. Verify BullMQ's `transcode` queue has no active or ready work, the worker has no FFmpeg/ffprobe or consolidation in progress, and no work is about to become eligible. Recheck immediately before replacement. If the queue stays busy, defer to a maintenance window with a tested drain. SIGTERM kills registered children; a global queue pause can be undone by the scheduler on its next healthy tick. [Shutdown handler](apps/api-server/src/worker.ts) · [Scheduler](apps/api-server/src/transcode/worker.ts)
2. On this installation Compose uses a local worker image name. Point that name at the tested image ID, then recreate **only** the worker. Keep the backup tag. Record the new container's UTC start time and verify the actual image ID.

```bash
docker image tag "$candidate_id" "$live_ref"
docker compose up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 120 transcode-worker
cid=$(docker compose ps -q transcode-worker)
test "$(docker inspect -f '{{.Image}}' "$cid")" = "$candidate_id"
docker inspect -f '{{.State.StartedAt}}' "$cid"
docker compose exec -T transcode-worker ffmpeg -version
```

3. Follow the **first 3–5 eligible recordings**, including both roots, through completion and playback. Filter `vmaf_probe_logs` by `id > baseline_max_id`, new worker start time and those recording IDs. Positive `iteration_num` denotes CQ search, zero denotes the final summary. Require new CUDA rows, exact sample counts, per-chunk CUDA verification and zero fallback/retry failures. Combine rows with `vmaf:progress` events and worker logs. The final row stores only the last backend and repeated CQ trials are distinct from CUDA retries. Verify browser range seeking, raw retention and uninterrupted recorder segments.
4. Soak for **24 hours including an eligibility cycle** with both roots, one worker and the baseline vision model. Measure oldest eligible queue age, verified camera-hours per wall hour, peak VRAM, free space on `/scratch` and `/data`, capture gaps and inference drops. Promote when the queue keeps up with arrivals, quality and playback gates hold, and there are zero migration-related failed jobs, PTX errors or GPU OOMs. If no eligible jobs completed, extend observation. Record the passing image ID, checks and timings in [versions](docs/VERSIONS.md) and the [runbook](docs/RUNBOOK.md). Update stale build references in the [architecture](docs/ARCHITECTURE.md) and [README](README.md).

## 6. Roll back on a failed gate

For corrupt output, gate drift, repeated CUDA fallback, worker startup failure or recording impact, protect the original footage and identify affected recording IDs. For an urgent integrity incident stop the candidate immediately and record interrupted jobs. For an orderly rollback use the idle-window check above. Restore the saved local image and verify its identity.

```bash
test "$(docker image inspect -f '{{.Id}}' "$rollback")" = "$old_id"
docker image tag "$old_id" "$live_ref"
docker compose up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 120 transcode-worker
cid=$(docker compose ps -q transcode-worker)
test "$(docker inspect -f '{{.Image}}' "$cid")" = "$old_id"
docker compose exec -T transcode-worker ffmpeg -version
```

Verify worker health, queue recovery and one completed job on n8.1.1. Inspect interrupted jobs and their files individually. Reconciliation depends on SQL state, BullMQ state and available artifacts. Keep raw copies until suspect 9.1 outputs have been verified or regenerated. Restore the recorded settings when retention is safe, and restore the previous build recipe before the next routine rebuild. The image rollback itself requires no database restore. [Recovery logic](apps/api-server/src/transcode/enqueue.ts)

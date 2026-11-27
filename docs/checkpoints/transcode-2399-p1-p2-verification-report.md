# Quantis Transcode #2399 P1/P2 Remediation & Verification Report

**Date:** 2026-11-26  
**Scope:** Pre-rollout P1 decode verification gap, P2 Windows mount (`/mnt/d` 9p) read anomaly, multi-job decode thread benchmark (2 vs 6 threads), `#2389` / `#2390` VFR parity, and original fixture integrity.  
**Production Deploy Status:** **Not deployed.** Production containers remain on the unchanged baseline image (`sha256:d86346a0745ce795ca0f4dccc10623fa95146859af70191df97a0bf4787ee489`).

---

## Executive Summary

1. **P1 (Packet-Boundary Truncation Leak) — Fixed & Verified (including a newly uncovered VFR bug):**
   - `TranscodeMediaRunner.verifyDecodeIntegrity` now parses FFmpeg `-progress pipe:1` (`frame=<N>` + `progress=end`) and enforces exact parity against `expectedVideoFrames` (`decodedFrames !== expectedVideoFrames` throws).
   - Testing `#2389` and `#2390` uncovered a **critical VFR bug** in the initial P1 command: `ffmpeg -f null -` without VFR timestamp passthrough quantized demux timestamps to `1 / r_frame_rate`, false-rejecting valid VFR recordings with non-monotonic DTS (`exit 183`). Adding `-fps_mode passthrough -enc_time_base:v demux` resolved all VFR false rejections (`#2389`, `#2390`, fresh O3 VFR samples) while preserving 100% rejection of `boundary.mp4` (`85,674` vs `85,920`), `corrupt.mp4`, `truncated.mp4`, `audio-bad.mp4`, and `reconcat-bad.mp4`.
   - End-to-end `processRecordingTranscode` post-guard truncation simulation (`boundary.mp4` injected *after* the concat timeline guard passes) rejected the artifact, set `status="FAILED"`, unlinked `.partial`, left no final output, and kept the RAW file untouched.
2. **P2 (Windows `/mnt/d` 9p Read Anomaly & Partial-Scan Guard) — Reproduced, Fixed & Verified:**
   - Controlled `#2399` scans in an isolated container confirmed transient WSL2 `9p` read errors even when `ffprobe` exits `0` with identical `first_pts`/`last_pts`: `9p_t6` returned `rc=0` with `265 B` H.264 NAL stderr (`Invalid NAL unit size (361161 > 24938)`) and **85,911 / 85,920** frames (dropping frames `30..38`), whereas identical SHA-256 copies on `ext4` (`ext4_t6`, `ext4_t2`) returned `0 B` stderr and the exact **85,920 / 8,592** O2 baseline timeline. On `#2390` RAW over `9p`, `ffprobe -count_packets` even returned a silent short read (`7,826` vs `26,250` packets with `rc=0` and `0 B` stderr).
   - Fixed via strict `probeMedia` stderr rejection on `exitCode === 0`, `probeVideoTimeline` packet/frame count bounds, `assertSourceTimelineCompleteness` pre-chunk/pre-VMAF guard, and `mount-health.ts` + `stageSourceToScratch` hash-verified `ext4` copy fallback with disk-space/watermark/size caps (`20 GiB` default cap, `max(2 GiB, 25%)` reserve) and guaranteed cleanup.
3. **Multi-Job Decode Thread Benchmark (2 vs 6 Threads) & `#2389`/`#2390` Parity:**
   - Under 2 concurrent `#2399` decode jobs alongside live Quantis recorder/workers on the 8-vCPU host (`NPROC=8`), **2 threads outperformed 6 threads on every metric**: faster batch wall time (`257.97s` vs `271.51s`), ~17% lower CPU time per job (`~348s` vs `~420s`; 6 threads used `+20.7%` total CPU and `2.56x` kernel sys CPU), `19.5%` lower peak RSS (`~130.6 MB` vs `~156.2 MB`), and lower host load (`7.51` vs `13.03`).
   - `#2389` (`58,456` frames, `1,169` keyframes) and `#2390` (`26,250` packets / `26,244` display frames, `525` keyframes) both passed O2 (`t2 === t6`), O3 (`-threads 4` serial staging + `av1_nvenc` + `libvmaf_cuda`), and P1 VFR decode parity.
4. **Original Artifact Integrity:**
   - All 6 original RAW and compressed MP4 files (`#2399`, `#2389`, `#2390`) match baseline SHA-256 hashes, byte sizes, and mtimes identically.

---

## 1. Code Changes Summary (Uncommitted on Host; Not Yet Deployed to Container)

| Area | File | Key Symbols & Behavior |
|---|---|---|
| **P1 Decode Frame Parity & VFR Safe Null Mux** | [media-runner.ts](file:///d:/anothervms/apps/api-server/src/transcode/media-runner.ts#L419-L438) / [L988-L1038](file:///d:/anothervms/apps/api-server/src/transcode/media-runner.ts#L988-L1038) | `parseDecodedVideoFrames(stdout)` requires both `frame=<N>` and `progress=end`. `TranscodeMediaRunner.verifyDecodeIntegrity(filePath, totalDurationSec, expectedVideoFrames)` enforces integer `expectedVideoFrames > 0`, runs `ffmpeg -v error -xerror -nostats -progress pipe:1 -i <file> -fps_mode passthrough -enc_time_base:v demux -f null -`, and fails on timeout, non-zero exit, non-empty stderr, missing frame count, or `decodedFrames !== expectedVideoFrames`. |
| **P1 Pipeline Wiring** | [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L1185-L1312) / [L1404-L1408](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L1404-L1408) | Hoists `expectedVideoFrames = outputFirst` (validated against `finalTimeline.pts.length`) inside the verify loop and passes it into `verifyDecodeIntegrity` before staging cleanup and atomic DB/file publish. |
| **P2 Probe & Timeline Guards** | [media-runner.ts](file:///d:/anothervms/apps/api-server/src/transcode/media-runner.ts#L470-L615) | `probeMedia` runs via `this.executor`, rejects non-empty `stderr` even when `exitCode === 0`, and extracts optional `videoDuration`. `probeVideoTimeline` accepts `{ decodeTimeoutMs, threads }` (default `2`), includes `-count_packets` / `nb_frames,nb_read_packets`, rejects `pts.length === 0`, and rejects `pts.length > reportedTotal + 2` or `reportedTotal - pts.length > MAX_LEADING_NON_DISPLAYABLE_PACKETS`. |
| **P2 Non-Local Mount Detection** | [mount-health.ts](file:///d:/anothervms/apps/api-server/src/transcode/mount-health.ts#L9) / [L465-L525](file:///d:/anothervms/apps/api-server/src/transcode/mount-health.ts#L465-L525) | `NON_LOCAL_FS_TYPES` (`9p`, `drvfs`, `cifs`, `smb3`, `fuse.sshfs`), `detectFilesystemType`, and `shouldStageSourceToScratch` inspect `/proc/self/mountinfo` to identify non-local RAW sources paired with local scratch storage. |
| **P2 Hash-Verified ext4 Staging & Completeness Guard** | [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L35-L190) / [L725-L814](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L725-L814) / [L1410-L1413](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L1410-L1413) | `stageSourceToScratch` enforces `DEFAULT_MAX_RAW_STAGE_BYTES` (`20 GiB`, overridable via `TRANSCODE_RAW_STAGE_MAX_BYTES`), `statfs` reserve (`max(2 GiB, ceil(25%))`), and critical watermark checks; copies RAW read-only to `${jobTmpDir}/source_input.mp4`, verifies byte size + dual streaming SHA-256 (`computeFileSha256`), unlinks on error/mismatch, and cleans up after `verify_decode_full` and in `finally`. `assertSourceTimelineCompleteness` blocks incomplete/empty source timelines before chunk planning and VMAF sampling. |
| **Tests** | [final-artifact-integrity.test.ts](file:///d:/anothervms/apps/api-server/src/transcode/final-artifact-integrity.test.ts), [ffmpeg-real.integration.test.ts](file:///d:/anothervms/apps/api-server/src/transcode/ffmpeg-real.integration.test.ts), [p2-timeline-staging.test.ts](file:///d:/anothervms/apps/api-server/src/transcode/p2-timeline-staging.test.ts), [video-timeline.test-helper.ts](file:///d:/anothervms/apps/api-server/src/transcode/video-timeline.test-helper.ts) | Unit and real-FFmpeg coverage for `-progress pipe:1` frame mismatch, `-fps_mode passthrough -enc_time_base:v demux`, post-guard truncation rejection/recovery, `stderr` on `exitCode=0`, partial timeline rejection, `9p`/`ext4` detection, SHA-256/cap/reserve checks, and scratch cleanup. |

---

## 2. P1 Verification Results

### 2.1 Host Test Suite (Post-Final VFR Edit)

Ran by both `@p1-author` (`#66`) and independently verified by `@verifier` (`#73`) after the final edit:

- `pnpm --filter @vms/api-server run typecheck` (`tsc --noEmit`): **PASS**
- `pnpm --filter @vms/api-server run lint` (`eslint`): **PASS**
- `pnpm --filter @vms/api-server run build`: **PASS**
- `vitest run --fileParallelism=false` across 12 non-DB transcode suites: **12/12 files, 125/125 tests PASS**
  - Includes `final-artifact-integrity.test.ts` (8/8), `ffmpeg-real.integration.test.ts` (9/9, including synthetic irregular VFR `60/60` pass & `60/61` reject), `p2-timeline-staging.test.ts` (8/8), `publish-recovery.test.ts` (16/16), `mount-health.test.ts` (12/12), `consolidator.test.ts` (17/17), `encoder_commands.test.ts`, `pipeline-chunking.test.ts`, `priority.test.ts`, `process-lifecycle.test.ts`, `watermark.config.test.ts`, `window-selection.test.ts`.
  - Excluded/skipped: `pipeline.integration.test.ts` (5 skipped without live DB in unit run); `watermark.test.ts` (requires local MySQL on `127.0.0.1:3307`).

### 2.2 Isolated Container Matrix (`sha256:d86346...`, Rebuilt `dist/transcode`, `--network none`)

| Fixture | Expected Frames | Result Before VFR Fix (`#45`/`#61`) | Result After VFR Fix (`#70`/`#72`/`#73`) | Notes |
|---|---:|---|---|---|
| `audio-good.mp4` | 225 | PASS (`0.65s`) | **PASS** (`0.81s`) | Intact AV1+AAC |
| `audio-bad.mp4` | 225 | FAIL exit `246` (`0.56s`) | **FAIL** exit `246` (`0.92s`) | Corrupt AAC tail rejected |
| `reconcat-good.mp4` | 250 | PASS (`0.72s`) | **PASS** (`0.79s`) | Clean reconcat |
| `reconcat-bad.mp4` | 250 | FAIL exit `183` (`0.70s`) | **FAIL** exit `183` (`0.74s`) | Corrupt reconcat rejected |
| `#2389` O3 VFR sample | 300 | FAIL exit `183` (null DTS collision `241 >= 241`) | **PASS** (`0.62s`) | Confirms VFR fix |
| `boundary.mp4` (packet-boundary truncated) | 85,920 | FAIL `decoded 85674, expected 85920` (`240.04s`) | **FAIL** `decoded 85674, expected 85920` (`201.32s`) | **P1 leak closed** |
| `corrupt.mp4` (video bitstream corruption) | 85,920 | FAIL exit `183` (`210.37s`) | **FAIL** exit `183` (`192.09s`) | Corrupt video caught |
| `truncated.mp4` (hard tail truncation) | 85,920 | FAIL exit `183` (`206.04s`) | **FAIL** exit `183` (`195.11s`) | Hard truncation caught |
| `#2399` intact MP4 | 85,920 | PASS (`243.37s`) | **PASS** (`194.88s`) | Full intact decode |
| `#2390` legacy VFR MP4 | 26,244 | FAIL exit `183` (null DTS collision `254 >= 254`) | **PASS** (`70.07s`) | Confirms VFR fix |
| `#2389` legacy VFR MP4 | 58,456 | FAIL exit `183` (null DTS collision on VFR) | **PASS** (`136.92s`) | Confirms VFR fix |

### 2.3 End-to-End Post-Guard Truncation Recovery Test (`task-335`)

- Simulated `processRecordingTranscode` on `#2399` where the candidate passed the pre-verify `incomplete concat timeline` guard (`timelineGuardPassed=true`) and VMAF verification, and was swapped to `boundary.mp4` right before `verifyDecodeIntegrity`.
- Result: `verifyDecodeIntegrity` threw `Decode verification frame-count mismatch for 20261125_170243_1_1.mp4.partial: decoded 85674, expected 85920`, pipeline set recording `status="FAILED"`, unlinked `.partial`, left final compressed MP4 absent, and left RAW untouched.

---

## 3. P2 Investigation, Root Cause & Verification

### 3.1 Controlled `#2399` Scan Comparison (`9p` `/mnt/d` vs `ext4` `/tmp`, `t=6` vs `t=2`)

| Run | Source FS | `-threads` | `rc` | Wall | `stderr` | Decoded Frames / Keyframes | vs O2/O4 Baseline |
|---|---|---:|---:|---:|---:|---:|---|
| `9p_t6` | `9p` (`/mnt/d`) | 6 | **0** | `373.38s` | **265 B** | **85,911 / 8,591** | **Mismatch** (dropped indices `30..38`, `1.20..1.52s`; identical `first_pts=0`, `last_pts=43990528`) |
| `ext4_t6` | `ext4` (`/tmp`) | 6 | `0` | `322.87s` | `0 B` | `85,920 / 8,592` | **Identical** |
| `9p_t2` | `9p` (`/mnt/d`) | 2 | `0` | `378.48s` | `0 B` | `85,920 / 8,592` | **Identical** (warm pass) |
| `ext4_t2` | `ext4` (`/tmp`) | 2 | `0` | `306.38s` | `0 B` | `85,920 / 8,592` | **Identical** |

**Key Observations:**
- `9p_t6` reproduced H.264 NAL corruption (`Invalid NAL unit size (361161 > 24938)`, `missing picture in access unit`, `Error splitting the input into NAL units`) at a *different* byte/time offset than the earlier O4 log (`366647 > 27953` at `43s`), while `ffprobe` still exited `0` with identical `first_pts` and `last_pts`.
- Over `9p`, `#2390` RAW (`2,556,480,795` B) also exhibited a silent short packet count (`nb_read_packets=7,826` on run 1 with `rc=0` and `0 B` stderr vs `26,250` on run 2).
- Meanwhile, `ext4` copies with identical SHA-256 (`c20abb55...` for `#2399`, `b5ddf814...` for `#2390`) produced deterministic, baseline-exact timelines across all runs and thread counts.

### 3.2 P2 Guard & Hash-Verified Fallback Verification

Verified both via Vitest (`p2-timeline-staging.test.ts` 8/8) and in isolated Docker (`sha256:d86346...`):
- `probeMedia` & `probeVideoTimeline` reject non-empty `stderr` even when `exitCode === 0` (`P2_STDERR_EXIT0_REJECT_OK=true`).
- `shouldStageSourceToScratch` inside container detected `{ stage: true, sourceFsType: "9p", scratchFsType: "ext4" }`.
- `stageSourceToScratch` staged `#2399` (`3,451,166,883` B, `baselineExactMatch=true` against `timeline-ext4.json`), `#2390` (`2,556,480,795` B), and `#2389` (`4,901,745,279` B) with matching SHA-256 and complete `/scratch/rec_*` cleanup after completion.
- Truncated source timelines threw `/Incomplete source video timeline/` in `assertSourceTimelineCompleteness` prior to chunk planning or VMAF sampling.

---

## 4. Multi-Job Performance Benchmark & `#2389`/`#2390` Parity

### 4.1 2 vs 6 Thread `verifyDecodeIntegrity` Under Multi-Job Load (`NPROC=8`, Live Recorder + AI Vision Running)

Executed 2 concurrent `#2399` full decodes (`jobA`, `jobB`) simultaneously (`task-416`):

| Setting | Batch Wall Time | `jobA` CPU (`user + sys`) | `jobB` CPU (`user + sys`) | Peak RSS (`jobA` / `jobB`) | Mid-Run Host Load |
|---|---:|---:|---:|---:|---:|
| **`threads=2`** | **`257.97s`** | **`348.89s`** (`327.08u + 21.80s`) | **`346.86s`** (`324.81u + 22.05s`) | **`130,580 KB` / `130,716 KB`** | **`7.51`** |
| `threads=6` | `271.51s` (`+13.54s` slower) | `420.17s` (`363.74u + 56.43s`) | `419.71s` (`363.93u + 55.78s`) | `156,216 KB` / `156,160 KB` | `13.03` |

- `threads=6` ran **`13.54s` slower** in wall time while consuming **`+20.7%` total CPU**, **`2.56x` kernel sys CPU**, and **`+19.5%` RSS** due to 12 decode threads oversubscribing 8 cores alongside live ingestion.
- **Note on current code:** `verifyDecodeIntegrity` does not currently pin `-threads` (uses FFmpeg default `auto`). Based on this benchmark, pinning decode verification to `-threads 2` is strongly recommended alongside O2–O4 rollout while keeping scan (`-threads 6` over ext4) and FFV1 staging (`-threads 4` serial).

### 4.2 `#2390` & `#2389` O2 / O3 Parity on Staged Ext4

| Recording | FPS / Duration | O2 Parity (`t2 === t6`) | O3 Staging (`-threads 4`) + `av1_nvenc` + `libvmaf_cuda` |
|---|---|---|---|
| `#2390` (`cam177/20261123_054258_1_14.mp4`) | VFR ~13.38 fps / 1022s | `timelinePts=26,250`, `rawFrameCount=26,244`, `keyframes=525`, `mp4Frames=26,244` | `o3StageRefMs=6,048 ms`, `o3StageDistMs=3,960 ms`, `assertVideoCadence` PASS (`291` frames), `libvmaf_cuda` `mean=87.47`, `p25=86.43` |
| `#2389` (`cam177/20261123_040117_1_2.mp4`) | VFR ~30.1 fps / 1948s | `timelinePts=58,456`, `rawFrameCount=58,456`, `keyframes=1,169`, `mp4Frames=58,456` | `o3StageDistMs=4,535 ms`, `assertVideoCadence` PASS (`300` frames), `libvmaf_cuda` `mean=86.93`, `p25=85.88` |

---

## 5. Original Fixture Integrity & Environment State

All 6 source RAW and compressed MP4 files verified byte-identical after all experiments (`task-547`):

| Recording | Artifact | Size (Bytes) | SHA-256 (Verified Unchanged) |
|---|---|---:|---|
| `#2399` | RAW (`cam74/20261125_170243_1_1.mp4`) | `3,451,166,883` | `c20abb55bfe99702be9777a2a161ab4d22b0a118eaaf0e8c3496329b441465a7` |
| `#2399` | MP4 (`cam74/20261125_170243_1_1.mp4`) | `84,484,790` | `ec18870d8fe5b5c2db5d5adafa6588e384b3829e8db28ed777aeb19a7ffeba74` |
| `#2389` | RAW (`cam177/20261123_040117_1_2.mp4`) | `4,901,745,279` | `144aec333c21df3d26946da902fdde6cac8778761583e0b755371c22819119c3` |
| `#2389` | MP4 (`cam177/20261123_040117_1_2.mp4`) | `79,957,377` | `783e83e22b122c60396a28b8ee735dba60d9a7634c3ed0fcaebf6af814fd011a` |
| `#2390` | RAW (`cam177/20261123_054258_1_14.mp4`) | `2,556,480,795` | `b5ddf814c3b2ef90aaa805b4cc9ceeb9461f44ed79cf2302cfb9cbd1960d7dae` |
| `#2390` | MP4 (`cam177/20261123_054258_1_14.mp4`) | `52,086,929` | `7389eb54278c5988c81e7b4b4546f3f488ac2326886c337a209310a984bb1f06` |

- **Temporary verifier containers:** 0 remaining (`REMAINING_QUANTIS_V=0`); production `vms-transcode-worker` and stack remain healthy on baseline images. *(Note: during `bench.py` cleanup `#53`, a broad ancestor filter removed `vms-transcode-worker`, which `@verifier` immediately restored via `docker compose up -d --no-deps --no-build --pull never --wait transcode-worker` on the exact unchanged `sha256:d86346...` image.)*

---

## 6. Readiness & Next Recommendations

1. **Ready for O2–O4 Rollout Approval:** Both P1 (including VFR null-muxer safety) and P2 (9p partial-scan guard + hash-verified ext4 fallback) are implemented on host, verified against `#2399`, `#2389`, `#2390`, and adversarial corruption/truncation fixtures.
2. **Thread Configuration Recommendation for O2–O4:**
   - **Source timeline scan (`O2`):** `6` threads *when staged on `ext4`* (already fast and deterministic once P2 stages 9p inputs locally).
   - **FFV1 reference/distorted staging (`O3`):** `4` threads serial.
   - **Full CPU decode integrity (`verifyDecodeIntegrity`):** Pin **`-threads 2`** (recommended small pre-deploy addition) so concurrent workers finish faster without oversubscribing 8 host cores.
3. **Production Deployment:** Rebuild and restart `transcode-worker` / `api-server` only after user sign-off.

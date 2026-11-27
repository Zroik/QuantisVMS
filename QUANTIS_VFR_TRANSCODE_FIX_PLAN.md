# Quantis VFR transcode and VMAF fix plan

**Decision.** Make the video frame window explicit and use the same source frames for probe encoding and quality scoring. Align final verification against the actual concatenated video timeline. Keep VFR in published MP4s, keep exact CUDA frame counts, and retain the existing full-decode check before publish. Develop this as a worker change on the deployed FFmpeg 9.1 stack.

## 1. Incident evidence for 23 November 2026

| Recording | Verified on this installation | What remains to establish |
|---|---|---|
| **#2390** | Both video and container start at **1.780211 s** (160219 ticks at 1/90000). The live worker uses **10 s** samples. The deployed runner reproduced the exact chunk 4 failure at offset 382 s with AV1 p7/CQ48. It counted **232** and encoded **255**. The correct half-open interval for this file is **[34540219, 35440219)** in source ticks. The current ffprobe seek omitted the first 22 in-window frames. Seeking earlier recovered **254** in-window frames. The legacy encoder emitted **255** from its independently bounded input. An explicit trim produced a 254-frame lossless sample, and its AV1 encode returned **254 CUDA scores**. | Verify the actual production implementation with audio, NVDEC, all supported encoders, and the final concat path. |
| **#2389** | The video and container start at **0**. All 12 chunks reached ENCODED and SQL contains accepted CUDA and CPU probe rows from earlier in the job. The last untagged VMAF warnings immediately before failure show **303 scored vs 300 expected** on both CUDA attempts. The recording failed with the generic CUDA/CPU error. This strongly places the incident in final verification and shows why a one-frame allowance would be insufficient. | Recover the failing verification window and run both backends with contextual logs. The old runner logs rejection reasons only for CUDA. The displayed 60000 ms is the watchdog budget. It gives no evidence of an actual timeout. |

Frame-rate summaries are useful context. They cannot identify which frames were compared. In #2390, equal stream and container start times also mean that simply subtracting the stream-to-container start difference leaves the seek unchanged. The failing seek and trim behavior is measurable directly. [FFprobe interval semantics](https://ffmpeg.org/ffprobe.html#Main-options) · [FFmpeg seek and timestamp options](https://ffmpeg.org/ffmpeg.html#Main-options)

The active worker image was `sha256:a4fbc14b7ccac3b3e0bc30ec451a01dab8d4adff6d31ebb81f80b5e5c3721aab` and reported FFmpeg 9.1. Both rows had status FAILED after three attempts and null raw deletion timestamps. Both files existed under `/data/raw/cam177/` during inspection. The worker's immediate deletion setting and the stored deferred deletion setting both read false.

## 2. Capture a repeatable baseline

Run the following in the WSL distro that owns the Docker deployment. The disposable container mounts footage read-only and uses only its local scratch files. The incident image must be present locally. Expect `LEGACY 232 255`, a 254-frame `WINDOW` and `PAIR` with backend `cuda` and 254 scored frames.

```bash
cd /mnt/d/anothervms
image=sha256:a4fbc14b7ccac3b3e0bc30ec451a01dab8d4adff6d31ebb81f80b5e5c3721aab
docker image inspect --format '{{.Id}}' "$image"

docker run -i --rm --pull=never --network none --gpus all \
  -e NVIDIA_DRIVER_CAPABILITIES=compute,utility,video \
  --mount type=bind,src="$PWD/data/raw/cam177",dst=/fixtures,readonly \
  --entrypoint node "$image" --input-type=module - <<'REPRO_2390'
import { TranscodeMediaRunner } from './dist/transcode/media-runner.js';
import { defaultProcessExecutor } from './dist/vmaf/runner.js';
const media=new TranscodeMediaRunner();
const raw='/fixtures/20261123_054258_1_14.mp4';
const run=async (...args)=>{
 const res=await defaultProcessExecutor('ffmpeg',args,60000);
 if(res.exitCode!==0||res.timedOut)throw Error(res.stderr.slice(-1500));
 return res.stderr;
};
const expected=await media.countSliceDecodableFrames({filePath:raw,startOffsetSec:382,durationSec:10,streamStartSec:1.780211});
await media.encodeProbeSample8Bit({encoder:'av1_nvenc',preset:'p7',cqOrCrf:48,inputPath:raw,outputPath:'/tmp/legacy.mp4',startOffsetSec:382,durationSec:10});
console.log('LEGACY',expected,(await media.probeMedia('/tmp/legacy.mp4')).frames);
const p=await run('-hide_banner','-loglevel','info','-xerror','-copyts','-seek_timestamp','1','-ss','378','-i',raw,'-map','0:v:0','-an','-vf','trim=start_pts=34540219:end_pts=35440219,showinfo,setpts=PTS-STARTPTS','-fps_mode','passthrough','-enc_time_base','demux','-c:v','ffv1','-threads','2','/tmp/ref.nut');
const pts=[...p.matchAll(/pts:\s*(-?\d+)\s+pts_time:/g)].map(x=>Number(x[1]));
const ref=await media.probeMedia('/tmp/ref.nut');
console.log('WINDOW',JSON.stringify({firstPts:pts[0],lastPts:pts.at(-1),count:pts.length,probe:ref.frames}));
await run('-hide_banner','-v','error','-i','/tmp/ref.nut','-map','0:v:0','-an','-vf','format=nv12,hwupload_cuda','-c:v','av1_nvenc','-preset','p7','-rc','vbr','-cq','48','-b:v','0','-fps_mode','passthrough','-enc_time_base','demux','/tmp/paired.mp4');
const dist=await media.probeMedia('/tmp/paired.mp4');
const score=await media.scoreVmaf('/tmp/paired.mp4','/tmp/ref.nut',{cudaEnabled:true,referenceFrames:ref.frames,sampleDurationSec:10,dimensions:{width:dist.width,height:dist.height}});
console.log('PAIR',JSON.stringify({reference:ref.frames,candidate:dist.frames,...score}));
REPRO_2390
```

This diagnostic uses a 10-second FFV1/NUT sample and CUDA upload to demonstrate exact frame selection on this file. Its integer ticks and pre-seek are specific to #2390. The production window resolver derives both from probe metadata and verifies seek coverage.

For #2389, start with these read-only queries. The **stored sample start** is the starting point for each final check. Recompute it with the application's chunk and recording clamps. Preserve the successful or failing attempt's concat artifact in isolated scratch long enough to replay both input windows directly.

```sql
SELECT id, status, attempts, failure_reason, raw_deleted_at, updated_at
FROM recordings WHERE id IN (2389, 2390);

SELECT recording_id, chunk_index, start_offset_sec, duration_sec, sample_start_sec, status
FROM recording_chunks WHERE recording_id IN (2389, 2390)
ORDER BY recording_id, chunk_index;

SELECT recording_id, chunk_id, iteration_num, backend, frames_scored, duration_ms, created_at
FROM vmaf_probe_logs WHERE recording_id IN (2389, 2390)
ORDER BY created_at, id;
```

```bash
docker logs --timestamps --since 2026-11-23T06:39:00Z \
  --until 2026-11-23T06:39:39Z vms-transcode-worker 2>&1
```

## 3. Implement in this order

### A. Make the next failure diagnosable

1. In the pipeline, attach **recording ID, phase, chunk index, CQ or verify pass, and both input window bounds** to every scoring invocation. Carry the context to the runner. Include each input's count and first/last PTS with its time base when known. Track elapsed time per backend attempt.
2. In the runner, report separate CPU and CUDA reasons for process error, timeout, missing or invalid score JSON, missing frame identity, and wrong scored count. Include expected and actual counts and subsample. Preserve both reasons in the terminal error. Read back score indices and require the expected complete sequence in the strict paired path. A 300-frame paired sample with CPU subsample 2 expects **150** scores at indices 0, 2, …, 298. Reproduce #2389 with the same final artifact in isolated scratch before assigning a cause to CPU.
3. Keep detailed attempt logs on the worker. Surface a compact phase-specific error with the recording ID and chunk in the existing Processes view through the failure reason. Keep the existing status and API contract. [VMAF runner](apps/api-server/src/vmaf/runner.ts) · [JSON parser](apps/api-server/src/vmaf/parser.ts) · [Processes view](apps/web-dashboard/src/views/ProcessingMonitorView.vue)

### B. Fix source frame selection and probe scoring

1. Use **recording-relative** seconds for chunk and activity-window decisions. Convert those bounds exactly once to absolute source video PTS. Use the same recording origin for all operations on a file. Respect stream versus container start, edit lists, and signed starts. For a stream time base `num/den`, use `ceil((origin + bound) × den / num)` for both bounds and select `startTick <= pts < endTick`. Use rational arithmetic or an exact equivalent at the conversion boundary. Clamp the exclusive end to the chunk boundary.
2. In the shared media runner, seek to a decodable point before the window, then apply explicit decoded timestamp trimming. Use the step 2 command as the reference implementation. For each supported input, prove that decoded preroll reaches the requested start. If coverage is uncertain, back up to a verified earlier keyframe or use a bounded correctness fallback. Confirm that the read continues through the interval end or reaches true EOF. Preserve the distinction between an empty tail and failed or incomplete decoding. Packet count and FPS estimates are diagnostics.
3. Materialize the bounded, video-only window once per probed chunk as a **lossless, PTS-preserving scratch reference**. Reuse it for every CQ candidate. Keep the input pixel format through staging. Apply production probe pixel-format conversion where the probe encode already does it. For NVENC, test software decode of the lossless sample plus upload to CUDA and keep the existing probe encoder/preset/options. Use video-only decode, passthrough timing and a suitable encoder/muxer time base. Confirm that the encoded sample preserves the selected ordered frame sequence and relative cadence within muxer quantization. Count the actual decoded frames in the reference and candidate. Use real `/scratch` admission, file cleanup in finally, and release the sample once the chunk no longer needs CQ trials. Time staging, I/O, encode and score separately. Keep final encoding on its existing NVDEC/NVENC path.
4. Score candidate and staged reference from frame zero with no second raw seek. Use the same certified frame order for CUDA and CPU. Apply EOF controls such as shortest=1 and repeatlast=0 after verifying they emit the complete paired sequence on both filters. If muxer quantization causes a proven off-by-one framesync pairing, assign identical ordinal timestamps **inside the scoring graph only**, after validating frame identity and cadence. Enforce exact CUDA and exact expected subsampled counts on certified pairs. A deterministic pairing/count rejection should fail with its specific reason or retry only after rebuilding the window. Preserve CPU fallback for CUDA runtime failures on the validated pair. [Media runner](apps/api-server/src/transcode/media-runner.ts) · [Probe and final verification callers](apps/api-server/src/transcode/pipeline.ts) · [FFmpeg framesync options](https://ffmpeg.org/ffmpeg-filters.html#Options-for-filters-with-several-inputs-_0028framesync_0029)

### C. Verify the actual concatenated timeline

1. Capture the source interval and ordered frame timeline for each encoded chunk. Check that adjacent half-open chunks cover the intended source video with neither gaps nor duplicates. Compare each output chunk's decoded frame count and relative PTS sequence against that source interval. Derive the start of each chunk on the **actual concatenated video** from its output boundary, using the validated per-chunk frame counts and the final display-order timeline. Check the boundary against the chunk's timing and first frame. Audio packet padding, non-zero stream starts and muxer duration rounding can shift the output origin. Apply each mapped bound identically in counting and scoring. Use the current offset helper only where the one-offset assumption is proven.
2. Pick each verification window on the source timeline with the current clamp. Trim the corresponding raw and final video windows by actual mapped bounds and match them one-to-one in display order. Compare relative PTS against declared time-base quantization. Reject a missing, duplicated or shifted interior frame even when totals match. Validate mapping before rebasing each window for VMAF. For missing or ambiguous timestamps, fail with a reason and keep the raw. One total count or a top-level start-time adjustment is insufficient.
3. Rebuild the affected chunk metadata and final mapping after each re-encode/reconcat. Verify the final selected artifact with the existing strict full decode and publish it only after all required checks. Preserve quality thresholds and verify audio duration, A/V sync, and browser seeking. Keep lossless scratch bounded to the diagnostic windows. [Encoder, concat and decode methods](apps/api-server/src/transcode/media-runner.ts) · [Pipeline verification and publish](apps/api-server/src/transcode/pipeline.ts)

**Reject these shortcuts.** Raising the count tolerance accepts mistakes without proving correspondence. Forcing CFR changes the footage and can repeat or drop frames. Raising the watchdog has no timing evidence for this incident. Selecting CPU alone can reproduce a pairing error. Camera rate changes may reduce future VFR but cannot repair either existing recording.

## 4. Test, canary, then retry the recordings

1. Extend the real-FFmpeg suite with a synthetic VFR input with known frame identities, non-zero video/container starts, B-frames, irregular gaps, and a seek inside a GOP. Include a second fixture where audio begins before video. Assert the exact first and last selected source identities and exclusive end. Test zero-frame tails, CFR compatibility, missing timestamps, and a shifted pair with equal counts. Use the existing one-frame-shift negative control and assert that a mismatched pair never passes as aligned.
2. Add a multi-chunk fixture with an offset at a later concat boundary and a forced retry that changes the concat timing. Test that final verification uses the replacement's mapping. Force a CUDA process failure and prove CPU accepts the same validated pair with expected subsampling. Force a CPU count rejection and a true timeout separately and assert both diagnostic reasons. Ensure deterministic mismatch does not burn two identical GPU attempts. [Real FFmpeg tests](apps/api-server/src/transcode/ffmpeg-real.integration.test.ts) · [VMAF tests](apps/api-server/src/vmaf/index.test.ts) · [Pipeline tests](apps/api-server/src/transcode/pipeline-chunking.test.ts)

```bash
pnpm --filter @vms/api-server exec vitest run --fileParallelism=false \
  src/transcode/encoder_commands.test.ts \
  src/transcode/ffmpeg-real.integration.test.ts \
  src/transcode/pipeline-chunking.test.ts \
  src/transcode/pipeline.integration.test.ts \
  src/transcode/publish-recovery.test.ts \
  src/vmaf/index.test.ts
```

3. Run the same targeted scenarios inside the candidate Linux GPU image. Guard against test early returns when FFmpeg or libvmaf is unavailable. Replay both original files with isolated DB/Redis and storage, starting with the failing windows. Require exact paired counts, first-attempt CUDA scoring on valid windows, no deterministic fallback storm, no frame duplication or loss at chunk joins, final full decode, and sensible duration/A/V sync. Compare per-chunk quality decisions, output size and job latency. A reasoned SKIPPED/no-space-gain result is valid when the candidate reaches that check cleanly and the raw is retained. Both files total about 7.46 GB before output and scratch. Check headroom before making test copies.
4. Deploy only the validated worker in an idle window using the existing image-ID rollback procedure. Keep effective raw deletion off during canaries. Requeue #2390 first through the existing admin endpoint, observe its outcome, then requeue #2389. Use the authenticated application and verify the job actually becomes QUEUED. Respect disk admission and active-job protection. Check the Processes view, current probe rows, final verification logs, output playback and raw presence. Keep the worker image and original recordings available through rollback. Revert if the candidate publishes an invalid output, rejects a previously valid CFR case, or creates a sustained backlog. [Admin requeue handler](apps/api-server/src/routes/recordings.ts#L646) · [Worker cutover and rollback](QUANTIS_FFMPEG_9_1_MIGRATION_PLAN.md)


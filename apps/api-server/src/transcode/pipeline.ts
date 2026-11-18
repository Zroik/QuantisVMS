import fsp from "node:fs/promises";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import type { Redis } from "ioredis";
import { searchCq, type VmafScore } from "../cq-search/index.js";
import { runVmafWithFallback, defaultProcessExecutor } from "../vmaf/runner.js";
import { normalizeLegacyPixelFormat } from "../config/schemas.js";
import { selectProbeWindow, type ActivityWindow } from "./window-selection.js";
import { transitionRecordingStatus } from "../db/transitions.js";

export interface TranscodeJobOptions {
  pool: Pool;
  redis?: Redis | null;
  io?: any;
  deleteRawAfterVerify?: boolean;
  rawDeleteGraceSec?: number;
  tmpDir?: string;
  compressedDir?: string;
  probeIntervalSec?: number;
  probeSampleSec?: number;
  activityWindowSec?: number;
  cqMin?: number;
  cqMax?: number;
  cqSafetyMargin?: number;
  managedByWorker?: boolean;
  executor?: typeof defaultProcessExecutor;
}

export interface TranscodeResult {
  recordingId: number;
  status: "COMPLETED" | "SKIPPED" | "FAILED";
  rawSizeBytes: number;
  compressedSizeBytes?: number;
  savingsBytes?: number;
  savingsPct?: number;
  vmafMean?: number;
  vmafP25?: number;
  qualityGateMet: boolean;
  compressedPath?: string;
  failureReason?: string;
}

async function runCmd(
  cmd: string,
  args: string[],
  timeoutMs: number = 120000,
  executor = defaultProcessExecutor
): Promise<string> {
  const result = await executor(cmd, args, timeoutMs);
  if (result.timedOut) {
    throw new Error(`Command timed out after ${timeoutMs}ms: ${cmd} ${args.join(" ")}`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`Command failed with exit code ${result.exitCode}: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

/**
 * Probes video duration, packet/frame count, width, and height with ffprobe (-count_packets).
 */
async function probeMedia(
  filePath: string,
  executor = defaultProcessExecutor
): Promise<{
  duration: number;
  frames: number;
  width: number;
  height: number;
  size: number;
  fps: number;
}> {
  const args = [
    "-v",
    "error",
    "-count_packets",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height,nb_frames,nb_read_packets,nb_read_frames,r_frame_rate,avg_frame_rate,duration",
    "-show_entries",
    "format=duration,size",
    "-of",
    "json",
    filePath,
  ];

  const stdout = await runCmd("ffprobe", args, 60000, executor);
  const data = JSON.parse(stdout);
  const stream = data.streams?.[0];
  const format = data.format;

  const duration = parseFloat(format?.duration || stream?.duration || "0");
  const rawFrames =
    stream?.nb_frames && stream.nb_frames !== "N/A"
      ? parseInt(stream.nb_frames, 10)
      : stream?.nb_read_packets && stream.nb_read_packets !== "N/A"
        ? parseInt(stream.nb_read_packets, 10)
        : stream?.nb_read_frames && stream.nb_read_frames !== "N/A"
          ? parseInt(stream.nb_read_frames, 10)
          : 0;
  const frames = Number.isFinite(rawFrames) && rawFrames > 0 ? rawFrames : 0;
  const width = stream?.width ? parseInt(stream.width, 10) : 0;
  const height = stream?.height ? parseInt(stream.height, 10) : 0;
  const size = format?.size ? parseInt(format.size, 10) : 0;
  let fps = 0;
  const rate = stream?.avg_frame_rate || stream?.r_frame_rate;
  if (rate) {
    const parts = String(rate).split("/");
    if (parts.length === 2 && Number(parts[1]) > 0) fps = Number(parts[0]) / Number(parts[1]);
    else fps = Number(rate) || 0;
  }

  return { duration, frames, width, height, size, fps };
}

/**
 * Resolves the active encoder with strict nullable per-camera override precedence:
 * - Explicit non-null per-camera `preferred_encoder` overrides global setting (including `av1_nvenc`).
 * - Null/empty per-camera `preferred_encoder` inherits `compression.preferredEncoder`.
 * - Falls back to `av1_nvenc`.
 */
export function resolveSelectedEncoder(
  cameraPreferredEncoder?: string | null,
  configuredEncoder?: string | null
): string {
  const camEnc = cameraPreferredEncoder?.trim() || "";
  const sysEnc = configuredEncoder?.trim() || "";
  return camEnc || sysEnc || "av1_nvenc";
}

export function calculateWeightedVmafMean(
  chunks: Array<{ vmafMean: number; durationSec?: number }>
): number {
  if (chunks.length === 0) return 0;
  const totalWeightedDuration = chunks.reduce((acc, c) => acc + (c.durationSec || 1), 0);
  return Number(
    (
      chunks.reduce((acc, c) => acc + c.vmafMean * (c.durationSec || 1), 0) /
      Math.max(1, totalWeightedDuration)
    ).toFixed(2)
  );
}

export function frameCountTolerance(chunkCount: number): number {
  return 2 * Math.max(1, chunkCount);
}

/**
 * Computes the absolute sample start timestamp inside a multi-chunk recording for
 * post-concat Check 5 verification without double-counting `startOffsetSec` (CRIT-04).
 */
export function computeChunkVerifyStartSec(
  chunk: { startOffsetSec: number; durationSec: number; sampleStartSec: number },
  verifySampleSec: number,
  totalDurationSec: number
): number {
  const maxOffsetInChunk = Math.max(0, chunk.durationSec - verifySampleSec);
  const relOffset = Math.max(
    0,
    Math.min(chunk.sampleStartSec - chunk.startOffsetSec, maxOffsetInChunk)
  );
  return Math.min(
    chunk.startOffsetSec + relOffset,
    Math.max(0, totalDurationSec - verifySampleSec)
  );
}

export function resolveEncoderPreset(encoder: string, userPreset?: string): string {
  const p = userPreset?.trim() || "";
  if (encoder === "av1_nvenc" || encoder === "hevc_nvenc") {
    return /^p[1-7]$/.test(p) ? p : "p5";
  }
  if (encoder === "libx265") {
    const validX265 = [
      "ultrafast",
      "superfast",
      "veryfast",
      "faster",
      "fast",
      "medium",
      "slow",
      "slower",
      "veryslow",
    ];
    return validX265.includes(p) ? p : "medium";
  }
  if (encoder === "libsvtav1") {
    const n = parseInt(p, 10);
    return !isNaN(n) && n >= 0 && n <= 13 ? String(n) : "7";
  }
  return p || "p5";
}

export function buildEncoderArgs(options: {
  encoder: string;
  preset: string;
  cqOrCrf: number;
  inputPath: string;
  outputPath: string;
  startOffsetSec?: number;
  durationSec?: number;
  mode?: "probe_8bit" | "final";
  pixelFormat?: "nv12" | "p010le";
}): string[] {
  const {
    encoder,
    preset,
    cqOrCrf,
    inputPath,
    outputPath,
    startOffsetSec,
    durationSec,
    mode = "final",
    pixelFormat = "p010le",
  } = options;
  const isProbe = mode === "probe_8bit";
  const nvencFmt = isProbe || pixelFormat === "nv12" ? "nv12" : "p010le";
  const audioArgs = isProbe ? ["-an"] : ["-c:a", "copy"];
  const args: string[] = ["-hide_banner", "-y", "-loglevel", "warning"];

  if (encoder === "av1_nvenc") {
    args.push("-hwaccel", "cuda", "-hwaccel_output_format", "cuda");
    if (startOffsetSec !== undefined) args.push("-ss", String(startOffsetSec));
    if (durationSec !== undefined) args.push("-t", String(durationSec));
    args.push("-i", inputPath);
    args.push("-vf", `scale_cuda=format=${nvencFmt}`);
    args.push("-c:v", "av1_nvenc");
    args.push("-preset", preset);
    args.push("-tune", "hq");
    args.push("-rc", "vbr");
    args.push("-cq", String(cqOrCrf));
    args.push("-b:v", "0");
    args.push("-spatial-aq", "1");
    args.push("-temporal-aq", "0");
    args.push("-g", "120");
    args.push("-fps_mode", "passthrough");
    args.push(...audioArgs);
    args.push(outputPath);
  } else if (encoder === "hevc_nvenc") {
    args.push("-hwaccel", "cuda", "-hwaccel_output_format", "cuda");
    if (startOffsetSec !== undefined) args.push("-ss", String(startOffsetSec));
    if (durationSec !== undefined) args.push("-t", String(durationSec));
    args.push("-i", inputPath);
    args.push("-vf", `scale_cuda=format=${nvencFmt}`);
    args.push("-c:v", "hevc_nvenc");
    args.push("-preset", preset);
    args.push("-tune", "hq");
    args.push("-rc", "vbr");
    args.push("-cq", String(cqOrCrf));
    args.push("-b:v", "0");
    args.push("-spatial-aq", "1");
    args.push("-temporal-aq", "0");
    args.push("-g", "120");
    args.push("-tag:v", "hvc1");
    args.push("-fps_mode", "passthrough");
    args.push(...audioArgs);
    args.push(outputPath);
  } else if (encoder === "libx265") {
    if (startOffsetSec !== undefined) args.push("-ss", String(startOffsetSec));
    if (durationSec !== undefined) args.push("-t", String(durationSec));
    args.push("-i", inputPath);
    if (isProbe || options.pixelFormat === "nv12") {
      args.push("-pix_fmt", "yuv420p");
    }
    args.push("-c:v", "libx265");
    args.push("-preset", preset);
    args.push("-crf", String(cqOrCrf));
    args.push("-tag:v", "hvc1");
    args.push("-fps_mode", "passthrough");
    args.push(...audioArgs);
    args.push(outputPath);
  } else if (encoder === "libsvtav1") {
    if (startOffsetSec !== undefined) args.push("-ss", String(startOffsetSec));
    if (durationSec !== undefined) args.push("-t", String(durationSec));
    args.push("-i", inputPath);
    if (isProbe || options.pixelFormat === "nv12") {
      args.push("-pix_fmt", "yuv420p");
    }
    args.push("-c:v", "libsvtav1");
    args.push("-preset", preset);
    args.push("-crf", String(cqOrCrf));
    args.push("-fps_mode", "passthrough");
    args.push(...audioArgs);
    args.push(outputPath);
  } else {
    args.push("-hwaccel", "cuda", "-hwaccel_output_format", "cuda");
    if (startOffsetSec !== undefined) args.push("-ss", String(startOffsetSec));
    if (durationSec !== undefined) args.push("-t", String(durationSec));
    args.push("-i", inputPath);
    args.push("-vf", `scale_cuda=format=${nvencFmt}`);
    args.push("-c:v", encoder);
    args.push("-preset", preset);
    args.push("-tune", "hq");
    args.push("-rc", "vbr");
    args.push("-cq", String(cqOrCrf));
    args.push("-b:v", "0");
    args.push("-spatial-aq", "1");
    args.push("-temporal-aq", "0");
    args.push("-g", "120");
    args.push("-fps_mode", "passthrough");
    args.push(...audioArgs);
    args.push(outputPath);
  }

  return args;
}

/**
 * Full Transcoding & Smart Probing Pipeline Execution (Spec §8.3-§8.7).
 */
export async function processRecordingTranscode(
  recordingId: number,
  options: TranscodeJobOptions
): Promise<TranscodeResult> {
  const {
    pool,
    redis,
    io,
    deleteRawAfterVerify = process.env.DELETE_RAW_AFTER_VERIFY === "true",
    rawDeleteGraceSec = Number(process.env.RAW_DELETE_GRACE_SEC) || 3600,
    tmpDir = path.resolve(process.env.TEMP_DIR || process.env.TMP_DIR || "/data/tmp"),
    compressedDir = path.resolve(process.env.COMPRESSED_DIR || "/data/compressed"),
    probeIntervalSec = Number(process.env.PROBE_INTERVAL_SEC) || 600,
    probeSampleSec = Number(process.env.PROBE_SAMPLE_SEC) || 10,
    activityWindowSec = Number(process.env.ACTIVITY_WINDOW_SEC) || 20,
    cqMin = Number(process.env.CQ_MIN) || 18,
    cqMax = Number(process.env.CQ_MAX) || 48,
    cqSafetyMargin = Number(process.env.CQ_SAFETY_MARGIN) || 0,
    managedByWorker = false,
    executor = defaultProcessExecutor,
  } = options;

  if (probeSampleSec > activityWindowSec) {
    throw new Error("PROBE_SAMPLE_SEC cannot exceed ACTIVITY_WINDOW_SEC");
  }

  let effectiveTmpDir = tmpDir;
  let effectiveCompressedDir = compressedDir;
  let jobTmpDir = path.join(effectiveTmpDir, `rec_${recordingId}`);
  let partialFinalPath: string | null = null;
  let cameraId = 0;

  const emitProgress = async (
    phase: string,
    percent: number,
    extra: Record<string, unknown> = {}
  ): Promise<void> => {
    const done = phase === "COMPLETED" || phase === "SKIPPED" || phase === "FAILED";
    const payload = {
      recording_id: recordingId,
      camera_id: cameraId,
      stage: phase,
      phase,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      done,
      ...extra,
    };
    const statusPayload = {
      recording_id: recordingId,
      camera_id: cameraId,
      status: phase,
    };
    if (redis) {
      await redis.publish("vmaf:progress", JSON.stringify(payload)).catch(() => {});
      await redis.publish("recording:status", JSON.stringify(statusPayload)).catch(() => {});
    }
    if (io) {
      io.to("system").emit("vmaf:progress", payload);
      io.to("system").emit("recording:status", statusPayload);
    }
  };

  try {
    // 1. Fetch recording and camera metadata
    const [recRows] = await pool.query<any[]>(
      `SELECT r.*, c.name as camera_name, c.target_vmaf, c.target_vmaf_p25,
              c.preferred_encoder, c.smart_ai_sampling, c.static_cq_cache, c.static_cq_cached_at
       FROM recordings r
       JOIN cameras c ON c.id = r.camera_id
       WHERE r.id = ?`,
      [recordingId]
    );

    if (recRows.length === 0) {
      throw new Error(`Recording ${recordingId} not found`);
    }

    const rec = recRows[0];
    cameraId = Number(rec.camera_id);
    const rawPath = path.resolve(rec.raw_path);
    const smartAiSampling = Boolean(rec.smart_ai_sampling);

    let configuredEncoder = "";
    let configuredPreset = "";
    let sysTargetVmafMean = 85.0;
    let sysTargetVmafP25 = 81.0;
    let finalPixelFormat: "nv12" | "p010le" = "p010le";
    let configuredVmafBackend: "cuda" | "cpu" = "cuda";

    try {
      const [cfgRows] = await pool.query<any[]>(
        "SELECT config_key, config_value FROM system_config WHERE config_key IN ('compression', 'storage')"
      );
      for (const cfgRow of cfgRows) {
        if (!cfgRow.config_value) continue;
        const val =
          typeof cfgRow.config_value === "string"
            ? JSON.parse(cfgRow.config_value)
            : cfgRow.config_value;
        if (cfgRow.config_key === "compression") {
          if (val?.preferredEncoder) configuredEncoder = String(val.preferredEncoder);
          if (val?.encoderPreset) configuredPreset = String(val.encoderPreset);
          if (val?.targetVmafMean != null && Number(val.targetVmafMean) > 0) {
            sysTargetVmafMean = Number(val.targetVmafMean);
          }
          if (val?.targetVmafP25 != null && Number(val.targetVmafP25) > 0) {
            sysTargetVmafP25 = Number(val.targetVmafP25);
          }
          if (val?.pixelFormat != null) {
            finalPixelFormat = normalizeLegacyPixelFormat(val.pixelFormat);
          }
          if (val?.vmafBackend === "cpu" || val?.vmafBackend === "cuda") {
            configuredVmafBackend = val.vmafBackend;
          }
        } else if (cfgRow.config_key === "storage") {
          const { resolveContainedSubdir } = await import("../config/storage-dirs.js");
          if (!options.compressedDir && val?.compressedDir) {
            const sub = await resolveContainedSubdir(String(val.compressedDir), undefined, {
              createIfMissing: true,
            }).catch(() => null);
            if (sub) effectiveCompressedDir = sub.canonicalPath;
          }
          if (!options.tmpDir && val?.tmpDir) {
            const sub = await resolveContainedSubdir(String(val.tmpDir), undefined, {
              createIfMissing: true,
            }).catch(() => null);
            if (sub) {
              effectiveTmpDir = sub.canonicalPath;
              jobTmpDir = path.join(effectiveTmpDir, `rec_${recordingId}`);
            }
          }
        }
      }
    } catch {
      // fallback
    }

    const targetVmafMean =
      rec.target_vmaf != null && Number(rec.target_vmaf) > 0
        ? Number(rec.target_vmaf)
        : sysTargetVmafMean;
    const targetVmafP25 =
      rec.target_vmaf_p25 != null && Number(rec.target_vmaf_p25) > 0
        ? Number(rec.target_vmaf_p25)
        : sysTargetVmafP25;

    const encoder = resolveSelectedEncoder(rec.preferred_encoder, configuredEncoder);
    const encoderPreset = resolveEncoderPreset(encoder, configuredPreset);

    // Verify raw file exists
    await fsp.access(rawPath);
    const rawStat = await fsp.stat(rawPath);
    const rawSizeBytes = rec.raw_size_bytes ? Number(rec.raw_size_bytes) : rawStat.size;

    const [statusRows] = await pool.query<any[]>(
      "SELECT status FROM recordings WHERE id = ?",
      [recordingId]
    );
    let currentStatus = statusRows[0]?.status;
    if (currentStatus !== "PROBING") {
      if (currentStatus !== "QUEUED") {
        await transitionRecordingStatus(pool, recordingId, "QUEUED");
        currentStatus = "QUEUED";
      }
      await transitionRecordingStatus(pool, recordingId, "PROBING");
    }
    await fsp.mkdir(jobTmpDir, { recursive: true });

    // 2. Fetch activity windows for this recording
    const [winRows] = await pool.query<any[]>(
      `SELECT window_index, start_offset_sec, weighted_activity_score
       FROM recording_activity_windows
       WHERE recording_id = ?
       ORDER BY window_index ASC`,
      [recordingId]
    );

    const rawProbe = await probeMedia(rawPath, executor);
    const totalDurationSec =
      Number.isFinite(rawProbe.duration) && rawProbe.duration > 0
        ? rawProbe.duration
        : Number(rec.duration_sec);
    if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) {
      throw new Error(`Invalid raw recording duration: ${totalDurationSec}`);
    }

    const chunkCount = Math.max(1, Math.ceil(totalDurationSec / probeIntervalSec));
    const chunkResults: Array<{
      chunkRowId: number | null;
      chunkIndex: number;
      startOffsetSec: number;
      durationSec: number;
      samplingMode: string;
      sampleStartSec: number;
      optimalCq: number;
      gateMet: boolean;
      vmafMean: number;
      vmafP25: number;
      chunkVideoPath: string;
      rawSamplePath: string;
    }> = [];

    // 3. Process each chunk (Probing Phase)
    for (let k = 0; k < chunkCount; k++) {
      const chunkStartSec = k * probeIntervalSec;
      const chunkDurationSec = Math.min(probeIntervalSec, totalDurationSec - chunkStartSec);
      if (chunkDurationSec <= 0) continue;

      const chunkTmpDir = path.join(jobTmpDir, `chunk_${k}`);
      await fsp.mkdir(chunkTmpDir, { recursive: true });

      const winResult = selectProbeWindow({
        chunkIndex: k,
        chunkStartSec,
        chunkDurationSec,
        sampleDurationSec: probeSampleSec,
        windowDurationSec: activityWindowSec,
        smartAiSampling,
        windows: winRows as ActivityWindow[],
        staticCqCache: rec.static_cq_cache
          ? { cq: Number(rec.static_cq_cache), cachedAt: rec.static_cq_cached_at }
          : null,
      });

      const sampleStart = winResult.sampleStartSec;
      const refSamplePath = path.join(chunkTmpDir, `ref_sample.mp4`);

      // Pre-create recording_chunks row BEFORE searchCq so vmaf_probe_logs.chunk_id is populated (MED-02)
      await pool.query(
        `INSERT INTO recording_chunks (
          recording_id, chunk_index, start_offset_sec, duration_sec,
          sampling_mode, sample_start_sec, status
        ) VALUES (?, ?, ?, ?, ?, ?, 'PROBING')
        ON DUPLICATE KEY UPDATE
          start_offset_sec = VALUES(start_offset_sec),
          duration_sec = VALUES(duration_sec),
          sampling_mode = VALUES(sampling_mode),
          sample_start_sec = VALUES(sample_start_sec),
          status = 'PROBING'`,
        [
          recordingId,
          k,
          Math.round(chunkStartSec),
          Math.round(chunkDurationSec),
          winResult.samplingMode,
          sampleStart,
        ]
      );
      const [chunkIdRows] = await pool.query<any[]>(
        "SELECT id FROM recording_chunks WHERE recording_id = ? AND chunk_index = ? LIMIT 1",
        [recordingId, k]
      );
      const chunkRowId: number | null = chunkIdRows[0]?.id ? Number(chunkIdRows[0].id) : null;

      await runCmd(
        "ffmpeg",
        [
          "-hide_banner",
          "-y",
          "-loglevel",
          "warning",
          "-ss",
          String(sampleStart),
          "-t",
          String(probeSampleSec),
          "-i",
          rawPath,
          "-map",
          "0:v:0",
          "-c",
          "copy",
          "-an",
          refSamplePath,
        ],
        60000,
        executor
      );

      let refProbe = await probeMedia(refSamplePath, executor);
      if (refProbe.frames <= 1 || refProbe.duration < 0.5) {
        await runCmd(
          "ffmpeg",
          [
            "-hide_banner",
            "-y",
            "-loglevel",
            "warning",
            "-ss",
            "0",
            "-t",
            String(probeSampleSec),
            "-i",
            rawPath,
            "-map",
            "0:v:0",
            "-c",
            "copy",
            "-an",
            refSamplePath,
          ],
          60000,
          executor
        );
        refProbe = await probeMedia(refSamplePath, executor);
      }

      let optimalCq = winResult.cachedCq || 28;
      let gateMet = true;
      let chunkVmafMean = targetVmafMean;
      let chunkVmafP25 = targetVmafP25;

      if (winResult.samplingMode === "static_cache" && winResult.cachedCq) {
        optimalCq = winResult.cachedCq;
      } else {
        let iteration = 0;
        const cqSearchRes = await searchCq(
          async (testedCq: number): Promise<VmafScore> => {
            iteration++;
            const distSamplePath = path.join(chunkTmpDir, `dist_cq${testedCq}.mp4`);
            const probeStartMs = Date.now();

            // Encode 8-bit probe sample so VMAF scores 8-bit vs 8-bit without truncation bias (CRIT-05)
            const probeEncArgs = buildEncoderArgs({
              encoder,
              preset: encoderPreset,
              cqOrCrf: testedCq,
              inputPath: refSamplePath,
              outputPath: distSamplePath,
              mode: "probe_8bit",
            });

            await runCmd("ffmpeg", probeEncArgs, 60000, executor);

            const vmafRes = await runVmafWithFallback(distSamplePath, refSamplePath, {
              ffmpegBin: "ffmpeg",
              sampleDurationSec: probeSampleSec,
              cudaEnabled: configuredVmafBackend !== "cpu",
              referenceFrames: refProbe.frames > 0 ? refProbe.frames : undefined,
              dimensions: { width: refProbe.width, height: refProbe.height },
              tempDir: chunkTmpDir,
              executor,
            });

            const durationMs = Date.now() - probeStartMs;

            await pool.query(
              `INSERT INTO vmaf_probe_logs (
                recording_id, chunk_id, iteration_num, tested_cq, sample_vmaf_mean,
                sample_vmaf_p25, sample_vmaf_hmean, sample_vmaf_min, backend,
                frames_scored, duration_ms
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                recordingId,
                chunkRowId,
                iteration,
                testedCq,
                vmafRes.mean,
                vmafRes.p25,
                vmafRes.hmean ?? null,
                vmafRes.min ?? null,
                vmafRes.backend,
                vmafRes.framesScored,
                durationMs,
              ]
            );

            const probePercent = Math.max(
              2,
              Math.min(44, Math.round(((k + Math.min(iteration, 6) / 7) / chunkCount) * 45))
            );
            const probeStepPayload = {
              recording_id: recordingId,
              camera_id: cameraId,
              chunk_id: chunkRowId,
              chunk_index: k,
              iteration,
              cq: testedCq,
              vmaf_mean: vmafRes.mean,
              vmaf_p25: vmafRes.p25,
              backend: vmafRes.backend,
              duration_ms: durationMs,
              stage: "PROBING",
              phase: "PROBING",
              percent: probePercent,
              done: false,
            };

            if (redis) {
              await redis.publish("transcode:probe_step", JSON.stringify(probeStepPayload));
              await redis.publish("vmaf:progress", JSON.stringify(probeStepPayload));
            }
            if (io) {
              io.to("system").emit("transcode:probe_step", probeStepPayload);
              io.to("system").emit("vmaf:progress", probeStepPayload);
            }

            return {
              mean: vmafRes.mean,
              p25: vmafRes.p25,
              hmean: vmafRes.hmean,
              min: vmafRes.min,
              backend: vmafRes.backend,
              frames: vmafRes.framesScored,
            };
          },
          (score) => score.mean >= targetVmafMean && score.p25 >= targetVmafP25,
          {
            cqMin,
            cqMax,
            safetyMargin: cqSafetyMargin,
            initialHint: rec.static_cq_cache ? Number(rec.static_cq_cache) : undefined,
          }
        );

        optimalCq = cqSearchRes.cq;
        gateMet = cqSearchRes.gateMet;
        chunkVmafMean = cqSearchRes.score.mean;
        chunkVmafP25 = cqSearchRes.score.p25;

        // Persist calibrated static CQ cache on static scene (HIGH-08)
        if (winResult.isStaticScene && gateMet) {
          await pool.query(
            "UPDATE cameras SET static_cq_cache = ?, static_cq_cached_at = UTC_TIMESTAMP(3) WHERE id = ?",
            [optimalCq, cameraId]
          );
          rec.static_cq_cache = optimalCq;
          rec.static_cq_cached_at = new Date();
        }
      }

      chunkResults.push({
        chunkRowId,
        chunkIndex: k,
        startOffsetSec: chunkStartSec,
        durationSec: chunkDurationSec,
        samplingMode: winResult.samplingMode,
        sampleStartSec: sampleStart,
        optimalCq,
        gateMet,
        vmafMean: chunkVmafMean,
        vmafP25: chunkVmafP25,
        chunkVideoPath: path.join(jobTmpDir, `chunk_${k}.mp4`),
        rawSamplePath: refSamplePath,
      });

      await pool.query(
        `UPDATE recording_chunks
         SET optimal_cq = ?, gate_met = ?, vmaf_mean = ?, vmaf_p25 = ?, status = 'PENDING'
         WHERE recording_id = ? AND chunk_index = ?`,
        [optimalCq, gateMet ? 1 : 0, chunkVmafMean, chunkVmafP25, recordingId, k]
      );
    }

    // 4. Encoding Phase
    await transitionRecordingStatus(pool, recordingId, "ENCODING");
    await emitProgress("ENCODING", 45);

    for (let encIdx = 0; encIdx < chunkResults.length; encIdx++) {
      const chunk = chunkResults[encIdx]!;
      const chunkEncArgs = buildEncoderArgs({
        encoder,
        preset: encoderPreset,
        cqOrCrf: Number(chunk.optimalCq),
        inputPath: rawPath,
        outputPath: chunk.chunkVideoPath,
        startOffsetSec: chunk.startOffsetSec,
        durationSec: chunk.durationSec,
        mode: "final",
        pixelFormat: finalPixelFormat,
      });

      const chunkTimeoutMs = Math.max(120000, Math.round(chunk.durationSec * 4000));
      await runCmd("ffmpeg", chunkEncArgs, chunkTimeoutMs, executor);

      await pool.query(
        "UPDATE recording_chunks SET status = 'ENCODED' WHERE recording_id = ? AND chunk_index = ?",
        [recordingId, chunk.chunkIndex]
      );
      await emitProgress(
        "ENCODING",
        45 + Math.round(((encIdx + 1) / Math.max(1, chunkResults.length)) * 33),
        { chunk_index: chunk.chunkIndex, cq: chunk.optimalCq }
      );
    }

    // Concat chunks into final.mp4.partial
    const concatListPath = path.join(jobTmpDir, "chunks.txt");
    const concatLines = chunkResults
      .map((c) => `file '${c.chunkVideoPath.replace(/\\/g, "/")}'`)
      .join("\n");
    await fsp.writeFile(concatListPath, concatLines, "utf-8");

    const camOutDir = path.join(effectiveCompressedDir, `cam${cameraId}`);
    await fsp.mkdir(camOutDir, { recursive: true });

    const rawBasename = path.basename(rawPath);
    const finalFilename = rawBasename.endsWith(".mp4") ? rawBasename : `${rawBasename}.mp4`;
    const finalFinalPath = path.join(camOutDir, finalFilename);
    partialFinalPath = `${finalFinalPath}.partial`;

    const concatArgs = [
      "-hide_banner",
      "-y",
      "-loglevel",
      "warning",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatListPath,
      "-c",
      "copy",
      "-movflags",
      "+faststart",
    ];
    if (encoder === "hevc_nvenc" || encoder === "libx265") {
      concatArgs.push("-tag:v", "hvc1");
    }
    concatArgs.push("-f", "mp4");
    concatArgs.push(partialFinalPath);

    const mergedDurationSec =
      chunkResults.reduce((acc, c) => acc + c.durationSec, 0) || totalDurationSec;
    const concatTimeoutMs = Math.max(60000, Math.round(mergedDurationSec * 1500));
    await runCmd("ffmpeg", concatArgs, concatTimeoutMs, executor);

    // 5. Verification Phase (Spec §8.6)
    await transitionRecordingStatus(pool, recordingId, "VERIFYING", {
      compressed_path: partialFinalPath,
    });
    await emitProgress("VERIFYING", 82);

    const compProbe = await probeMedia(partialFinalPath, executor);
    if (!Number.isFinite(compProbe.duration) || compProbe.duration <= 0) {
      throw new Error(`Compressed output has no readable duration: ${compProbe.duration}`);
    }
    const durationDelta = Math.abs(compProbe.duration - totalDurationSec);
    const maxAllowedDelta = Math.max(1.0, totalDurationSec * 0.005);

    if (durationDelta > maxAllowedDelta) {
      throw new Error(
        `Duration check failed: raw ${totalDurationSec}s vs compressed ${compProbe.duration}s (delta ${durationDelta}s > ${maxAllowedDelta}s)`
      );
    }

    await runCmd(
      "ffmpeg",
      ["-v", "error", "-i", partialFinalPath, "-f", "null", "-"],
      Math.max(60000, Math.round(mergedDurationSec * 1000)),
      executor
    );

    const compStat = await fsp.stat(partialFinalPath);
    let compressedSizeBytes = compStat.size;

    if (compressedSizeBytes >= rawSizeBytes) {
      await fsp.unlink(partialFinalPath);
      partialFinalPath = null;

      await transitionRecordingStatus(pool, recordingId, "SKIPPED", {
        raw_size_bytes: rawSizeBytes,
        compressed_size_bytes: null as any,
        compressed_path: null as any,
        failure_reason: `No space gain: compressed (${compressedSizeBytes}) >= raw (${rawSizeBytes})`,
      });
      await emitProgress("SKIPPED", 100);

      return {
        recordingId,
        status: "SKIPPED",
        rawSizeBytes,
        compressedSizeBytes,
        qualityGateMet: false,
        failureReason: "No space gain",
      };
    }

    const frameTolerance = frameCountTolerance(chunkResults.length);
    if (rawProbe.frames > 0 && compProbe.frames > 0) {
      const frameDelta = Math.abs(compProbe.frames - rawProbe.frames);
      if (frameDelta > frameTolerance) {
        throw new Error(
          `Frame-count parity failed: raw ${rawProbe.frames} vs compressed ${compProbe.frames} (delta ${frameDelta} > ${frameTolerance})`
        );
      }
    }

    // Check 5: per-chunk sample re-check against the FINAL artifact (CRIT-04 relative offset math)
    const allChunksProbeGateMet = chunkResults.every((c) => c.gateMet);
    const verifySampleSec = Math.max(1, Math.min(probeSampleSec, Math.floor(totalDurationSec)));
    const MAX_VERIFY_RETRIES = 2;
    const finalArtifactPath = partialFinalPath;
    const verifyStartMs = Date.now();

    const recheckResults: Array<{ chunkIndex: number; mean: number; p25: number; gateMet: boolean }> =
      [];
    let failingChunks: typeof chunkResults = [];
    let verifyAttempt = 0;
    let lastBackend: "cuda" | "cpu" = "cuda";
    let lastFramesScored = 0;

    while (true) {
      recheckResults.length = 0;
      failingChunks = [];

      for (const chunk of chunkResults) {
        const absStart = computeChunkVerifyStartSec(chunk, verifySampleSec, totalDurationSec);
        const refPath = path.join(jobTmpDir, `verify_ref_${chunk.chunkIndex}.mp4`);
        const distPath = path.join(jobTmpDir, `verify_dist_${chunk.chunkIndex}.mp4`);

        await runCmd(
          "ffmpeg",
          [
            "-hide_banner",
            "-y",
            "-loglevel",
            "warning",
            "-ss",
            String(absStart),
            "-t",
            String(verifySampleSec),
            "-i",
            rawPath,
            "-map",
            "0:v:0",
            "-c",
            "copy",
            "-an",
            refPath,
          ],
          60000,
          executor
        );

        await runCmd(
          "ffmpeg",
          [
            "-hide_banner",
            "-y",
            "-loglevel",
            "warning",
            "-ss",
            String(absStart),
            "-t",
            String(verifySampleSec),
            "-i",
            finalArtifactPath,
            "-map",
            "0:v:0",
            "-c",
            "copy",
            "-an",
            distPath,
          ],
          60000,
          executor
        );

        const verifyRefProbe = await probeMedia(refPath, executor);
        const vmaf = await runVmafWithFallback(distPath, refPath, {
          ffmpegBin: "ffmpeg",
          sampleDurationSec: verifySampleSec,
          cudaEnabled: configuredVmafBackend !== "cpu",
          referenceFrames: verifyRefProbe.frames > 0 ? verifyRefProbe.frames : undefined,
          dimensions: { width: verifyRefProbe.width, height: verifyRefProbe.height },
          tempDir: jobTmpDir,
          executor,
        });

        lastBackend = vmaf.backend;
        lastFramesScored = vmaf.framesScored;
        const gateMet = vmaf.mean >= targetVmafMean && vmaf.p25 >= targetVmafP25;
        recheckResults.push({
          chunkIndex: chunk.chunkIndex,
          mean: vmaf.mean,
          p25: vmaf.p25,
          gateMet,
        });
        await emitProgress(
          "VERIFYING",
          85 + Math.round((recheckResults.length / Math.max(1, chunkResults.length)) * 13),
          { chunk_index: chunk.chunkIndex, vmaf_mean: vmaf.mean, vmaf_p25: vmaf.p25, backend: vmaf.backend }
        );
        if (!gateMet) failingChunks.push(chunk);
      }

      if (failingChunks.length === 0 || verifyAttempt >= MAX_VERIFY_RETRIES) {
        break;
      }

      verifyAttempt++;
      for (const chunk of failingChunks) {
        chunk.optimalCq = Math.max(cqMin, chunk.optimalCq - 2);
        const reencodeArgs = buildEncoderArgs({
          encoder,
          preset: encoderPreset,
          cqOrCrf: Number(chunk.optimalCq),
          inputPath: rawPath,
          outputPath: chunk.chunkVideoPath,
          startOffsetSec: chunk.startOffsetSec,
          durationSec: chunk.durationSec,
          mode: "final",
          pixelFormat: finalPixelFormat,
        });
        const reencodeTimeoutMs = Math.max(120000, Math.round(chunk.durationSec * 4000));
        await runCmd("ffmpeg", reencodeArgs, reencodeTimeoutMs, executor);
        await pool.query(
          "UPDATE recording_chunks SET status = 'ENCODED', optimal_cq = ? WHERE recording_id = ? AND chunk_index = ?",
          [chunk.optimalCq, recordingId, chunk.chunkIndex]
        );
      }

      const retryConcatLines = chunkResults
        .map((c) => `file '${c.chunkVideoPath.replace(/\\/g, "/")}'`)
        .join("\n");
      await fsp.writeFile(concatListPath, retryConcatLines, "utf-8");
      await runCmd("ffmpeg", concatArgs, concatTimeoutMs, executor);
    }

    const finalProbe = await probeMedia(finalArtifactPath, executor);
    compressedSizeBytes = (await fsp.stat(finalArtifactPath)).size;
    if (!Number.isFinite(finalProbe.duration) || finalProbe.duration <= 0) {
      throw new Error(
        `Compressed output has no readable duration after verification: ${finalProbe.duration}`
      );
    }
    const finalDurationDelta = Math.abs(finalProbe.duration - totalDurationSec);
    if (finalDurationDelta > maxAllowedDelta) {
      throw new Error(
        `Duration check failed after verification: raw ${totalDurationSec}s vs compressed ${finalProbe.duration}s`
      );
    }
    if (rawProbe.frames > 0 && finalProbe.frames > 0) {
      const finalFrameDelta = Math.abs(finalProbe.frames - rawProbe.frames);
      if (finalFrameDelta > frameTolerance) {
        throw new Error(
          `Frame-count parity failed after verification: raw ${rawProbe.frames} vs compressed ${finalProbe.frames} (delta ${finalFrameDelta} > ${frameTolerance})`
        );
      }
    }

    if (compressedSizeBytes >= rawSizeBytes) {
      await fsp.unlink(finalArtifactPath);
      partialFinalPath = null;
      await transitionRecordingStatus(pool, recordingId, "SKIPPED", {
        raw_size_bytes: rawSizeBytes,
        compressed_size_bytes: null as any,
        compressed_path: null as any,
        failure_reason: `No space gain after verification: compressed (${compressedSizeBytes}) >= raw (${rawSizeBytes})`,
      });
      await emitProgress("SKIPPED", 100);
      return {
        recordingId,
        status: "SKIPPED",
        rawSizeBytes,
        compressedSizeBytes,
        qualityGateMet: false,
        failureReason: "No space gain",
      };
    }

    if (failingChunks.length > 0 && allChunksProbeGateMet) {
      throw new Error(
        `Post-concat VMAF gate failed for chunk(s) ${failingChunks.map((c) => c.chunkIndex).join(", ")} after ${MAX_VERIFY_RETRIES} retries`
      );
    }

    const recheckDurationMs = Date.now() - verifyStartMs;
    const minOptimalCq = Math.min(...chunkResults.map((c) => c.optimalCq));
    const chunkDurationByIndex = new Map(
      chunkResults.map((c) => [c.chunkIndex, c.durationSec || 1])
    );
    const totalWeightedDuration = chunkResults.reduce((acc, c) => acc + (c.durationSec || 1), 0);
    const avgVmafMean = Number(
      (
        recheckResults.reduce(
          (acc, r) => acc + r.mean * (chunkDurationByIndex.get(r.chunkIndex) || 1),
          0
        ) / Math.max(1, totalWeightedDuration)
      ).toFixed(2)
    );
    const minVmafP25 = Number(Math.min(...recheckResults.map((r) => r.p25)).toFixed(2));

    await pool.query(
      `INSERT INTO vmaf_probe_logs (
        recording_id, chunk_id, iteration_num, tested_cq, sample_vmaf_mean,
        sample_vmaf_p25, sample_vmaf_hmean, sample_vmaf_min, backend,
        frames_scored, duration_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        recordingId,
        chunkResults.length === 1 ? chunkResults[0]!.chunkRowId : null,
        0,
        minOptimalCq,
        avgVmafMean,
        minVmafP25,
        null,
        null,
        lastBackend,
        lastFramesScored,
        recheckDurationMs,
      ]
    );

    await pool.query(
      "UPDATE recording_chunks SET status = 'VERIFIED' WHERE recording_id = ?",
      [recordingId]
    );

    const finalQualityGateMet = allChunksProbeGateMet;

    await fsp.rename(finalArtifactPath, finalFinalPath);
    partialFinalPath = null;

    const savingsBytes = rawSizeBytes - compressedSizeBytes;
    const savingsPct = Number(((savingsBytes / rawSizeBytes) * 100).toFixed(2));
    const verifiedAt = new Date();

    await transitionRecordingStatus(pool, recordingId, "COMPLETED", {
      compressed_path: finalFinalPath,
      compressed_size_bytes: compressedSizeBytes,
      raw_size_bytes: rawSizeBytes,
      optimal_cq: minOptimalCq,
      vmaf_mean: avgVmafMean,
      vmaf_p25: minVmafP25,
      quality_gate_met: finalQualityGateMet ? 1 : 0,
      verified_at: verifiedAt,
    });
    await emitProgress("COMPLETED", 100, {
      vmaf_mean: avgVmafMean,
      vmaf_p25: minVmafP25,
      cq: minOptimalCq,
      backend: lastBackend,
    });

    if (!finalQualityGateMet) {
      if (redis) {
        await redis.publish(
          "system:alert",
          JSON.stringify({
            level: "warning",
            type: "quality_gate_unmet",
            recording_id: recordingId,
            vmaf_mean: avgVmafMean,
            target_mean: targetVmafMean,
            timestamp: new Date().toISOString(),
          })
        );
      }
    } else if (deleteRawAfterVerify && rawDeleteGraceSec === 0) {
      try {
        await fsp.unlink(rawPath);
        await transitionRecordingStatus(pool, recordingId, "COMPLETED", {
          raw_deleted_at: new Date(),
        });
      } catch (e: any) {
        console.warn(`[Pipeline] Could not immediately delete raw file ${rawPath}:`, e.message);
      }
    }

    return {
      recordingId,
      status: "COMPLETED",
      rawSizeBytes,
      compressedSizeBytes,
      savingsBytes,
      savingsPct,
      vmafMean: avgVmafMean,
      vmafP25: minVmafP25,
      qualityGateMet: finalQualityGateMet,
      compressedPath: finalFinalPath,
    };
  } catch (err: any) {
    if (partialFinalPath) {
      try {
        await fsp.unlink(partialFinalPath);
      } catch {}
    }

    if (!managedByWorker) {
      try {
        const [rows] = await pool.query<any[]>("SELECT status FROM recordings WHERE id = ?", [
          recordingId,
        ]);
        const status = rows[0]?.status;
        if (status && status !== "COMPLETED" && status !== "SKIPPED") {
          await transitionRecordingStatus(pool, recordingId, "FAILED", {
            failure_reason: err?.message || "transcode failed",
          });
          await emitProgress("FAILED", 0);
        }
      } catch (transitionErr: any) {
        console.error(
          `[Pipeline] Could not record failure for #${recordingId}: ${transitionErr.message}`
        );
      }
    }

    throw err;
  } finally {
    try {
      await fsp.rm(jobTmpDir, { recursive: true, force: true });
    } catch {}
  }
}

import fsp from "node:fs/promises";
import {
  defaultProcessExecutor,
  getActiveProcessCount,
  killActiveProcesses,
  killProcessTree,
  registerActiveProcess,
  runVmafWithFallback,
  type ProcessExecutionResult,
  type ProcessExecutor,
  type VmafDimensions,
  type VmafInputSeek,
  type VmafRunResult,
} from "../vmaf/runner.js";

export {
  defaultProcessExecutor,
  getActiveProcessCount,
  killActiveProcesses,
  killProcessTree,
  registerActiveProcess,
  type ProcessExecutionResult,
  type ProcessExecutor,
};

export interface ProbeMediaResult {
  duration: number;
  frames: number;
  width: number;
  height: number;
  size: number;
  fps: number;
  hasAudio: boolean;
  startTime: number;
  formatStartTime: number;
}

export type EncoderAudioMode = "copy" | "aac" | "none";

export interface BuildEncoderArgsOptions {
  encoder: string;
  preset: string;
  cqOrCrf: number;
  inputPath: string;
  outputPath: string;
  startOffsetSec?: number;
  durationSec?: number;
  mode?: "probe_8bit" | "final";
  pixelFormat?: "nv12" | "p010le";
  audioMode?: EncoderAudioMode;
}

export interface ExtractSampleOptions {
  inputPath: string;
  outputPath: string;
  startOffsetSec: number;
  durationSec: number;
  timeoutMs?: number;
}

export interface ExtractProbeReferenceOptions {
  inputPath: string;
  outputPath: string;
  sampleStartSec: number;
  durationSec: number;
  chunkStartSec?: number;
  chunkDurationSec?: number;
  chunkIndex?: number;
  timeoutMs?: number;
}

export interface ResolveProbeSampleSliceOptions {
  inputPath: string;
  sampleStartSec: number;
  durationSec: number;
  chunkStartSec?: number;
  chunkDurationSec?: number;
  chunkIndex?: number;
  streamStartSec?: number;
  timeoutMs?: number;
}

export interface ProbeSampleSliceResult {
  startOffsetSec: number;
  frames: number;
}

export interface CountSliceFramesOptions {
  filePath: string;
  startOffsetSec: number;
  durationSec: number;
  streamStartSec?: number;
  timeoutMs?: number;
}

export interface EncodeProbeSampleOptions {
  encoder: string;
  preset: string;
  cqOrCrf: number;
  inputPath: string;
  outputPath: string;
  startOffsetSec?: number;
  durationSec?: number;
  timeoutMs?: number;
}

export interface EncodeFinalChunkOptions {
  encoder: string;
  preset: string;
  cqOrCrf: number;
  inputPath: string;
  outputPath: string;
  startOffsetSec: number;
  durationSec: number;
  pixelFormat: "nv12" | "p010le";
  audioMode?: EncoderAudioMode;
  timeoutMs?: number;
}

export interface ConcatChunksOptions {
  chunkPaths: string[];
  concatListPath: string;
  outputPath: string;
  encoder: string;
  totalDurationSec: number;
  timeoutMs?: number;
}

export interface ScoreVmafOptions {
  sampleDurationSec: number;
  cudaEnabled: boolean;
  referenceFrames?: number;
  dimensions?: VmafDimensions;
  distortedSeek?: VmafInputSeek;
  referenceSeek?: VmafInputSeek;
  tempDir?: string;
  watchdogTimeoutMs?: number;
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

export function buildEncoderArgs(options: BuildEncoderArgsOptions): string[] {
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
  const resolvedAudioMode: EncoderAudioMode = isProbe ? "none" : (options.audioMode ?? "copy");
  const audioArgs =
    resolvedAudioMode === "none"
      ? ["-an"]
      : resolvedAudioMode === "aac"
        ? ["-c:a", "aac", "-b:a", "128k"]
        : ["-c:a", "copy"];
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

function parseFiniteNumber(val: unknown): number | null {
  if (val === undefined || val === null || val === "N/A" || val === "") return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

/**
 * Adjusts a container seek timestamp on `targetProbe` to land on the same video frame
 * as `baseStartSec` on `referenceProbe` when muxing (e.g. AAC priming) introduces a
 * positive video `start_time` offset relative to `format.start_time`.
 */
export function alignSeekOffsetForStreamStart(
  baseStartSec: number,
  targetProbe: Pick<ProbeMediaResult, "startTime" | "formatStartTime">,
  referenceProbe: Pick<ProbeMediaResult, "startTime" | "formatStartTime">
): number {
  const targetOffset = targetProbe.startTime - targetProbe.formatStartTime;
  const refOffset = referenceProbe.startTime - referenceProbe.formatStartTime;
  return Math.max(0, Number((baseStartSec + (targetOffset - refOffset)).toFixed(6)));
}

function buildProbeSampleFallbackStarts(options: {
  sampleStartSec: number;
  durationSec: number;
  chunkStartSec?: number;
  chunkDurationSec?: number;
  chunkIndex?: number;
}): number[] {
  const { sampleStartSec, durationSec, chunkStartSec, chunkDurationSec, chunkIndex } = options;
  const resolvedChunkIndex = chunkIndex ?? (chunkStartSec && chunkStartSec > 0 ? 1 : 0);
  const resolvedChunkStart = chunkStartSec ?? 0;
  const fallbackStarts: number[] = [];

  const pushUniqueStart = (candidate: number) => {
    if (
      Math.abs(candidate - sampleStartSec) > 1e-6 &&
      !fallbackStarts.some((s) => Math.abs(s - candidate) <= 1e-6)
    ) {
      fallbackStarts.push(candidate);
    }
  };

  // Fall back strictly within the same chunk bounds first.
  pushUniqueStart(resolvedChunkStart);
  if (chunkDurationSec !== undefined) {
    pushUniqueStart(
      Math.max(resolvedChunkStart, resolvedChunkStart + chunkDurationSec - durationSec)
    );
  }
  // Only chunk 0 may ever fall back to 0s of the entire recording.
  if (resolvedChunkIndex === 0) {
    pushUniqueStart(0);
  }

  return fallbackStarts;
}

/**
 * Deepened media subprocess runner encapsulating ffprobe packet-level inspection,
 * 8-bit probe vs final chunk encoding, concat muxing, decode verification, VMAF
 * scoring, and active process-group termination across an injectable ProcessExecutor.
 */
export class TranscodeMediaRunner {
  private readonly ffmpegBin: string;
  private readonly ffprobeBin: string;

  constructor(
    private readonly executor: ProcessExecutor = defaultProcessExecutor,
    bins: { ffmpegBin?: string; ffprobeBin?: string } = {}
  ) {
    this.ffmpegBin = bins.ffmpegBin ?? "ffmpeg";
    this.ffprobeBin = bins.ffprobeBin ?? "ffprobe";
  }

  async runCommand(command: string, args: string[], timeoutMs = 120_000): Promise<string> {
    const result = await this.executor(command, args, timeoutMs);
    if (result.timedOut) {
      throw new Error(`Command timed out after ${timeoutMs}ms: ${command} ${args.join(" ")}`);
    }
    if (result.exitCode !== 0) {
      throw new Error(
        `Command failed with exit code ${result.exitCode}: ${result.stderr || result.stdout}`
      );
    }
    return result.stdout;
  }

  async probeMedia(filePath: string, timeoutMs = 60_000): Promise<ProbeMediaResult> {
    const args = [
      "-v",
      "error",
      "-count_packets",
      "-show_entries",
      "stream=codec_type,width,height,nb_frames,nb_read_packets,nb_read_frames,r_frame_rate,avg_frame_rate,duration,start_time",
      "-show_entries",
      "format=duration,size,start_time",
      "-of",
      "json",
      filePath,
    ];

    const stdout = await this.runCommand(this.ffprobeBin, args, timeoutMs);
    const data = JSON.parse(stdout);
    const streams: any[] = Array.isArray(data.streams) ? data.streams : [];
    const stream =
      streams.find((s) => s?.codec_type === "video") ??
      (streams.length > 0 && streams.every((s) => s?.codec_type === undefined)
        ? streams[0]
        : undefined);
    const hasAudio = streams.some((s) => s?.codec_type === "audio");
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
    const formatStartTime = parseFiniteNumber(format?.start_time) ?? 0;
    const startTime =
      parseFiniteNumber(stream?.start_time) ?? formatStartTime;
    let fps = 0;
    const rate = stream?.avg_frame_rate || stream?.r_frame_rate;
    if (rate) {
      const parts = String(rate).split("/");
      if (parts.length === 2 && Number(parts[1]) > 0) fps = Number(parts[0]) / Number(parts[1]);
      else fps = Number(rate) || 0;
    }

    return { duration, frames, width, height, size, fps, hasAudio, startTime, formatStartTime };
  }

  async extractSample(options: ExtractSampleOptions): Promise<void> {
    const { inputPath, outputPath, startOffsetSec, durationSec, timeoutMs = 60_000 } = options;
    await this.runCommand(
      this.ffmpegBin,
      [
        "-hide_banner",
        "-y",
        "-loglevel",
        "warning",
        "-ss",
        String(startOffsetSec),
        "-t",
        String(durationSec),
        "-i",
        inputPath,
        "-map",
        "0:v:0",
        "-c",
        "copy",
        "-an",
        outputPath,
      ],
      timeoutMs
    );
  }

  async extractProbeReferenceSample(
    options: ExtractProbeReferenceOptions
  ): Promise<ProbeMediaResult> {
    const {
      inputPath,
      outputPath,
      sampleStartSec,
      durationSec,
      chunkStartSec,
      chunkDurationSec,
      chunkIndex,
      timeoutMs = 60_000,
    } = options;
    await this.extractSample({
      inputPath,
      outputPath,
      startOffsetSec: sampleStartSec,
      durationSec,
      timeoutMs,
    });

    let refProbe = await this.probeMedia(outputPath, timeoutMs);
    if (refProbe.frames <= 1 || refProbe.duration < 0.5) {
      const fallbackStarts = buildProbeSampleFallbackStarts({
        sampleStartSec,
        durationSec,
        chunkStartSec,
        chunkDurationSec,
        chunkIndex,
      });

      for (const fallbackStart of fallbackStarts) {
        await this.extractSample({
          inputPath,
          outputPath,
          startOffsetSec: fallbackStart,
          durationSec,
          timeoutMs,
        });
        refProbe = await this.probeMedia(outputPath, timeoutMs);
        if (refProbe.frames > 1 && refProbe.duration >= 0.5) {
          break;
        }
      }
    }

    return refProbe;
  }

  /**
   * Resolves a decodable probe slice directly on the source video without `-c copy`
   * sample extraction, staying strictly within chunk bounds for `k > 0`.
   */
  async resolveProbeSampleSlice(
    options: ResolveProbeSampleSliceOptions
  ): Promise<ProbeSampleSliceResult> {
    const {
      inputPath,
      sampleStartSec,
      durationSec,
      chunkStartSec,
      chunkDurationSec,
      chunkIndex,
      streamStartSec,
      timeoutMs = 30_000,
    } = options;

    let bestStart = sampleStartSec;
    let bestFrames = await this.countSliceDecodableFrames({
      filePath: inputPath,
      startOffsetSec: sampleStartSec,
      durationSec,
      streamStartSec,
      timeoutMs,
    });

    if (bestFrames < 0 || bestFrames > 1) {
      return { startOffsetSec: bestStart, frames: bestFrames };
    }

    const fallbackStarts = buildProbeSampleFallbackStarts({
      sampleStartSec,
      durationSec,
      chunkStartSec,
      chunkDurationSec,
      chunkIndex,
    });

    for (const fallbackStart of fallbackStarts) {
      const frames = await this.countSliceDecodableFrames({
        filePath: inputPath,
        startOffsetSec: fallbackStart,
        durationSec,
        streamStartSec,
        timeoutMs,
      });
      if (frames < 0) {
        return { startOffsetSec: sampleStartSec, frames: -1 };
      }
      if (frames > bestFrames) {
        bestStart = fallbackStart;
        bestFrames = frames;
      }
      if (frames > 1) {
        return { startOffsetSec: fallbackStart, frames };
      }
    }

    return { startOffsetSec: bestStart, frames: bestFrames };
  }

  /**
   * Counts decodable video frames within `[startOffsetSec, startOffsetSec + durationSec)`
   * (offset by positive stream `start_time` when reported). Returns -1 when ffprobe output
   * does not expose frame or stream counts so callers never misclassify an unreadable stream
   * or real GPU failure as an empty tail.
   */
  async countSliceDecodableFrames(options: CountSliceFramesOptions): Promise<number> {
    const {
      filePath,
      startOffsetSec,
      durationSec,
      streamStartSec = 0,
      timeoutMs = 30_000,
    } = options;
    const streamStartHint =
      Number.isFinite(streamStartSec) && streamStartSec > 0 ? streamStartSec : 0;
    const intervalStart = Math.max(0, streamStartHint + startOffsetSec);
    // Use absolute end timestamp (plus 1s margin for large GOP / B-frame CTS offset)
    // because ffprobe `%+dur` counts duration from the preceding keyframe rather than startOffsetSec.
    const intervalEnd = intervalStart + Math.max(0, durationSec) + 1.0;

    const args = [
      "-v",
      "error",
      "-read_intervals",
      `${intervalStart}%${intervalEnd}`,
      "-select_streams",
      "v:0",
      "-show_entries",
      "frame=pts_time,best_effort_timestamp_time,pkt_dts_time:stream=start_time,nb_read_frames,nb_frames,nb_read_packets",
      "-of",
      "json",
      filePath,
    ];

    const stdout = await this.runCommand(this.ffprobeBin, args, timeoutMs);
    const data = JSON.parse(stdout);
    if (Array.isArray(data.frames)) {
      if (data.frames.length === 0) return 0;
      const hasTimestamp = data.frames.some(
        (f: any) =>
          f?.pts_time !== undefined ||
          f?.best_effort_timestamp_time !== undefined ||
          f?.pkt_dts_time !== undefined
      );
      if (!hasTimestamp) {
        return data.frames.length;
      }
      const detectedStart = parseFiniteNumber(data.streams?.[0]?.start_time);
      const effectiveStreamStart =
        detectedStart !== null && detectedStart > 0 ? detectedStart : streamStartHint;
      const sliceStart = effectiveStreamStart + startOffsetSec;
      const sliceEnd = sliceStart + durationSec;

      let count = 0;
      for (const frame of data.frames) {
        const rawTs =
          frame?.pts_time && frame.pts_time !== "N/A"
            ? frame.pts_time
            : frame?.best_effort_timestamp_time && frame.best_effort_timestamp_time !== "N/A"
              ? frame.best_effort_timestamp_time
              : frame?.pkt_dts_time && frame.pkt_dts_time !== "N/A"
                ? frame.pkt_dts_time
                : null;
        if (rawTs === null) continue;
        const ts = Number(rawTs);
        if (
          Number.isFinite(ts) &&
          ts >= sliceStart - 0.001 &&
          ts < sliceEnd - 0.0005
        ) {
          count++;
        }
      }
      return count;
    }

    const stream = data.streams?.[0];
    const rawCount =
      stream?.nb_read_frames && stream.nb_read_frames !== "N/A"
        ? parseInt(stream.nb_read_frames, 10)
        : stream?.nb_frames && stream.nb_frames !== "N/A"
          ? parseInt(stream.nb_frames, 10)
          : stream?.nb_read_packets && stream.nb_read_packets !== "N/A"
            ? parseInt(stream.nb_read_packets, 10)
            : -1;
    return Number.isFinite(rawCount) ? rawCount : -1;
  }

  async encodeProbeSample8Bit(options: EncodeProbeSampleOptions): Promise<void> {
    const {
      encoder,
      preset,
      cqOrCrf,
      inputPath,
      outputPath,
      startOffsetSec,
      durationSec,
      timeoutMs = 60_000,
    } = options;
    const args = buildEncoderArgs({
      encoder,
      preset,
      cqOrCrf,
      inputPath,
      outputPath,
      startOffsetSec,
      durationSec,
      mode: "probe_8bit",
    });
    await this.runCommand(this.ffmpegBin, args, timeoutMs);
  }

  async encodeFinalChunk(options: EncodeFinalChunkOptions): Promise<void> {
    const {
      encoder,
      preset,
      cqOrCrf,
      inputPath,
      outputPath,
      startOffsetSec,
      durationSec,
      pixelFormat,
      audioMode,
      timeoutMs = Math.max(120_000, Math.round(durationSec * 4000)),
    } = options;
    const args = buildEncoderArgs({
      encoder,
      preset,
      cqOrCrf,
      inputPath,
      outputPath,
      startOffsetSec,
      durationSec,
      mode: "final",
      pixelFormat,
      audioMode,
    });
    await this.runCommand(this.ffmpegBin, args, timeoutMs);
  }

  async concatChunks(options: ConcatChunksOptions): Promise<void> {
    const {
      chunkPaths,
      concatListPath,
      outputPath,
      encoder,
      totalDurationSec,
      timeoutMs = Math.max(60_000, Math.round(totalDurationSec * 1500)),
    } = options;

    const concatLines = chunkPaths
      .map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`)
      .join("\n");
    await fsp.writeFile(concatListPath, concatLines, "utf-8");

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
    concatArgs.push("-f", "mp4", outputPath);

    await this.runCommand(this.ffmpegBin, concatArgs, timeoutMs);
  }

  async verifyDecodeIntegrity(filePath: string, totalDurationSec: number): Promise<void> {
    await this.runCommand(
      this.ffmpegBin,
      ["-v", "error", "-xerror", "-i", filePath, "-f", "null", "-"],
      Math.max(60_000, Math.round(totalDurationSec * 1000))
    );
  }

  async scoreVmaf(
    distortedPath: string,
    referencePath: string,
    options: ScoreVmafOptions
  ): Promise<VmafRunResult> {
    return runVmafWithFallback(distortedPath, referencePath, {
      ffmpegBin: this.ffmpegBin,
      sampleDurationSec: options.sampleDurationSec,
      watchdogTimeoutMs: options.watchdogTimeoutMs,
      cudaEnabled: options.cudaEnabled,
      referenceFrames: options.referenceFrames,
      dimensions: options.dimensions,
      distortedSeek: options.distortedSeek,
      referenceSeek: options.referenceSeek,
      tempDir: options.tempDir,
      executor: this.executor,
    });
  }

  killActiveProcesses(): number {
    return killActiveProcesses();
  }
}

export async function probeMedia(
  filePath: string,
  executor: ProcessExecutor = defaultProcessExecutor
): Promise<ProbeMediaResult> {
  return new TranscodeMediaRunner(executor).probeMedia(filePath);
}

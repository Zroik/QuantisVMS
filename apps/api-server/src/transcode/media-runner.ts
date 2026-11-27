import path from "node:path";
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
  videoDuration?: number;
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
  stagedInput?: boolean;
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
  stagedInput?: boolean;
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
  window?: VideoWindow;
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
  paired?: boolean;
  context?: string;
}

export interface VideoTimeline {
  tick: number;
  origin: number;
  pts: number[];
  keyframes: number[];
}

export interface ProbeVideoTimelineOptions {
  decodeTimeoutMs?: number;
  threads?: number;
}

export const MAX_LEADING_NON_DISPLAYABLE_PACKETS = 16;

export interface VideoWindow {
  timeline: VideoTimeline;
  start: number;
  end: number;
  first: number;
  last: number;
}

function lowerBound(values: number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle]! < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function videoWindow(timeline: VideoTimeline, offset: number, duration: number): VideoWindow {
  // Job bounds and MP4 format start times are represented in microseconds.
  const boundary = (seconds: number) =>
    Math.ceil(Math.round((timeline.origin + seconds) * 1e6) / (1e6 * timeline.tick) - 1e-7);
  const start = boundary(offset);
  const end = boundary(offset + duration);
  return { timeline, start, end, first: lowerBound(timeline.pts, start), last: lowerBound(timeline.pts, end) };
}

export function sliceVideoWindow(timeline: VideoTimeline, first: number, last: number): VideoWindow {
  return { timeline, first, last, start: timeline.pts[first]!, end: timeline.pts[last] ?? timeline.pts[last - 1]! + 1 };
}

export function assertVideoCadence(reference: VideoWindow, candidate: VideoWindow, context: string): void {
  const frames = reference.last - reference.first;
  const actual = candidate.last - candidate.first;
  if (frames <= 0 || actual !== frames) {
    throw new Error(context + ': expected ' + frames + ' video frames, found ' + actual);
  }
  const expectedPts = reference.timeline.pts;
  const actualPts = candidate.timeline.pts;
  const tolerance = reference.timeline.tick + candidate.timeline.tick + 1e-7;
  for (let i = 1; i < frames; i++) {
    const expected = (expectedPts[reference.first + i]! - expectedPts[reference.first]!) * reference.timeline.tick;
    const observed = (actualPts[candidate.first + i]! - actualPts[candidate.first]!) * candidate.timeline.tick;
    if (Math.abs(expected - observed) > tolerance) {
      throw new Error(context + ': video PTS mismatch at frame ' + i + ' (' + expected + 's vs ' + observed + 's)');
    }
  }
}

function videoSeek(window: VideoWindow, preroll = 2): string[] {
  const { keyframes, tick } = window.timeline;
  // Seek before the covering GOP. Some fragmented MP4s land after a requested in-GOP timestamp.
  const index = lowerBound(keyframes, window.start - Math.ceil(preroll / tick)) - 1;
  if (index <= 0) return [];
  return ["-seek_timestamp", "1", "-ss", (keyframes[index]! * tick).toFixed(6)];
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

  if (options.stagedInput) {
    if (args.includes("-hwaccel")) {
      args.splice(args.indexOf("-hwaccel"), 4);
      args[args.indexOf("-vf") + 1] = 'format=' + nvencFmt + ',hwupload_cuda';
    }
    args.splice(-1, 0, "-map", "0:v:0", "-enc_time_base:v", "demux");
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

export function parseDecodedVideoFrames(stdout: string): number | null {
  let hasProgressEnd = false;
  let lastFrameCount: number | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === "progress=end") {
      hasProgressEnd = true;
      continue;
    }
    const match = /^frame=\s*(\d+)$/.exec(line);
    if (match) {
      lastFrameCount = Number(match[1]);
    }
  }
  if (!hasProgressEnd || lastFrameCount === null || !Number.isSafeInteger(lastFrameCount)) {
    return null;
  }
  return lastFrameCount;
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

    const result = await this.executor(this.ffprobeBin, args, timeoutMs);
    if (result.timedOut) {
      throw new Error(`Command timed out after ${timeoutMs}ms: ${this.ffprobeBin} ${args.join(" ")}`);
    }
    if (result.exitCode !== 0) {
      throw new Error(
        `Command failed with exit code ${result.exitCode}: ${result.stderr || result.stdout}`
      );
    }
    const stderrTrimmed = result.stderr.trim();
    if (stderrTrimmed.length > 0) {
      throw new Error(
        `ffprobe reported errors on stderr for ${path.basename(filePath)}: ${stderrTrimmed.slice(-400)}`
      );
    }
    const data = JSON.parse(result.stdout);
    const streams: any[] = Array.isArray(data.streams) ? data.streams : [];
    const stream =
      streams.find((s) => s?.codec_type === "video") ??
      (streams.length > 0 && streams.every((s) => s?.codec_type === undefined)
        ? streams[0]
        : undefined);
    const hasAudio = streams.some((s) => s?.codec_type === "audio");
    const format = data.format;

    const duration = parseFloat(format?.duration || stream?.duration || "0");
    const parsedStreamDuration = parseFiniteNumber(stream?.duration);
    const videoDuration =
      parsedStreamDuration !== null && parsedStreamDuration > 0 ? parsedStreamDuration : undefined;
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

    return { duration, videoDuration, frames, width, height, size, fps, hasAudio, startTime, formatStartTime };
  }

  async probeVideoTimeline(
    filePath: string,
    decodeTimeoutOrOptions?: number | ProbeVideoTimelineOptions
  ): Promise<VideoTimeline> {
    // H.264 recordings can contain leading packets that do not produce a displayable frame.
    const decodeTimeoutMs =
      typeof decodeTimeoutOrOptions === "number"
        ? decodeTimeoutOrOptions
        : decodeTimeoutOrOptions?.decodeTimeoutMs;
    const requestedThreads =
      typeof decodeTimeoutOrOptions === "object" ? decodeTimeoutOrOptions?.threads : undefined;
    const threads =
      requestedThreads !== undefined && Number.isInteger(requestedThreads) && requestedThreads > 0
        ? requestedThreads
        : 2;
    const decodeSource = decodeTimeoutMs !== undefined;
    const result = await this.executor(this.ffprobeBin, [
      "-v", "error", "-select_streams", "v:0",
      ...(decodeSource
        ? ["-threads", String(threads), "-count_packets", "-show_frames"]
        : ["-show_packets"]),
      "-show_entries", (decodeSource ? "frame=best_effort_timestamp,key_frame" : "packet=pts,flags") +
        ":stream=time_base,nb_frames,nb_read_packets:format=start_time,duration",
      "-of", "json", filePath,
    ], decodeTimeoutMs ?? 120_000);
    if (result.exitCode !== 0 || result.timedOut || result.stderr.trim()) {
      throw new Error("Could not read complete video timeline for " + path.basename(filePath) +
        ": " + (result.timedOut ? "ffprobe timed out" : result.stderr.trim().slice(-400)));
    }
    const data = JSON.parse(result.stdout);
    const stream = data.streams?.[0];
    const [num, den] = String(stream?.time_base).split("/").map(Number);
    const tick = num! / den!;
    const origin = parseFiniteNumber(data.format?.start_time);
    const frames = decodeSource ? data.frames : data.packets;
    if (!(tick > 0) || !Number.isFinite(tick) || origin === null || !Array.isArray(frames)) {
      throw new Error("Video timeline has no usable time base, origin, or frames: " + path.basename(filePath));
    }
    const pts: number[] = [];
    const keyframes: number[] = [];
    for (const frame of frames) {
      if (frame.flags?.includes("D")) continue;
      const value = parseFiniteNumber(decodeSource ? frame.best_effort_timestamp : frame.pts);
      if (value === null || !Number.isSafeInteger(value)) {
        throw new Error("Video frame has no usable presentation timestamp: " + path.basename(filePath));
      }
      pts.push(value);
      if (frame.key_frame === 1 || frame.flags?.includes("K")) keyframes.push(value);
    }
    if (pts.length === 0) {
      throw new Error("Video timeline has no usable frames: " + path.basename(filePath));
    }
    pts.sort((a, b) => a - b);
    keyframes.sort((a, b) => a - b);
    if (pts.some((value, index) => index > 0 && value === pts[index - 1])) {
      throw new Error("Video timeline has duplicate presentation timestamps: " + path.basename(filePath));
    }
    if (decodeSource) {
      const nbFrames = parseFiniteNumber(stream?.nb_frames);
      const nbReadPackets = parseFiniteNumber(stream?.nb_read_packets);
      const reportedTotal =
        nbReadPackets !== null && nbReadPackets > 0
          ? nbReadPackets
          : nbFrames !== null && nbFrames > 0
            ? nbFrames
            : null;
      if (reportedTotal !== null) {
        if (pts.length > reportedTotal + 2) {
          throw new Error(
            `Incomplete or inconsistent video timeline for ${path.basename(filePath)}: decoded ${pts.length} frames exceeds reported ${reportedTotal} packets`
          );
        }
        if (reportedTotal - pts.length > MAX_LEADING_NON_DISPLAYABLE_PACKETS) {
          throw new Error(
            `Incomplete video timeline for ${path.basename(filePath)}: decoded ${pts.length} frames from ${reportedTotal} packets`
          );
        }
      }
    }
    return { tick, origin, pts, keyframes };
  }

  async stageVideoWindow(filePath: string, outputPath: string, window: VideoWindow, context: string): Promise<VideoWindow> {
    const seek = videoSeek(window);
    const filter = 'trim=start_pts=' + window.start + ':end_pts=' + window.end + ',setpts=PTS-(' + window.start + ')';
    const stage = async (seekArgs: string[]) => {
      await this.runCommand(this.ffmpegBin, [
        "-v", "error", "-xerror", "-y", "-copyts", ...seekArgs,
        "-i", filePath, "-map", "0:v:0", "-an", "-vf", filter,
        "-fps_mode", "passthrough", "-enc_time_base:v", "demux",
        "-c:v", "ffv1", "-threads:v", "4", "-f", "nut", outputPath,
      ], 120_000);
      const timeline = await this.probeVideoTimeline(outputPath);
      const actual = sliceVideoWindow(timeline, 0, timeline.pts.length);
      assertVideoCadence(window, actual, context);
      const expectedFirst = (window.timeline.pts[window.first]! - window.start) * window.timeline.tick;
      if (Math.abs(actual.start * timeline.tick - expectedFirst) > window.timeline.tick + timeline.tick) {
        throw new Error(context + ": staged video begins on the wrong PTS");
      }
      return actual;
    };
    if (seek.length > 0) {
      try {
        return await stage(seek);
      } catch (err) {
        // A later seek can skip frames on fragmented inputs. Retry with more preroll.
        const earlier = videoSeek(window, 10);
        if (earlier.length > 0 && earlier.at(-1) !== seek.at(-1)) return stage(earlier);
        if (window.start * window.timeline.tick - window.timeline.origin > 60) throw err;
      }
    }
    return stage([]);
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
      stagedInput: options.stagedInput,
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
      startOffsetSec: options.window ? undefined : startOffsetSec,
      durationSec: options.window ? undefined : durationSec,
      mode: "final",
      pixelFormat,
      audioMode,
    });
    if (options.window) {
      const { window } = options;
      const shift = window.start * window.timeline.tick;
      const end = window.end * window.timeline.tick;
      args.splice(args.indexOf("-i"), 0, "-copyts", ...videoSeek(window));
      const trim = 'trim=start_pts=' + window.start + ':end_pts=' + window.end + ',setpts=PTS-(' + window.start + ')';
      const filterIdx = args.indexOf("-vf");
      if (filterIdx >= 0) args[filterIdx + 1] = trim + ',' + args[filterIdx + 1];
      else args.splice(-1, 0, "-vf", trim);
      args.splice(-1, 0, "-map", "0:v:0", "-enc_time_base:v", "demux");
      if (audioMode !== "none") {
        args.splice(-1, 0, "-map", "0:a:0?");
        if (audioMode === "aac") {
          args.splice(-1, 0, "-af", 'atrim=start=' + shift.toFixed(6) + ':end=' + end.toFixed(6) + ',asetpts=PTS-(' + shift.toFixed(6) + ')/TB');
        }
      }
    }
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

  async verifyDecodeIntegrity(
    filePath: string,
    totalDurationSec: number,
    expectedVideoFrames: number
  ): Promise<void> {
    if (!Number.isInteger(expectedVideoFrames) || expectedVideoFrames <= 0) {
      throw new Error(
        `Decode verification requires expectedVideoFrames > 0, got ${expectedVideoFrames}`
      );
    }
    const timeoutMs = Math.max(60_000, Math.round(totalDurationSec * 1000));
    const args = [
      "-v",
      "error",
      "-xerror",
      "-nostats",
      "-progress",
      "pipe:1",
      "-threads",
      "2",
      "-i",
      filePath,
      "-fps_mode",
      "passthrough",
      "-enc_time_base:v",
      "demux",
      "-f",
      "null",
      "-",
    ];
    const result = await this.executor(this.ffmpegBin, args, timeoutMs);
    if (result.timedOut) {
      throw new Error(`Command timed out after ${timeoutMs}ms: ${this.ffmpegBin} ${args.join(" ")}`);
    }
    if (result.exitCode !== 0) {
      throw new Error(
        `Command failed with exit code ${result.exitCode}: ${result.stderr || result.stdout}`
      );
    }
    const stderrTrimmed = result.stderr.trim();
    if (stderrTrimmed.length > 0) {
      throw new Error(
        `Decode verification reported errors on stderr for ${path.basename(filePath)}: ${stderrTrimmed.slice(-400)}`
      );
    }
    const decodedFrames = parseDecodedVideoFrames(result.stdout);
    if (decodedFrames === null) {
      throw new Error(
        `Decode verification did not report decoded video frame count for ${path.basename(filePath)}`
      );
    }
    if (decodedFrames !== expectedVideoFrames) {
      throw new Error(
        `Decode verification frame-count mismatch for ${path.basename(filePath)}: decoded ${decodedFrames}, expected ${expectedVideoFrames}`
      );
    }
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
      paired: options.paired,
      context: options.context,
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

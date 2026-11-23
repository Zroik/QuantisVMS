import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { parseVmafJson, type VmafParsedResult } from "./parser.js";

const activeChildProcesses = new Set<ChildProcess>();

export function killProcessTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;

  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", child.pid.toString(), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {
        try {
          child.kill("SIGKILL");
        } catch { }
      });
      killer.unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch { }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch { }
    }
  }
}

export function registerActiveProcess(child: ChildProcess): void {
  activeChildProcesses.add(child);
  const cleanup = () => {
    activeChildProcesses.delete(child);
  };
  child.once("close", cleanup);
  child.once("error", cleanup);
}

export function killActiveProcesses(): number {
  let killed = 0;
  for (const child of Array.from(activeChildProcesses)) {
    killProcessTree(child);
    activeChildProcesses.delete(child);
    killed++;
  }
  return killed;
}

export function getActiveProcessCount(): number {
  return activeChildProcesses.size;
}

export interface VmafDimensions {
  width?: number;
  height?: number;
}

export interface VmafInputSeek {
  startOffsetSec?: number;
  durationSec?: number;
}

export interface BuildVmafSeekOptions {
  distortedSeek?: VmafInputSeek;
  referenceSeek?: VmafInputSeek;
}

export interface VmafRunOptions {
  ffmpegBin?: string;
  sampleDurationSec?: number;
  watchdogTimeoutMs?: number;
  cudaEnabled?: boolean;
  referenceFrames?: number;
  dimensions?: VmafDimensions;
  distortedSeek?: VmafInputSeek;
  referenceSeek?: VmafInputSeek;
  tempDir?: string;
  executor?: ProcessExecutor;
}

export interface VmafRunResult extends VmafParsedResult {
  backend: "cuda" | "cpu";
  durationMs: number;
}

export interface ProcessExecutionResult {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

export type ProcessExecutor = (
  command: string,
  args: string[],
  timeoutMs: number
) => Promise<ProcessExecutionResult>;

/**
 * Default process executor with strict watchdog timer, active child registry, and process tree termination.
 */
export const defaultProcessExecutor: ProcessExecutor = (
  command: string,
  args: string[],
  timeoutMs: number
): Promise<ProcessExecutionResult> => {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer: NodeJS.Timeout | null = null;

    const child = spawn(command, args, {
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    registerActiveProcess(child);

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);
    }

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: code,
        timedOut,
        stdout,
        stderr,
      });
    });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      stderr += `\nSpawn error: ${err.message}`;
      resolve({
        exitCode: -1,
        timedOut,
        stdout,
        stderr,
      });
    });
  });
};

export function getVmafSubsample(): number {
  const value = Number(process.env.VMAF_SUBSAMPLE);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 2;
}

export function expectedVmafFrames(referenceFrames: number, backend: "cuda" | "cpu"): number {
  if (referenceFrames <= 0) return 0;
  const subsample = backend === "cpu" ? getVmafSubsample() : 1;
  return Math.ceil(referenceFrames / subsample);
}

function getOptionalCudaThreadsSuffix(): string {
  const raw = process.env.VMAF_CUDA_THREADS?.trim();
  if (!raw) return "";
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? `:n_threads=${parsed}` : "";
}

function appendSeekInputArgs(args: string[], inputPath: string, seek?: VmafInputSeek): void {
  if (
    seek?.startOffsetSec !== undefined &&
    Number.isFinite(seek.startOffsetSec) &&
    seek.startOffsetSec >= 0
  ) {
    args.push("-ss", String(seek.startOffsetSec));
  }
  if (
    seek?.durationSec !== undefined &&
    Number.isFinite(seek.durationSec) &&
    seek.durationSec > 0
  ) {
    args.push("-t", String(seek.durationSec));
  }
  args.push("-i", inputPath);
}

/**
 * Build FFmpeg command arguments for VMAF calculation.
 * Distorted is ALWAYS input 0 [dist], Reference is input 1 [ref] (Spec §2 E7).
 * Quotes log_path, aligns timestamps/timebases across arbitrary seeks, and scales >1080p inputs
 * to 1920x1080 for the standard 1080p VMAF model.
 */
export function buildVmafArgs(
  distortedPath: string,
  referencePath: string,
  logJsonPath: string,
  backend: "cuda" | "cpu",
  dimensions?: VmafDimensions,
  seekOptions?: BuildVmafSeekOptions
): string[] {
  const normDist = distortedPath.replace(/\\/g, "/");
  const normRef = referencePath.replace(/\\/g, "/");
  const escapedLog = logJsonPath.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
  const needsDownscale =
    (dimensions?.width !== undefined && dimensions.width > 1920) ||
    (dimensions?.height !== undefined && dimensions.height > 1080);

  let filterGraph: string;
  if (backend === "cuda") {
    const cudaThreadsSuffix = getOptionalCudaThreadsSuffix();
    const scaleChain = needsDownscale ? ",scale_cuda=1920:1080" : "";
    filterGraph = `[0:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p,hwupload_cuda${scaleChain}[dist];[1:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p,hwupload_cuda${scaleChain}[ref];[dist][ref]libvmaf_cuda=model=version=vmaf_v0.6.1:log_path='${escapedLog}':log_fmt=json${cudaThreadsSuffix}`;
  } else {
    const vmafThreads = process.env.VMAF_THREADS ? Number(process.env.VMAF_THREADS) : 16;
    const vmafSubsample = getVmafSubsample();
    const cpuScale = needsDownscale ? ",scale=1920:1080:flags=bicubic" : "";
    filterGraph = `[0:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p${cpuScale}[dist];[1:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p${cpuScale}[ref];[dist][ref]libvmaf=model=version=vmaf_v0.6.1:log_path='${escapedLog}':log_fmt=json:n_threads=${vmafThreads}:n_subsample=${vmafSubsample}`;
  }

  const args: string[] = ["-hide_banner", "-loglevel", "warning"];
  appendSeekInputArgs(args, normDist, seekOptions?.distortedSeek);
  appendSeekInputArgs(args, normRef, seekOptions?.referenceSeek);
  args.push("-filter_complex", filterGraph, "-an", "-f", "null", "-");
  return args;
}

/**
 * Execute VMAF measurement with watchdog timeout, strict frame count check, and CUDA->CPU fallback.
 */
export async function runVmafWithFallback(
  distortedPath: string,
  referencePath: string,
  options: VmafRunOptions = {}
): Promise<VmafRunResult> {
  const ffmpegBin = options.ffmpegBin ?? "ffmpeg";
  const sampleDurationSec = options.sampleDurationSec ?? 20;
  const timeoutMs = options.watchdogTimeoutMs ?? Math.max(60_000, 6 * sampleDurationSec * 1000);
  const cudaEnabled = options.cudaEnabled ?? true;
  const referenceFrames = options.referenceFrames;
  const dimensions = options.dimensions;
  const seekOptions: BuildVmafSeekOptions | undefined =
    options.distortedSeek || options.referenceSeek
      ? { distortedSeek: options.distortedSeek, referenceSeek: options.referenceSeek }
      : undefined;
  const executor = options.executor ?? defaultProcessExecutor;
  const tempDir = options.tempDir ?? os.tmpdir();

  const startMs = Date.now();
  const logJsonPath = path.join(
    tempDir,
    `vmaf_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.json`
  );

  const cleanupLog = async () => {
    try {
      await fs.unlink(logJsonPath);
    } catch {
      // ignore
    }
  };

  const attemptRun = async (
    backend: "cuda" | "cpu",
    attemptNum: number
  ): Promise<VmafParsedResult | null> => {
    await cleanupLog();
    const args = buildVmafArgs(
      distortedPath,
      referencePath,
      logJsonPath,
      backend,
      dimensions,
      seekOptions
    );
    const execResult = await executor(ffmpegBin, args, timeoutMs);

    if (execResult.timedOut || execResult.exitCode !== 0) {
      if (backend === "cuda") {
        console.warn(
          `[VMAF CUDA Warning] attempt=${attemptNum} reason=process_failed exitCode=${execResult.exitCode} timedOut=${execResult.timedOut}:`,
          execResult.stderr?.slice(-300)
        );
      }
      return null;
    }

    try {
      const content = await fs.readFile(logJsonPath, "utf-8");
      const parsed = parseVmafJson(content);

      if (referenceFrames !== undefined && referenceFrames > 0) {
        const expected = expectedVmafFrames(referenceFrames, backend);
        const tolerance = backend === "cuda" ? 0 : 1;
        if (Math.abs(parsed.framesScored - expected) > tolerance) {
          if (backend === "cuda") {
            console.warn(
              `[VMAF CUDA Warning] attempt=${attemptNum} reason=frame_count_mismatch framesScored=${parsed.framesScored} expected=${expected} tolerance=${tolerance}`
            );
          }
          return null;
        }
      }

      return parsed;
    } catch (err) {
      if (backend === "cuda") {
        console.warn(
          `[VMAF CUDA Warning] attempt=${attemptNum} reason=json_parse_error error=${err instanceof Error ? err.message : String(err)}`
        );
      }
      return null;
    }
  };

  try {
    if (cudaEnabled) {
      let res = await attemptRun("cuda", 1);
      if (res) {
        return {
          ...res,
          backend: "cuda",
          durationMs: Date.now() - startMs,
        };
      }

      res = await attemptRun("cuda", 2);
      if (res) {
        return {
          ...res,
          backend: "cuda",
          durationMs: Date.now() - startMs,
        };
      }
    }

    const cpuRes = await attemptRun("cpu", 1);
    if (cpuRes) {
      return {
        ...cpuRes,
        backend: "cpu",
        durationMs: Date.now() - startMs,
      };
    }

    throw new Error(
      `VMAF calculation failed completely on both CUDA and CPU fallback (timeout: ${timeoutMs}ms, frames: ${referenceFrames ?? "unspecified"})`
    );
  } finally {
    await cleanupLog();
  }
}

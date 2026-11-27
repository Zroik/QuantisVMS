import { describe, it, expect, vi } from "vitest";
import fs from "node:fs/promises";
import { calculateP25, calculatePercentile } from "./percentile.js";
import { parseVmafJson } from "./parser.js";
import {
  buildVmafArgs,
  classifyVmafError,
  expectedVmafFrames,
  runVmafWithFallback,
  VmafUnrecoverableError,
  type ProcessExecutor,
  type ProcessExecutionResult,
} from "./runner.js";

describe("VMAF frame-count expectation (BE-S5)", () => {
  it("accounts for CPU n_subsample=2", () => {
    expect(expectedVmafFrames(500, "cpu")).toBe(250);
    expect(expectedVmafFrames(500, "cuda")).toBe(500);
    expect(expectedVmafFrames(0, "cpu")).toBe(0);
  });
});

describe("VMAF Percentile (Gate G1.8 - NumPy Reference Parity)", () => {
  it("matches NumPy default linear interpolation on 4 elements [80, 85, 90, 95]", () => {
    // NumPy: np.percentile([80.0, 85.0, 90.0, 95.0], 25) = 83.75
    expect(calculateP25([80.0, 85.0, 90.0, 95.0])).toBe(83.75);
  });

  it("matches NumPy on 5 elements [10, 20, 30, 40, 50]", () => {
    // NumPy: np.percentile([10, 20, 30, 40, 50], 25) = 20.0
    expect(calculateP25([10.0, 20.0, 30.0, 40.0, 50.0])).toBe(20.0);
  });

  it("matches NumPy on single element array [88.5]", () => {
    // NumPy: np.percentile([88.5], 25) = 88.5
    expect(calculateP25([88.5])).toBe(88.5);
  });

  it("matches NumPy on 10 elements [70, 72, 75, 78, 80, 82, 85, 87, 90, 92]", () => {
    // NumPy: np.percentile([70, 72, 75, 78, 80, 82, 85, 87, 90, 92], 25) = 75.75
    const arr = [70, 72, 75, 78, 80, 82, 85, 87, 90, 92];
    expect(calculateP25(arr)).toBe(75.75);
  });

  it("handles unsorted input arrays properly", () => {
    const unsorted = [95.0, 80.0, 90.0, 85.0];
    expect(calculateP25(unsorted)).toBe(83.75);
  });

  it("throws on empty array", () => {
    expect(() => calculateP25([])).toThrow("Cannot calculate percentile of empty array");
  });
});

describe("VMAF JSON Parser (Spec §2 E5)", () => {
  it("parses valid libvmaf JSON output and computes p25 from per-frame scores", () => {
    const sampleJson = JSON.stringify({
      version: "3.0.0",
      fps: 25.0,
      pooled_metrics: {
        vmaf: {
          mean: 88.5,
          min: 80.0,
          max: 95.0,
          harmonic_mean: 87.8,
        },
      },
      frames: [
        { frameNum: 0, metrics: { vmaf: 80.0 } },
        { frameNum: 1, metrics: { vmaf: 85.0 } },
        { frameNum: 2, metrics: { vmaf: 90.0 } },
        { frameNum: 3, metrics: { vmaf: 95.0 } },
      ],
    });

    const result = parseVmafJson(sampleJson);
    expect(result.framesScored).toBe(4);
    expect(result.mean).toBe(88.5);
    expect(result.p25).toBe(83.75); // Linear interpolation on [80, 85, 90, 95]
    expect(result.min).toBe(80.0);
    expect(result.max).toBe(95.0);
    expect(result.hmean).toBe(87.8);
  });

  it("throws if no frames were scored", () => {
    const emptyFramesJson = JSON.stringify({
      frames: [],
    });
    expect(() => parseVmafJson(emptyFramesJson)).toThrow("zero scored frames");
  });
});

describe("VMAF Command Arguments (Spec §2 E7)", () => {
  it("places distorted video as input 0 [dist] and reference as input 1 [ref] with settb/setpts alignment", () => {
    const args = buildVmafArgs("dist.mp4", "ref.mp4", "log.json", "cuda");
    expect(args[args.indexOf("-i") + 1]).toBe("dist.mp4");
    expect(args[args.lastIndexOf("-i") + 1]).toBe("ref.mp4");

    const filterIdx = args.indexOf("-filter_complex");
    const filter = args[filterIdx + 1];
    expect(filter).toContain("[0:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p,hwupload_cuda[dist]");
    expect(filter).toContain("[1:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p,hwupload_cuda[ref]");
    expect(filter).toContain("[dist][ref]libvmaf_cuda=model=version=vmaf_v0.6.1:");
    expect(filter).not.toContain(":n_threads=");
  });

  it("builds CPU fallback filter with settb/setpts, model pin, n_threads=16, and n_subsample=2", () => {
    const args = buildVmafArgs("dist.mp4", "ref.mp4", "log.json", "cpu");
    const filterIdx = args.indexOf("-filter_complex");
    const filter = args[filterIdx + 1];
    expect(filter).toContain("[0:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p[dist]");
    expect(filter).toContain("[1:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p[ref]");
    expect(filter).toContain("n_threads=16");
    expect(filter).toContain("n_subsample=2");
    expect(filter).toContain("libvmaf=model=version=vmaf_v0.6.1:");
  });

  it("quotes log_path, omits n_threads on libvmaf_cuda by default, respects valid VMAF_CUDA_THREADS, and downscales >1080p streams (HIGH-07)", () => {
    const prevCudaThreads = process.env.VMAF_CUDA_THREADS;
    try {
      delete process.env.VMAF_CUDA_THREADS;
      const cuda4k = buildVmafArgs("dist.mp4", "ref.mp4", "D:/tmp/my log.json", "cuda", {
        width: 2560,
        height: 1440,
      });
      const cudaFilter = cuda4k[cuda4k.indexOf("-filter_complex") + 1]!;
      expect(cudaFilter).toContain(
        "[0:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p,hwupload_cuda,scale_cuda=1920:1080[dist]"
      );
      expect(cudaFilter).toContain(
        "[1:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p,hwupload_cuda,scale_cuda=1920:1080[ref]"
      );
      expect(cudaFilter).toContain("log_path='D\\:/tmp/my log.json'");
      expect(cudaFilter).not.toContain(":n_threads=");

      process.env.VMAF_CUDA_THREADS = "4";
      const explicitThreadsFilter = buildVmafArgs("dist.mp4", "ref.mp4", "log.json", "cuda")[
        cuda4k.indexOf("-filter_complex") + 1
      ]!;
      expect(explicitThreadsFilter).toContain(":n_threads=4");

      for (const bad of ["0", "-2", "2.5", "abc", " "]) {
        process.env.VMAF_CUDA_THREADS = bad;
        const badFilter = buildVmafArgs("dist.mp4", "ref.mp4", "log.json", "cuda")[
          cuda4k.indexOf("-filter_complex") + 1
        ]!;
        expect(badFilter).not.toContain(":n_threads=");
      }

      const cpu4k = buildVmafArgs("dist.mp4", "ref.mp4", "log.json", "cpu", {
        width: 3840,
        height: 2160,
      });
      const cpuFilter = cpu4k[cpu4k.indexOf("-filter_complex") + 1]!;
      expect(cpuFilter).toContain(
        "[0:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p,scale=1920:1080:flags=bicubic[dist]"
      );
      expect(cpuFilter).toContain(
        "[1:v]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p,scale=1920:1080:flags=bicubic[ref]"
      );
    } finally {
      if (prevCudaThreads === undefined) delete process.env.VMAF_CUDA_THREADS;
      else process.env.VMAF_CUDA_THREADS = prevCudaThreads;
    }
  });

  it("emits -ss and -t before the respective -i inputs for distortedSeek and referenceSeek", () => {
    const cudaArgs = buildVmafArgs("dist.mp4", "ref.mp4", "log.json", "cuda", undefined, {
      distortedSeek: { startOffsetSec: 12.5, durationSec: 10 },
      referenceSeek: { startOffsetSec: 12.5, durationSec: 10 },
    });
    const firstInputIdx = cudaArgs.indexOf("-i");
    const secondInputIdx = cudaArgs.lastIndexOf("-i");
    expect(cudaArgs.slice(firstInputIdx - 4, firstInputIdx + 2)).toEqual([
      "-ss",
      "12.5",
      "-t",
      "10",
      "-i",
      "dist.mp4",
    ]);
    expect(cudaArgs.slice(secondInputIdx - 4, secondInputIdx + 2)).toEqual([
      "-ss",
      "12.5",
      "-t",
      "10",
      "-i",
      "ref.mp4",
    ]);

    const refOnlyCpuArgs = buildVmafArgs("dist_sample.mp4", "raw.mp4", "log.json", "cpu", undefined, {
      referenceSeek: { startOffsetSec: 0, durationSec: 8 },
    });
    const cpuFirstI = refOnlyCpuArgs.indexOf("-i");
    const cpuSecondI = refOnlyCpuArgs.lastIndexOf("-i");
    expect(refOnlyCpuArgs.slice(cpuFirstI - 1, cpuFirstI + 2)).toEqual([
      "warning",
      "-i",
      "dist_sample.mp4",
    ]);
    expect(refOnlyCpuArgs.slice(cpuSecondI - 4, cpuSecondI + 2)).toEqual([
      "-ss",
      "0",
      "-t",
      "8",
      "-i",
      "raw.mp4",
    ]);
  });
});

describe("VMAF Runner, Watchdog & Fallback (Gate G1.4, G1.5)", () => {
  const createMockVmafJson = (framesCount: number, meanScore = 88.0): string => {
    const frames = Array.from({ length: framesCount }, (_, i) => ({
      frameNum: i,
      metrics: { vmaf: meanScore },
    }));
    return JSON.stringify({
      pooled_metrics: { vmaf: { mean: meanScore } },
      frames,
    });
  };

  it("G1.4: Validates frames_scored == reference_frames and rejects frame mismatch", async () => {
    // Executor writes 490 frames when 500 frames are expected
    const fakeExecutor: ProcessExecutor = async (_cmd, args) => {
      const logArg = args.find((a) => a.includes("log_path="));
      const rawLogPath = logArg?.split("log_path='")[1]?.split("'")[0] || "";
      const logPath = rawLogPath.replace(/\\:/g, ":");
      if (logPath) {
        await fs.writeFile(logPath, createMockVmafJson(490));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    // Both CUDA and CPU output 490 instead of 500 -> entire run fails
    await expect(
      runVmafWithFallback("dist.mp4", "ref.mp4", {
        referenceFrames: 500,
        executor: fakeExecutor,
      })
    ).rejects.toThrow("VMAF scoring failed");
  });

  it("G1.5: Simulated CUDA hang times out, triggers CPU fallback, records backend='cpu'", async () => {
    let callCount = 0;

    const simulatedHangExecutor: ProcessExecutor = async (_cmd, args, timeoutMs) => {
      callCount++;
      const isCuda = args.some((a) => a.includes("libvmaf_cuda"));
      const logArg = args.find((a) => a.includes("log_path="));
      const rawLogPath = logArg?.split("log_path='")[1]?.split("'")[0] || "";
      const logPath = rawLogPath.replace(/\\:/g, ":");

      if (isCuda) {
        // Simulate CUDA hang: times out!
        return { exitCode: null, timedOut: true, stdout: "", stderr: "Hang simulated" };
      }

      // CPU fallback succeeds with n_subsample=2 -> ~half the frames
      if (logPath) {
        const scores = JSON.parse(createMockVmafJson(250, 86.5));
        scores.frames.forEach((frame: { frameNum: number }) => { frame.frameNum *= 2; });
        await fs.writeFile(logPath, JSON.stringify(scores));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    const result = await runVmafWithFallback("dist.mp4", "ref.mp4", {
      referenceFrames: 500,
      paired: true,
      watchdogTimeoutMs: 100, // fast timeout for test
      executor: simulatedHangExecutor,
    });

    expect(result.backend).toBe("cpu");
    expect(result.framesScored).toBe(250);
    expect(result.mean).toBe(86.5);
    // CUDA attempt 1 (failed) -> CUDA retry (failed) -> CPU fallback (passed)
    expect(callCount).toBe(3);
  });

  it("logs rejected CUDA attempt 1 (frame mismatch) and succeeds on CUDA attempt 2", async () => {
    let cudaCall = 0;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const executor: ProcessExecutor = async (_cmd, args) => {
        const isCuda = args.some((a) => a.includes("libvmaf_cuda="));
        expect(isCuda).toBe(true);
        cudaCall++;
        const logArg = args.find((a) => a.includes("log_path="));
        const rawLogPath = logArg?.split("log_path='")[1]?.split("'")[0] || "";
        const logPath = rawLogPath.replace(/\\:/g, ":");
        if (logPath) {
          // Attempt 1: short frame count; Attempt 2: exact 100 frames
          await fs.writeFile(logPath, createMockVmafJson(cudaCall === 1 ? 98 : 100, 91.2));
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      };

      const result = await runVmafWithFallback("dist.mp4", "ref.mp4", {
        referenceFrames: 100,
        executor,
      });

      expect(result.backend).toBe("cuda");
      expect(result.framesScored).toBe(100);
      expect(cudaCall).toBe(2);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain("attempt=1");
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain("reason=frame_count_mismatch");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("rejects a certified pair with a missing frame index without repeating the command", async () => {
    const executor = vi.fn<ProcessExecutor>(async (_cmd, args) => {
      const graph = args[args.indexOf("-filter_complex") + 1]!;
      expect(graph).toContain("shortest=1:repeatlast=0");
      const logPath = graph.split("log_path='")[1]!.split("'")[0]!.replace(/\\:/g, ":");
      const scores = JSON.parse(createMockVmafJson(3));
      scores.frames[2].frameNum = 3;
      await fs.writeFile(logPath, JSON.stringify(scores));
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    });
    await expect(runVmafWithFallback("dist.mp4", "ref.mp4", {
      paired: true, referenceFrames: 3, context: "recording=42 phase=verify chunk=1", executor,
    })).rejects.toThrow(/recording=42.*reason=frame_index_mismatch/);
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it("logs rejected CUDA attempt on unreadable/invalid JSON", async () => {
    let call = 0;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const executor: ProcessExecutor = async (_cmd, args) => {
        call++;
        const logArg = args.find((a) => a.includes("log_path="));
        const rawLogPath = logArg?.split("log_path='")[1]?.split("'")[0] || "";
        const logPath = rawLogPath.replace(/\\:/g, ":");
        if (logPath) {
          if (call === 1) {
            await fs.writeFile(logPath, "{not valid json");
          } else {
            await fs.writeFile(logPath, createMockVmafJson(100, 92.0));
          }
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      };

      const result = await runVmafWithFallback("dist.mp4", "ref.mp4", {
        referenceFrames: 100,
        executor,
      });

      expect(result.backend).toBe("cuda");
      expect(call).toBe(2);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain("attempt=1");
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain("reason=json_parse_error");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("classifies deterministic invalid_input, gpu_unavailable, timeout, and transient errors", () => {
    expect(classifyVmafError({ exitCode: 1, timedOut: false, stderr: "dist.mp4: No such file or directory" })).toBe("invalid_input");
    expect(classifyVmafError({ exitCode: 187, timedOut: false, stderr: "" })).toBe("gpu_unavailable");
    expect(classifyVmafError({ exitCode: 1, timedOut: false, stderr: "cuInit failed: no CUDA-capable device" })).toBe("gpu_unavailable");
    expect(classifyVmafError({ exitCode: null, timedOut: true, stderr: "" })).toBe("timeout");
    expect(classifyVmafError({ exitCode: 1, timedOut: false, stderr: "temporary I/O glitch" })).toBe("transient");
  });

  it("fails fast on invalid_input with VmafUnrecoverableError without CUDA retry or CPU fallback", async () => {
    const executor = vi.fn<ProcessExecutor>(async () => ({
      exitCode: 1,
      timedOut: false,
      stdout: "",
      stderr: "ref.nut: No such file or directory",
    }));

    await expect(
      runVmafWithFallback("dist.nut", "ref.nut", { executor, context: "recording=77" })
    ).rejects.toBeInstanceOf(VmafUnrecoverableError);
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it("skips duplicate CUDA retry on gpu_unavailable (exit 187 / cuInit) and falls back directly to CPU", async () => {
    let calls = 0;
    const executor = vi.fn<ProcessExecutor>(async (_cmd, args) => {
      calls++;
      const isCuda = args.some((a) => a.includes("libvmaf_cuda"));
      if (isCuda) {
        return { exitCode: 187, timedOut: false, stdout: "", stderr: "cuInit failed" };
      }
      const graph = args[args.indexOf("-filter_complex") + 1]!;
      const logPath = graph.split("log_path='")[1]!.split("'")[0]!.replace(/\\:/g, ":");
      await fs.writeFile(logPath, createMockVmafJson(50, 89.5));
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    });

    const result = await runVmafWithFallback("dist.nut", "ref.nut", {
      referenceFrames: 100,
      executor,
    });
    expect(result.backend).toBe("cpu");
    expect(calls).toBe(2);
  });
});

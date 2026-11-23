import { describe, it, expect, vi } from "vitest";
import {
  buildEncoderArgs,
  resolveEncoderPreset,
  probeMedia as pipelineProbeMedia,
  frameCountTolerance,
  computeChunkVerifyStartSec,
} from "./pipeline.js";
import {
  TranscodeMediaRunner,
  alignSeekOffsetForStreamStart,
  buildEncoderArgs as runnerBuildEncoderArgs,
  resolveEncoderPreset as runnerResolveEncoderPreset,
  probeMedia as runnerProbeMedia,
  type ProcessExecutor,
} from "./media-runner.js";

describe("FFmpeg Encoder Commands Specification", () => {
  it("resolves user presets correctly", () => {
    // NVENC
    expect(resolveEncoderPreset("av1_nvenc", "p7")).toBe("p7");
    expect(resolveEncoderPreset("hevc_nvenc", "p2")).toBe("p2");
    expect(resolveEncoderPreset("hevc_nvenc", "invalid")).toBe("p5");

    // x265
    expect(resolveEncoderPreset("libx265", "slow")).toBe("slow");
    expect(resolveEncoderPreset("libx265", "veryslow")).toBe("veryslow");
    expect(resolveEncoderPreset("libx265", "invalid")).toBe("medium");

    // libsvtav1
    expect(resolveEncoderPreset("libsvtav1", "4")).toBe("4");
    expect(resolveEncoderPreset("libsvtav1", "10")).toBe("10");
    expect(resolveEncoderPreset("libsvtav1", "invalid")).toBe("7");
  });

  it("builds correct command for av1_nvenc", () => {
    const args = buildEncoderArgs({
      encoder: "av1_nvenc",
      preset: "p6",
      cqOrCrf: 32,
      inputPath: "input.mp4",
      outputPath: "output.mp4",
    });

    const cmd = `ffmpeg ${args.join(" ")}`;
    expect(cmd).toContain("-hwaccel cuda -hwaccel_output_format cuda -i input.mp4");
    expect(cmd).toContain('-vf scale_cuda=format=p010le');
    expect(cmd).toContain("-c:v av1_nvenc");
    expect(cmd).toContain("-preset p6");
    expect(cmd).toContain("-tune hq");
    expect(cmd).toContain("-rc vbr");
    expect(cmd).toContain("-cq 32");
    expect(cmd).toContain("-b:v 0");
    expect(cmd).toContain("-spatial-aq 1");
    expect(cmd).toContain("-temporal-aq 0");
    expect(cmd).toContain("-g 120");
    expect(cmd).toContain("-fps_mode passthrough");
    expect(cmd).toContain("-c:a copy");
    expect(cmd).toContain("output.mp4");
  });

  it("builds correct command for hevc_nvenc", () => {
    const args = buildEncoderArgs({
      encoder: "hevc_nvenc",
      preset: "p4",
      cqOrCrf: 28,
      inputPath: "input.mp4",
      outputPath: "output.mp4",
    });

    const cmd = `ffmpeg ${args.join(" ")}`;
    expect(cmd).toContain("-hwaccel cuda -hwaccel_output_format cuda -i input.mp4");
    expect(cmd).toContain('-vf scale_cuda=format=p010le');
    expect(cmd).toContain("-c:v hevc_nvenc");
    expect(cmd).toContain("-preset p4");
    expect(cmd).toContain("-tune hq");
    expect(cmd).toContain("-rc vbr");
    expect(cmd).toContain("-cq 28");
    expect(cmd).toContain("-b:v 0");
    expect(cmd).toContain("-spatial-aq 1");
    expect(cmd).toContain("-temporal-aq 0");
    expect(cmd).toContain("-g 120");
    expect(cmd).toContain("-tag:v hvc1");
    expect(cmd).toContain("-fps_mode passthrough");
    expect(cmd).toContain("-c:a copy");
    expect(cmd).toContain("output.mp4");
  });

  it("builds correct command for libx265", () => {
    const args = buildEncoderArgs({
      encoder: "libx265",
      preset: "fast",
      cqOrCrf: 26,
      inputPath: "input.mp4",
      outputPath: "output.mp4",
    });

    const cmd = `ffmpeg ${args.join(" ")}`;
    expect(cmd).toContain("-i input.mp4");
    expect(cmd).toContain("-c:v libx265");
    expect(cmd).toContain("-preset fast");
    expect(cmd).toContain("-crf 26");
    expect(cmd).toContain("-tag:v hvc1");
    expect(cmd).toContain("-fps_mode passthrough");
    expect(cmd).toContain("-c:a copy");
    expect(cmd).toContain("output.mp4");
  });

  it("builds correct command for libsvtav1", () => {
    const args = buildEncoderArgs({
      encoder: "libsvtav1",
      preset: "8",
      cqOrCrf: 30,
      inputPath: "input.mp4",
      outputPath: "output.mp4",
    });

    const cmd = `ffmpeg ${args.join(" ")}`;
    expect(cmd).toContain("-i input.mp4");
    expect(cmd).toContain("-c:v libsvtav1");
    expect(cmd).toContain("-preset 8");
    expect(cmd).toContain("-crf 30");
    expect(cmd).toContain("-fps_mode passthrough");
    expect(cmd).toContain("-c:a copy");
    expect(cmd).toContain("output.mp4");
  });
});

describe("Verification helpers (Spec §8.6 item 2)", () => {
  it("allows ±2 frames per chunk for frame-count parity", () => {
    expect(frameCountTolerance(1)).toBe(2);
    expect(frameCountTolerance(3)).toBe(6);
    // Guard against a zero/empty chunk list.
    expect(frameCountTolerance(0)).toBe(2);
  });

  it("uses 8-bit nv12 / yuv420p and strips audio (-an) in probe_8bit mode (CRIT-05)", () => {
    const nvencProbe = buildEncoderArgs({
      encoder: "av1_nvenc",
      preset: "p5",
      cqOrCrf: 30,
      inputPath: "ref.mp4",
      outputPath: "dist.mp4",
      mode: "probe_8bit",
    }).join(" ");
    expect(nvencProbe).toContain("-vf scale_cuda=format=nv12");
    expect(nvencProbe).toContain("-an");
    expect(nvencProbe).not.toContain("p010le");
    expect(nvencProbe).not.toContain("-c:a copy");

    const cpuProbe = buildEncoderArgs({
      encoder: "libx265",
      preset: "fast",
      cqOrCrf: 28,
      inputPath: "ref.mp4",
      outputPath: "dist.mp4",
      mode: "probe_8bit",
    }).join(" ");
    expect(cpuProbe).toContain("-pix_fmt yuv420p");
    expect(cpuProbe).toContain("-an");
  });

  it("computes exact multi-chunk Check 5 sample offsets without double-counting startOffsetSec (CRIT-04)", () => {
    // 1-hour (3600s) recording split into six 600s chunks with 10s sample
    // Chunk 0: [0, 600], peak at 240s -> absStart = 240
    expect(
      computeChunkVerifyStartSec(
        { startOffsetSec: 0, durationSec: 600, sampleStartSec: 240 },
        10,
        3600
      )
    ).toBe(240);

    // Chunk 1: [600, 1200], peak at 800s -> absStart MUST be 800 (NOT 600 + 590 = 1190!)
    expect(
      computeChunkVerifyStartSec(
        { startOffsetSec: 600, durationSec: 600, sampleStartSec: 800 },
        10,
        3600
      )
    ).toBe(800);

    // Chunk 5: [3000, 3600], midpoint at 3295s -> absStart MUST be 3295 (NOT 3590!)
    expect(
      computeChunkVerifyStartSec(
        { startOffsetSec: 3000, durationSec: 600, sampleStartSec: 3295 },
        10,
        3600
      )
    ).toBe(3295);
  });
});

describe("Media runner consolidation & safe probe helpers (BACKEND-008, BACKEND-003)", () => {
  it("re-exports resolveEncoderPreset, buildEncoderArgs, and probeMedia directly from media-runner", () => {
    expect(resolveEncoderPreset).toBe(runnerResolveEncoderPreset);
    expect(buildEncoderArgs).toBe(runnerBuildEncoderArgs);
    expect(pipelineProbeMedia).toBe(runnerProbeMedia);
  });

  it("extractProbeReferenceSample stays within chunk bounds for k > 0 and never falls back to -ss 0", async () => {
    const extractSeekStarts: number[] = [];
    const executor: ProcessExecutor = vi.fn(async (cmd, args) => {
      if (cmd === "ffmpeg") {
        const ssIdx = args.indexOf("-ss");
        if (ssIdx >= 0) extractSeekStarts.push(Number(args[ssIdx + 1]));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (cmd === "ffprobe") {
        // First two tries (895, 600) yield empty/1-frame; tail-aligned 1190 succeeds
        const attempt = extractSeekStarts.length;
        const frames = attempt >= 3 ? "250" : "1";
        const duration = attempt >= 3 ? "10.0" : "0.04";
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ width: 1920, height: 1080, nb_frames: frames, r_frame_rate: "25/1" }],
            format: { duration, size: "10000" },
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    });

    const runner = new TranscodeMediaRunner(executor);
    const probe = await runner.extractProbeReferenceSample({
      inputPath: "/tmp/raw.mp4",
      outputPath: "/tmp/ref.mp4",
      sampleStartSec: 895,
      durationSec: 10,
      chunkStartSec: 600,
      chunkDurationSec: 600,
      chunkIndex: 1,
    });

    expect(extractSeekStarts).toEqual([895, 600, 1190]);
    expect(extractSeekStarts).not.toContain(0);
    expect(probe.frames).toBe(250);
  });

  it("extractProbeReferenceSample may fall back to 0 only for chunkIndex === 0", async () => {
    const extractSeekStarts: number[] = [];
    const executor: ProcessExecutor = vi.fn(async (cmd, args) => {
      if (cmd === "ffmpeg") {
        const ssIdx = args.indexOf("-ss");
        if (ssIdx >= 0) extractSeekStarts.push(Number(args[ssIdx + 1]));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      const attempt = extractSeekStarts.length;
      return {
        exitCode: 0,
        timedOut: false,
        stdout: JSON.stringify({
          streams: [
            {
              width: 1920,
              height: 1080,
              nb_frames: attempt >= 2 ? "150" : "0",
              r_frame_rate: "25/1",
            },
          ],
          format: { duration: attempt >= 2 ? "6.0" : "0", size: "5000" },
        }),
        stderr: "",
      };
    });

    const runner = new TranscodeMediaRunner(executor);
    const probe = await runner.extractProbeReferenceSample({
      inputPath: "/tmp/raw.mp4",
      outputPath: "/tmp/ref.mp4",
      sampleStartSec: 25,
      durationSec: 10,
      chunkStartSec: 0,
      chunkDurationSec: 60,
      chunkIndex: 0,
    });

    expect(extractSeekStarts).toEqual([25, 0]);
    expect(probe.frames).toBe(150);
  });

  it("countSliceDecodableFrames distinguishes 0-frame tails from decodable slices and unknown probe output", async () => {
    const makeProbeRunner = (stdout: string) =>
      new TranscodeMediaRunner(async () => ({
        exitCode: 0,
        timedOut: false,
        stdout,
        stderr: "",
      }));

    // Preceding GOP frames before startOffsetSec=600 -> 0 decodable frames in [600, 605]
    const emptyTailRunner = makeProbeRunner(
      JSON.stringify({
        frames: [{ pts_time: "598.0" }, { pts_time: "599.96" }],
      })
    );
    await expect(
      emptyTailRunner.countSliceDecodableFrames({
        filePath: "raw.mp4",
        startOffsetSec: 600,
        durationSec: 5,
      })
    ).resolves.toBe(0);

    // Frame exists at >= startOffsetSec -> 2 decodable frames
    const validRunner = makeProbeRunner(
      JSON.stringify({
        frames: [{ pts_time: "599.96" }, { pts_time: "600.00" }, { pts_time: "600.04" }],
      })
    );
    await expect(
      validRunner.countSliceDecodableFrames({
        filePath: "raw.mp4",
        startOffsetSec: 600,
        durationSec: 5,
      })
    ).resolves.toBe(2);

    // Missing frame/stream fields -> -1 (never misclassified as 0-frame tail)
    const unknownRunner = makeProbeRunner(JSON.stringify({ streams: [{}] }));
    await expect(
      unknownRunner.countSliceDecodableFrames({
        filePath: "raw.mp4",
        startOffsetSec: 600,
        durationSec: 5,
      })
    ).resolves.toBe(-1);
  });

  it("countSliceDecodableFrames enforces upper bound and respects positive stream start_time", async () => {
    const seenArgs: string[][] = [];
    const runner = new TranscodeMediaRunner(async (_cmd, args) => {
      seenArgs.push(args);
      return {
        exitCode: 0,
        timedOut: false,
        stdout: JSON.stringify({
          streams: [{ start_time: "5.000000" }],
          frames: [
            { pts_time: "6.960000" }, // before 5 + 2 = 7.0
            { pts_time: "7.000000" }, // in [7.0, 9.0)
            { pts_time: "8.960000" }, // in [7.0, 9.0)
            { pts_time: "9.000000" }, // excluded by upper bound (< 9.0 - 0.0005)
            { pts_time: "9.040000" }, // excluded by upper bound
          ],
        }),
        stderr: "",
      };
    });

    const count = await runner.countSliceDecodableFrames({
      filePath: "offset.mp4",
      startOffsetSec: 2,
      durationSec: 2,
      streamStartSec: 5,
    });

    expect(count).toBe(2);
    const intervalIdx = seenArgs[0]!.indexOf("-read_intervals");
    expect(seenArgs[0]![intervalIdx + 1]).toBe("7%10");
  });

  it("supports audioMode='copy'|'aac'|'none' on buildEncoderArgs and direct seek on encodeProbeSample8Bit", async () => {
    const aacCmd = buildEncoderArgs({
      encoder: "libx265",
      preset: "fast",
      cqOrCrf: 26,
      inputPath: "raw.mp4",
      outputPath: "chunk.mp4",
      startOffsetSec: 9,
      durationSec: 9,
      audioMode: "aac",
    }).join(" ");
    expect(aacCmd).toContain("-c:a aac -b:a 128k");
    expect(aacCmd).not.toContain("-c:a copy");

    const noneCmd = buildEncoderArgs({
      encoder: "av1_nvenc",
      preset: "p5",
      cqOrCrf: 30,
      inputPath: "raw.mp4",
      outputPath: "chunk.mp4",
      audioMode: "none",
    }).join(" ");
    expect(noneCmd).toContain("-an");
    expect(noneCmd).not.toContain("-c:a");

    const capturedProbeArgs: string[][] = [];
    const runner = new TranscodeMediaRunner(async (_cmd, args) => {
      capturedProbeArgs.push(args);
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    });
    await runner.encodeProbeSample8Bit({
      encoder: "libx265",
      preset: "fast",
      cqOrCrf: 28,
      inputPath: "raw.mp4",
      outputPath: "dist_cq28.mp4",
      startOffsetSec: 12.5,
      durationSec: 10,
    });
    expect(capturedProbeArgs[0]).toEqual(
      expect.arrayContaining(["-ss", "12.5", "-t", "10", "-i", "raw.mp4", "-an", "dist_cq28.mp4"])
    );
  });

  it("probeMedia detects hasAudio and startTime while preserving video metadata even when audio is stream 0", async () => {
    const runnerWithAudioFirst = new TranscodeMediaRunner(async () => ({
      exitCode: 0,
      timedOut: false,
      stdout: JSON.stringify({
        streams: [
          { codec_type: "audio", nb_frames: "1194", start_time: "0.000000" },
          {
            codec_type: "video",
            width: 1920,
            height: 1080,
            nb_frames: "635",
            r_frame_rate: "25/1",
            start_time: "0.021016",
          },
        ],
        format: { duration: "25.400000", size: "500000", start_time: "0.000000" },
      }),
      stderr: "",
    }));

    const res = await runnerWithAudioFirst.probeMedia("multi.mp4");
    expect(res.hasAudio).toBe(true);
    expect(res.startTime).toBeCloseTo(0.021016, 6);
    expect(res.formatStartTime).toBe(0);
    expect(res.frames).toBe(635);
    expect(res.width).toBe(1920);
    expect(res.fps).toBe(25);

    expect(
      alignSeekOffsetForStreamStart(
        19.7,
        { startTime: 0.021016, formatStartTime: 0 },
        { startTime: 0, formatStartTime: 0 }
      )
    ).toBeCloseTo(19.721016, 6);
  });
});


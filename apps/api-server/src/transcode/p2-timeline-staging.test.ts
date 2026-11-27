import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import type { ProcessExecutor } from "../vmaf/runner.js";
import { TranscodeMediaRunner } from "./media-runner.js";
import { detectFilesystemType, shouldStageSourceToScratch } from "./mount-health.js";
import {
  assertSourceTimelineCompleteness,
  computeFileSha256,
  processRecordingTranscode,
  stageSourceToScratch,
} from "./pipeline.js";

function createP2UnitPool(initialRec: {
  id: number;
  camera_id: number;
  raw_path: string;
  raw_size_bytes: number;
  duration_sec: number;
}) {
  const rec: Record<string, any> = {
    ...initialRec,
    compressed_path: null,
    compressed_size_bytes: null,
    status: "QUEUED",
    failure_reason: null,
    quality_gate_met: null,
  };
  const chunks: any[] = [];
  let nextChunkId = 1;

  const runQuery = async (sql: string, params: any[] = []): Promise<[any, any]> => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("SELECT config_key, config_value FROM system_config")) return [[], []];
    if (s.startsWith("SELECT config_value FROM system_config")) return [[], []];
    if (s.includes("FROM recordings r JOIN cameras c")) {
      return [
        [
          {
            ...rec,
            camera_name: "P2 Cam",
            target_vmaf: 85.0,
            target_vmaf_p25: 81.0,
            preferred_encoder: "av1_nvenc",
            smart_ai_sampling: 0,
            static_cq_cache: null,
            static_cq_cached_at: null,
          },
        ],
        [],
      ];
    }
    if (s === "SELECT status FROM recordings WHERE id = ?") return [[{ status: rec.status }], []];
    if (s.startsWith("SELECT status, camera_id FROM recordings WHERE id = ?")) {
      return [[{ status: rec.status, camera_id: rec.camera_id }], []];
    }
    if (s.startsWith("UPDATE recordings SET ")) {
      const setMatch = s.match(/^UPDATE recordings SET (.+?) WHERE /);
      if (setMatch) {
        setMatch[1]!
          .split(",")
          .map((a) => a.trim())
          .forEach((assign, idx) => {
            const col = assign.split("=")[0]!.trim();
            if (col in rec) rec[col] = params[idx];
          });
      }
      return [{ affectedRows: 1 }, []];
    }
    if (s.includes("FROM recording_activity_windows")) return [[], []];
    if (s.startsWith("INSERT INTO recording_chunks")) {
      let existing = chunks.find((c) => c.chunk_index === Number(params[1]));
      if (!existing) {
        existing = { id: nextChunkId++, chunk_index: Number(params[1]) };
        chunks.push(existing);
      }
      return [{ insertId: existing.id }, []];
    }
    if (s.startsWith("SELECT id FROM recording_chunks WHERE recording_id = ?")) {
      const found = chunks.find((c) => c.chunk_index === Number(params[1]));
      return [found ? [{ id: found.id }] : [], []];
    }
    return [[], []];
  };

  const conn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    query: runQuery,
  };
  return {
    pool: { query: runQuery, getConnection: async () => conn } as unknown as Pool,
    rec,
  };
}

function makeVmafJson(framesCount: number, mean = 90, p25 = 86): string {
  return JSON.stringify({
    pooled_metrics: { vmaf: { mean, min: p25, max: mean, harmonic_mean: mean } },
    frames: Array.from({ length: framesCount }, (_, i) => ({
      frameNum: i,
      metrics: { vmaf: i < Math.ceil(framesCount * 0.25) ? p25 : mean },
    })),
  });
}

describe("P2 source timeline guards and hash-verified ext4 staging", () => {
  let tmpRoot: string;
  let rawDir: string;
  let compDir: string;
  let scratchDir: string;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-p2-test-"));
    rawDir = path.join(tmpRoot, "raw");
    compDir = path.join(tmpRoot, "compressed");
    scratchDir = path.join(tmpRoot, "scratch");
    await fsp.mkdir(rawDir, { recursive: true });
    await fsp.mkdir(compDir, { recursive: true });
    await fsp.mkdir(scratchDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("rejects ffprobe probeMedia and probeVideoTimeline when stderr is non-empty even on exitCode 0", async () => {
    const runner = new TranscodeMediaRunner(async (_cmd, args) => {
      if (args.includes("-show_frames")) {
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ time_base: "1/12800", nb_read_packets: "100" }],
            format: { start_time: "0.000000", duration: "4.000000" },
            frames: Array.from({ length: 100 }, (_, i) => ({
              best_effort_timestamp: i * 512,
              key_frame: i % 25 === 0 ? 1 : 0,
            })),
          }),
          stderr: "[h264 @ 0x1] Invalid NAL unit size (361161 > 24938).\n",
        };
      }
      return {
        exitCode: 0,
        timedOut: false,
        stdout: JSON.stringify({
          streams: [{ codec_type: "video", width: 1280, height: 720, nb_read_packets: "100" }],
          format: { duration: "4.0", size: "1000" },
        }),
        stderr: "[mov,mp4 @ 0x1] transient read error\n",
      };
    });

    await expect(runner.probeMedia("raw.mp4")).rejects.toThrow(/stderr/i);
    await expect(runner.probeVideoTimeline("raw.mp4", 30_000)).rejects.toThrow(
      /Invalid NAL unit size/
    );
  });

  it("rejects empty or packet-truncated timelines in probeVideoTimeline and supports threads option", async () => {
    const seenArgs: string[][] = [];
    const runner = new TranscodeMediaRunner(async (_cmd, args) => {
      seenArgs.push(args);
      if (args.includes("empty.mp4")) {
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ time_base: "1/12800" }],
            format: { start_time: "0.000000" },
            frames: [],
          }),
          stderr: "",
        };
      }
      if (args.includes("truncated.mp4")) {
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ time_base: "1/12800", nb_read_packets: "85920" }],
            format: { start_time: "0.000000", duration: "3436.800000" },
            frames: Array.from({ length: 100 }, (_, i) => ({
              best_effort_timestamp: i * 512,
              key_frame: i === 0 ? 1 : 0,
            })),
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        timedOut: false,
        stdout: JSON.stringify({
          streams: [{ time_base: "1/90000", nb_read_packets: "26" }],
          format: { start_time: "1.780211", duration: "1.0" },
          frames: Array.from({ length: 20 }, (_, i) => ({
            best_effort_timestamp: 160219 + i * 3600,
            key_frame: i === 0 ? 1 : 0,
          })),
        }),
        stderr: "",
      };
    });

    await expect(runner.probeVideoTimeline("empty.mp4", 30_000)).rejects.toThrow(/no usable frames/i);
    await expect(runner.probeVideoTimeline("truncated.mp4", 30_000)).rejects.toThrow(
      /Incomplete video timeline/
    );

    const timeline = await runner.probeVideoTimeline("leading-packets.mp4", {
      decodeTimeoutMs: 30_000,
      threads: 6,
    });
    expect(timeline.pts).toHaveLength(20);
    expect(seenArgs.at(-1)).toEqual(expect.arrayContaining(["-threads", "6", "-count_packets"]));
  });

  it("rejects a partial source timeline before VMAF sampling or staging runs", async () => {
    const rawPath = path.join(rawDir, "partial_scan.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(1024 * 1024, 0x11));
    const { pool, rec } = createP2UnitPool({
      id: 951,
      camera_id: 74,
      raw_path: rawPath,
      raw_size_bytes: 1024 * 1024,
      duration_sec: 100,
    });

    let ffmpegCalls = 0;
    const executor: ProcessExecutor = async (cmd, args) => {
      if (cmd === "ffprobe") {
        if (args.includes("-show_frames")) {
          // Simulate silent early stop (40 frames spanning 1.56s on a 100s / 2500-frame video)
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ time_base: "1/12800" }],
              format: { start_time: "0.000000", duration: "100.0" },
              frames: Array.from({ length: 40 }, (_, i) => ({
                best_effort_timestamp: i * 512,
                key_frame: i === 0 ? 1 : 0,
              })),
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ codec_type: "video", width: 1280, height: 720, nb_frames: "2500", r_frame_rate: "25/1" }],
            format: { duration: "100.0", size: String(1024 * 1024), start_time: "0" },
          }),
          stderr: "",
        };
      }
      ffmpegCalls++;
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    await expect(
      processRecordingTranscode(951, {
        pool,
        compressedDir: compDir,
        tmpDir: scratchDir,
        stageRemoteRaw: false,
        executor,
      })
    ).rejects.toThrow(/Incomplete source video timeline/);

    expect(ffmpegCalls).toBe(0);
    expect(rec.status).toBe("FAILED");
    expect(fs.existsSync(rawPath)).toBe(true);
  });

  it("allows valid empty-tail recordings when frame count matches probeMedia and rejects short coverage when probe frame count is absent", () => {
    const timeline = {
      tick: 1 / 1000,
      origin: 0,
      pts: Array.from({ length: 15000 }, (_, i) => i * 40),
      keyframes: [0],
    };
    expect(assertSourceTimelineCompleteness(timeline, 15000, 630, "tail.mp4")).toBe(15000);

    const shortTimeline = {
      tick: 1 / 12800,
      origin: 0,
      pts: Array.from({ length: 100 }, (_, i) => i * 512),
      keyframes: [0],
    };
    expect(() =>
      assertSourceTimelineCompleteness(shortTimeline, 0, 3436.8, "short_no_count.mp4")
    ).toThrow(/timeline covers/);
  });

  it("detects 9p source vs ext4 scratch mounts in Linux mountinfo", async () => {
    const mountInfo = [
      "29 1 0:25 / / rw,relatime - overlay overlay rw",
      "42 29 0:52 / /data rw,relatime - 9p D:\\134raw rw",
      "43 29 8:48 / /scratch rw,relatime - ext4 /dev/sdd rw",
    ].join("\n");

    await expect(
      detectFilesystemType("/data/raw/cam74/clip.mp4", {
        mountInfoContent: mountInfo,
        platform: "linux",
      })
    ).resolves.toBe("9p");

    await expect(
      shouldStageSourceToScratch("/data/raw/cam74/clip.mp4", "/scratch", {
        mountInfoContent: mountInfo,
        platform: "linux",
      })
    ).resolves.toEqual({ stage: true, sourceFsType: "9p", scratchFsType: "ext4" });

    await expect(
      shouldStageSourceToScratch("/data/raw/cam74/clip.mp4", "/scratch", {
        mountInfoContent: mountInfo,
        platform: "win32",
      })
    ).resolves.toEqual({ stage: false, sourceFsType: null, scratchFsType: null });
  });

  it("stages copy with matching SHA-256, rejects hash/size mismatch and disk-cap breach, and cleans up", async () => {
    const rawPath = path.join(rawDir, "source.mp4");
    const payload = Buffer.from("quantis-p2-test-payload-0123456789".repeat(1024));
    await fsp.writeFile(rawPath, payload);
    const jobTmpDir = path.join(scratchDir, "rec_952");
    const okStatfs = async () =>
      ({ bsize: 4096, blocks: 10_000_000, bavail: 8_000_000 }) as any;

    const staged = await stageSourceToScratch({
      rawPath,
      rawSizeBytes: payload.length,
      jobTmpDir,
      scratchRootDir: scratchDir,
      minReserveBytes: 1024,
      statfsFn: okStatfs,
    });
    expect(staged.sizeBytes).toBe(payload.length);
    expect(staged.sha256).toBe(await computeFileSha256(rawPath));
    expect(fs.existsSync(staged.stagedPath)).toBe(true);
    await fsp.rm(jobTmpDir, { recursive: true, force: true });

    // Hash mismatch cleans up partial copy
    await expect(
      stageSourceToScratch({
        rawPath,
        rawSizeBytes: payload.length,
        jobTmpDir,
        scratchRootDir: scratchDir,
        minReserveBytes: 1024,
        statfsFn: okStatfs,
        hashFileFn: async (p) => (p === rawPath ? "aaaa" : "bbbb"),
      })
    ).rejects.toThrow(/SHA-256 mismatch/);
    expect(fs.existsSync(path.join(jobTmpDir, "source_input.mp4"))).toBe(false);

    // Size mismatch cleans up partial copy
    await expect(
      stageSourceToScratch({
        rawPath,
        rawSizeBytes: payload.length,
        jobTmpDir,
        scratchRootDir: scratchDir,
        minReserveBytes: 1024,
        statfsFn: okStatfs,
        copyFileFn: async (_src, dst) => {
          await fsp.writeFile(dst, Buffer.from("short"));
        },
      })
    ).rejects.toThrow(/size mismatch/);
    expect(fs.existsSync(path.join(jobTmpDir, "source_input.mp4"))).toBe(false);

    // Max copy cap rejection
    await expect(
      stageSourceToScratch({
        rawPath,
        rawSizeBytes: payload.length,
        jobTmpDir,
        scratchRootDir: scratchDir,
        maxCopyBytes: 128,
        minReserveBytes: 1024,
        statfsFn: okStatfs,
      })
    ).rejects.toThrow(/staging cap/);

    // Insufficient free space rejection
    await expect(
      stageSourceToScratch({
        rawPath,
        rawSizeBytes: payload.length,
        jobTmpDir,
        scratchRootDir: scratchDir,
        minReserveBytes: 1024 * 1024,
        statfsFn: async () => ({ bsize: 4096, blocks: 1000, bavail: 10 }) as any,
      })
    ).rejects.toThrow(/Insufficient ext4 scratch space/);
  });

  it("retries failed 9p timeline scan via hash-verified ext4 copy and guarantees cleanup", async () => {
    const rawPath = path.join(rawDir, "9p_glitch.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(512 * 1024, 0x44));
    const { pool, rec } = createP2UnitPool({
      id: 953,
      camera_id: 74,
      raw_path: rawPath,
      raw_size_bytes: 512 * 1024,
      duration_sec: 4,
    });

    const timelineInputs: string[] = [];
    const pts = Array.from({ length: 100 }, (_, i) => i * 40);
    const executor: ProcessExecutor = async (cmd, args) => {
      if (cmd === "ffprobe") {
        const target = args.at(-1)!;
        if (args.includes("-show_frames")) {
          timelineInputs.push(target);
          if (target === rawPath) {
            return {
              exitCode: 0,
              timedOut: false,
              stdout: JSON.stringify({
                streams: [{ time_base: "1/1000" }],
                format: { start_time: "0" },
                frames: pts.slice(0, 91).map((t) => ({ best_effort_timestamp: t, key_frame: 0 })),
              }),
              stderr: "[h264 @ 0x1] Invalid NAL unit size (361161 > 24938).\n",
            };
          }
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ time_base: "1/1000", nb_read_packets: "100" }],
              format: { start_time: "0", duration: "4.0" },
              frames: pts.map((t, i) => ({
                best_effort_timestamp: t,
                key_frame: i % 25 === 0 ? 1 : 0,
              })),
            }),
            stderr: "",
          };
        }
        if (args.includes("-show_packets")) {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ time_base: "1/1000" }],
              format: { start_time: "0" },
              packets: pts.map((t, i) => ({ pts: t, flags: i % 25 === 0 ? "K_" : "__" })),
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ codec_type: "video", width: 1280, height: 720, nb_frames: "100", r_frame_rate: "25/1" }],
            format: { duration: "4.0", size: "256000", start_time: "0" },
          }),
          stderr: "",
        };
      }

      if (args.includes("-f") && args.includes("null") && !args.includes("-filter_complex")) {
        return { exitCode: 0, timedOut: false, stdout: "frame=100\nprogress=end\n", stderr: "" };
      }
      if (args.includes("-filter_complex")) {
        const filter = args[args.indexOf("-filter_complex") + 1]!;
        const logPath = filter.split("log_path='")[1]!.split("'")[0]!.replace(/\\:/g, ":");
        await fsp.writeFile(logPath, makeVmafJson(100));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      const outPath = args.at(-1)!;
      if (outPath.endsWith(".nut")) await fsp.writeFile(outPath, "");
      else if (outPath.endsWith(".mp4") || outPath.endsWith(".partial")) {
        await fsp.writeFile(outPath, Buffer.alloc(128 * 1024, 0x22));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    const result = await processRecordingTranscode(953, {
      pool,
      compressedDir: compDir,
      tmpDir: scratchDir,
      probeSampleSec: 4,
      stageRemoteRaw: "reactive",
      executor,
    });

    expect(result.status).toBe("COMPLETED");
    expect(timelineInputs).toHaveLength(2);
    expect(timelineInputs[0]).toBe(rawPath);
    expect(timelineInputs[1]).toBe(path.join(scratchDir, "rec_953", "source_input.mp4"));
    expect(fs.existsSync(path.join(scratchDir, "rec_953"))).toBe(false);
    expect(fs.existsSync(rawPath)).toBe(true);
    expect(rec.status).toBe("COMPLETED");
  });

  it("proactively stages source to scratch when stageRemoteRaw=true and cleans up on completion", async () => {
    const rawPath = path.join(rawDir, "proactive_9p.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(512 * 1024, 0x55));
    const { pool, rec } = createP2UnitPool({
      id: 954,
      camera_id: 74,
      raw_path: rawPath,
      raw_size_bytes: 512 * 1024,
      duration_sec: 4,
    });

    const ffprobeTargets: string[] = [];
    const pts = Array.from({ length: 100 }, (_, i) => i * 40);
    const executor: ProcessExecutor = async (cmd, args) => {
      if (cmd === "ffprobe") {
        const target = args.at(-1)!;
        ffprobeTargets.push(target);
        if (args.includes("-show_frames")) {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ time_base: "1/1000", nb_read_packets: "100" }],
              format: { start_time: "0", duration: "4.0" },
              frames: pts.map((t, i) => ({
                best_effort_timestamp: t,
                key_frame: i % 25 === 0 ? 1 : 0,
              })),
            }),
            stderr: "",
          };
        }
        if (args.includes("-show_packets")) {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ time_base: "1/1000" }],
              format: { start_time: "0" },
              packets: pts.map((t, i) => ({ pts: t, flags: i % 25 === 0 ? "K_" : "__" })),
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ codec_type: "video", width: 1280, height: 720, nb_frames: "100", r_frame_rate: "25/1" }],
            format: { duration: "4.0", size: "256000", start_time: "0" },
          }),
          stderr: "",
        };
      }
      if (args.includes("-f") && args.includes("null") && !args.includes("-filter_complex")) {
        return { exitCode: 0, timedOut: false, stdout: "frame=100\nprogress=end\n", stderr: "" };
      }
      if (args.includes("-filter_complex")) {
        const filter = args[args.indexOf("-filter_complex") + 1]!;
        const logPath = filter.split("log_path='")[1]!.split("'")[0]!.replace(/\\:/g, ":");
        await fsp.writeFile(logPath, makeVmafJson(100));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      const outPath = args.at(-1)!;
      if (outPath.endsWith(".nut")) await fsp.writeFile(outPath, "");
      else if (outPath.endsWith(".mp4") || outPath.endsWith(".partial")) {
        await fsp.writeFile(outPath, Buffer.alloc(128 * 1024, 0x22));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    const result = await processRecordingTranscode(954, {
      pool,
      compressedDir: compDir,
      tmpDir: scratchDir,
      probeSampleSec: 4,
      stageRemoteRaw: true,
      executor,
    });

    const stagedExpected = path.join(scratchDir, "rec_954", "source_input.mp4");
    expect(result.status).toBe("COMPLETED");
    expect(ffprobeTargets).not.toContain(rawPath);
    expect(ffprobeTargets).toContain(stagedExpected);
    expect(fs.existsSync(path.join(scratchDir, "rec_954"))).toBe(false);
    expect(fs.existsSync(rawPath)).toBe(true);
    expect(rec.status).toBe("COMPLETED");
  });
});

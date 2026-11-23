import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import type { ProcessExecutor } from "../vmaf/runner.js";
import { processRecordingTranscode } from "./pipeline.js";

interface FakeRecording {
  id: number;
  camera_id: number;
  raw_path: string | null;
  compressed_path: string | null;
  raw_size_bytes: number;
  compressed_size_bytes: number | null;
  duration_sec: number;
  status: string;
  failure_reason: string | null;
}

function createUnitPool(initialRec: FakeRecording) {
  const rec = { ...initialRec };
  const chunks: any[] = [];
  const probeLogs: any[] = [];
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
            camera_name: "Integrity Cam",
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
        const assignments = setMatch[1]!.split(",").map((a) => a.trim());
        assignments.forEach((assign, idx) => {
          const col = assign.split("=")[0]!.trim();
          if (col in rec) (rec as any)[col] = params[idx];
        });
      }
      return [{ affectedRows: 1 }, []];
    }
    if (s.includes("FROM recording_activity_windows")) return [[], []];
    if (s.startsWith("INSERT INTO recording_chunks")) {
      const [recId, chunkIndex, startOffset, durationSec, samplingMode, sampleStart] = params;
      let existing = chunks.find(
        (c) => c.recording_id === Number(recId) && c.chunk_index === Number(chunkIndex)
      );
      if (!existing) {
        existing = {
          id: nextChunkId++,
          recording_id: Number(recId),
          chunk_index: Number(chunkIndex),
          start_offset_sec: Number(startOffset),
          duration_sec: Number(durationSec),
          sampling_mode: String(samplingMode),
          sample_start_sec: Number(sampleStart),
          optimal_cq: null,
          gate_met: null,
          vmaf_mean: null,
          vmaf_p25: null,
          status: "PROBING",
        };
        chunks.push(existing);
      }
      return [{ insertId: existing.id }, []];
    }
    if (s.startsWith("SELECT id FROM recording_chunks WHERE recording_id = ?")) {
      const [recId, chunkIndex] = params;
      const existing = chunks.find(
        (c) => c.recording_id === Number(recId) && c.chunk_index === Number(chunkIndex)
      );
      return [existing ? [{ id: existing.id }] : [], []];
    }
    if (s.startsWith("UPDATE recording_chunks SET ")) {
      return [{ affectedRows: 1 }, []];
    }
    if (s.startsWith("INSERT INTO vmaf_probe_logs")) {
      probeLogs.push(params);
      return [{ insertId: probeLogs.length }, []];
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

  const pool = {
    query: runQuery,
    getConnection: async () => conn,
  } as unknown as Pool;

  return { pool, rec, chunks, probeLogs };
}

function makeVmafJson(framesCount: number, mean: number, p25: number): string {
  const frames = Array.from({ length: framesCount }, (_, i) => ({
    frameNum: i,
    metrics: { vmaf: i < Math.ceil(framesCount * 0.25) ? p25 : mean },
  }));
  return JSON.stringify({
    pooled_metrics: { vmaf: { mean, min: p25, max: mean, harmonic_mean: mean } },
    frames,
  });
}

describe("Final-artifact decode integrity across quality retries", () => {
  let tmpRoot: string;
  let rawDir: string;
  let compDir: string;
  let scratchDir: string;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-final-integrity-"));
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

  it("runs exactly one -xerror full decode on a clean no-retry path", async () => {
    const rawPath = path.join(rawDir, "rec_901.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(1024 * 1024, 0x11));

    const { pool, rec } = createUnitPool({
      id: 901,
      camera_id: 1,
      raw_path: rawPath,
      compressed_path: null,
      raw_size_bytes: 1024 * 1024,
      compressed_size_bytes: null,
      duration_sec: 4,
      status: "QUEUED",
      failure_reason: null,
    });

    const events: string[] = [];
    const decodeCalls: string[][] = [];

    const executor: ProcessExecutor = async (cmd, args) => {
      if (cmd.includes("ffprobe")) {
        if (args.includes("-show_entries") && args.some((a) => a.includes("frame=best_effort_timestamp_time"))) {
          return { exitCode: 0, timedOut: false, stdout: "0.0\n".repeat(100), stderr: "" };
        }
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ codec_type: "video", width: 1280, height: 720, nb_frames: "100", avg_frame_rate: "25/1", start_time: "0" }],
            format: { duration: "4.0", size: "500000", start_time: "0" },
          }),
          stderr: "",
        };
      }
      if (args.includes("-f") && args.includes("null") && !args.includes("-filter_complex")) {
        events.push("decode");
        decodeCalls.push(args);
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (args.includes("-filter_complex")) {
        events.push("vmaf");
        const filter = args[args.indexOf("-filter_complex") + 1]!;
        const logPath = filter.split("log_path='")[1]!.split("'")[0]!.replace(/\\:/g, ":");
        await fsp.writeFile(logPath, makeVmafJson(100, 90.0, 86.0));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (args.includes("-f") && args.includes("concat")) {
        events.push("concat");
        const outPath = args[args.length - 1]!;
        await fsp.writeFile(outPath, Buffer.alloc(400 * 1024, 0x22));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      const outPath = args[args.length - 1]!;
      if (outPath.endsWith(".mp4")) {
        await fsp.writeFile(outPath, Buffer.alloc(400 * 1024, 0x33));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    const result = await processRecordingTranscode(901, {
      pool,
      compressedDir: compDir,
      tmpDir: scratchDir,
      probeSampleSec: 4,
      executor,
    });

    expect(result.status).toBe("COMPLETED");
    expect(decodeCalls).toHaveLength(1);
    expect(decodeCalls[0]).toContain("-xerror");
    expect(events.lastIndexOf("decode")).toBeGreaterThan(events.lastIndexOf("concat"));
    expect(events.lastIndexOf("decode")).toBeGreaterThan(events.lastIndexOf("vmaf"));
    expect(fs.existsSync(rawPath)).toBe(true);
    expect(rec.compressed_path && fs.existsSync(rec.compressed_path)).toBe(true);
  });

  it("rejects a corrupted post-retry candidate outside the VMAF sample window, retains raw, and never publishes", async () => {
    const rawPath = path.join(rawDir, "rec_902.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(1024 * 1024, 0x11));

    const { pool, rec } = createUnitPool({
      id: 902,
      camera_id: 1,
      raw_path: rawPath,
      compressed_path: null,
      raw_size_bytes: 1024 * 1024,
      compressed_size_bytes: null,
      duration_sec: 4,
      status: "QUEUED",
      failure_reason: null,
    });

    let concatCount = 0;
    let postConcatVmafCount = 0;
    let decodeCount = 0;

    const executor: ProcessExecutor = async (cmd, args) => {
      if (cmd.includes("ffprobe")) {
        if (args.includes("-show_entries") && args.some((a) => a.includes("frame=best_effort_timestamp_time"))) {
          return { exitCode: 0, timedOut: false, stdout: "0.0\n".repeat(100), stderr: "" };
        }
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ codec_type: "video", width: 1280, height: 720, nb_frames: "100", avg_frame_rate: "25/1", start_time: "0" }],
            format: { duration: "4.0", size: "500000", start_time: "0" },
          }),
          stderr: "",
        };
      }
      if (args.includes("-f") && args.includes("null") && !args.includes("-filter_complex")) {
        decodeCount++;
        expect(args).toContain("-xerror");
        // The second concat produced a file with corruption outside the VMAF sample range
        if (concatCount >= 2) {
          return {
            exitCode: 1,
            timedOut: false,
            stdout: "",
            stderr: "[av1 @ 0xdeadbeef] Corrupt frame outside VMAF sample window",
          };
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (args.includes("-filter_complex")) {
        const filter = args[args.indexOf("-filter_complex") + 1]!;
        const logPath = filter.split("log_path='")[1]!.split("'")[0]!.replace(/\\:/g, ":");
        if (concatCount === 0) {
          // CQ probe phase: pass gate
          await fsp.writeFile(logPath, makeVmafJson(100, 90.0, 86.0));
        } else {
          postConcatVmafCount++;
          // First post-concat check fails gate -> forces retry re-encode + re-concat.
          // Second post-concat check passes gate (corruption is outside sample window).
          if (postConcatVmafCount === 1) {
            await fsp.writeFile(logPath, makeVmafJson(100, 78.0, 74.0));
          } else {
            await fsp.writeFile(logPath, makeVmafJson(100, 91.0, 87.0));
          }
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (args.includes("-f") && args.includes("concat")) {
        concatCount++;
        const outPath = args[args.length - 1]!;
        await fsp.writeFile(outPath, Buffer.alloc(400 * 1024, 0x22));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      const outPath = args[args.length - 1]!;
      if (outPath.endsWith(".mp4")) {
        await fsp.writeFile(outPath, Buffer.alloc(400 * 1024, 0x33));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    await expect(
      processRecordingTranscode(902, {
        pool,
        compressedDir: compDir,
        tmpDir: scratchDir,
        probeSampleSec: 4,
        executor,
      })
    ).rejects.toThrow(/Corrupt frame outside VMAF sample window/);

    expect(concatCount).toBe(2);
    expect(postConcatVmafCount).toBe(2);
    expect(decodeCount).toBe(1);
    expect(rec.status).toBe("FAILED");
    // Raw file must remain intact, partial candidate cleaned up, and no final compressed artifact published
    expect(fs.existsSync(rawPath)).toBe(true);
    expect(rec.compressed_path && fs.existsSync(rec.compressed_path)).toBeFalsy();
    expect(fs.existsSync(path.join(compDir, "cam1", "rec_902.mp4"))).toBe(false);
  });

  it("publishes COMPLETED after a successful quality retry and runs full decode on the final candidate", async () => {
    const rawPath = path.join(rawDir, "rec_903.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(1024 * 1024, 0x11));

    const { pool, rec } = createUnitPool({
      id: 903,
      camera_id: 1,
      raw_path: rawPath,
      compressed_path: null,
      raw_size_bytes: 1024 * 1024,
      compressed_size_bytes: null,
      duration_sec: 4,
      status: "QUEUED",
      failure_reason: null,
    });

    let concatCount = 0;
    let postConcatVmafCount = 0;
    let decodeAtConcat = 0;

    const executor: ProcessExecutor = async (cmd, args) => {
      if (cmd.includes("ffprobe")) {
        if (args.includes("-show_entries") && args.some((a) => a.includes("frame=best_effort_timestamp_time"))) {
          return { exitCode: 0, timedOut: false, stdout: "0.0\n".repeat(100), stderr: "" };
        }
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ codec_type: "video", width: 1280, height: 720, nb_frames: "100", avg_frame_rate: "25/1", start_time: "0" }],
            format: { duration: "4.0", size: "500000", start_time: "0" },
          }),
          stderr: "",
        };
      }
      if (args.includes("-f") && args.includes("null") && !args.includes("-filter_complex")) {
        decodeAtConcat = concatCount;
        expect(args).toContain("-xerror");
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (args.includes("-filter_complex")) {
        const filter = args[args.indexOf("-filter_complex") + 1]!;
        const logPath = filter.split("log_path='")[1]!.split("'")[0]!.replace(/\\:/g, ":");
        if (concatCount === 0) {
          await fsp.writeFile(logPath, makeVmafJson(100, 90.0, 86.0));
        } else {
          postConcatVmafCount++;
          await fsp.writeFile(
            logPath,
            postConcatVmafCount === 1 ? makeVmafJson(100, 78.0, 74.0) : makeVmafJson(100, 91.0, 87.0)
          );
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (args.includes("-f") && args.includes("concat")) {
        concatCount++;
        const outPath = args[args.length - 1]!;
        await fsp.writeFile(outPath, Buffer.alloc(400 * 1024, 0x22));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      const outPath = args[args.length - 1]!;
      if (outPath.endsWith(".mp4")) {
        await fsp.writeFile(outPath, Buffer.alloc(400 * 1024, 0x33));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    const result = await processRecordingTranscode(903, {
      pool,
      compressedDir: compDir,
      tmpDir: scratchDir,
      probeSampleSec: 4,
      executor,
    });

    expect(result.status).toBe("COMPLETED");
    expect(concatCount).toBe(2);
    expect(decodeAtConcat).toBe(2);
    expect(fs.existsSync(rawPath)).toBe(true);
    expect(fs.existsSync(path.join(compDir, "cam1", "rec_903.mp4"))).toBe(true);
    expect(rec.status).toBe("COMPLETED");
  });

  it("rejects and retains raw when post-concat quality retries remain below VMAF gate", async () => {
    const rawPath = path.join(rawDir, "rec_904.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(1024 * 1024, 0x11));

    const { pool, rec } = createUnitPool({
      id: 904,
      camera_id: 1,
      raw_path: rawPath,
      compressed_path: null,
      raw_size_bytes: 1024 * 1024,
      compressed_size_bytes: null,
      duration_sec: 4,
      status: "QUEUED",
      failure_reason: null,
    });

    let concatCount = 0;

    const executor: ProcessExecutor = async (cmd, args) => {
      if (cmd.includes("ffprobe")) {
        if (args.includes("-show_entries") && args.some((a) => a.includes("frame=best_effort_timestamp_time"))) {
          return { exitCode: 0, timedOut: false, stdout: "0.0\n".repeat(100), stderr: "" };
        }
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ codec_type: "video", width: 1280, height: 720, nb_frames: "100", avg_frame_rate: "25/1", start_time: "0" }],
            format: { duration: "4.0", size: "500000", start_time: "0" },
          }),
          stderr: "",
        };
      }
      if (args.includes("-filter_complex")) {
        const filter = args[args.indexOf("-filter_complex") + 1]!;
        const logPath = filter.split("log_path='")[1]!.split("'")[0]!.replace(/\\:/g, ":");
        await fsp.writeFile(
          logPath,
          concatCount === 0 ? makeVmafJson(100, 90.0, 86.0) : makeVmafJson(100, 75.0, 70.0)
        );
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (args.includes("-f") && args.includes("concat")) {
        concatCount++;
        const outPath = args[args.length - 1]!;
        await fsp.writeFile(outPath, Buffer.alloc(400 * 1024, 0x22));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      const outPath = args[args.length - 1]!;
      if (outPath.endsWith(".mp4")) {
        await fsp.writeFile(outPath, Buffer.alloc(400 * 1024, 0x33));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    await expect(
      processRecordingTranscode(904, {
        pool,
        compressedDir: compDir,
        tmpDir: scratchDir,
        probeSampleSec: 4,
        executor,
      })
    ).rejects.toThrow(/Post-concat VMAF gate failed/);

    expect(concatCount).toBe(3);
    expect(rec.status).toBe("FAILED");
    expect(fs.existsSync(rawPath)).toBe(true);
    expect(fs.existsSync(path.join(compDir, "cam1", "rec_904.mp4"))).toBe(false);
  });

  it("rejects and retains raw when the candidate file is missing or truncated after retry", async () => {
    const rawPath = path.join(rawDir, "rec_905.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(1024 * 1024, 0x11));

    const { pool, rec } = createUnitPool({
      id: 905,
      camera_id: 1,
      raw_path: rawPath,
      compressed_path: null,
      raw_size_bytes: 1024 * 1024,
      compressed_size_bytes: null,
      duration_sec: 4,
      status: "QUEUED",
      failure_reason: null,
    });

    let concatCount = 0;

    const executor: ProcessExecutor = async (cmd, args) => {
      if (cmd.includes("ffprobe")) {
        if (args.includes("-show_entries") && args.some((a) => a.includes("frame=best_effort_timestamp_time"))) {
          return { exitCode: 0, timedOut: false, stdout: "0.0\n".repeat(100), stderr: "" };
        }
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ codec_type: "video", width: 1280, height: 720, nb_frames: "100", avg_frame_rate: "25/1", start_time: "0" }],
            format: { duration: concatCount >= 2 ? "0" : "4.0", size: "500000", start_time: "0" },
          }),
          stderr: "",
        };
      }
      if (args.includes("-filter_complex")) {
        const filter = args[args.indexOf("-filter_complex") + 1]!;
        const logPath = filter.split("log_path='")[1]!.split("'")[0]!.replace(/\\:/g, ":");
        await fsp.writeFile(
          logPath,
          concatCount === 0 ? makeVmafJson(100, 90.0, 86.0) : concatCount === 1 ? makeVmafJson(100, 78.0, 74.0) : makeVmafJson(100, 91.0, 87.0)
        );
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (args.includes("-f") && args.includes("concat")) {
        concatCount++;
        const outPath = args[args.length - 1]!;
        if (concatCount === 1) {
          await fsp.writeFile(outPath, Buffer.alloc(400 * 1024, 0x22));
        } else {
          // Truncate candidate on retry
          await fsp.writeFile(outPath, Buffer.alloc(0));
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      const outPath = args[args.length - 1]!;
      if (outPath.endsWith(".mp4")) {
        await fsp.writeFile(outPath, Buffer.alloc(400 * 1024, 0x33));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    await expect(
      processRecordingTranscode(905, {
        pool,
        compressedDir: compDir,
        tmpDir: scratchDir,
        probeSampleSec: 4,
        executor,
      })
    ).rejects.toThrow(/no readable duration/i);

    expect(rec.status).toBe("FAILED");
    expect(fs.existsSync(rawPath)).toBe(true);
    expect(fs.existsSync(path.join(compDir, "cam1", "rec_905.mp4"))).toBe(false);
  });
});

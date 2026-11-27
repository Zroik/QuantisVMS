import { withVideoTimeline } from "./video-timeline.test-helper.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import type { ProcessExecutor } from "../vmaf/runner.js";
import {
  computeTranscodeChunkPlan,
  estimateScratchBudgetBytes,
  processRecordingTranscode,
} from "./pipeline.js";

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
  const chunks: Array<{
    id: number;
    recording_id: number;
    chunk_index: number;
    start_offset_sec: number;
    duration_sec: number;
    sampling_mode: string;
    sample_start_sec: number;
    optimal_cq: number | null;
    gate_met: number | null;
    vmaf_mean: number | null;
    vmaf_p25: number | null;
    status: string;
  }> = [];
  const probeLogs: any[] = [];
  let nextChunkId = 1;

  const runQuery = async (sql: string, params: any[] = []): Promise<[any, any]> => {
    const s = sql.replace(/\s+/g, " ").trim();

    if (s.startsWith("SELECT config_key, config_value FROM system_config")) {
      return [[], []];
    }
    if (s.startsWith("SELECT config_value FROM system_config")) {
      return [[], []];
    }
    if (s.includes("FROM recordings r JOIN cameras c")) {
      return [
        [
          {
            ...rec,
            camera_name: "Test Cam",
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
    if (s === "SELECT status FROM recordings WHERE id = ?") {
      return [[{ status: rec.status }], []];
    }
    if (s.startsWith("SELECT status, camera_id FROM recordings WHERE id = ?")) {
      return [[{ status: rec.status, camera_id: rec.camera_id }], []];
    }
    if (s.startsWith("UPDATE recordings SET ")) {
      const setMatch = s.match(/^UPDATE recordings SET (.+?) WHERE /);
      if (setMatch) {
        const assignments = setMatch[1]!.split(",").map((a) => a.trim());
        assignments.forEach((assign, idx) => {
          const col = assign.split("=")[0]!.trim();
          if (col in rec) {
            (rec as any)[col] = params[idx];
          }
        });
      }
      return [{ affectedRows: 1 }, []];
    }
    if (s.includes("FROM recording_activity_windows")) {
      return [[], []];
    }
    if (s.startsWith("INSERT INTO recording_chunks")) {
      const [recId, chunkIndex, startOffset, durationSec, samplingMode, sampleStart] = params;
      let existing = chunks.find(
        (c) => c.recording_id === Number(recId) && c.chunk_index === Number(chunkIndex)
      );
      if (existing) {
        existing.start_offset_sec = Number(startOffset);
        existing.duration_sec = Number(durationSec);
        existing.sampling_mode = String(samplingMode);
        existing.sample_start_sec = Number(sampleStart);
        existing.status = "PROBING";
      } else {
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
      const found = chunks.find(
        (c) => c.recording_id === Number(recId) && c.chunk_index === Number(chunkIndex)
      );
      return [found ? [{ id: found.id }] : [], []];
    }
    if (s.startsWith("UPDATE recording_chunks SET optimal_cq = ?")) {
      const [optimalCq, gateMet, vmafMean, vmafP25, recId, chunkIndex] = params;
      const found = chunks.find(
        (c) => c.recording_id === Number(recId) && c.chunk_index === Number(chunkIndex)
      );
      if (found) {
        found.optimal_cq = Number(optimalCq);
        found.gate_met = Number(gateMet);
        found.vmaf_mean = Number(vmafMean);
        found.vmaf_p25 = Number(vmafP25);
        found.status = "PENDING";
      }
      return [{ affectedRows: found ? 1 : 0 }, []];
    }
    if (s.startsWith("UPDATE recording_chunks SET status = 'ENCODED'")) {
      const recId = Number(params[params.length - 2]);
      const chunkIndex = Number(params[params.length - 1]);
      const found = chunks.find((c) => c.recording_id === recId && c.chunk_index === chunkIndex);
      if (found) found.status = "ENCODED";
      return [{ affectedRows: found ? 1 : 0 }, []];
    }
    if (s.startsWith("UPDATE recording_chunks SET gate_met = ?")) {
      const [gate, mean, p25, cq, recId, index] = params;
      const chunk = chunks.find(c => Number(c.recording_id) === Number(recId) && Number(c.chunk_index) === Number(index));
      if (chunk) Object.assign(chunk, { gate_met: gate, vmaf_mean: mean, vmaf_p25: p25, optimal_cq: cq });
      return [{ affectedRows: chunk ? 1 : 0 }, []];
    }
    if (s.startsWith("UPDATE recording_chunks SET status = 'VERIFIED'")) {
      for (const c of chunks) {
        if (c.recording_id === Number(params[0])) c.status = "VERIFIED";
      }
      return [{ affectedRows: chunks.length }, []];
    }
    if (s.startsWith("DELETE FROM recording_chunks WHERE recording_id = ? AND chunk_index = ?")) {
      const recId = Number(params[0]);
      const chunkIndex = Number(params[1]);
      const idx = chunks.findIndex((c) => c.recording_id === recId && c.chunk_index === chunkIndex);
      if (idx >= 0) chunks.splice(idx, 1);
      return [{ affectedRows: idx >= 0 ? 1 : 0 }, []];
    }
    if (s.startsWith("INSERT INTO vmaf_probe_logs")) {
      probeLogs.push(params);
      return [{ insertId: probeLogs.length }, []];
    }
    return [[], []];
  };

  const pool = {
    query: vi.fn((sql: string, params?: any[]) => runQuery(sql, params)),
    getConnection: vi.fn(async () => ({
      beginTransaction: vi.fn(async () => {}),
      query: vi.fn((sql: string, params?: any[]) => runQuery(sql, params)),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      release: vi.fn(() => {}),
    })),
  } as unknown as Pool;

  return { pool, rec, chunks, probeLogs };
}

function mockHealthyStatfs() {
  return vi.spyOn(fsp, "statfs").mockResolvedValue({
    type: 0,
    bsize: 4096,
    blocks: 100_000,
    bfree: 60_000,
    bavail: 60_000,
    files: 1000,
    ffree: 500,
  } as any);
}

describe("computeTranscodeChunkPlan (BACKEND-002 & BACKEND-003)", () => {
  const prevProbeInterval = process.env.PROBE_INTERVAL_SEC;
  const prevMaxChunks = process.env.MAX_CHUNKS_PER_RECORDING;

  afterEach(() => {
    if (prevProbeInterval === undefined) delete process.env.PROBE_INTERVAL_SEC;
    else process.env.PROBE_INTERVAL_SEC = prevProbeInterval;
    if (prevMaxChunks === undefined) delete process.env.MAX_CHUNKS_PER_RECORDING;
    else process.env.MAX_CHUNKS_PER_RECORDING = prevMaxChunks;
  });

  it("produces 6 x 600s chunks for a 3600s recording under default env", () => {
    delete process.env.PROBE_INTERVAL_SEC;
    delete process.env.MAX_CHUNKS_PER_RECORDING;

    const plan = computeTranscodeChunkPlan(3600);
    expect(plan.enforceMaxChunks).toBe(true);
    expect(plan.effectiveIntervalSec).toBe(600);
    expect(plan.chunks).toEqual([
      { chunkIndex: 0, startOffsetSec: 0, durationSec: 600 },
      { chunkIndex: 1, startOffsetSec: 600, durationSec: 600 },
      { chunkIndex: 2, startOffsetSec: 1200, durationSec: 600 },
      { chunkIndex: 3, startOffsetSec: 1800, durationSec: 600 },
      { chunkIndex: 4, startOffsetSec: 2400, durationSec: 600 },
      { chunkIndex: 5, startOffsetSec: 3000, durationSec: 600 },
    ]);
  });

  it("caps runaway env PROBE_INTERVAL_SEC=30 on 3600s using MAX_CHUNKS_PER_RECORDING (default 12)", () => {
    process.env.PROBE_INTERVAL_SEC = "30";
    delete process.env.MAX_CHUNKS_PER_RECORDING;

    const plan = computeTranscodeChunkPlan(3600);
    expect(plan.enforceMaxChunks).toBe(true);
    expect(plan.effectiveIntervalSec).toBe(300);
    expect(plan.chunks).toHaveLength(12);
    expect(plan.chunks[0]).toEqual({ chunkIndex: 0, startOffsetSec: 0, durationSec: 300 });
    expect(plan.chunks[11]).toEqual({ chunkIndex: 11, startOffsetSec: 3300, durationSec: 300 });
  });

  it("respects custom MAX_CHUNKS_PER_RECORDING env and explicit maxChunksPerRecording option", () => {
    process.env.PROBE_INTERVAL_SEC = "30";
    process.env.MAX_CHUNKS_PER_RECORDING = "8";

    const envPlan = computeTranscodeChunkPlan(3600);
    expect(envPlan.effectiveIntervalSec).toBe(450);
    expect(envPlan.chunks).toHaveLength(8);

    const explicitPlan = computeTranscodeChunkPlan(3600, {
      probeIntervalSec: 30,
      maxChunksPerRecording: 6,
    });
    expect(explicitPlan.enforceMaxChunks).toBe(true);
    expect(explicitPlan.effectiveIntervalSec).toBe(600);
    expect(explicitPlan.chunks).toHaveLength(6);
  });

  it("preserves explicit probeIntervalSec when maxChunksPerRecording is not passed", () => {
    const plan = computeTranscodeChunkPlan(600, { probeIntervalSec: 30 });
    expect(plan.enforceMaxChunks).toBe(false);
    expect(plan.effectiveIntervalSec).toBe(30);
    expect(plan.chunks).toHaveLength(20);
  });

  it("absorbs sub-2s tail chunks into the preceding chunk while preserving total duration", () => {
    const singleMerge = computeTranscodeChunkPlan(601.5, { probeIntervalSec: 600 });
    expect(singleMerge.chunks).toEqual([{ chunkIndex: 0, startOffsetSec: 0, durationSec: 601.5 }]);

    const multiMerge = computeTranscodeChunkPlan(1201.9, { probeIntervalSec: 600 });
    expect(multiMerge.chunks).toEqual([
      { chunkIndex: 0, startOffsetSec: 0, durationSec: 600 },
      { chunkIndex: 1, startOffsetSec: 600, durationSec: 601.9 },
    ]);

    const exactBoundary = computeTranscodeChunkPlan(602.0, { probeIntervalSec: 600 });
    expect(exactBoundary.chunks).toEqual([
      { chunkIndex: 0, startOffsetSec: 0, durationSec: 600 },
      { chunkIndex: 1, startOffsetSec: 600, durationSec: 2 },
    ]);

    const shortSingle = computeTranscodeChunkPlan(1.5, { probeIntervalSec: 600 });
    expect(shortSingle.chunks).toEqual([{ chunkIndex: 0, startOffsetSec: 0, durationSec: 1.5 }]);
  });
});

describe("Pipeline chunking, tail guards, mount-aware ENOENT, and immediate scratch cleanup", () => {
  let tmpRoot: string;
  let rawDir: string;
  let compressedDir: string;
  let tmpDir: string;
  const prevScratchEnv = process.env.TRANSCODE_SCRATCH_DIR;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vms-chunk-test-"));
    rawDir = path.join(tmpRoot, "raw", "cam1");
    compressedDir = path.join(tmpRoot, "compressed");
    tmpDir = path.join(tmpRoot, "tmp");
    await fsp.mkdir(rawDir, { recursive: true });
    await fsp.mkdir(path.join(compressedDir, "cam1"), { recursive: true });
    await fsp.mkdir(tmpDir, { recursive: true });
    await fsp.writeFile(path.join(tmpRoot, ".quantis-storage-id"), "test-vol");
    mockHealthyStatfs();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevScratchEnv === undefined) delete process.env.TRANSCODE_SCRATCH_DIR;
    else process.env.TRANSCODE_SCRATCH_DIR = prevScratchEnv;
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("skips empty trailing chunk in PROBING without ever seeking -ss 0 for k > 0 (BACKEND-003)", async () => {
    const rawPath = path.join(rawDir, "tail_probe_empty.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(16384, 0x11));

    const { pool, chunks } = createUnitPool({
      id: 201,
      camera_id: 1,
      raw_path: rawPath,
      compressed_path: null,
      raw_size_bytes: 16384,
      compressed_size_bytes: null,
      duration_sec: 630,
      status: "QUEUED",
      failure_reason: null,
    });

    const readIntervalStarts: number[] = [];
    const createdFfmpegOutputs: string[] = [];
    const encodedOffsets: number[] = [];

    const executor: ProcessExecutor = vi.fn<ProcessExecutor>(async (cmd, args) => {
      if (cmd === "ffprobe") {
        if (args.includes("-read_intervals")) {
          const intervalSpec = args[args.indexOf("-read_intervals") + 1]!;
          const intervalStart = Number(intervalSpec.split("%")[0]);
          readIntervalStarts.push(intervalStart);
          if (intervalStart >= 600) {
            return {
              exitCode: 0,
              timedOut: false,
              stdout: JSON.stringify({
                frames: [{ pts_time: "599.0" }, { pts_time: "599.96" }],
              }),
              stderr: "",
            };
          }
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ width: 1920, height: 1080, nb_frames: "250", r_frame_rate: "25/1" }],
            }),
            stderr: "",
          };
        }
        const target = args[args.length - 1]!;
        if (target === rawPath) {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ width: 1920, height: 1080, nb_frames: "15000", r_frame_rate: "25/1" }],
              format: { duration: "630", size: "16384" },
            }),
            stderr: "",
          };
        }
        const isFinal = target.endsWith(".partial");
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ width: 1920, height: 1080, nb_frames: isFinal ? "15000" : "250", r_frame_rate: "25/1" }],
            format: { duration: isFinal ? "600" : "10", size: "4096" },
          }),
          stderr: "",
        };
      }

      if (cmd === "ffmpeg") {
        if (args.includes("-f") && args.includes("null")) {
          const joined = args.join(" ");
          const match = joined.match(/log_path='([^']+)'/);
          if (match?.[1]) {
            const logPath = match[1].replace(/\\:/g, ":");
            await fsp.mkdir(path.dirname(logPath), { recursive: true });
            await fsp.writeFile(
              logPath,
              JSON.stringify({
                pooled_metrics: { vmaf: { mean: 92, harmonic_mean: 91, min: 88 } },
                frames: Array.from({ length: 250 }, (_, i) => ({
                  frameNum: i,
                  metrics: { vmaf: 92 },
                })),
              }),
              "utf-8"
            );
          }
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }

        const outPath = args[args.length - 1]!;
        createdFfmpegOutputs.push(outPath);
        const trim = args.find(arg => arg.startsWith("trim=start_pts="));
        if (trim && /chunk_\d+\.mp4$/.test(outPath)) encodedOffsets.push(Number(trim.match(/start_pts=(-?\d+)/)?.[1]));
        await fsp.mkdir(path.dirname(outPath), { recursive: true });
        await fsp.writeFile(outPath, Buffer.alloc(2048, 0x22));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }

      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    });

    const result = await processRecordingTranscode(201, {
      pool,
      tmpDir,
      compressedDir,
      probeIntervalSec: 600,
      probeSampleSec: 10,
      executor: withVideoTimeline(executor),
    });

    expect(result.status).toBe("COMPLETED");
    // The indexed timeline proves the empty tail before starting any interval seek.
    expect(readIntervalStarts).toEqual([]);
    expect(createdFfmpegOutputs.some((p) => p.endsWith("ref_sample.mp4"))).toBe(false);

    // Only chunk 0 was inserted, encoded, and verified
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.chunk_index).toBe(0);
    expect(chunks[0]!.status).toBe("VERIFIED");
    expect(encodedOffsets).toEqual([0]);
  });

  it("drops 0-frame empty trailing chunk on ENCODING exit 234 after ffprobe confirms 0 frames, but rethrows real GPU errors (BACKEND-003)", async () => {
    const rawPath = path.join(rawDir, "tail_encode_234.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(16384, 0x11));

    const makeExecutor = (tailHasFrames: boolean): ProcessExecutor =>
      vi.fn(async (cmd, args) => {
        if (cmd === "ffprobe") {
          if (args.includes("-read_intervals")) {
            const spec = args[args.indexOf("-read_intervals") + 1]!;
            const [startStr, endStr] = spec.split("%");
            const start = Number(startStr);
            const end = Number(endStr);
            if (start < 600) {
              return {
                exitCode: 0,
                timedOut: false,
                stdout: JSON.stringify({
                  streams: [{ width: 1920, height: 1080, nb_frames: "250", r_frame_rate: "25/1" }],
                }),
                stderr: "",
              };
            }
            // During Phase 3 (probeSampleSec=10 -> interval span 11), return unknown (-1) so execution reaches Phase 4 exit 234 guard.
            if (end - start > 7) {
              return { exitCode: 0, timedOut: false, stdout: JSON.stringify({ streams: [{}] }), stderr: "" };
            }
            return {
              exitCode: 0,
              timedOut: false,
              stdout: JSON.stringify({
                frames: tailHasFrames
                  ? [{ pts_time: "600.0" }, { pts_time: "600.04" }]
                  : [{ pts_time: "599.0" }, { pts_time: "599.96" }],
              }),
              stderr: "",
            };
          }
          const target = args[args.length - 1]!;
          if (target === rawPath) {
            return {
              exitCode: 0,
              timedOut: false,
              stdout: JSON.stringify({
                streams: [{ width: 1920, height: 1080, nb_frames: "15000", r_frame_rate: "25/1" }],
                format: { duration: "605", size: "16384" },
              }),
              stderr: "",
            };
          }
          const isFinal = target.endsWith(".partial");
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ width: 1920, height: 1080, nb_frames: isFinal ? "15000" : "250", r_frame_rate: "25/1" }],
              format: { duration: isFinal ? "600" : "10", size: "4096" },
            }),
            stderr: "",
          };
        }

        if (cmd === "ffmpeg") {
          if (args.includes("-f") && args.includes("null")) {
            const joined = args.join(" ");
            const match = joined.match(/log_path='([^']+)'/);
            if (match?.[1]) {
              const logPath = match[1].replace(/\\:/g, ":");
              await fsp.mkdir(path.dirname(logPath), { recursive: true });
              await fsp.writeFile(
                logPath,
                JSON.stringify({
                  pooled_metrics: { vmaf: { mean: 91, harmonic_mean: 90, min: 87 } },
                  frames: Array.from({ length: 250 }, (_, i) => ({
                    frameNum: i,
                    metrics: { vmaf: 91 },
                  })),
                }),
                "utf-8"
              );
            }
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }

          const outPath = args[args.length - 1]!;
          if (outPath.endsWith("chunk_1.mp4")) {
            return {
              exitCode: 234,
              timedOut: false,
              stdout: "",
              stderr: "[vf#0:0] No filtered frames for output stream",
            };
          }
          await fsp.mkdir(path.dirname(outPath), { recursive: true });
          await fsp.writeFile(outPath, Buffer.alloc(2048, 0x22));
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }

        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      });

    // 1. Confirmed 0-frame tail -> cleanly dropped, chunk 0 concatenated and verified
    const okRun = createUnitPool({
      id: 202,
      camera_id: 1,
      raw_path: rawPath,
      compressed_path: null,
      raw_size_bytes: 16384,
      compressed_size_bytes: null,
      duration_sec: 605,
      status: "QUEUED",
      failure_reason: null,
    });
    const okRes = await processRecordingTranscode(202, {
      pool: okRun.pool,
      tmpDir,
      compressedDir,
      probeIntervalSec: 600,
      probeSampleSec: 10,
      executor: withVideoTimeline(makeExecutor(false)),
    });
    expect(okRes.status).toBe("COMPLETED");
    expect(okRun.chunks).toHaveLength(1);
    expect(okRun.chunks[0]!.chunk_index).toBe(0);

    // 2. Decodable frames exist -> real GPU error must NOT be swallowed!
    const failRun = createUnitPool({
      id: 203,
      camera_id: 1,
      raw_path: rawPath,
      compressed_path: null,
      raw_size_bytes: 16384,
      compressed_size_bytes: null,
      duration_sec: 605,
      status: "QUEUED",
      failure_reason: null,
    });
    await expect(
      processRecordingTranscode(203, {
        pool: failRun.pool,
        tmpDir,
        compressedDir,
        probeIntervalSec: 600,
        probeSampleSec: 10,
        executor: withVideoTimeline(makeExecutor(true), Array.from({ length: 15002 }, (_, i) => i * 40)),
      })
    ).rejects.toThrow("exit code 234");
    expect(failRun.rec.status).toBe("FAILED");
  });

  it("handles missing raw file ENOENT cleanly on healthy mount vs missing mount (BACKEND-004)", async () => {
    const missingRaw = path.join(rawDir, "does_not_exist.mp4");
    const healthyMountRun = createUnitPool({
      id: 204,
      camera_id: 1,
      raw_path: missingRaw,
      compressed_path: null,
      raw_size_bytes: 4096,
      compressed_size_bytes: null,
      duration_sec: 60,
      status: "QUEUED",
      failure_reason: null,
    });

    const mockExec = vi.fn();
    const skippedRes = await processRecordingTranscode(204, {
      pool: healthyMountRun.pool,
      tmpDir,
      compressedDir,
      executor: mockExec,
    });

    expect(skippedRes.status).toBe("SKIPPED");
    expect(skippedRes.failureReason).toBe("Source raw file missing on healthy storage mount (ENOENT)");
    expect(healthyMountRun.rec.status).toBe("SKIPPED");
    expect(mockExec).not.toHaveBeenCalled();

    // Unavailable mount: storageRoot does not exist -> throws mount error and does NOT mark SKIPPED
    const brokenRoot = path.join(tmpRoot, "unmounted_volume");
    const brokenMountRun = createUnitPool({
      id: 205,
      camera_id: 1,
      raw_path: path.join(brokenRoot, "raw", "cam1", "missing.mp4"),
      compressed_path: null,
      raw_size_bytes: 4096,
      compressed_size_bytes: null,
      duration_sec: 60,
      status: "QUEUED",
      failure_reason: null,
    });

    await expect(
      processRecordingTranscode(205, {
        pool: brokenMountRun.pool,
        tmpDir: path.join(brokenRoot, "tmp"),
        compressedDir,
        managedByWorker: true,
        executor: mockExec,
      })
    ).rejects.toThrow("Storage mount unavailable");
    expect(brokenMountRun.rec.status).toBe("QUEUED");
  });

  it.each([false, true])("cleans scratch and checks disjoint samples (degraded independent sample: %s)", async (degraded) => {
    const scratchDir = path.join(tmpRoot, "fast_scratch");
    await fsp.mkdir(scratchDir, { recursive: true });
    process.env.TRANSCODE_SCRATCH_DIR = scratchDir;

    const rawPath = path.join(rawDir, "scratch_cleanup.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(16384, 0x11));

    const { pool } = createUnitPool({
      id: 206,
      camera_id: 1,
      raw_path: rawPath,
      compressed_path: null,
      raw_size_bytes: 16384,
      compressed_size_bytes: null,
      duration_sec: 120,
      status: "QUEUED",
      failure_reason: null,
    });

    const seenScratchPaths: string[] = [];
    const leftoversDuringEncoding: string[] = [];
    const leftoversOnSubsequentProbe: number[] = [];
    const verifyLeftoversAfterChunk0: string[] = [];
    let check5VmafCalls = 0;

    const executor: ProcessExecutor = vi.fn<ProcessExecutor>(async (cmd, args) => {
      if (cmd === "ffprobe") {
        if (args.includes("-read_intervals")) {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ width: 1920, height: 1080, nb_frames: "250", r_frame_rate: "25/1" }],
            }),
            stderr: "",
          };
        }
        const target = args[args.length - 1]!;
        if (target === rawPath) {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ width: 1920, height: 1080, nb_frames: "3000", r_frame_rate: "25/1" }],
              format: { duration: "120", size: "16384" },
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [{ width: 1920, height: 1080, nb_frames: target.endsWith(".partial") ? "3000" : "250", r_frame_rate: "25/1" }],
            format: { duration: target.endsWith(".partial") ? "120" : "10", size: "4096" },
          }),
          stderr: "",
        };
      }

      if (cmd === "ffmpeg") {
        const outPath = args[args.length - 1]!;
        if (args.includes("-f") && args.includes("null")) {
          const joined = args.join(" ");
          const isVmaf = args.some((a) => a.includes("libvmaf"));
          if (isVmaf && joined.includes("verify-dist.nut")) {
            check5VmafCalls++;
            if (check5VmafCalls === 3) {
              const recScratchDir = path.join(scratchDir, "rec_206");
              const entries = fs.existsSync(recScratchDir) ? await fsp.readdir(recScratchDir) : [];
              verifyLeftoversAfterChunk0.push(
                ...entries.filter((f) => f.startsWith("verify_") || f.startsWith("vmaf_"))
              );
            }
          }
          const score = degraded && joined.includes("verify-dist.nut") && check5VmafCalls % 2 === 0 ? 65 : 92;
          const match = joined.match(/log_path='([^']+)'/);
          if (match?.[1]) {
            const logPath = match[1].replace(/\\:/g, ":");
            await fsp.mkdir(path.dirname(logPath), { recursive: true });
            await fsp.writeFile(
              logPath,
              JSON.stringify({
                pooled_metrics: { vmaf: { mean: score, harmonic_mean: score, min: score } },
                frames: Array.from({ length: 250 }, (_, i) => ({
                  frameNum: i,
                  metrics: { vmaf: score },
                })),
              }),
              "utf-8"
            );
          }
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }

        seenScratchPaths.push(outPath);

        if (outPath.includes("dist_cq")) {
          const chunkDir = path.dirname(outPath);
          const remainingDist = (await fsp.readdir(chunkDir)).filter((f) => f.startsWith("dist_cq"));
          leftoversOnSubsequentProbe.push(remainingDist.length);
        }

        if (outPath.endsWith("chunk_0.mp4")) {
          const chunk0Dir = path.join(scratchDir, "rec_206", "chunk_0");
          const entries = fs.existsSync(chunk0Dir) ? await fsp.readdir(chunk0Dir) : [];
          leftoversDuringEncoding.push(...entries);
        }

        await fsp.mkdir(path.dirname(outPath), { recursive: true });
        await fsp.writeFile(outPath, Buffer.alloc(2048, 0x33));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }

      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    });

    const transcode = processRecordingTranscode(206, {
      pool,
      compressedDir,
      probeIntervalSec: 60,
      probeSampleSec: 10,
      executor: withVideoTimeline(executor),
    });

    if (degraded) {
      await expect(transcode).rejects.toThrow(/FINAL_VMAF_GATE_UNMET/);
      expect(fs.existsSync(rawPath)).toBe(true);
      expect(fs.existsSync(path.join(compressedDir, "cam1", "scratch_cleanup.mp4"))).toBe(false);
      expect(check5VmafCalls).toBe(12);
      return;
    }
    const result = await transcode;
    expect(result.status).toBe("COMPLETED");
    expect(result.compressedPath).toBe(path.join(compressedDir, "cam1", "scratch_cleanup.mp4"));
    // Scratch files were created inside TRANSCODE_SCRATCH_DIR rather than default tmpDir
    expect(seenScratchPaths.some((p) => p.startsWith(scratchDir))).toBe(true);
    expect(seenScratchPaths.some((p) => p.startsWith(tmpDir))).toBe(false);
    // Eliminated intermediate -c copy sample files are never created
    expect(
      seenScratchPaths.some(
        (p) => p.endsWith("ref_sample.mp4") || path.basename(p).startsWith("verify_")
      )
    ).toBe(false);
    // Every previous dist_cq*.mp4 was unlinked before the next bisection probe ran
    expect(leftoversOnSubsequentProbe.every((n) => n === 0)).toBe(true);
    // Both dist_cq*.mp4 and vmaf_*.json were unlinked before ENCODING started; reference.nut is retained for primary verification
    expect(leftoversDuringEncoding).toEqual(["reference.nut"]);
    // Check 5 vmaf_*.json unlinked before chunk 1 verification starts
    expect(verifyLeftoversAfterChunk0).toEqual([]);
    expect(check5VmafCalls).toBe(4);
    // Entire rec_206 scratch directory removed at end
    await expect(fsp.access(path.join(scratchDir, "rec_206"))).rejects.toThrow();
  });

  it("enforces MAX_CHUNKS_PER_RECORDING end-to-end in processRecordingTranscode when PROBE_INTERVAL_SEC is small and options.probeIntervalSec is omitted (BACKEND-002)", async () => {
    const prevInterval = process.env.PROBE_INTERVAL_SEC;
    const prevMax = process.env.MAX_CHUNKS_PER_RECORDING;
    process.env.PROBE_INTERVAL_SEC = "30";
    process.env.MAX_CHUNKS_PER_RECORDING = "4";

    try {
      const rawPath = path.join(rawDir, "bounded_prod_chunks.mp4");
      await fsp.writeFile(rawPath, Buffer.alloc(16384, 0x11));

      const { pool, chunks } = createUnitPool({
        id: 207,
        camera_id: 1,
        raw_path: rawPath,
        compressed_path: null,
        raw_size_bytes: 16384,
        compressed_size_bytes: null,
        duration_sec: 3600,
        status: "QUEUED",
        failure_reason: null,
      });

      const executor: ProcessExecutor = vi.fn<ProcessExecutor>(async (cmd, args) => {
        if (cmd === "ffprobe") {
          if (args.includes("-read_intervals")) {
            return {
              exitCode: 0,
              timedOut: false,
              stdout: JSON.stringify({
                streams: [{ width: 1920, height: 1080, nb_frames: "250", r_frame_rate: "25/1" }],
              }),
              stderr: "",
            };
          }
          const target = args[args.length - 1]!;
          const isFull = target === rawPath || target.endsWith(".partial");
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [
                {
                  width: 1920,
                  height: 1080,
                  nb_frames: isFull ? "90000" : "250",
                  r_frame_rate: "25/1",
                },
              ],
              format: { duration: isFull ? "3600" : "10", size: "4096" },
            }),
            stderr: "",
          };
        }
        if (cmd === "ffmpeg") {
          if (args.includes("-f") && args.includes("null")) {
            const joined = args.join(" ");
            const match = joined.match(/log_path='([^']+)'/);
            if (match?.[1]) {
              const logPath = match[1].replace(/\\:/g, ":");
              await fsp.mkdir(path.dirname(logPath), { recursive: true });
              await fsp.writeFile(
                logPath,
                JSON.stringify({
                  pooled_metrics: { vmaf: { mean: 92, harmonic_mean: 91, min: 88 } },
                  frames: Array.from({ length: 250 }, (_, i) => ({
                    frameNum: i,
                    metrics: { vmaf: 92 },
                  })),
                }),
                "utf-8"
              );
            }
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }
          const outPath = args[args.length - 1]!;
          await fsp.mkdir(path.dirname(outPath), { recursive: true });
          await fsp.writeFile(outPath, Buffer.alloc(2048, 0x33));
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      });

      const result = await processRecordingTranscode(207, {
        pool,
        tmpDir,
        compressedDir,
        probeSampleSec: 10,
        executor: withVideoTimeline(executor),
      });

      expect(result.status).toBe("COMPLETED");
      expect(chunks).toHaveLength(4);
      expect(chunks.map((c) => [c.start_offset_sec, c.duration_sec])).toEqual([
        [0, 900],
        [900, 900],
        [1800, 900],
        [2700, 900],
      ]);
    } finally {
      if (prevInterval === undefined) delete process.env.PROBE_INTERVAL_SEC;
      else process.env.PROBE_INTERVAL_SEC = prevInterval;
      if (prevMax === undefined) delete process.env.MAX_CHUNKS_PER_RECORDING;
      else process.env.MAX_CHUNKS_PER_RECORDING = prevMax;
    }
  });

  it("fails cleanly on null or blank raw_path without ERR_INVALID_ARG_TYPE", async () => {
    const mockExec = vi.fn();

    const nullRun = createUnitPool({
      id: 208,
      camera_id: 1,
      raw_path: null,
      compressed_path: null,
      raw_size_bytes: 4096,
      compressed_size_bytes: null,
      duration_sec: 60,
      status: "QUEUED",
      failure_reason: null,
    });
    await expect(
      processRecordingTranscode(208, {
        pool: nullRun.pool,
        tmpDir,
        compressedDir,
        executor: mockExec,
      })
    ).rejects.toThrow("missing or blank raw_path");
    expect(nullRun.rec.status).toBe("FAILED");
    expect(mockExec).not.toHaveBeenCalled();

    const blankRun = createUnitPool({
      id: 209,
      camera_id: 1,
      raw_path: "   ",
      compressed_path: null,
      raw_size_bytes: 4096,
      compressed_size_bytes: null,
      duration_sec: 60,
      status: "QUEUED",
      failure_reason: null,
    });
    await expect(
      processRecordingTranscode(209, {
        pool: blankRun.pool,
        tmpDir,
        compressedDir,
        executor: mockExec,
      })
    ).rejects.toThrow("missing or blank raw_path");
    expect(blankRun.rec.status).toBe("FAILED");
    expect(mockExec).not.toHaveBeenCalled();
  });

  it("does not let separate scratch tmpDir mislead rawStorageRoot or isStorageMountHealthy", async () => {
    const mockExec = vi.fn();
    const scratchTmpDir = path.join(tmpRoot, "scratch_mount", "tmp");
    await fsp.mkdir(scratchTmpDir, { recursive: true });

    // 1. Unmounted / empty stub raw mount must fail closed even when scratch tmpDir is healthy
    const unmountedRawMount = path.join(tmpRoot, "empty_stub_mount");
    await fsp.mkdir(path.join(unmountedRawMount, "raw"), { recursive: true });
    const separateCompDir = path.join(tmpRoot, "other_comp", "compressed");
    await fsp.mkdir(separateCompDir, { recursive: true });

    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = unmountedRawMount;
    try {
      const stubRun = createUnitPool({
        id: 210,
        camera_id: 1,
        raw_path: path.join(unmountedRawMount, "raw", "cam1", "missing.mp4"),
        compressed_path: null,
        raw_size_bytes: 4096,
        compressed_size_bytes: null,
        duration_sec: 60,
        status: "QUEUED",
        failure_reason: null,
      });

      await expect(
        processRecordingTranscode(210, {
          pool: stubRun.pool,
          tmpDir: scratchTmpDir,
          compressedDir: separateCompDir,
          managedByWorker: true,
          executor: mockExec,
        })
      ).rejects.toThrow("Storage mount unavailable");
      expect(stubRun.rec.status).toBe("QUEUED");

      // 2. Healthy raw mount + separate scratch tmpDir -> correctly detects healthy mount and marks SKIPPED
      const healthyMount = path.join(tmpRoot, "healthy_raw_mount");
      await fsp.mkdir(path.join(healthyMount, "raw", "cam1"), { recursive: true });
      await fsp.mkdir(path.join(healthyMount, "compressed"), { recursive: true });
      await fsp.writeFile(path.join(healthyMount, ".quantis-storage-id"), "test-vol");
      process.env.DATA_DIR = healthyMount;

      const healthyRun = createUnitPool({
        id: 211,
        camera_id: 1,
        raw_path: path.join(healthyMount, "raw", "cam1", "missing.mp4"),
        compressed_path: null,
        raw_size_bytes: 4096,
        compressed_size_bytes: null,
        duration_sec: 60,
        status: "QUEUED",
        failure_reason: null,
      });

      const res = await processRecordingTranscode(211, {
        pool: healthyRun.pool,
        tmpDir: scratchTmpDir,
        compressedDir: path.join(healthyMount, "compressed"),
        executor: mockExec,
      });
      expect(res.status).toBe("SKIPPED");
      expect(healthyRun.rec.status).toBe("SKIPPED");
    } finally {
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
    }
  });

  it("never skips an interior chunk (k < chunkCount - 1) even when its probe sample has <= 1 frame or < 0.5s", async () => {
    const rawPath = path.join(rawDir, "interior_short_probe.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(16384, 0x11));

    const { pool, chunks } = createUnitPool({
      id: 212,
      camera_id: 1,
      raw_path: rawPath,
      compressed_path: null,
      raw_size_bytes: 16384,
      compressed_size_bytes: null,
      duration_sec: 1800,
      status: "QUEUED",
      failure_reason: null,
    });

    const executor: ProcessExecutor = vi.fn<ProcessExecutor>(async (cmd, args) => {
      if (cmd === "ffprobe") {
        if (args.includes("-read_intervals")) {
          const start = Number(args[args.indexOf("-read_intervals") + 1]!.split("%")[0]);
          const isChunk1 = start >= 600 && start < 1200;
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ width: 1920, height: 1080, nb_frames: isChunk1 ? "1" : "250", r_frame_rate: "25/1" }],
            }),
            stderr: "",
          };
        }
        const target = args[args.length - 1]!;
        if (target === rawPath) {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ width: 1920, height: 1080, nb_frames: "30001", r_frame_rate: "25/1" }],
              format: { duration: "1800", size: "16384" },
            }),
            stderr: "",
          };
        }
        if (target.includes("chunk_1")) {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [{ width: 1920, height: 1080, nb_frames: "1", r_frame_rate: "25/1" }],
              format: { duration: "0.04", size: "1024" },
            }),
            stderr: "",
          };
        }
        const isFinal = target.endsWith(".partial");
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            streams: [
              {
                width: 1920,
                height: 1080,
                nb_frames: isFinal ? "30001" : "250",
                r_frame_rate: "25/1",
              },
            ],
            format: { duration: isFinal ? "1800" : "10", size: "4096" },
          }),
          stderr: "",
        };
      }

      if (cmd === "ffmpeg") {
        if (args.includes("-f") && args.includes("null")) {
          const joined = args.join(" ");
          const match = joined.match(/log_path='([^']+)'/);
          if (match?.[1]) {
            const logPath = match[1].replace(/\\:/g, ":");
            const ssIdx = args.indexOf("-ss");
            const seekSec = ssIdx >= 0 ? Number(args[ssIdx + 1]) : -1;
            const frameCount = joined.includes("chunk_1") || (seekSec >= 600 && seekSec < 1200) ? 1 : 250;
            await fsp.mkdir(path.dirname(logPath), { recursive: true });
            await fsp.writeFile(
              logPath,
              JSON.stringify({
                pooled_metrics: { vmaf: { mean: 92, harmonic_mean: 91, min: 88 } },
                frames: Array.from({ length: frameCount }, (_, i) => ({
                  frameNum: i,
                  metrics: { vmaf: 92 },
                })),
              }),
              "utf-8"
            );
          }
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }
        const outPath = args[args.length - 1]!;
        await fsp.mkdir(path.dirname(outPath), { recursive: true });
        await fsp.writeFile(outPath, Buffer.alloc(2048, 0x33));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }

      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    });

    const result = await processRecordingTranscode(212, {
      pool,
      tmpDir,
      compressedDir,
      probeIntervalSec: 600,
      probeSampleSec: 10,
      executor: withVideoTimeline(executor, Array.from({ length: 45000 }, (_, i) => i * 40).filter(pts => pts < 600000 || pts === 600000 || pts >= 1200000)),
    });

    expect(result.status).toBe("COMPLETED");
    expect(chunks.map((c) => c.chunk_index)).toEqual([0, 1, 2]);
    expect(chunks.every((c) => c.status === "VERIFIED")).toBe(true);
  });

  it("preserves a low-duration trailing final chunk (k === chunkCount - 1) when decodable frames > 0, and skips only when 0", async () => {
    const rawPath = path.join(rawDir, "valid_short_tail.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(16384, 0x11));

    const runWithTailFrames = async (id: number, tailDecodableFrames: number) => {
      const { pool, chunks } = createUnitPool({
        id,
        camera_id: 1,
        raw_path: rawPath,
        compressed_path: null,
        raw_size_bytes: 16384,
        compressed_size_bytes: null,
        duration_sec: 600.4,
        status: "QUEUED",
        failure_reason: null,
      });

      const executor: ProcessExecutor = vi.fn<ProcessExecutor>(async (cmd, args) => {
        if (cmd === "ffprobe") {
          if (args.includes("-read_intervals")) {
            const start = Number(args[args.indexOf("-read_intervals") + 1]!.split("%")[0]);
            if (start < 600) {
              return {
                exitCode: 0,
                timedOut: false,
                stdout: JSON.stringify({
                  streams: [{ width: 1920, height: 1080, nb_frames: "250", r_frame_rate: "25/1" }],
                }),
                stderr: "",
              };
            }
            return {
              exitCode: 0,
              timedOut: false,
              stdout: JSON.stringify({
                frames:
                  tailDecodableFrames > 0
                    ? Array.from({ length: tailDecodableFrames }, (_, i) => ({
                        pts_time: (600 + i * 0.04).toFixed(2),
                      }))
                    : [{ pts_time: "599.96" }],
              }),
              stderr: "",
            };
          }
          const target = args[args.length - 1]!;
          if (target === rawPath) {
            return {
              exitCode: 0,
              timedOut: false,
              stdout: JSON.stringify({
                streams: [{ width: 1920, height: 1080, nb_frames: "15010", r_frame_rate: "25/1" }],
                format: { duration: "600.4", size: "16384" },
              }),
              stderr: "",
            };
          }
          if (target.includes("chunk_1")) {
            return {
              exitCode: 0,
              timedOut: false,
              stdout: JSON.stringify({
                streams: [{ width: 1920, height: 1080, nb_frames: String(tailDecodableFrames || 10), r_frame_rate: "25/1" }],
                format: { duration: "0.4", size: "1024" },
              }),
              stderr: "",
            };
          }
          const isFinal = target.endsWith(".partial");
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [
                {
                  width: 1920,
                  height: 1080,
                  nb_frames: isFinal ? String(15000 + tailDecodableFrames) : "250",
                  r_frame_rate: "25/1",
                },
              ],
              format: {
                duration: isFinal ? (tailDecodableFrames > 0 ? "600.4" : "600") : "10",
                size: "4096",
              },
            }),
            stderr: "",
          };
        }

        if (cmd === "ffmpeg") {
          if (args.includes("-f") && args.includes("null")) {
            const joined = args.join(" ");
            const match = joined.match(/log_path='([^']+)'/);
            if (match?.[1]) {
              const logPath = match[1].replace(/\\:/g, ":");
              const ssIdx = args.indexOf("-ss");
              const seekSec = ssIdx >= 0 ? Number(args[ssIdx + 1]) : -1;
              const frameCount = joined.includes("chunk_1") || seekSec >= 600 ? 10 : 250;
              await fsp.mkdir(path.dirname(logPath), { recursive: true });
              await fsp.writeFile(
                logPath,
                JSON.stringify({
                  pooled_metrics: { vmaf: { mean: 92, harmonic_mean: 91, min: 88 } },
                  frames: Array.from({ length: frameCount }, (_, i) => ({
                    frameNum: i,
                    metrics: { vmaf: 92 },
                  })),
                }),
                "utf-8"
              );
            }
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }
          const outPath = args[args.length - 1]!;
          await fsp.mkdir(path.dirname(outPath), { recursive: true });
          await fsp.writeFile(outPath, Buffer.alloc(2048, 0x33));
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }

        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      });

      const res = await processRecordingTranscode(id, {
        pool,
        tmpDir,
        compressedDir,
        probeIntervalSec: 600,
        minTailChunkSec: 0,
        probeSampleSec: 10,
        executor: withVideoTimeline(executor, Array.from({ length: 15000 + tailDecodableFrames }, (_, i) => i * 40)),
      });
      return { res, chunks };
    };

    // 10 real decodable frames in 0.4s trailing chunk -> preserved!
    const preserved = await runWithTailFrames(213, 10);
    expect(preserved.res.status).toBe("COMPLETED");
    expect(preserved.chunks.map((c) => c.chunk_index)).toEqual([0, 1]);

    // 0 decodable frames in trailing chunk -> skipped!
    const skipped = await runWithTailFrames(214, 0);
    expect(skipped.res.status).toBe("COMPLETED");
    expect(skipped.chunks.map((c) => c.chunk_index)).toEqual([0]);
  });

  it("selects audioMode='none' for video-only, 'copy' for single-chunk with audio, and 'aac' for multi-chunk with audio", async () => {
    const rawPath = path.join(rawDir, "audio_mode_check.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(16384, 0x11));

    const runScenario = async (id: number, hasAudio: boolean, durationSec: number) => {
      const { pool } = createUnitPool({
        id,
        camera_id: 1,
        raw_path: rawPath,
        compressed_path: null,
        raw_size_bytes: 16384,
        compressed_size_bytes: null,
        duration_sec: durationSec,
        status: "QUEUED",
        failure_reason: null,
      });

      const chunkEncodeCmds: string[][] = [];
      const check5VmafCmds: string[][] = [];

      const executor: ProcessExecutor = vi.fn<ProcessExecutor>(async (cmd, args) => {
        if (cmd === "ffprobe") {
          if (args.includes("-read_intervals")) {
            return {
              exitCode: 0,
              timedOut: false,
              stdout: JSON.stringify({
                streams: [{ width: 1920, height: 1080, nb_frames: "250", r_frame_rate: "25/1" }],
              }),
              stderr: "",
            };
          }
          const target = args[args.length - 1]!;
          const isFull = target === rawPath || target.endsWith(".partial");
          const streams: any[] = [
            {
              codec_type: "video",
              width: 1920,
              height: 1080,
              nb_frames: isFull ? String(durationSec * 25) : "250",
              r_frame_rate: "25/1",
            },
          ];
          if (hasAudio) {
            streams.push({ codec_type: "audio", nb_frames: "500" });
          }
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams,
              format: { duration: isFull ? String(durationSec) : "10", size: "4096" },
            }),
            stderr: "",
          };
        }

        if (cmd === "ffmpeg") {
          if (args.includes("-f") && args.includes("null")) {
            const joined = args.join(" ");
            if (args.some((a) => a.includes("libvmaf")) && joined.includes("verify-dist.nut")) {
              check5VmafCmds.push(args);
            }
            const match = joined.match(/log_path='([^']+)'/);
            if (match?.[1]) {
              const logPath = match[1].replace(/\\:/g, ":");
              await fsp.mkdir(path.dirname(logPath), { recursive: true });
              await fsp.writeFile(
                logPath,
                JSON.stringify({
                  pooled_metrics: { vmaf: { mean: 92, harmonic_mean: 91, min: 88 } },
                  frames: Array.from({ length: 250 }, (_, i) => ({
                    frameNum: i,
                    metrics: { vmaf: 92 },
                  })),
                }),
                "utf-8"
              );
            }
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }
          const outPath = args[args.length - 1]!;
          if (path.basename(outPath).startsWith("chunk_")) {
            chunkEncodeCmds.push(args);
          }
          await fsp.mkdir(path.dirname(outPath), { recursive: true });
          await fsp.writeFile(outPath, Buffer.alloc(2048, 0x33));
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }

        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      });

      await processRecordingTranscode(id, {
        pool,
        tmpDir,
        compressedDir,
        probeIntervalSec: 60,
        probeSampleSec: 10,
        executor: withVideoTimeline(executor),
      });

      return { chunkEncodeCmds, check5VmafCmds };
    };

    const videoOnly = await runScenario(215, false, 120);
    expect(videoOnly.chunkEncodeCmds).toHaveLength(2);
    for (const args of videoOnly.chunkEncodeCmds) {
      expect(args).toContain("-an");
    }

    const singleWithAudio = await runScenario(216, true, 60);
    expect(singleWithAudio.chunkEncodeCmds).toHaveLength(1);
    expect(singleWithAudio.chunkEncodeCmds[0]!.join(" ")).toContain("-c:a copy");

    const multiWithAudio = await runScenario(217, true, 120);
    expect(multiWithAudio.chunkEncodeCmds).toHaveLength(2);
    for (const args of multiWithAudio.chunkEncodeCmds) {
      expect(args.join(" ")).toContain("-c:a aac -b:a 128k");
    }
    // Check 5 scores the certified pair without independently seeking either input.
    for (const args of multiWithAudio.check5VmafCmds) {
      expect(args).not.toContain("-ss");
      expect(args.some(arg => arg.endsWith("verify-raw.nut") || arg.endsWith("reference.nut"))).toBe(true);
    }
  });

  it("accumulates totalFramesScored & mixed-backend summary, reuses passing chunks on retry, skips duplicate -count_packets, emits granular progress, and enforces scratch budget", async () => {
    const rawPath = path.join(rawDir, "rec_multi_remediation.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(1024 * 1024, 0x11));

    const { pool, probeLogs } = createUnitPool({
      id: 218,
      camera_id: 1,
      raw_path: rawPath,
      compressed_path: null,
      raw_size_bytes: 1024 * 1024,
      compressed_size_bytes: null,
      duration_sec: 120,
      status: "QUEUED",
      failure_reason: null,
    });

    const publishedEvents: Array<{ channel: string; payload: any }> = [];
    const fakeRedis = {
      publish: async (channel: string, msg: string) => {
        publishedEvents.push({ channel, payload: JSON.parse(msg) });
        return 1;
      },
      hset: async () => 1,
      hdel: async () => 1,
      expire: async () => 1,
    } as any;

    const sourceProbeCmds: string[][] = [];
    const finalEncodeChunks: string[] = [];
    const verifyVmafChunks: Array<{ chunk: number; pass: number; isCuda: boolean; refPath: string }> = [];
    const concatCmds: string[][] = [];
    const infoLogs: string[] = [];
    const origInfo = console.info;
    console.info = (...args: any[]) => {
      infoLogs.push(args.map(String).join(" "));
    };

    try {
      const executor: ProcessExecutor = async (cmd, args) => {
        if (cmd.includes("ffprobe")) {
          if (args.at(-1) === rawPath || args.at(-1)?.endsWith("source_input.mp4")) {
            if (!args.includes("-show_frames")) {
              sourceProbeCmds.push(args);
            }
          }
          return {
            exitCode: 0,
            timedOut: false,
            stdout: JSON.stringify({
              streams: [
                {
                  codec_type: "video",
                  width: 1280,
                  height: 720,
                  nb_frames: "3000",
                  avg_frame_rate: "25/1",
                  start_time: "0",
                },
              ],
              format: { duration: "120.0", size: "500000", start_time: "0" },
            }),
            stderr: "",
          };
        }
        if (args.includes("-filter_complex")) {
          const filter = args[args.indexOf("-filter_complex") + 1]!;
          const logPath = filter.split("log_path='")[1]!.split("'")[0]!.replace(/\\:/g, ":");
          const isCuda = filter.includes("libvmaf_cuda");
          const isVerify = args.some((a) => a.endsWith("verify-dist.nut"));
          const refPath = args[args.lastIndexOf("-i") + 1]!;
          if (isVerify) {
            const isChunk0 = refPath.includes("chunk_0") || refPath.includes("c0_");
            const chunkIdx = isChunk0 ? 0 : 1;
            const passMatch = refPath.includes("chunk_") ? 0 : 0;
            const priorForChunk = verifyVmafChunks.filter((v) => v.chunk === chunkIdx).length;
            verifyVmafChunks.push({ chunk: chunkIdx, pass: passMatch, isCuda, refPath });
            if (chunkIdx === 1 && isCuda) {
              // Force mixed backend: chunk 1 falls back to CPU
              return { exitCode: 187, timedOut: false, stdout: "", stderr: "cuInit failed" };
            }
            const framesCount = isCuda ? 250 : 125;
            // Chunk 1 fails on first verify pass, passes on retry
            const failChunk1 = chunkIdx === 1 && priorForChunk === 1;
            const mean = failChunk1 ? 78.0 : 92.0;
            const p25 = failChunk1 ? 74.0 : 90.0;
            const frames = Array.from({ length: framesCount }, (_, i) => ({
              frameNum: isCuda ? i : i * 2,
              metrics: { vmaf: i === 0 ? p25 : mean },
            }));
            await fsp.writeFile(logPath, JSON.stringify({ pooled_metrics: { vmaf: { mean } }, frames }));
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }
          // CQ probe phase
          const frames = Array.from({ length: 250 }, (_, i) => ({
            frameNum: i,
            metrics: { vmaf: 91.0 },
          }));
          await fsp.writeFile(logPath, JSON.stringify({ pooled_metrics: { vmaf: { mean: 91.0 } }, frames }));
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }
        if (args.includes("-f") && args.includes("null")) {
          return { exitCode: 0, timedOut: false, stdout: "frame=3000\nprogress=end\n", stderr: "" };
        }
        if (args.includes("-f") && args.includes("concat")) {
          concatCmds.push(args);
          await fsp.writeFile(args[args.length - 1]!, Buffer.alloc(400 * 1024, 0x22));
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }
        const outPath = args[args.length - 1]!;
        if (path.basename(outPath).startsWith("chunk_")) {
          finalEncodeChunks.push(path.basename(outPath));
        }
        if (outPath.endsWith(".mp4") || outPath.endsWith(".nut")) {
          await fsp.writeFile(outPath, Buffer.alloc(400 * 1024, 0x33));
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      };

      const res = await processRecordingTranscode(218, {
        pool,
        redis: fakeRedis,
        compressedDir,
        tmpDir,
        probeIntervalSec: 60,
        probeSampleSec: 10,
        stageRemoteRaw: true,
        statfsFn: async () => ({
          type: 0,
          bsize: 4096,
          blocks: 10_000_000,
          bfree: 5_000_000,
          bavail: 5_000_000,
          files: 1000,
          ffree: 1000,
        }) as any,
        executor: withVideoTimeline(executor),
      });

      expect(res.status).toBe("COMPLETED");

      // #6 & #8: source probeMedia omits -count_packets
      expect(sourceProbeCmds).toHaveLength(1);
      expect(sourceProbeCmds[0]).not.toContain("-count_packets");

      // #5: pass 0 encodes chunk_0 and chunk_1; retry pass 1 re-encodes ONLY chunk_1; concat runs twice
      expect(finalEncodeChunks).toEqual(["chunk_0.mp4", "chunk_1.mp4", "chunk_1.mp4"]);
      expect(concatCmds).toHaveLength(2);
      // Chunk 0 primary+independent scored once on pass 0 and NOT re-scored on pass 1
      const chunk0VerifyCalls = verifyVmafChunks.filter((v) => v.chunk === 0);
      expect(chunk0VerifyCalls.length).toBe(2); // primary + independent (60s chunk >= 60s) on pass 0 only
      expect(chunk0VerifyCalls[0]!.refPath).toContain("reference.nut"); // #7: reused reference.nut

      // #12: SQL iteration_num=0 row accumulates frames across ALL chunks (500 + 250 = 750)
      const iter0Log = probeLogs.find((p: any[]) => p[2] === 0);
      expect(iter0Log).toBeDefined();
      expect(iter0Log![9]).toBe(750);
      expect(["cuda", "cpu"]).toContain(iter0Log![8]);

      const completedEvent = publishedEvents.find(
        (e) => e.channel === "vmaf:progress" && e.payload.phase === "COMPLETED"
      );
      expect(completedEvent?.payload.backend).toBe("cuda+cpu");
      expect(completedEvent?.payload.verification_backends).toEqual({ cuda: 2, cpu: 2 });

      // #13: Granular progress details and [VMAF timing] fields
      const details = publishedEvents
        .filter((e) => e.channel === "vmaf:progress")
        .map((e) => e.payload.detail)
        .filter(Boolean);
      expect(details).toEqual(
        expect.arrayContaining([
          "stage_source_ext4",
          "probe_metadata",
          "timeline_source",
          "verify_retry",
          "decode_verify",
        ])
      );
      const timingLine = infoLogs.find((l) => l.startsWith("[VMAF timing]"));
      expect(timingLine).toBeDefined();
      const timingJson = JSON.parse(timingLine!.replace("[VMAF timing] ", ""));
      expect(timingJson.peak_scratch_bytes).toBeGreaterThan(0);
      expect(timingJson.stageMs.probe_metadata).toBeGreaterThanOrEqual(0);
      expect(timingJson.stageMs.timeline_packets).toBeGreaterThanOrEqual(0);
    } finally {
      console.info = origInfo;
    }

    // #10: Comprehensive scratch budget admission
    const singleBudget = estimateScratchBudgetBytes({
      rawSizeBytes: 100 * 1024 * 1024,
      durationSec: 600,
      probeSampleSec: 10,
      chunkCount: 1,
      stageSource: true,
      concurrencySlots: 1,
    });
    const twoSlotBudget = estimateScratchBudgetBytes({
      rawSizeBytes: 100 * 1024 * 1024,
      durationSec: 600,
      probeSampleSec: 10,
      chunkCount: 1,
      stageSource: true,
      concurrencySlots: 2,
    });
    expect(twoSlotBudget).toBe(singleBudget * 2);

    const budgetSkip = await processRecordingTranscode(218, {
      pool,
      redis: fakeRedis,
      compressedDir,
      tmpDir,
      probeSampleSec: 10,
      concurrencySlots: 2,
      statfsFn: async () => ({
        type: 0,
        bsize: 4096,
        blocks: 1000,
        bfree: 10,
        bavail: 10, // 40KB free << required scratch budget
        files: 1000,
        ffree: 1000,
      }) as any,
    });
    expect(budgetSkip.status).toBe("SKIPPED");
    expect(budgetSkip.failureReason).toBe("SCRATCH_BUDGET_INSUFFICIENT");
  });
});

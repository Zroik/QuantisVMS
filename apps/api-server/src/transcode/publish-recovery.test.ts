import { withVideoTimeline } from "./video-timeline.test-helper.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import {
  reconcileOrphanedQueued,
  isStorageMountHealthy,
  STORAGE_IDENTITY_FILENAME,
  MISSING_RAW_ON_HEALTHY_MOUNT_REASON,
} from "./enqueue.js";
import {
  runDeferredRawDeletion,
  cleanupOrphanedScratchDirs,
  runSchedulerTick,
} from "./worker.js";
import { processRecordingTranscode } from "./pipeline.js";
import type { ProcessExecutor } from "../vmaf/runner.js";

interface FakeRecordingRow {
  id: number;
  camera_id: number;
  raw_path: string;
  compressed_path: string | null;
  raw_size_bytes: number | null;
  compressed_size_bytes: number | null;
  duration_sec: number | null;
  optimal_cq: number | null;
  vmaf_mean: number | null;
  vmaf_p25: number | null;
  quality_gate_met: number | null;
  status: string;
  failure_reason: string | null;
  attempts: number;
  verified_at: Date | null;
  raw_deleted_at: Date | null;
  updated_at: Date;
}

interface FakeChunkRow {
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
}

interface FakeProbeLogRow {
  id: number;
  recording_id: number;
  chunk_id: number | null;
  iteration_num: number;
  tested_cq: number;
  sample_vmaf_mean: number;
  sample_vmaf_p25: number;
  backend: string;
  frames_scored: number;
  duration_ms: number;
}

function createFakePool(initial?: {
  recordings?: FakeRecordingRow[];
  chunks?: FakeChunkRow[];
  probeLogs?: FakeProbeLogRow[];
  failOnStatusUpdate?: string | null;
}): {
  pool: Pool;
  recordings: FakeRecordingRow[];
  chunks: FakeChunkRow[];
  probeLogs: FakeProbeLogRow[];
  setFailOnStatusUpdate: (status: string | null) => void;
} {
  const recordings: FakeRecordingRow[] = initial?.recordings ? [...initial.recordings] : [];
  const chunks: FakeChunkRow[] = initial?.chunks ? [...initial.chunks] : [];
  const probeLogs: FakeProbeLogRow[] = initial?.probeLogs ? [...initial.probeLogs] : [];
  let failOnStatusUpdate: string | null = initial?.failOnStatusUpdate ?? null;
  let nextChunkId = chunks.reduce((m, c) => Math.max(m, c.id), 0) + 1;
  let nextLogId = probeLogs.reduce((m, l) => Math.max(m, l.id), 0) + 1;

  const runQuery = async (sql: string, params: any[] = []): Promise<[any, any]> => {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("SELECT config_key, config_value FROM system_config")) {
      return [[], []];
    }
    if (normalized.startsWith("SELECT config_value FROM system_config")) {
      return [[], []];
    }

    if (normalized.includes("FROM recordings r JOIN cameras c")) {
      const recId = Number(params[0]);
      const rec = recordings.find((r) => r.id === recId);
      if (!rec) return [[], []];
      return [
        [
          {
            ...rec,
            camera_name: "Test Cam",
            target_vmaf: 85.0,
            target_vmaf_p25: 81.0,
            preferred_encoder: "libx265",
            smart_ai_sampling: 0,
            static_cq_cache: null,
            static_cq_cached_at: null,
          },
        ],
        [],
      ];
    }

    if (normalized === "SELECT status FROM recordings WHERE id = ?") {
      const rec = recordings.find((r) => r.id === Number(params[0]));
      return [rec ? [{ status: rec.status }] : [], []];
    }

    if (normalized.startsWith("SELECT status, camera_id FROM recordings WHERE id = ?")) {
      const rec = recordings.find((r) => r.id === Number(params[0]));
      return [rec ? [{ status: rec.status, camera_id: rec.camera_id }] : [], []];
    }

    if (
      normalized.includes("FROM recordings") &&
      normalized.includes("WHERE status IN ('QUEUED', 'PROBING', 'ENCODING', 'VERIFYING')")
    ) {
      const staleSeconds = Number(params[0] ?? 600);
      const cutoffMs = Date.now() - staleSeconds * 1000;
      const matches = recordings
        .filter(
          (r) =>
            ["QUEUED", "PROBING", "ENCODING", "VERIFYING"].includes(r.status) &&
            r.updated_at.getTime() < cutoffMs
        )
        .sort((a, b) => a.updated_at.getTime() - b.updated_at.getTime())
        .slice(0, 50)
        .map((r) => ({ ...r }));
      return [matches, []];
    }

    if (normalized.startsWith("UPDATE recordings SET ")) {
      const setMatch = normalized.match(/^UPDATE recordings SET (.+?) WHERE (.+)$/);
      if (!setMatch) throw new Error(`Unhandled UPDATE recordings SQL: ${normalized}`);
      const setClause = setMatch[1]!;
      const whereClause = setMatch[2]!;
      const assignments = setClause.split(",").map((s) => s.trim());

      const idIdx = assignments.length;
      const recId = Number(params[idIdx]);
      const rec = recordings.find((r) => r.id === recId);
      if (!rec) return [{ affectedRows: 0 }, []];

      if (whereClause.includes("status = 'VERIFYING'") && rec.status !== "VERIFYING") {
        return [{ affectedRows: 0 }, []];
      }

      const statusIdx = assignments.findIndex((a) => a.startsWith("status = ?"));
      if (
        failOnStatusUpdate &&
        statusIdx >= 0 &&
        params[statusIdx] === failOnStatusUpdate
      ) {
        throw new Error(`Simulated DB crash on transition to ${failOnStatusUpdate}`);
      }

      assignments.forEach((assign, idx) => {
        const col = assign.split("=")[0]!.trim() as keyof FakeRecordingRow;
        (rec as any)[col] = params[idx];
      });
      rec.updated_at = new Date();
      return [{ affectedRows: 1 }, []];
    }

    if (normalized.includes("FROM recording_activity_windows")) {
      return [[], []];
    }

    if (normalized.startsWith("INSERT INTO recording_chunks")) {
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

    if (normalized.startsWith("SELECT id FROM recording_chunks WHERE recording_id = ?")) {
      const [recId, chunkIndex] = params;
      const found = chunks.find(
        (c) => c.recording_id === Number(recId) && c.chunk_index === Number(chunkIndex)
      );
      return [found ? [{ id: found.id }] : [], []];
    }

    if (
      normalized.startsWith("SELECT COUNT(*) AS total_chunks") &&
      normalized.includes("FROM recording_chunks")
    ) {
      const recId = Number(params[0]);
      const recChunks = chunks.filter((c) => c.recording_id === recId);
      const total_chunks = recChunks.length;
      const verified_chunks = recChunks.filter((c) => c.status === "VERIFIED").length;
      const unmet_chunks = recChunks.filter((c) => c.gate_met === 0).length;
      const cqs = recChunks.map((c) => c.optimal_cq).filter((v): v is number => v != null);
      const min_optimal_cq = cqs.length > 0 ? Math.min(...cqs) : null;
      return [[{ total_chunks, verified_chunks, unmet_chunks, min_optimal_cq }], []];
    }

    if (normalized.startsWith("UPDATE recording_chunks SET optimal_cq = ?")) {
      const [optimalCq, gateMet, vmafMean, vmafP25, recId, chunkIndex] = params;
      const c = chunks.find(
        (row) => row.recording_id === Number(recId) && row.chunk_index === Number(chunkIndex)
      );
      if (c) {
        c.optimal_cq = Number(optimalCq);
        c.gate_met = Number(gateMet);
        c.vmaf_mean = Number(vmafMean);
        c.vmaf_p25 = Number(vmafP25);
        c.status = "PENDING";
      }
      return [{ affectedRows: c ? 1 : 0 }, []];
    }

    if (normalized.startsWith("UPDATE recording_chunks SET status = 'ENCODED'")) {
      const recId = Number(params[params.length - 2]);
      const chunkIndex = Number(params[params.length - 1]);
      const c = chunks.find(
        (row) => row.recording_id === recId && row.chunk_index === chunkIndex
      );
      if (c) c.status = "ENCODED";
      return [{ affectedRows: c ? 1 : 0 }, []];
    }

    if (normalized.startsWith("UPDATE recording_chunks SET gate_met = ?")) {
      const [gate, mean, p25, cq, recId, index] = params;
      const chunk = chunks.find(c => Number(c.recording_id) === Number(recId) && Number(c.chunk_index) === Number(index));
      if (chunk) Object.assign(chunk, { gate_met: gate, vmaf_mean: mean, vmaf_p25: p25, optimal_cq: cq });
      return [{ affectedRows: chunk ? 1 : 0 }, []];
    }
    if (normalized.startsWith("UPDATE recording_chunks SET status = 'VERIFIED'")) {
      const recId = Number(params[0]);
      for (const c of chunks) {
        if (c.recording_id === recId) c.status = "VERIFIED";
      }
      return [{ affectedRows: 1 }, []];
    }

    if (normalized.startsWith("INSERT INTO vmaf_probe_logs")) {
      const [
        recording_id,
        chunk_id,
        iteration_num,
        tested_cq,
        sample_vmaf_mean,
        sample_vmaf_p25,
        ,
        ,
        backend,
        frames_scored,
        duration_ms,
      ] = params;
      probeLogs.push({
        id: nextLogId++,
        recording_id: Number(recording_id),
        chunk_id: chunk_id != null ? Number(chunk_id) : null,
        iteration_num: Number(iteration_num),
        tested_cq: Number(tested_cq),
        sample_vmaf_mean: Number(sample_vmaf_mean),
        sample_vmaf_p25: Number(sample_vmaf_p25),
        backend: String(backend),
        frames_scored: Number(frames_scored),
        duration_ms: Number(duration_ms),
      });
      return [{ insertId: nextLogId - 1 }, []];
    }

    if (normalized.includes("FROM vmaf_probe_logs") && normalized.includes("iteration_num = 0")) {
      const recId = Number(params[0]);
      const found = probeLogs
        .filter((l) => l.recording_id === recId && l.iteration_num === 0)
        .sort((a, b) => b.id - a.id)[0];
      return [
        found
          ? [
              {
                tested_cq: found.tested_cq,
                sample_vmaf_mean: found.sample_vmaf_mean,
                sample_vmaf_p25: found.sample_vmaf_p25,
              },
            ]
          : [],
        [],
      ];
    }

    throw new Error(`Unhandled SQL in fake pool: ${normalized}`);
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

  return {
    pool,
    recordings,
    chunks,
    probeLogs,
    setFailOnStatusUpdate: (status: string | null) => {
      failOnStatusUpdate = status;
    },
  };
}

function createFakeQueue(jobs: Record<string, { state: string; remove?: ReturnType<typeof vi.fn> }> = {}): {
  queue: Queue;
  addMock: ReturnType<typeof vi.fn>;
} {
  const addMock = vi.fn().mockResolvedValue({ id: "requeued" });
  const queue = {
    getJob: vi.fn(async (jobId: string) => {
      const entry = jobs[jobId];
      if (!entry) return null;
      return {
        id: jobId,
        getState: vi.fn(async () => entry.state),
        remove: entry.remove ?? vi.fn(async () => {}),
      };
    }),
    add: addMock,
  } as unknown as Queue;
  return { queue, addMock };
}

function makeMediaExecutor(options: {
  compressedBytesSize?: number;
  probeDuration?: number;
  probeFail?: boolean;
  tailDecodeFail?: boolean;
} = {}): ProcessExecutor {
  const compSize = options.compressedBytesSize ?? 1024;
  const duration = options.probeDuration ?? 60;

  return vi.fn(async (cmd: string, args: string[]) => {
    if (cmd === "ffprobe") {
      if (options.probeFail) {
        return { exitCode: 1, timedOut: false, stdout: "", stderr: "moov atom not found" };
      }
      return {
        exitCode: 0,
        timedOut: false,
        stdout: JSON.stringify({
          streams: [
            {
              width: 1920,
              height: 1080,
              nb_frames: "10",
              r_frame_rate: "30/1",
              avg_frame_rate: "30/1",
              duration: String(duration),
            },
          ],
          format: { duration: String(duration), size: String(compSize) },
        }),
        stderr: "",
      };
    }

    if (cmd === "ffmpeg") {
      // Tail decode or full decode check
      if (args.includes("-f") && args.includes("null")) {
        const isVmaf = args.some((a) => a.includes("libvmaf"));
        if (isVmaf) {
          const joined = args.join(" ");
          const match = joined.match(/log_path='([^']+)'/);
          if (match?.[1]) {
            const logPath = match[1].replace(/\\:/g, ":");
            await fsp.mkdir(path.dirname(logPath), { recursive: true });
            await fsp.writeFile(
              logPath,
              JSON.stringify({
                pooled_metrics: { vmaf: { mean: 91.5, harmonic_mean: 90.2, min: 86.0 } },
                frames: Array.from({ length: 10 }, (_, idx) => ({
                  frameNum: idx,
                  metrics: { vmaf: 91.5 },
                })),
              }),
              "utf-8"
            );
          }
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }
        if (args.includes("-sseof") && options.tailDecodeFail) {
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "Invalid data found when processing input" };
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }

      // Any ffmpeg command writing an output file as last arg
      const outPath = args[args.length - 1];
      if (outPath && outPath !== "-") {
        await fsp.mkdir(path.dirname(outPath), { recursive: true });
        await fsp.writeFile(outPath, Buffer.alloc(compSize, 0x42));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    }

    return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
  });
}

describe("Task 2.1 (Q-04): Transcode publish crash consistency", () => {
  let tmpRoot: string;
  let rawDir: string;
  let compressedDir: string;
  let tmpDir: string;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-q04-"));
    rawDir = path.join(tmpRoot, "raw", "cam1");
    compressedDir = path.join(tmpRoot, "compressed");
    tmpDir = path.join(tmpRoot, "tmp");
    await fsp.mkdir(rawDir, { recursive: true });
    await fsp.mkdir(path.join(compressedDir, "cam1"), { recursive: true });
    await fsp.mkdir(tmpDir, { recursive: true });
    await fsp.writeFile(path.join(tmpRoot, STORAGE_IDENTITY_FILENAME), "q04-healthy-vol\n", "utf8");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (tmpRoot) {
      await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("records compressed_path and compressed_size_bytes before rename and recovers VERIFYING -> COMPLETED after post-rename crash", async () => {
    const rawPath = path.join(rawDir, "rec_20261120_100000.mp4");
    const finalPath = path.join(compressedDir, "cam1", "rec_20261120_100000.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(8192, 0x11));

    const { pool, recordings, chunks, probeLogs, setFailOnStatusUpdate } = createFakePool({
      recordings: [
        {
          id: 42,
          camera_id: 1,
          raw_path: rawPath,
          compressed_path: null,
          raw_size_bytes: 8192,
          compressed_size_bytes: null,
          duration_sec: 60,
          optimal_cq: null,
          vmaf_mean: null,
          vmaf_p25: null,
          quality_gate_met: null,
          status: "QUEUED",
          failure_reason: null,
          attempts: 0,
          verified_at: null,
          raw_deleted_at: null,
          updated_at: new Date(Date.now() - 1200_000),
        },
      ],
      failOnStatusUpdate: "COMPLETED",
    });

    const executor = makeMediaExecutor({ compressedBytesSize: 2048, probeDuration: 60 });

    // Crash simulated when transitioning VERIFYING -> COMPLETED after fsp.rename
    await expect(
      processRecordingTranscode(42, {
        pool,
        tmpDir,
        compressedDir,
        managedByWorker: true,
        probeIntervalSec: 60,
        probeSampleSec: 10,
        executor: withVideoTimeline(executor),
      })
    ).rejects.toThrow("Simulated DB crash on transition to COMPLETED");

    // Pre-rename DB update must already have recorded the final path & size in VERIFYING
    expect(recordings[0]!.status).toBe("VERIFYING");
    expect(recordings[0]!.compressed_path).toBe(finalPath);
    expect(recordings[0]!.compressed_size_bytes).toBe(2048);
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunks.every((c) => c.status === "VERIFIED")).toBe(true);
    expect(probeLogs.some((l) => l.iteration_num === 0)).toBe(true);
    await expect(fsp.access(finalPath)).resolves.toBeUndefined();
    await expect(fsp.access(`${finalPath}.partial`)).rejects.toThrow();

    // Restore DB connectivity and run orphan reconciliation
    setFailOnStatusUpdate(null);
    recordings[0]!.updated_at = new Date(Date.now() - 1200_000);
    const { queue, addMock } = createFakeQueue();

    const recovered = await reconcileOrphanedQueued(pool, queue, 600, {
      compressedDir,
      tmpDir,
      executor,
    });

    expect(recovered).toBe(1);
    expect(addMock).not.toHaveBeenCalled();
    expect(recordings[0]!.status).toBe("COMPLETED");
    expect(recordings[0]!.compressed_path).toBe(finalPath);
    expect(recordings[0]!.compressed_size_bytes).toBe(2048);
    expect(recordings[0]!.quality_gate_met).toBe(1);
    expect(recordings[0]!.verified_at).toBeInstanceOf(Date);
    await expect(fsp.access(finalPath)).resolves.toBeUndefined();
  });

  it("completes VERIFYING -> COMPLETED when chunks are VERIFIED, iteration-0 vmaf_probe_logs exists, and final file is valid", async () => {
    const rawPath = path.join(rawDir, "rec_verified.mp4");
    const finalPath = path.join(compressedDir, "cam1", "rec_verified.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(4096, 0x10));
    await fsp.writeFile(finalPath, Buffer.alloc(1500, 0x20));

    const { pool, recordings } = createFakePool({
      recordings: [
        {
          id: 77,
          camera_id: 1,
          raw_path: rawPath,
          compressed_path: finalPath,
          raw_size_bytes: 4096,
          compressed_size_bytes: 1500,
          duration_sec: 30,
          optimal_cq: 26,
          vmaf_mean: 90.4,
          vmaf_p25: 87.1,
          quality_gate_met: 1,
          status: "VERIFYING",
          failure_reason: null,
          attempts: 0,
          verified_at: null,
          raw_deleted_at: null,
          updated_at: new Date(Date.now() - 900_000),
        },
      ],
      chunks: [
        {
          id: 1,
          recording_id: 77,
          chunk_index: 0,
          start_offset_sec: 0,
          duration_sec: 30,
          sampling_mode: "ai_peak",
          sample_start_sec: 5,
          optimal_cq: 26,
          gate_met: 1,
          vmaf_mean: 90.4,
          vmaf_p25: 87.1,
          status: "VERIFIED",
        },
      ],
      probeLogs: [
        {
          id: 1,
          recording_id: 77,
          chunk_id: 1,
          iteration_num: 0,
          tested_cq: 26,
          sample_vmaf_mean: 90.4,
          sample_vmaf_p25: 87.1,
          backend: "cpu",
          frames_scored: 300,
          duration_ms: 1200,
        },
      ],
    });

    const { queue, addMock } = createFakeQueue();
    const executor = makeMediaExecutor({ compressedBytesSize: 1500, probeDuration: 30 });

    const recovered = await reconcileOrphanedQueued(pool, queue, 600, {
      compressedDir,
      tmpDir,
      executor,
    });

    expect(recovered).toBe(1);
    expect(addMock).not.toHaveBeenCalled();
    expect(recordings[0]!.status).toBe("COMPLETED");
    expect(recordings[0]!.compressed_path).toBe(finalPath);
    expect(recordings[0]!.compressed_size_bytes).toBe(1500);
    expect(recordings[0]!.quality_gate_met).toBe(1);
    expect(recordings[0]!.verified_at).toBeInstanceOf(Date);
  });

  it("unlinks partial/destination/temp artifacts and resets to RAW when recording_chunks are not all VERIFIED", async () => {
    const rawPath = path.join(rawDir, "rec_unverified_chunks.mp4");
    const finalPath = path.join(compressedDir, "cam1", "rec_unverified_chunks.mp4");
    const partialPath = `${finalPath}.partial`;
    const recTmpDir = path.join(tmpDir, "rec_88");
    await fsp.mkdir(recTmpDir, { recursive: true });
    await fsp.writeFile(rawPath, Buffer.alloc(4096, 0x10));
    await fsp.writeFile(finalPath, Buffer.alloc(1500, 0x20));
    await fsp.writeFile(partialPath, Buffer.alloc(1500, 0x21));
    await fsp.writeFile(path.join(recTmpDir, "chunk_0.mp4"), Buffer.alloc(500, 0x22));

    const { pool, recordings } = createFakePool({
      recordings: [
        {
          id: 88,
          camera_id: 1,
          raw_path: rawPath,
          compressed_path: partialPath,
          raw_size_bytes: 4096,
          compressed_size_bytes: null,
          duration_sec: 30,
          optimal_cq: null,
          vmaf_mean: null,
          vmaf_p25: null,
          quality_gate_met: null,
          status: "VERIFYING",
          failure_reason: null,
          attempts: 0,
          verified_at: null,
          raw_deleted_at: null,
          updated_at: new Date(Date.now() - 900_000),
        },
      ],
      chunks: [
        {
          id: 1,
          recording_id: 88,
          chunk_index: 0,
          start_offset_sec: 0,
          duration_sec: 30,
          sampling_mode: "ai_peak",
          sample_start_sec: 5,
          optimal_cq: 26,
          gate_met: 1,
          vmaf_mean: 90.4,
          vmaf_p25: 87.1,
          status: "ENCODED",
        },
      ],
      probeLogs: [],
    });

    const { queue, addMock } = createFakeQueue();
    const executor = makeMediaExecutor({ compressedBytesSize: 1500, probeDuration: 30 });

    const recovered = await reconcileOrphanedQueued(pool, queue, 600, {
      compressedDir,
      tmpDir,
      executor,
    });

    expect(recovered).toBe(1);
    expect(addMock).not.toHaveBeenCalled();
    expect(recordings[0]!.status).toBe("RAW");
    expect(recordings[0]!.compressed_path).toBeNull();
    expect(recordings[0]!.compressed_size_bytes).toBeNull();
    await expect(fsp.access(finalPath)).rejects.toThrow();
    await expect(fsp.access(partialPath)).rejects.toThrow();
    await expect(fsp.access(recTmpDir)).rejects.toThrow();
    await expect(fsp.access(rawPath)).resolves.toBeUndefined();
  });

  it("unlinks partial destination artifact and resets to RAW when iteration-0 vmaf_probe_logs row is missing", async () => {
    const rawPath = path.join(rawDir, "rec_no_log.mp4");
    const finalPath = path.join(compressedDir, "cam1", "rec_no_log.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(4096, 0x10));
    await fsp.writeFile(finalPath, Buffer.alloc(1500, 0x20));

    const { pool, recordings } = createFakePool({
      recordings: [
        {
          id: 89,
          camera_id: 1,
          raw_path: rawPath,
          compressed_path: finalPath,
          raw_size_bytes: 4096,
          compressed_size_bytes: 1500,
          duration_sec: 30,
          optimal_cq: 26,
          vmaf_mean: 90.0,
          vmaf_p25: 86.0,
          quality_gate_met: 1,
          status: "VERIFYING",
          failure_reason: null,
          attempts: 0,
          verified_at: null,
          raw_deleted_at: null,
          updated_at: new Date(Date.now() - 900_000),
        },
      ],
      chunks: [
        {
          id: 1,
          recording_id: 89,
          chunk_index: 0,
          start_offset_sec: 0,
          duration_sec: 30,
          sampling_mode: "ai_peak",
          sample_start_sec: 5,
          optimal_cq: 26,
          gate_met: 1,
          vmaf_mean: 90.0,
          vmaf_p25: 86.0,
          status: "VERIFIED",
        },
      ],
      probeLogs: [
        {
          id: 1,
          recording_id: 89,
          chunk_id: 1,
          iteration_num: 1,
          tested_cq: 26,
          sample_vmaf_mean: 90.0,
          sample_vmaf_p25: 86.0,
          backend: "cpu",
          frames_scored: 300,
          duration_ms: 800,
        },
      ],
    });

    const { queue } = createFakeQueue();
    const executor = makeMediaExecutor({ compressedBytesSize: 1500, probeDuration: 30 });

    const recovered = await reconcileOrphanedQueued(pool, queue, 600, {
      compressedDir,
      tmpDir,
      executor,
    });

    expect(recovered).toBe(1);
    expect(recordings[0]!.status).toBe("RAW");
    expect(recordings[0]!.compressed_path).toBeNull();
    await expect(fsp.access(finalPath)).rejects.toThrow();
    await expect(fsp.access(rawPath)).resolves.toBeUndefined();
  });

  it("unlinks truncated or undecodable destination file and resets to RAW", async () => {
    const rawPath = path.join(rawDir, "rec_corrupt_tail.mp4");
    const finalPath = path.join(compressedDir, "cam1", "rec_corrupt_tail.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(4096, 0x10));
    await fsp.writeFile(finalPath, Buffer.alloc(1500, 0x20));

    const { pool, recordings } = createFakePool({
      recordings: [
        {
          id: 90,
          camera_id: 1,
          raw_path: rawPath,
          compressed_path: finalPath,
          raw_size_bytes: 4096,
          compressed_size_bytes: 1500,
          duration_sec: 30,
          optimal_cq: 26,
          vmaf_mean: 90.0,
          vmaf_p25: 86.0,
          quality_gate_met: 1,
          status: "VERIFYING",
          failure_reason: null,
          attempts: 0,
          verified_at: null,
          raw_deleted_at: null,
          updated_at: new Date(Date.now() - 900_000),
        },
      ],
      chunks: [
        {
          id: 1,
          recording_id: 90,
          chunk_index: 0,
          start_offset_sec: 0,
          duration_sec: 30,
          sampling_mode: "ai_peak",
          sample_start_sec: 5,
          optimal_cq: 26,
          gate_met: 1,
          vmaf_mean: 90.0,
          vmaf_p25: 86.0,
          status: "VERIFIED",
        },
      ],
      probeLogs: [
        {
          id: 1,
          recording_id: 90,
          chunk_id: 1,
          iteration_num: 0,
          tested_cq: 26,
          sample_vmaf_mean: 90.0,
          sample_vmaf_p25: 86.0,
          backend: "cpu",
          frames_scored: 300,
          duration_ms: 800,
        },
      ],
    });

    const { queue } = createFakeQueue();
    const executor = makeMediaExecutor({
      compressedBytesSize: 1500,
      probeDuration: 30,
      tailDecodeFail: true,
    });

    const recovered = await reconcileOrphanedQueued(pool, queue, 600, {
      compressedDir,
      tmpDir,
      executor,
    });

    expect(recovered).toBe(1);
    expect(recordings[0]!.status).toBe("RAW");
    expect(recordings[0]!.compressed_path).toBeNull();
    expect(recordings[0]!.compressed_size_bytes).toBeNull();
    await expect(fsp.access(finalPath)).rejects.toThrow();
    await expect(fsp.access(rawPath)).resolves.toBeUndefined();
  });

  it("unlinks size-mismatched destination file and resets to RAW", async () => {
    const rawPath = path.join(rawDir, "rec_size_mismatch.mp4");
    const finalPath = path.join(compressedDir, "cam1", "rec_size_mismatch.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(4096, 0x10));
    await fsp.writeFile(finalPath, Buffer.alloc(900, 0x20));

    const { pool, recordings } = createFakePool({
      recordings: [
        {
          id: 91,
          camera_id: 1,
          raw_path: rawPath,
          compressed_path: finalPath,
          raw_size_bytes: 4096,
          compressed_size_bytes: 1500,
          duration_sec: 30,
          optimal_cq: 26,
          vmaf_mean: 90.0,
          vmaf_p25: 86.0,
          quality_gate_met: 1,
          status: "VERIFYING",
          failure_reason: null,
          attempts: 0,
          verified_at: null,
          raw_deleted_at: null,
          updated_at: new Date(Date.now() - 900_000),
        },
      ],
      chunks: [
        {
          id: 1,
          recording_id: 91,
          chunk_index: 0,
          start_offset_sec: 0,
          duration_sec: 30,
          sampling_mode: "ai_peak",
          sample_start_sec: 5,
          optimal_cq: 26,
          gate_met: 1,
          vmaf_mean: 90.0,
          vmaf_p25: 86.0,
          status: "VERIFIED",
        },
      ],
      probeLogs: [
        {
          id: 1,
          recording_id: 91,
          chunk_id: 1,
          iteration_num: 0,
          tested_cq: 26,
          sample_vmaf_mean: 90.0,
          sample_vmaf_p25: 86.0,
          backend: "cpu",
          frames_scored: 300,
          duration_ms: 800,
        },
      ],
    });

    const { queue } = createFakeQueue();
    const executor = makeMediaExecutor({ compressedBytesSize: 900, probeDuration: 30 });

    const recovered = await reconcileOrphanedQueued(pool, queue, 600, {
      compressedDir,
      tmpDir,
      executor,
    });

    expect(recovered).toBe(1);
    expect(recordings[0]!.status).toBe("RAW");
    await expect(fsp.access(finalPath)).rejects.toThrow();
  });

  it("leaves alive VERIFYING BullMQ job untouched and keeps re-queuing ENCODING orphans", async () => {
    const rawPathActive = path.join(rawDir, "rec_active.mp4");
    const finalPathActive = path.join(compressedDir, "cam1", "rec_active.mp4");
    const rawPathEncoding = path.join(rawDir, "rec_encoding.mp4");
    await fsp.writeFile(rawPathActive, Buffer.alloc(4096, 0x10));
    await fsp.writeFile(finalPathActive, Buffer.alloc(1500, 0x20));
    await fsp.writeFile(rawPathEncoding, Buffer.alloc(4096, 0x11));

    const { pool, recordings } = createFakePool({
      recordings: [
        {
          id: 92,
          camera_id: 1,
          raw_path: rawPathActive,
          compressed_path: finalPathActive,
          raw_size_bytes: 4096,
          compressed_size_bytes: 1500,
          duration_sec: 30,
          optimal_cq: 26,
          vmaf_mean: 90.0,
          vmaf_p25: 86.0,
          quality_gate_met: 1,
          status: "VERIFYING",
          failure_reason: null,
          attempts: 0,
          verified_at: null,
          raw_deleted_at: null,
          updated_at: new Date(Date.now() - 900_000),
        },
        {
          id: 93,
          camera_id: 1,
          raw_path: rawPathEncoding,
          compressed_path: null,
          raw_size_bytes: 4096,
          compressed_size_bytes: null,
          duration_sec: 30,
          optimal_cq: null,
          vmaf_mean: null,
          vmaf_p25: null,
          quality_gate_met: null,
          status: "ENCODING",
          failure_reason: null,
          attempts: 0,
          verified_at: null,
          raw_deleted_at: null,
          updated_at: new Date(Date.now() - 900_000),
        },
      ],
    });

    const { queue, addMock } = createFakeQueue({
      "rec-92": { state: "active" },
    });

    const recovered = await reconcileOrphanedQueued(pool, queue, 600, {
      compressedDir,
      tmpDir,
      executor: makeMediaExecutor(),
    });

    expect(recovered).toBe(1);
    expect(recordings[0]!.status).toBe("VERIFYING");
    await expect(fsp.access(finalPathActive)).resolves.toBeUndefined();
    expect(recordings[1]!.status).toBe("QUEUED");
    expect(addMock).toHaveBeenCalledTimes(1);
  });

  it("unlinks stray .partial file and resets to RAW when final destination file is missing", async () => {
    const rawPath = path.join(rawDir, "rec_missing_final.mp4");
    const finalPath = path.join(compressedDir, "cam1", "rec_missing_final.mp4");
    const partialPath = `${finalPath}.partial`;
    await fsp.writeFile(rawPath, Buffer.alloc(4096, 0x10));
    await fsp.writeFile(partialPath, Buffer.alloc(1500, 0x20));

    const { pool, recordings } = createFakePool({
      recordings: [
        {
          id: 94,
          camera_id: 1,
          raw_path: rawPath,
          compressed_path: finalPath,
          raw_size_bytes: 4096,
          compressed_size_bytes: 1500,
          duration_sec: 30,
          optimal_cq: 26,
          vmaf_mean: 90.0,
          vmaf_p25: 86.0,
          quality_gate_met: 1,
          status: "VERIFYING",
          failure_reason: null,
          attempts: 0,
          verified_at: null,
          raw_deleted_at: null,
          updated_at: new Date(Date.now() - 900_000),
        },
      ],
      chunks: [
        {
          id: 1,
          recording_id: 94,
          chunk_index: 0,
          start_offset_sec: 0,
          duration_sec: 30,
          sampling_mode: "ai_peak",
          sample_start_sec: 5,
          optimal_cq: 26,
          gate_met: 1,
          vmaf_mean: 90.0,
          vmaf_p25: 86.0,
          status: "VERIFIED",
        },
      ],
      probeLogs: [
        {
          id: 1,
          recording_id: 94,
          chunk_id: 1,
          iteration_num: 0,
          tested_cq: 26,
          sample_vmaf_mean: 90.0,
          sample_vmaf_p25: 86.0,
          backend: "cpu",
          frames_scored: 10,
          duration_ms: 800,
        },
      ],
    });

    const { queue, addMock } = createFakeQueue();
    const executor = makeMediaExecutor({ compressedBytesSize: 1500, probeDuration: 30 });

    const recovered = await reconcileOrphanedQueued(pool, queue, 600, {
      compressedDir,
      tmpDir,
      executor,
    });

    expect(recovered).toBe(1);
    expect(addMock).not.toHaveBeenCalled();
    expect(recordings[0]!.status).toBe("RAW");
    expect(recordings[0]!.compressed_path).toBeNull();
    expect(recordings[0]!.compressed_size_bytes).toBeNull();
    await expect(fsp.access(partialPath)).rejects.toThrow();
    await expect(fsp.access(rawPath)).resolves.toBeUndefined();
  });

  it("derives deterministic finalFinalPath from compressedDir + raw_path when compressed_path is null or .partial and recovers to COMPLETED", async () => {
    const rawPath = path.join(rawDir, "rec_deterministic.mp4");
    const finalPath = path.join(compressedDir, "cam1", "rec_deterministic.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(4096, 0x10));
    await fsp.writeFile(finalPath, Buffer.alloc(1400, 0x20));

    const { pool, recordings } = createFakePool({
      recordings: [
        {
          id: 95,
          camera_id: 1,
          raw_path: rawPath,
          compressed_path: `${finalPath}.partial`,
          raw_size_bytes: 4096,
          compressed_size_bytes: null,
          duration_sec: 30,
          optimal_cq: null,
          vmaf_mean: null,
          vmaf_p25: null,
          quality_gate_met: 1,
          status: "VERIFYING",
          failure_reason: null,
          attempts: 0,
          verified_at: null,
          raw_deleted_at: null,
          updated_at: new Date(Date.now() - 900_000),
        },
      ],
      chunks: [
        {
          id: 1,
          recording_id: 95,
          chunk_index: 0,
          start_offset_sec: 0,
          duration_sec: 30,
          sampling_mode: "ai_peak",
          sample_start_sec: 5,
          optimal_cq: 25,
          gate_met: 1,
          vmaf_mean: 92.1,
          vmaf_p25: 88.3,
          status: "VERIFIED",
        },
      ],
      probeLogs: [
        {
          id: 1,
          recording_id: 95,
          chunk_id: 1,
          iteration_num: 0,
          tested_cq: 25,
          sample_vmaf_mean: 92.1,
          sample_vmaf_p25: 88.3,
          backend: "cpu",
          frames_scored: 10,
          duration_ms: 800,
        },
      ],
    });

    const { queue, addMock } = createFakeQueue();
    const executor = makeMediaExecutor({ compressedBytesSize: 1400, probeDuration: 30 });

    const recovered = await reconcileOrphanedQueued(pool, queue, 600, {
      compressedDir,
      tmpDir,
      executor,
    });

    expect(recovered).toBe(1);
    expect(addMock).not.toHaveBeenCalled();
    expect(recordings[0]!.status).toBe("COMPLETED");
    expect(recordings[0]!.compressed_path).toBe(finalPath);
    expect(recordings[0]!.compressed_size_bytes).toBe(1400);
    expect(recordings[0]!.optimal_cq).toBe(25);
    expect(recordings[0]!.vmaf_mean).toBe(92.1);
    expect(recordings[0]!.vmaf_p25).toBe(88.3);
    expect(recordings[0]!.quality_gate_met).toBe(1);
  });
});

describe("BACKEND-004 & WSL-001: Mount-aware reconciliation, deferred raw cleanup, and scratch dir sweep", () => {
  let tmpRoot: string;
  let rawDir: string;
  let compressedDir: string;
  let tmpDir: string;
  let prevDeleteRawEnv: string | undefined;
  let prevGraceEnv: string | undefined;

  beforeEach(async () => {
    prevDeleteRawEnv = process.env.DELETE_RAW_AFTER_VERIFY;
    prevGraceEnv = process.env.RAW_DELETE_GRACE_SEC;
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-backend004-"));
    rawDir = path.join(tmpRoot, "raw", "cam1");
    compressedDir = path.join(tmpRoot, "compressed");
    tmpDir = path.join(tmpRoot, "tmp");
    await fsp.mkdir(rawDir, { recursive: true });
    await fsp.mkdir(path.join(compressedDir, "cam1"), { recursive: true });
    await fsp.mkdir(tmpDir, { recursive: true });
    await fsp.writeFile(
      path.join(tmpRoot, STORAGE_IDENTITY_FILENAME),
      "backend004-healthy-vol\n",
      "utf8"
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevDeleteRawEnv === undefined) delete process.env.DELETE_RAW_AFTER_VERIFY;
    else process.env.DELETE_RAW_AFTER_VERIFY = prevDeleteRawEnv;
    if (prevGraceEnv === undefined) delete process.env.RAW_DELETE_GRACE_SEC;
    else process.env.RAW_DELETE_GRACE_SEC = prevGraceEnv;
    if (tmpRoot) {
      await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  function createBackend004MockPool(initialRows: FakeRecordingRow[], systemConfigRows: any[] = []) {
    const recordings = initialRows.map((r) => ({ ...r }));

    const exec = async (sql: string, params: any[] = []): Promise<[any, any]> => {
      const norm = sql.replace(/\s+/g, " ").trim();

      if (norm.startsWith("SELECT config_key, config_value FROM system_config")) {
        return [systemConfigRows, []];
      }
      if (norm.startsWith("SELECT config_value FROM system_config")) {
        return [[], []];
      }
      if (norm.startsWith("SELECT status, camera_id FROM recordings WHERE id = ?")) {
        const rec = recordings.find((r) => r.id === Number(params[0]));
        return [rec ? [{ status: rec.status, camera_id: rec.camera_id }] : [], []];
      }
      if (norm.startsWith("SELECT id, raw_path, compressed_path, verified_at FROM recordings WHERE status = 'COMPLETED'")) {
        const rows = recordings
          .filter(
            (r) =>
              r.status === "COMPLETED" &&
              r.quality_gate_met === 1 &&
              r.compressed_path !== null &&
              r.raw_deleted_at === null &&
              r.raw_path !== null &&
              r.verified_at !== null
          )
          .map((r) => ({ ...r }));
        return [rows, []];
      }
      if (norm === "UPDATE recordings SET raw_deleted_at = UTC_TIMESTAMP(3) WHERE id = ?") {
        const rec = recordings.find((r) => r.id === Number(params[0]));
        if (rec) rec.raw_deleted_at = new Date();
        return [{ affectedRows: rec ? 1 : 0 }, []];
      }
      if (norm.startsWith("SELECT id FROM recordings WHERE id IN (?) AND status IN ('PROBING', 'ENCODING', 'VERIFYING')")) {
        const ids = (params[0] as number[]).map(Number);
        const rows = recordings
          .filter((r) => ids.includes(r.id) && ["PROBING", "ENCODING", "VERIFYING"].includes(r.status))
          .map((r) => ({ id: r.id }));
        return [rows, []];
      }
      if (norm.startsWith("SELECT camera_id, DATE_FORMAT(started_at")) {
        return [[], []];
      }
      if (norm.startsWith("SELECT r.id, r.camera_id, r.raw_path")) {
        const rows = recordings
          .filter((r) => r.status === "RAW")
          .map((r) => ({
            id: r.id,
            camera_id: r.camera_id,
            raw_path: r.raw_path,
            started_at: new Date(Date.now() - 3600_000),
            ended_at: new Date(Date.now() - 3500_000),
            raw_size_bytes: r.raw_size_bytes ?? 2048,
            total_activity: 0,
          }));
        return [rows, []];
      }
      if (norm.includes("WHERE status IN ('QUEUED', 'PROBING', 'ENCODING', 'VERIFYING')")) {
        const staleSec = Number(params[0] ?? 600);
        const cutoffMs = Date.now() - staleSec * 1000;
        const rows = recordings
          .filter(
            (r) =>
              ["QUEUED", "PROBING", "ENCODING", "VERIFYING"].includes(r.status) &&
              r.updated_at.getTime() < cutoffMs
          )
          .map((r) => ({ ...r }));
        return [rows, []];
      }
      if (norm.startsWith("UPDATE recordings SET ")) {
        const m = norm.match(/^UPDATE recordings SET (.+?) WHERE id = \?$/);
        if (!m) throw new Error(`Unhandled UPDATE SQL: ${norm}`);
        const assigns = m[1]!.split(",").map((s) => s.trim());
        const recId = Number(params[assigns.length]);
        const rec = recordings.find((r) => r.id === recId);
        if (!rec) return [{ affectedRows: 0 }, []];
        assigns.forEach((a, idx) => {
          const col = a.split("=")[0]!.trim() as keyof FakeRecordingRow;
          (rec as any)[col] = params[idx];
        });
        rec.updated_at = new Date();
        return [{ affectedRows: 1 }, []];
      }
      throw new Error(`Unhandled SQL in BACKEND-004 mock pool: ${norm}`);
    };

    const pool = {
      query: vi.fn((sql: string, params?: any[]) => exec(sql, params)),
      getConnection: vi.fn(async () => ({
        beginTransaction: vi.fn(async () => {}),
        query: vi.fn((sql: string, params?: any[]) => exec(sql, params)),
        commit: vi.fn(async () => {}),
        rollback: vi.fn(async () => {}),
        release: vi.fn(() => {}),
      })),
    } as unknown as Pool;

    return { pool, recordings };
  }

  function makeRow(overrides: Partial<FakeRecordingRow>): FakeRecordingRow {
    return {
      id: 1,
      camera_id: 1,
      raw_path: path.join(rawDir, "default.mp4"),
      compressed_path: null,
      raw_size_bytes: 4096,
      compressed_size_bytes: null,
      duration_sec: 60,
      optimal_cq: null,
      vmaf_mean: null,
      vmaf_p25: null,
      quality_gate_met: null,
      status: "RAW",
      failure_reason: null,
      attempts: 0,
      verified_at: null,
      raw_deleted_at: null,
      updated_at: new Date(Date.now() - 1_200_000),
      ...overrides,
    };
  }

  it("isStorageMountHealthy distinguishes missing single file on healthy mount from unmounted dataDir", async () => {
    const missingFileOnHealthyMount = path.join(rawDir, "gone.mp4");
    expect(await isStorageMountHealthy(missingFileOnHealthyMount, tmpRoot)).toBe(true);

    // Unmounted /data scenario: mountpoint directory exists, but role dir (/data/raw) is absent
    const unmountedDir = path.join(tmpRoot, "unmounted_root");
    await fsp.mkdir(unmountedDir, { recursive: true });
    expect(
      await isStorageMountHealthy(path.join(unmountedDir, "raw", "cam1", "gone.mp4"), unmountedDir)
    ).toBe(false);

    // Non-existent dataDir
    expect(
      await isStorageMountHealthy(missingFileOnHealthyMount, path.join(tmpRoot, "no_such_mount"))
    ).toBe(false);
  });

  it("runDeferredRawDeletion sets raw_deleted_at when raw and compressed are both gone on healthy mount, keeps existing raw when compressed is missing, and skips unhealthy mounts", async () => {
    const missingRaw1 = path.join(rawDir, "missing_both.mp4");
    const missingComp1 = path.join(compressedDir, "cam1", "missing_both.mp4");

    const existingRaw2 = path.join(rawDir, "existing_raw.mp4");
    const missingComp2 = path.join(compressedDir, "cam1", "missing_comp.mp4");
    await fsp.writeFile(existingRaw2, Buffer.alloc(1024, 0x11));

    const { pool, recordings } = createBackend004MockPool([
      makeRow({
        id: 1261,
        status: "COMPLETED",
        quality_gate_met: 1,
        raw_path: missingRaw1,
        compressed_path: missingComp1,
        verified_at: new Date(Date.now() - 7200_000),
      }),
      makeRow({
        id: 1262,
        status: "COMPLETED",
        quality_gate_met: 1,
        raw_path: existingRaw2,
        compressed_path: missingComp2,
        verified_at: new Date(Date.now() - 7200_000),
      }),
    ]);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const updated = await runDeferredRawDeletion(pool, tmpRoot, 3600);

    // #1261 stops spamming by setting raw_deleted_at; #1262 preserves existing raw because compressed is missing
    expect(updated).toBe(1);
    expect(recordings[0]!.raw_deleted_at).toBeInstanceOf(Date);
    expect(recordings[1]!.raw_deleted_at).toBeNull();
    await expect(fsp.access(existingRaw2)).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("#1261"));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Keeping raw for #1262"));

    // Unhealthy mount test: unmounted directory without raw/ must NOT mark raw_deleted_at
    const unmountedDir = path.join(tmpRoot, "unmounted_mount");
    await fsp.mkdir(unmountedDir, { recursive: true });
    const unmountedSetup = createBackend004MockPool([
      makeRow({
        id: 1263,
        status: "COMPLETED",
        quality_gate_met: 1,
        raw_path: path.join(unmountedDir, "raw", "cam1", "gone_during_unmount.mp4"),
        compressed_path: path.join(unmountedDir, "compressed", "cam1", "gone_during_unmount.mp4"),
        verified_at: new Date(Date.now() - 7200_000),
      }),
    ]);
    const unmountedUpdated = await runDeferredRawDeletion(unmountedSetup.pool, unmountedDir, 3600);
    expect(unmountedUpdated).toBe(0);
    expect(unmountedSetup.recordings[0]!.raw_deleted_at).toBeNull();
  });

  it("reconcileOrphanedQueued transitions missing-raw QUEUED/PROBING/ENCODING orphans to SKIPPED on healthy mount and preserves state on unhealthy mount", async () => {
    const missingRawQueued = path.join(rawDir, "orphan_queued_missing.mp4");
    const missingRawProbing = path.join(rawDir, "orphan_probing_missing.mp4");
    const recTmpDir = path.join(tmpDir, "rec_501");
    await fsp.mkdir(recTmpDir, { recursive: true });
    await fsp.writeFile(path.join(recTmpDir, "ref.mp4"), "junk");

    const healthySetup = createBackend004MockPool([
      makeRow({ id: 501, status: "QUEUED", raw_path: missingRawQueued }),
      makeRow({ id: 502, status: "PROBING", raw_path: missingRawProbing }),
      makeRow({ id: 503, status: "RECORDING", raw_path: path.join(rawDir, "active_recording.mp4") }),
    ]);

    const { queue, addMock } = createFakeQueue();
    const recovered = await reconcileOrphanedQueued(healthySetup.pool, queue, 600, {
      compressedDir,
      tmpDir,
      dataDir: tmpRoot,
      executor: makeMediaExecutor(),
    });

    expect(recovered).toBe(2);
    expect(addMock).not.toHaveBeenCalled();
    expect(healthySetup.recordings[0]!.status).toBe("SKIPPED");
    expect(healthySetup.recordings[0]!.failure_reason).toBe(MISSING_RAW_ON_HEALTHY_MOUNT_REASON);
    expect(healthySetup.recordings[1]!.status).toBe("SKIPPED");
    expect(healthySetup.recordings[2]!.status).toBe("RECORDING");
    await expect(fsp.access(recTmpDir)).rejects.toThrow();

    // Unhealthy mount preserves state and tmp dir
    const unmountedDir = path.join(tmpRoot, "unmounted_reconcile");
    await fsp.mkdir(unmountedDir, { recursive: true });
    const unmountedTmp = path.join(tmpRoot, "unmounted_tmp");
    await fsp.mkdir(path.join(unmountedTmp, "rec_601"), { recursive: true });
    const unhealthySetup = createBackend004MockPool([
      makeRow({
        id: 601,
        status: "QUEUED",
        raw_path: path.join(unmountedDir, "raw", "cam1", "missing_on_unmount.mp4"),
      }),
    ]);

    const unhealthyRecovered = await reconcileOrphanedQueued(unhealthySetup.pool, queue, 600, {
      compressedDir: path.join(unmountedDir, "compressed"),
      tmpDir: unmountedTmp,
      dataDir: unmountedDir,
      executor: makeMediaExecutor(),
    });

    expect(unhealthyRecovered).toBe(0);
    expect(unhealthySetup.recordings[0]!.status).toBe("QUEUED");
    expect(unhealthySetup.recordings[0]!.failure_reason).toBeNull();
    await expect(fsp.access(path.join(unmountedTmp, "rec_601"))).resolves.toBeUndefined();

    // Once the mount recovers (.quantis-storage-id restored), reconciliation completes cleanup & SKIPPED transition
    await fsp.writeFile(
      path.join(unmountedDir, STORAGE_IDENTITY_FILENAME),
      "reconcile-recovered-vol\n",
      "utf8"
    );
    const recoveredAfterMount = await reconcileOrphanedQueued(unhealthySetup.pool, queue, 600, {
      compressedDir: path.join(unmountedDir, "compressed"),
      tmpDir: unmountedTmp,
      dataDir: unmountedDir,
      executor: makeMediaExecutor(),
    });
    expect(recoveredAfterMount).toBe(1);
    expect(unhealthySetup.recordings[0]!.status).toBe("SKIPPED");
    expect(unhealthySetup.recordings[0]!.failure_reason).toBe(MISSING_RAW_ON_HEALTHY_MOUNT_REASON);
    await expect(fsp.access(path.join(unmountedTmp, "rec_601"))).rejects.toThrow();
  });

  it("runSchedulerTick marks missing RAW rows SKIPPED on healthy mount without BullMQ retries and preserves RAW on unhealthy mount", async () => {
    vi.spyOn(fsp, "statfs").mockResolvedValue({
      type: 0,
      bsize: 4096,
      blocks: 1000,
      bfree: 800,
      bavail: 800,
      files: 1000,
      ffree: 800,
    } as any);

    const missingRaw = path.join(rawDir, "scheduler_missing.mp4");
    const orphanScratch = path.join(tmpDir, "rec_701");
    await fsp.mkdir(orphanScratch, { recursive: true });

    const healthySetup = createBackend004MockPool(
      [makeRow({ id: 701, status: "RAW", raw_path: missingRaw })],
      [{ config_key: "compression", config_value: JSON.stringify({ compressionDelayHours: 0 }) }]
    );

    const mockQueue = {
      add: vi.fn(),
      getJob: vi.fn().mockResolvedValue(null),
      getJobs: vi.fn().mockResolvedValue([]),
      isPaused: vi.fn().mockResolvedValue(false),
    } as unknown as Queue;
    const mockRedis = {
      set: vi.fn().mockResolvedValue("OK"),
      get: vi.fn().mockResolvedValue(null),
      publish: vi.fn().mockResolvedValue(1),
    } as unknown as Redis;

    const tick = await runSchedulerTick(healthySetup.pool, mockQueue, mockRedis, tmpRoot);
    expect(tick.enqueued).toBe(0);
    expect(mockQueue.add).not.toHaveBeenCalled();
    expect(healthySetup.recordings[0]!.status).toBe("SKIPPED");
    expect(healthySetup.recordings[0]!.failure_reason).toBe(MISSING_RAW_ON_HEALTHY_MOUNT_REASON);
    await expect(fsp.access(orphanScratch)).rejects.toThrow();

    // Unhealthy mount: empty dataDir without raw/ preserves RAW
    const unmountedDir = path.join(tmpRoot, "unmounted_sched");
    await fsp.mkdir(unmountedDir, { recursive: true });
    const unhealthySetup = createBackend004MockPool(
      [
        makeRow({
          id: 702,
          status: "RAW",
          raw_path: path.join(unmountedDir, "raw", "cam1", "unmounted.mp4"),
        }),
      ],
      [{ config_key: "compression", config_value: JSON.stringify({ compressionDelayHours: 0 }) }]
    );

    const tickUnhealthy = await runSchedulerTick(unhealthySetup.pool, mockQueue, mockRedis, unmountedDir);
    expect(tickUnhealthy.enqueued).toBe(0);
    expect(mockQueue.add).not.toHaveBeenCalled();
    expect(unhealthySetup.recordings[0]!.status).toBe("RAW");
  });

  it("cleanupOrphanedScratchDirs removes only stale rec_<id> dirs not in PROBING/ENCODING/VERIFYING", async () => {
    const staleCompleted = path.join(tmpDir, "rec_801");
    const staleSkipped = path.join(tmpDir, "rec_802");
    const staleDeletedFromDb = path.join(tmpDir, "rec_803");
    const staleProbing = path.join(tmpDir, "rec_804");
    const staleEncoding = path.join(tmpDir, "rec_805");
    const staleVerifying = path.join(tmpDir, "rec_806");
    const freshCompleted = path.join(tmpDir, "rec_807");
    const unrelatedDir = path.join(tmpDir, "custom_scratch");

    for (const d of [
      staleCompleted,
      staleSkipped,
      staleDeletedFromDb,
      staleProbing,
      staleEncoding,
      staleVerifying,
      freshCompleted,
      unrelatedDir,
    ]) {
      await fsp.mkdir(d, { recursive: true });
      await fsp.writeFile(path.join(d, "artifact.tmp"), "data");
    }

    const oldTime = new Date(Date.now() - 2_400_000); // 40 min ago (> 30 min)
    for (const d of [
      staleCompleted,
      staleSkipped,
      staleDeletedFromDb,
      staleProbing,
      staleEncoding,
      staleVerifying,
      unrelatedDir,
    ]) {
      await fsp.utimes(d, oldTime, oldTime);
    }

    const { pool } = createBackend004MockPool([
      makeRow({ id: 801, status: "COMPLETED" }),
      makeRow({ id: 802, status: "SKIPPED" }),
      // 803 absent from DB
      makeRow({ id: 804, status: "PROBING" }),
      makeRow({ id: 805, status: "ENCODING" }),
      makeRow({ id: 806, status: "VERIFYING" }),
      makeRow({ id: 807, status: "COMPLETED" }),
    ]);

    const removed = await cleanupOrphanedScratchDirs(pool, tmpDir, 1_800_000);
    expect(removed).toBe(3);

    await expect(fsp.access(staleCompleted)).rejects.toThrow();
    await expect(fsp.access(staleSkipped)).rejects.toThrow();
    await expect(fsp.access(staleDeletedFromDb)).rejects.toThrow();

    await expect(fsp.access(staleProbing)).resolves.toBeUndefined();
    await expect(fsp.access(staleEncoding)).resolves.toBeUndefined();
    await expect(fsp.access(staleVerifying)).resolves.toBeUndefined();
    await expect(fsp.access(freshCompleted)).resolves.toBeUndefined();
    await expect(fsp.access(unrelatedDir)).resolves.toBeUndefined();
  });

  it("isStorageMountHealthy fails closed on empty or nonempty container stub /data/raw dirs and handles null, blank, and relative filePaths safely", async () => {
    // 1. Empty and nonempty pre-created container image stub dirs (/data/raw, /data/raw/cam2/stub.mp4)
    const stubRoot = path.join(tmpRoot, "container_stub_root");
    await fsp.mkdir(path.join(stubRoot, "raw", "cam2"), { recursive: true });
    await fsp.mkdir(path.join(stubRoot, "compressed"), { recursive: true });
    await fsp.mkdir(path.join(stubRoot, "tmp"), { recursive: true });
    await fsp.writeFile(path.join(stubRoot, "raw", "cam2", "stub.mp4"), "local-stub");
    expect(
      await isStorageMountHealthy(path.join(stubRoot, "raw", "cam1", "missing.mp4"), stubRoot)
    ).toBe(false);

    // 2. Null, undefined, and blank filePaths fail closed even on a healthy populated root
    expect(await isStorageMountHealthy(null, tmpRoot)).toBe(false);
    expect(await isStorageMountHealthy(undefined, tmpRoot)).toBe(false);
    expect(await isStorageMountHealthy("", tmpRoot)).toBe(false);
    expect(await isStorageMountHealthy("   ", tmpRoot)).toBe(false);

    // 3. Relative paths resolve strictly inside dataDir and reject traversal / DATA_DIR mismatches
    expect(await isStorageMountHealthy(path.join("raw", "cam1", "missing.mp4"), tmpRoot)).toBe(true);
    expect(await isStorageMountHealthy(path.join("..", "outside", "raw", "cam1", "x.mp4"), tmpRoot)).toBe(false);
    expect(await isStorageMountHealthy(path.join("data", "raw", "cam1", "x.mp4"), tmpRoot)).toBe(false);

    // Relative dataDir matching relative "data/raw/..." resolves inside dataDir cleanly
    const relBase = path.basename(tmpRoot);
    const prevCwd = process.cwd();
    try {
      process.chdir(path.dirname(tmpRoot));
      expect(
        await isStorageMountHealthy(path.join(relBase, "raw", "cam1", "missing.mp4"), relBase)
      ).toBe(true);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("reconcileOrphanedQueued honors TRANSCODE_SCRATCH_DIR over system_config tmpDir and resolves mount health via compressedDir", async () => {
    const prevScratch = process.env.TRANSCODE_SCRATCH_DIR;
    const customScratchDir = path.join(tmpRoot, "nvme_scratch");
    const dbTmpDir = path.join(tmpRoot, "db_tmp");
    await fsp.mkdir(path.join(customScratchDir, "rec_901"), { recursive: true });
    await fsp.mkdir(path.join(dbTmpDir, "rec_901"), { recursive: true });
    process.env.TRANSCODE_SCRATCH_DIR = customScratchDir;

    try {
      const missingRaw = path.join(rawDir, "scratch_env_missing.mp4");
      const baseSetup = createBackend004MockPool([
        makeRow({ id: 901, status: "QUEUED", raw_path: missingRaw }),
      ]);
      const originalQuery = (baseSetup.pool as any).query;
      (baseSetup.pool as any).query = vi.fn(async (sql: string, params?: any[]) => {
        if (sql.replace(/\s+/g, " ").trim().startsWith("SELECT config_value FROM system_config")) {
          return [[{ config_value: JSON.stringify({ tmpDir: "/data/db_tmp" }) }], []];
        }
        return originalQuery(sql, params);
      });

      const { queue } = createFakeQueue();
      const recovered = await reconcileOrphanedQueued(baseSetup.pool, queue, 600, {
        compressedDir,
        executor: makeMediaExecutor(),
      });

      expect(recovered).toBe(1);
      expect(baseSetup.recordings[0]!.status).toBe("SKIPPED");
      expect(baseSetup.recordings[0]!.failure_reason).toBe(MISSING_RAW_ON_HEALTHY_MOUNT_REASON);
      // Scratch dir under TRANSCODE_SCRATCH_DIR was swept, while DB-configured db_tmp was NOT used
      await expect(fsp.access(path.join(customScratchDir, "rec_901"))).rejects.toThrow();
      await expect(fsp.access(path.join(dbTmpDir, "rec_901"))).resolves.toBeUndefined();
    } finally {
      if (prevScratch === undefined) delete process.env.TRANSCODE_SCRATCH_DIR;
      else process.env.TRANSCODE_SCRATCH_DIR = prevScratch;
    }
  });
});

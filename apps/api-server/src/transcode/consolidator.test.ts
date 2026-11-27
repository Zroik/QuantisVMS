import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { Pool } from "mysql2/promise";
import type { Redis } from "ioredis";
import type { Queue } from "bullmq";
import {
  cleanupOrphanedConsolidatorFiles,
  consolidateHourlyRecordings,
  clearConsolidatorFailureCooldowns,
  reconcileConsolidatorJournals,
  resolveConsolidatorScratchDir,
} from "./consolidator.js";
import { handleTranscodeJobFailure, runSchedulerTick } from "./worker.js";

interface MockRecording {
  id: number;
  camera_id: number;
  started_at: string;
  ended_at: string | null;
  duration_sec: number;
  raw_path: string;
  raw_size_bytes: number;
  status: string;
}

interface MockActivityWindow {
  id: number;
  recording_id: number;
  window_index: number;
  start_offset_sec: number;
  segment_index: number;
}

function createConsolidatorMockPool(options: {
  recordings: MockRecording[];
  windows?: MockActivityWindow[];
  failOnCommit?: boolean;
  commitPersistsBeforeThrowing?: boolean;
  failVerificationQuery?: boolean | (() => boolean);
  failOnDeleteRecordings?: boolean;
  concurrentStatusChangeOnForUpdate?: { id: number; status: string };
}) {
  const recordings = options.recordings.map((r) => ({ ...r }));
  const windows = (options.windows ?? []).map((w) => ({ ...w }));
  const eventsReassigned: Array<{ primaryId: number; otherIds: number[] }> = [];
  const probeLogsReassigned: Array<{ primaryId: number; otherIds: number[] }> = [];
  const updateWindowSqls: string[] = [];
  let commitCount = 0;
  let rollbackCount = 0;

  const execSql = async (sql: string, params: any[] = []): Promise<[any, any]> => {
    const norm = sql.replace(/\s+/g, " ").trim();

    if (norm.startsWith("SELECT camera_id, DATE_FORMAT(started_at")) {
      const grouped = new Map<string, { camera_id: number; hour_bucket: string; segment_count: number }>();
      for (const r of recordings) {
        if (r.status !== "RAW" || !r.ended_at || r.raw_path.endsWith("_merged.mp4")) continue;
        const hour_bucket = `${r.started_at.slice(0, 13)}:00:00`;
        const key = `${r.camera_id}|${hour_bucket}`;
        const existing = grouped.get(key);
        if (existing) {
          existing.segment_count++;
        } else {
          grouped.set(key, { camera_id: r.camera_id, hour_bucket, segment_count: 1 });
        }
      }
      const rows = Array.from(grouped.values())
        .filter((g) => g.segment_count > 1)
        .sort((a, b) => a.hour_bucket.localeCompare(b.hour_bucket));
      return [rows, []];
    }

    if (norm.startsWith("SELECT id, raw_path, started_at, ended_at, duration_sec, raw_size_bytes FROM recordings")) {
      const cameraId = Number(params[0]);
      const hourBucket = String(params[1]);
      const prefix = hourBucket.slice(0, 13);
      const rows = recordings
        .filter(
          (r) =>
            r.camera_id === cameraId &&
            r.started_at.startsWith(prefix) &&
            r.status === "RAW" &&
            r.ended_at !== null &&
            !r.raw_path.endsWith("_merged.mp4")
        )
        .sort((a, b) => a.started_at.localeCompare(b.started_at) || a.id - b.id)
        .map((r) => ({ ...r }));
      return [rows, []];
    }

    if (norm.startsWith("SELECT id FROM recordings WHERE camera_id = ?") && norm.includes("_merged.mp4")) {
      const cameraId = Number(params[0]);
      const hourBucket = String(params[1]);
      const prefix = hourBucket.slice(0, 13);
      const found = recordings.find(
        (r) => r.camera_id === cameraId && r.started_at.startsWith(prefix) && r.raw_path.endsWith("_merged.mp4")
      );
      return [found ? [{ id: found.id }] : [], []];
    }

    if (norm === "SELECT id, raw_path FROM recordings WHERE id = ? LIMIT 1") {
      const shouldFail =
        typeof options.failVerificationQuery === "function"
          ? options.failVerificationQuery()
          : Boolean(options.failVerificationQuery);
      if (shouldFail) {
        throw new Error("ETIMEDOUT: MySQL verification query unreachable");
      }
      const id = Number(params[0]);
      const rec = recordings.find((r) => r.id === id);
      return [rec ? [{ id: rec.id, raw_path: rec.raw_path }] : [], []];
    }

    if (norm === "SELECT id, status FROM recordings WHERE id IN (?) FOR UPDATE") {
      const ids = (params[0] as number[]).map(Number);
      if (options.concurrentStatusChangeOnForUpdate) {
        const target = recordings.find((r) => r.id === options.concurrentStatusChangeOnForUpdate!.id);
        if (target) {
          target.status = options.concurrentStatusChangeOnForUpdate.status;
        }
      }
      const rows = recordings
        .filter((r) => ids.includes(r.id))
        .map((r) => ({ id: r.id, status: r.status }));
      return [rows, []];
    }

    if (norm.startsWith("UPDATE recordings SET raw_path = ?")) {
      const [rawPath, endedAt, durationSec, rawSizeBytes, primaryId] = params;
      const rec = recordings.find((r) => r.id === Number(primaryId));
      if (rec) {
        rec.raw_path = rawPath;
        rec.ended_at = endedAt;
        rec.duration_sec = durationSec;
        rec.raw_size_bytes = rawSizeBytes;
        rec.status = "RAW";
      }
      return [{ affectedRows: rec ? 1 : 0 }, []];
    }

    if (norm.startsWith("UPDATE ai_detection_events SET recording_id = ?")) {
      eventsReassigned.push({ primaryId: Number(params[0]), otherIds: params[1].map(Number) });
      return [{ affectedRows: 1 }, []];
    }

    if (norm.startsWith("SELECT COALESCE(MAX(window_index), -1) AS max_win_index FROM recording_activity_windows")) {
      const primaryId = Number(params[0]);
      const maxWin = windows
        .filter((w) => w.recording_id === primaryId)
        .reduce((m, w) => Math.max(m, w.window_index), -1);
      return [[{ max_win_index: maxWin }], []];
    }

    if (norm.startsWith("SELECT id, recording_id, window_index, start_offset_sec FROM recording_activity_windows")) {
      const ids = (params[0] as number[]).map(Number);
      const rows = windows
        .filter((w) => ids.includes(w.recording_id))
        .sort((a, b) => a.recording_id - b.recording_id || a.window_index - b.window_index || a.id - b.id)
        .map((w) => ({ ...w }));
      return [rows, []];
    }

    if (norm.startsWith("UPDATE recording_activity_windows SET recording_id = ?")) {
      updateWindowSqls.push(norm);
      // Parse params: [primaryId, ...winPairs, ...offsetPairs, ...segPairs, chunkIds]
      const primaryId = Number(params[0]);
      const chunkIds = (params[params.length - 1] as number[]).map(Number);
      const n = chunkIds.length;
      const winPairs = params.slice(1, 1 + n * 2);
      const offsetPairs = params.slice(1 + n * 2, 1 + n * 4);
      const segPairs = params.slice(1 + n * 4, 1 + n * 6);

      const winMap = new Map<number, number>();
      const offsetMap = new Map<number, number>();
      const segMap = new Map<number, number>();
      for (let i = 0; i < n; i++) {
        winMap.set(Number(winPairs[i * 2]), Number(winPairs[i * 2 + 1]));
        offsetMap.set(Number(offsetPairs[i * 2]), Number(offsetPairs[i * 2 + 1]));
        segMap.set(Number(segPairs[i * 2]), Number(segPairs[i * 2 + 1]));
      }

      // Enforce unique key (recording_id, window_index) check
      for (const id of chunkIds) {
        const w = windows.find((row) => row.id === id);
        if (!w) continue;
        const newWinIdx = winMap.get(id)!;
        const collision = windows.find(
          (other) => other.id !== id && other.recording_id === primaryId && other.window_index === newWinIdx
        );
        if (collision) {
          throw new Error(`ER_DUP_ENTRY: Duplicate entry '${primaryId}-${newWinIdx}' for key 'uq_window_recording_index'`);
        }
        w.recording_id = primaryId;
        w.window_index = newWinIdx;
        w.start_offset_sec = offsetMap.get(id)!;
        w.segment_index = segMap.get(id)!;
      }
      return [{ affectedRows: chunkIds.length }, []];
    }

    if (norm.startsWith("UPDATE vmaf_probe_logs SET recording_id = ?")) {
      probeLogsReassigned.push({ primaryId: Number(params[0]), otherIds: params[1].map(Number) });
      return [{ affectedRows: 1 }, []];
    }

    if (norm.startsWith("DELETE FROM recordings WHERE id IN (?)")) {
      if (options.failOnDeleteRecordings) {
        throw new Error("Simulated DB failure on DELETE FROM recordings");
      }
      const ids = (params[0] as number[]).map(Number);
      for (let i = recordings.length - 1; i >= 0; i--) {
        if (ids.includes(recordings[i]!.id)) {
          recordings.splice(i, 1);
        }
      }
      return [{ affectedRows: ids.length }, []];
    }

    throw new Error(`Unhandled SQL in consolidator mock pool: ${norm}`);
  };

  // Snapshot state for transaction rollback verification
  let txSnapshots: { recordings: MockRecording[]; windows: MockActivityWindow[] } | null = null;

  const pool = {
    query: vi.fn((sql: string, params?: any[]) => execSql(sql, params)),
    getConnection: vi.fn(async () => ({
      beginTransaction: vi.fn(async () => {
        txSnapshots = {
          recordings: recordings.map((r) => ({ ...r })),
          windows: windows.map((w) => ({ ...w })),
        };
      }),
      query: vi.fn((sql: string, params?: any[]) => execSql(sql, params)),
      commit: vi.fn(async () => {
        if (options.commitPersistsBeforeThrowing) {
          txSnapshots = null;
          commitCount++;
          throw new Error("Connection lost after COMMIT");
        }
        if (options.failOnCommit) {
          throw new Error("Simulated commit failure");
        }
        txSnapshots = null;
        commitCount++;
      }),
      rollback: vi.fn(async () => {
        if (txSnapshots) {
          recordings.splice(0, recordings.length, ...txSnapshots.recordings);
          windows.splice(0, windows.length, ...txSnapshots.windows);
          txSnapshots = null;
        }
        rollbackCount++;
      }),
      release: vi.fn(() => {}),
    })),
  } as unknown as Pool;

  return {
    pool,
    recordings,
    windows,
    eventsReassigned,
    probeLogsReassigned,
    updateWindowSqls,
    getCounts: () => ({ commitCount, rollbackCount }),
  };
}

function createFakeRedis() {
  const store = new Map<string, string>();
  const setCalls: Array<{ key: string; value: string; args: any[] }> = [];
  const redis = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, ...args: any[]) => {
      setCalls.push({ key, value, args });
      const hasNx = args.includes("NX");
      if (hasNx && store.has(key)) return null;
      store.set(key, value);
      return "OK";
    }),
    del: vi.fn(async (key: string) => {
      store.delete(key);
      return 1;
    }),
  } as unknown as Redis;
  return { redis, store, setCalls };
}

describe("Hourly Consolidator & Orphan Cleanup", () => {
  let tempTestDir: string;
  let prevScratchEnv: string | undefined;

  beforeEach(async () => {
    prevScratchEnv = process.env.TRANSCODE_SCRATCH_DIR;
    delete process.env.TRANSCODE_SCRATCH_DIR;
    clearConsolidatorFailureCooldowns();
    tempTestDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vms-consolidator-test-"));
    await fsp.mkdir(path.join(tempTestDir, "tmp"), { recursive: true });
    await fsp.mkdir(path.join(tempTestDir, "raw", "cam1"), { recursive: true });
    await fsp.mkdir(path.join(tempTestDir, "raw", "cam2"), { recursive: true });
  });

  afterEach(async () => {
    if (prevScratchEnv === undefined) {
      delete process.env.TRANSCODE_SCRATCH_DIR;
    } else {
      process.env.TRANSCODE_SCRATCH_DIR = prevScratchEnv;
    }
    clearConsolidatorFailureCooldowns();
    vi.restoreAllMocks();
    try {
      await fsp.rm(tempTestDir, { recursive: true, force: true });
    } catch {}
  });

  it("cleans up stale temporary concat, consolidate, and staging files older than maxAge", async () => {
    const staleTmpTxt = path.join(tempTestDir, "tmp", "concat_1_20261102040000_123.txt");
    const staleTmpMp4 = path.join(tempTestDir, "tmp", "consolidate_1_20261102040000_123.mp4");
    const freshTmpMp4 = path.join(tempTestDir, "tmp", "consolidate_1_20261102040000_fresh.mp4");

    const staleRawTmp = path.join(tempTestDir, "raw", "cam1", "20261102040000_merged.mp4.tmp_123.mp4");
    const staleStaging = path.join(tempTestDir, "raw", "cam1", "20261102_040000_merged.mp4.staging_123_456");
    const freshStaging = path.join(tempTestDir, "raw", "cam1", "20261102_050000_merged.mp4.staging_fresh_456");
    const realRecording = path.join(tempTestDir, "raw", "cam1", "20261102_040000.mp4");

    await fsp.writeFile(staleTmpTxt, "file 'test'");
    await fsp.writeFile(staleTmpMp4, "dummy mp4 content");
    await fsp.writeFile(freshTmpMp4, "fresh mp4 content");
    await fsp.writeFile(staleRawTmp, "stale temp content");
    await fsp.writeFile(staleStaging, "stale staging content");
    await fsp.writeFile(freshStaging, "fresh staging content");
    await fsp.writeFile(realRecording, "real video data");

    // Set mtime for stale files to 20 minutes ago
    const past = new Date(Date.now() - 20 * 60 * 1000);
    await fsp.utimes(staleTmpTxt, past, past);
    await fsp.utimes(staleTmpMp4, past, past);
    await fsp.utimes(staleRawTmp, past, past);
    await fsp.utimes(staleStaging, past, past);

    // Run cleanup with 10 min threshold (600,000 ms)
    const cleaned = await cleanupOrphanedConsolidatorFiles(tempTestDir, 600000);

    expect(cleaned).toBe(4);

    const exists = async (p: string) => {
      try {
        await fsp.stat(p);
        return true;
      } catch {
        return false;
      }
    };

    expect(await exists(staleTmpTxt)).toBe(false);
    expect(await exists(staleTmpMp4)).toBe(false);
    expect(await exists(staleRawTmp)).toBe(false);
    expect(await exists(staleStaging)).toBe(false);

    // Fresh files and real recording files must be preserved!
    expect(await exists(freshTmpMp4)).toBe(true);
    expect(await exists(freshStaging)).toBe(true);
    expect(await exists(realRecording)).toBe(true);
  });

  it("validates tempOutputFile before staging and unlinks mergedFilePath when DB commit rolls back", async () => {
    const seg1 = path.join(tempTestDir, "raw", "cam1", "20261102_040000.mp4");
    const seg2 = path.join(tempTestDir, "raw", "cam1", "20261102_043000.mp4");
    await fsp.writeFile(seg1, Buffer.alloc(2048, 0x01));
    await fsp.writeFile(seg2, Buffer.alloc(2048, 0x02));

    const { pool, recordings, getCounts } = createConsolidatorMockPool({
      recordings: [
        {
          id: 1,
          camera_id: 1,
          started_at: "2026-11-02 04:00:00",
          ended_at: "2026-11-02 04:30:00",
          duration_sec: 1800,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 2,
          camera_id: 1,
          started_at: "2026-11-02 04:30:00",
          ended_at: "2026-11-02 05:00:00",
          duration_sec: 1800,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
      failOnCommit: true,
    });

    const { redis, store } = createFakeRedis();
    const observedValidatePaths: string[] = [];

    const result = await consolidateHourlyRecordings(pool, tempTestDir, redis, {
      runFfmpegConcat: async (args) => {
        const outPath = args[args.length - 1]!;
        await fsp.writeFile(outPath, Buffer.alloc(4096, 0xaa));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async (filePath) => {
        observedValidatePaths.push(filePath);
        return 3600;
      },
      verifyTailDecodable: async (filePath) => {
        observedValidatePaths.push(filePath);
        return true;
      },
    });

    // Must validate tempOutputFile inside tmp/ BEFORE renaming to raw/
    expect(observedValidatePaths).toHaveLength(2);
    expect(observedValidatePaths[0]!).toContain(`${path.sep}tmp${path.sep}`);
    expect(observedValidatePaths[1]!).toContain(`${path.sep}tmp${path.sep}`);

    expect(result).toEqual({ hoursConsolidated: 0, segmentsMerged: 0 });
    expect(getCounts()).toEqual({ commitCount: 0, rollbackCount: 1 });

    // No orphan merged file or staging file left behind on rollback
    const cam1Files = await fsp.readdir(path.join(tempTestDir, "raw", "cam1"));
    expect(cam1Files.sort()).toEqual(["20261102_040000.mp4", "20261102_043000.mp4"]);

    // Original DB rows preserved
    expect(recordings).toHaveLength(2);
    expect(recordings[0]!.raw_path).toBe(seg1);

    // Cooldown recorded and lock released
    expect(store.has("consolidate:fail:1:20261102040000")).toBe(true);
    expect(store.has("lock:consolidate:hourly:1:20261102040000")).toBe(false);
  });

  it("isolates per-group errors so failure in group 1 does not block group 2 and cooldown skips immediate retry", async () => {
    const g1s1 = path.join(tempTestDir, "raw", "cam1", "20261102_040000.mp4");
    const g1s2 = path.join(tempTestDir, "raw", "cam1", "20261102_043000.mp4");
    const g2s1 = path.join(tempTestDir, "raw", "cam2", "20261102_050000.mp4");
    const g2s2 = path.join(tempTestDir, "raw", "cam2", "20261102_053000.mp4");
    await fsp.writeFile(g1s1, Buffer.alloc(2048, 1));
    await fsp.writeFile(g1s2, Buffer.alloc(2048, 2));
    await fsp.writeFile(g2s1, Buffer.alloc(2048, 3));
    await fsp.writeFile(g2s2, Buffer.alloc(2048, 4));

    const { pool, recordings } = createConsolidatorMockPool({
      recordings: [
        {
          id: 10,
          camera_id: 1,
          started_at: "2026-11-02 04:00:00",
          ended_at: "2026-11-02 04:30:00",
          duration_sec: 1800,
          raw_path: g1s1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 11,
          camera_id: 1,
          started_at: "2026-11-02 04:30:00",
          ended_at: "2026-11-02 05:00:00",
          duration_sec: 1800,
          raw_path: g1s2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 20,
          camera_id: 2,
          started_at: "2026-11-02 05:00:00",
          ended_at: "2026-11-02 05:30:00",
          duration_sec: 1800,
          raw_path: g2s1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 21,
          camera_id: 2,
          started_at: "2026-11-02 05:30:00",
          ended_at: "2026-11-02 06:00:00",
          duration_sec: 1800,
          raw_path: g2s2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
    });

    const { redis, setCalls } = createFakeRedis();
    const concatSpy = vi.fn(async (args: string[]) => {
      const outPath = args[args.length - 1]!;
      if (outPath.includes("_1_20261102040000_")) {
        return { exitCode: 1, stderr: "simulated concat error for cam1" };
      }
      await fsp.writeFile(outPath, Buffer.alloc(4096, 0xbb));
      return { exitCode: 0, stderr: "" };
    });

    const first = await consolidateHourlyRecordings(pool, tempTestDir, redis, {
      runFfmpegConcat: concatSpy,
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });

    expect(first).toEqual({ hoursConsolidated: 1, segmentsMerged: 2 });
    expect(concatSpy).toHaveBeenCalledTimes(2);
    expect(
      setCalls.some((c) => c.key === "consolidate:fail:1:20261102040000" && c.args.includes(300))
    ).toBe(true);

    // Group 2 merged & superseded originals deleted; Group 1 untouched
    const mergedCam2 = path.join(tempTestDir, "raw", "cam2", "20261102_050000_merged.mp4");
    await expect(fsp.access(mergedCam2)).resolves.toBeUndefined();
    await expect(fsp.access(g2s1)).rejects.toThrow();
    await expect(fsp.access(g2s2)).rejects.toThrow();
    await expect(fsp.access(g1s1)).resolves.toBeUndefined();
    await expect(fsp.access(g1s2)).resolves.toBeUndefined();
    expect(recordings.some((r) => r.id === 20 && r.raw_path === mergedCam2)).toBe(true);
    expect(recordings.some((r) => r.id === 21)).toBe(false);

    // Second immediate tick must skip Group 1 due to cooldown without running FFmpeg
    concatSpy.mockClear();
    const second = await consolidateHourlyRecordings(pool, tempTestDir, redis, {
      runFfmpegConcat: concatSpy,
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });
    expect(second).toEqual({ hoursConsolidated: 0, segmentsMerged: 0 });
    expect(concatSpy).not.toHaveBeenCalled();

    // Also verify bounded in-memory fallback when Redis is absent
    const memPoolSetup = createConsolidatorMockPool({
      recordings: [
        {
          id: 30,
          camera_id: 1,
          started_at: "2026-11-03 04:00:00",
          ended_at: "2026-11-03 04:30:00",
          duration_sec: 1800,
          raw_path: g1s1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 31,
          camera_id: 1,
          started_at: "2026-11-03 04:30:00",
          ended_at: "2026-11-03 05:00:00",
          duration_sec: 1800,
          raw_path: g1s2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
    });
    const memConcatSpy = vi.fn(async () => ({ exitCode: 1, stderr: "fail" }));
    await consolidateHourlyRecordings(memPoolSetup.pool, tempTestDir, undefined, {
      runFfmpegConcat: memConcatSpy,
    });
    await consolidateHourlyRecordings(memPoolSetup.pool, tempTestDir, undefined, {
      runFfmpegConcat: memConcatSpy,
    });
    expect(memConcatSpy).toHaveBeenCalledTimes(1);
  });

  it("batches recording_activity_windows rebasing across >200 rows while preserving offsets and avoiding duplicate-key collisions", async () => {
    const seg1 = path.join(tempTestDir, "raw", "cam1", "20261102_060000.mp4");
    const seg2 = path.join(tempTestDir, "raw", "cam1", "20261102_062000.mp4");
    const seg3 = path.join(tempTestDir, "raw", "cam1", "20261102_064000.mp4");
    await fsp.writeFile(seg1, Buffer.alloc(2048, 1));
    await fsp.writeFile(seg2, Buffer.alloc(2048, 2));
    await fsp.writeFile(seg3, Buffer.alloc(2048, 3));

    const windows: MockActivityWindow[] = [
      { id: 1, recording_id: 100, window_index: 0, start_offset_sec: 0, segment_index: 0 },
      { id: 2, recording_id: 100, window_index: 1, start_offset_sec: 20, segment_index: 0 },
    ];
    let nextWinId = 3;
    // 205 windows on segment 2 + 5 windows on segment 3 => 210 windows (2 SQL batch chunks: 200 + 10)
    for (let i = 0; i < 205; i++) {
      windows.push({
        id: nextWinId++,
        recording_id: 101,
        window_index: i,
        start_offset_sec: i * 5,
        segment_index: 0,
      });
    }
    for (let i = 0; i < 5; i++) {
      windows.push({
        id: nextWinId++,
        recording_id: 102,
        window_index: i,
        start_offset_sec: i * 10,
        segment_index: 0,
      });
    }

    const { pool, windows: finalWindows, updateWindowSqls } = createConsolidatorMockPool({
      recordings: [
        {
          id: 100,
          camera_id: 1,
          started_at: "2026-11-02 06:00:00",
          ended_at: "2026-11-02 06:20:00",
          duration_sec: 1200,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 101,
          camera_id: 1,
          started_at: "2026-11-02 06:20:00",
          ended_at: "2026-11-02 06:40:00",
          duration_sec: 1200,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 102,
          camera_id: 1,
          started_at: "2026-11-02 06:40:00",
          ended_at: "2026-11-02 07:00:00",
          duration_sec: 1200,
          raw_path: seg3,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
      windows,
    });

    const result = await consolidateHourlyRecordings(pool, tempTestDir, undefined, {
      runFfmpegConcat: async (args) => {
        await fsp.writeFile(args[args.length - 1]!, Buffer.alloc(4096, 0xcc));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });

    expect(result).toEqual({ hoursConsolidated: 1, segmentsMerged: 3 });
    // 210 rows in chunks of 200 => exactly 2 batched UPDATE statements instead of 210 N+1 updates
    expect(updateWindowSqls).toHaveLength(2);

    // Every window now belongs to primary id 100 with unique sequential window_index 0..211
    expect(finalWindows.every((w) => w.recording_id === 100)).toBe(true);
    const indices = finalWindows.map((w) => w.window_index).sort((a, b) => a - b);
    expect(indices).toEqual(Array.from({ length: 212 }, (_, idx) => idx));

    // Check segment 2 window offsets (+1200s, segment_index=1) and segment 3 window offsets (+2400s, segment_index=2)
    const firstSeg2Win = finalWindows.find((w) => w.id === 3)!;
    expect(firstSeg2Win.window_index).toBe(2);
    expect(firstSeg2Win.start_offset_sec).toBe(1200);
    expect(firstSeg2Win.segment_index).toBe(1);

    const firstSeg3Win = finalWindows.find((w) => w.id === 208)!;
    expect(firstSeg3Win.window_index).toBe(207);
    expect(firstSeg3Win.start_offset_sec).toBe(2400);
    expect(firstSeg3Win.segment_index).toBe(2);

    const lastSeg3Win = finalWindows.find((w) => w.id === 212)!;
    expect(lastSeg3Win.window_index).toBe(211);
    expect(lastSeg3Win.start_offset_sec).toBe(2440);
    expect(lastSeg3Win.segment_index).toBe(2);
  });

  it("rolls back cleanly and does not publish merged file when a segment status concurrently leaves RAW", async () => {
    const seg1 = path.join(tempTestDir, "raw", "cam1", "20261102_080000.mp4");
    const seg2 = path.join(tempTestDir, "raw", "cam1", "20261102_083000.mp4");
    await fsp.writeFile(seg1, Buffer.alloc(2048, 1));
    await fsp.writeFile(seg2, Buffer.alloc(2048, 2));

    const { pool, recordings, getCounts } = createConsolidatorMockPool({
      recordings: [
        {
          id: 200,
          camera_id: 1,
          started_at: "2026-11-02 08:00:00",
          ended_at: "2026-11-02 08:30:00",
          duration_sec: 1800,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 201,
          camera_id: 1,
          started_at: "2026-11-02 08:30:00",
          ended_at: "2026-11-02 09:00:00",
          duration_sec: 1800,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
      concurrentStatusChangeOnForUpdate: { id: 201, status: "QUEUED" },
    });

    const result = await consolidateHourlyRecordings(pool, tempTestDir, undefined, {
      runFfmpegConcat: async (args) => {
        await fsp.writeFile(args[args.length - 1]!, Buffer.alloc(4096, 0xdd));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });

    expect(result).toEqual({ hoursConsolidated: 0, segmentsMerged: 0 });
    expect(getCounts()).toEqual({ commitCount: 0, rollbackCount: 1 });
    expect(recordings).toHaveLength(2);
    const cam1Files = await fsp.readdir(path.join(tempTestDir, "raw", "cam1"));
    expect(cam1Files.sort()).toEqual(["20261102_080000.mp4", "20261102_083000.mp4"]);
  });

  it("cleans up tempOutputFile without entering DB tx when duration or tail-decode validation fails", async () => {
    const seg1 = path.join(tempTestDir, "raw", "cam1", "20261102_090000.mp4");
    const seg2 = path.join(tempTestDir, "raw", "cam1", "20261102_093000.mp4");
    await fsp.writeFile(seg1, Buffer.alloc(2048, 1));
    await fsp.writeFile(seg2, Buffer.alloc(2048, 2));

    const { pool } = createConsolidatorMockPool({
      recordings: [
        {
          id: 300,
          camera_id: 1,
          started_at: "2026-11-02 09:00:00",
          ended_at: "2026-11-02 09:30:00",
          duration_sec: 1800,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 301,
          camera_id: 1,
          started_at: "2026-11-02 09:30:00",
          ended_at: "2026-11-02 10:00:00",
          duration_sec: 1800,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
    });

    const result = await consolidateHourlyRecordings(pool, tempTestDir, undefined, {
      runFfmpegConcat: async (args) => {
        await fsp.writeFile(args[args.length - 1]!, Buffer.alloc(4096, 0xee));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => false,
    });

    expect(result).toEqual({ hoursConsolidated: 0, segmentsMerged: 0 });
    expect((pool as any).getConnection).not.toHaveBeenCalled();
    expect(await fsp.readdir(path.join(tempTestDir, "tmp"))).toEqual([]);
    const cam1Files = await fsp.readdir(path.join(tempTestDir, "raw", "cam1"));
    expect(cam1Files.sort()).toEqual(["20261102_090000.mp4", "20261102_093000.mp4"]);
  });

  it("logs warning and succeeds when post-commit unlink of a superseded raw file fails", async () => {
    const seg1 = path.join(tempTestDir, "raw", "cam1", "20261102_100000.mp4");
    const seg2 = path.join(tempTestDir, "raw", "cam1", "20261102_103000.mp4");
    await fsp.writeFile(seg1, Buffer.alloc(2048, 1));
    await fsp.writeFile(seg2, Buffer.alloc(2048, 2));

    const { pool } = createConsolidatorMockPool({
      recordings: [
        {
          id: 400,
          camera_id: 1,
          started_at: "2026-11-02 10:00:00",
          ended_at: "2026-11-02 10:30:00",
          duration_sec: 1800,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 401,
          camera_id: 1,
          started_at: "2026-11-02 10:30:00",
          ended_at: "2026-11-02 11:00:00",
          duration_sec: 1800,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
    });

    const realUnlink = fsp.unlink.bind(fsp);
    vi.spyOn(fsp, "unlink").mockImplementation(async (target) => {
      if (String(target) === seg2) {
        const err: any = new Error("EPERM: simulated unlink error");
        err.code = "EPERM";
        throw err;
      }
      return realUnlink(target);
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await consolidateHourlyRecordings(pool, tempTestDir, undefined, {
      runFfmpegConcat: async (args) => {
        await fsp.writeFile(args[args.length - 1]!, Buffer.alloc(4096, 0xff));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });

    expect(result).toEqual({ hoursConsolidated: 1, segmentsMerged: 2 });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(`Failed to unlink superseded raw segment ${seg2}`)
    );
    await expect(
      fsp.access(path.join(tempTestDir, "raw", "cam1", "20261102_100000_merged.mp4"))
    ).resolves.toBeUndefined();
  });

  it("routes consolidator concat list and intermediate MP4 to TRANSCODE_SCRATCH_DIR instead of <dataDir>/tmp", async () => {
    const seg1 = path.join(tempTestDir, "raw", "cam1", "20261102_110000.mp4");
    const seg2 = path.join(tempTestDir, "raw", "cam1", "20261102_113000.mp4");
    await fsp.writeFile(seg1, Buffer.alloc(2048, 1));
    await fsp.writeFile(seg2, Buffer.alloc(2048, 2));

    const envScratch = path.join(tempTestDir, "wsl_ext4_scratch");
    const explicitScratch = path.join(tempTestDir, "explicit_scratch");
    process.env.TRANSCODE_SCRATCH_DIR = `  ${envScratch}  `;

    expect(resolveConsolidatorScratchDir(tempTestDir)).toBe(path.resolve(envScratch));
    expect(resolveConsolidatorScratchDir(tempTestDir, ` ${explicitScratch} `)).toBe(
      path.resolve(explicitScratch)
    );
    delete process.env.TRANSCODE_SCRATCH_DIR;
    expect(resolveConsolidatorScratchDir(tempTestDir)).toBe(path.resolve(tempTestDir, "tmp"));

    process.env.TRANSCODE_SCRATCH_DIR = envScratch;
    const { pool, recordings } = createConsolidatorMockPool({
      recordings: [
        {
          id: 500,
          camera_id: 1,
          started_at: "2026-11-02 11:00:00",
          ended_at: "2026-11-02 11:30:00",
          duration_sec: 1800,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 501,
          camera_id: 1,
          started_at: "2026-11-02 11:30:00",
          ended_at: "2026-11-02 12:00:00",
          duration_sec: 1800,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
    });

    const observedListPaths: string[] = [];
    const observedOutputPaths: string[] = [];
    const result = await consolidateHourlyRecordings(pool, tempTestDir, undefined, {
      runFfmpegConcat: async (args) => {
        const listIdx = args.indexOf("-i") + 1;
        observedListPaths.push(args[listIdx]!);
        const outPath = args[args.length - 1]!;
        observedOutputPaths.push(outPath);
        await fsp.writeFile(outPath, Buffer.alloc(4096, 0xaa));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });

    expect(result).toEqual({ hoursConsolidated: 1, segmentsMerged: 2 });
    expect(observedListPaths[0]!.startsWith(path.resolve(envScratch))).toBe(true);
    expect(observedOutputPaths[0]!.startsWith(path.resolve(envScratch))).toBe(true);
    expect(await fsp.readdir(path.join(tempTestDir, "tmp"))).toEqual([]);
    expect(await fsp.readdir(envScratch)).toEqual([]);
    expect(recordings).toHaveLength(1);
    await expect(
      fsp.access(path.join(tempTestDir, "raw", "cam1", "20261102_110000_merged.mp4"))
    ).resolves.toBeUndefined();
  });

  it("sweeps stale consolidator temp files from BOTH resolved scratch dir and <dataDir>/tmp", async () => {
    const customScratch = path.join(tempTestDir, "custom_scratch");
    await fsp.mkdir(customScratch, { recursive: true });

    const staleInScratch = path.join(customScratch, "consolidate_1_20261102120000_111.mp4");
    const freshInScratch = path.join(customScratch, "concat_1_20261102120000_fresh.txt");
    const staleInDataTmp = path.join(tempTestDir, "tmp", "concat_1_20261102120000_222.txt");
    const staleStaging = path.join(tempTestDir, "raw", "cam1", "20261102_120000_merged.mp4.staging_111");

    await fsp.writeFile(staleInScratch, "stale scratch");
    await fsp.writeFile(freshInScratch, "fresh scratch");
    await fsp.writeFile(staleInDataTmp, "stale legacy tmp");
    await fsp.writeFile(staleStaging, "stale staging");

    const past = new Date(Date.now() - 20 * 60 * 1000);
    await fsp.utimes(staleInScratch, past, past);
    await fsp.utimes(staleInDataTmp, past, past);
    await fsp.utimes(staleStaging, past, past);

    const cleaned = await cleanupOrphanedConsolidatorFiles(tempTestDir, 600000, {
      scratchDir: customScratch,
    });

    expect(cleaned).toBe(3);
    await expect(fsp.access(staleInScratch)).rejects.toThrow();
    await expect(fsp.access(staleInDataTmp)).rejects.toThrow();
    await expect(fsp.access(staleStaging)).rejects.toThrow();
    await expect(fsp.access(freshInScratch)).resolves.toBeUndefined();
  });

  it("handles EXDEV cross-FS copy with size verification and unlinks partial dest on size mismatch", async () => {
    const customScratch = path.join(tempTestDir, "cross_fs_scratch");
    const seg1 = path.join(tempTestDir, "raw", "cam1", "20261102_120000.mp4");
    const seg2 = path.join(tempTestDir, "raw", "cam1", "20261102_123000.mp4");
    await fsp.writeFile(seg1, Buffer.alloc(2048, 1));
    await fsp.writeFile(seg2, Buffer.alloc(2048, 2));

    // 1. EXDEV success: copies, verifies destStat.size === srcStat.size, unlinks src, and commits
    const okSetup = createConsolidatorMockPool({
      recordings: [
        {
          id: 600,
          camera_id: 1,
          started_at: "2026-11-02 12:00:00",
          ended_at: "2026-11-02 12:30:00",
          duration_sec: 1800,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 601,
          camera_id: 1,
          started_at: "2026-11-02 12:30:00",
          ended_at: "2026-11-02 13:00:00",
          duration_sec: 1800,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
    });

    const realRename = fsp.rename.bind(fsp);
    vi.spyOn(fsp, "rename").mockImplementation(async (src, dest) => {
      if (String(dest).includes(".staging_")) {
        const err: any = new Error("EXDEV: cross-device link not permitted");
        err.code = "EXDEV";
        throw err;
      }
      return realRename(src, dest);
    });
    const copySpy = vi.spyOn(fsp, "copyFile");

    const okResult = await consolidateHourlyRecordings(okSetup.pool, tempTestDir, undefined, {
      scratchDir: customScratch,
      runFfmpegConcat: async (args) => {
        await fsp.writeFile(args[args.length - 1]!, Buffer.alloc(4096, 0xab));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });

    expect(okResult).toEqual({ hoursConsolidated: 1, segmentsMerged: 2 });
    expect(copySpy).toHaveBeenCalledTimes(1);
    expect(await fsp.readdir(customScratch)).toEqual([]);
    const mergedPath = path.join(tempTestDir, "raw", "cam1", "20261102_120000_merged.mp4");
    expect((await fsp.stat(mergedPath)).size).toBe(4096);

    // 2. EXDEV size mismatch: unlinks partial dest, throws, and never touches DB transaction
    vi.restoreAllMocks();
    clearConsolidatorFailureCooldowns();
    const seg3 = path.join(tempTestDir, "raw", "cam2", "20261102_130000.mp4");
    const seg4 = path.join(tempTestDir, "raw", "cam2", "20261102_133000.mp4");
    await fsp.writeFile(seg3, Buffer.alloc(2048, 3));
    await fsp.writeFile(seg4, Buffer.alloc(2048, 4));

    const badSetup = createConsolidatorMockPool({
      recordings: [
        {
          id: 602,
          camera_id: 2,
          started_at: "2026-11-02 13:00:00",
          ended_at: "2026-11-02 13:30:00",
          duration_sec: 1800,
          raw_path: seg3,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 603,
          camera_id: 2,
          started_at: "2026-11-02 13:30:00",
          ended_at: "2026-11-02 14:00:00",
          duration_sec: 1800,
          raw_path: seg4,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
    });

    const realRename2 = fsp.rename.bind(fsp);
    vi.spyOn(fsp, "rename").mockImplementation(async (src, dest) => {
      if (String(dest).includes(".staging_")) {
        const err: any = new Error("EXDEV: cross-device link not permitted");
        err.code = "EXDEV";
        throw err;
      }
      return realRename2(src, dest);
    });
    vi.spyOn(fsp, "copyFile").mockImplementation(async (_src, dest) => {
      await fsp.writeFile(dest, Buffer.alloc(128, 0x55));
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const badResult = await consolidateHourlyRecordings(badSetup.pool, tempTestDir, undefined, {
      scratchDir: customScratch,
      runFfmpegConcat: async (args) => {
        await fsp.writeFile(args[args.length - 1]!, Buffer.alloc(4096, 0xcd));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });

    expect(badResult).toEqual({ hoursConsolidated: 0, segmentsMerged: 0 });
    expect((badSetup.pool as any).getConnection).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Cross-filesystem copy size mismatch"));
    expect((await fsp.readdir(path.join(tempTestDir, "raw", "cam2"))).sort()).toEqual([
      "20261102_130000.mp4",
      "20261102_133000.mp4",
    ]);
    expect(await fsp.readdir(customScratch)).toEqual([]);
  });

  it("recovers ambiguous commit when conn.commit throws after MySQL actually committed", async () => {
    const seg1 = path.join(tempTestDir, "raw", "cam1", "20261102_140000.mp4");
    const seg2 = path.join(tempTestDir, "raw", "cam1", "20261102_143000.mp4");
    await fsp.writeFile(seg1, Buffer.alloc(2048, 1));
    await fsp.writeFile(seg2, Buffer.alloc(2048, 2));

    const { pool, recordings } = createConsolidatorMockPool({
      recordings: [
        {
          id: 700,
          camera_id: 1,
          started_at: "2026-11-02 14:00:00",
          ended_at: "2026-11-02 14:30:00",
          duration_sec: 1800,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 701,
          camera_id: 1,
          started_at: "2026-11-02 14:30:00",
          ended_at: "2026-11-02 15:00:00",
          duration_sec: 1800,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
      commitPersistsBeforeThrowing: true,
    });

    const result = await consolidateHourlyRecordings(pool, tempTestDir, undefined, {
      runFfmpegConcat: async (args) => {
        await fsp.writeFile(args[args.length - 1]!, Buffer.alloc(4096, 0xaa));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });

    expect(result).toEqual({ hoursConsolidated: 1, segmentsMerged: 2 });
    const cam1Files = await fsp.readdir(path.join(tempTestDir, "raw", "cam1"));
    expect(cam1Files).toEqual(["20261102_140000_merged.mp4"]);
    expect(recordings).toHaveLength(1);
    expect(recordings[0]!.raw_path).toBe(
      path.join(tempTestDir, "raw", "cam1", "20261102_140000_merged.mp4")
    );
  });

  it("preserves merged file, original raws, and journal when commit fails and DB verification is unreachable, then reconciles after recovery", async () => {
    const seg1 = path.join(tempTestDir, "raw", "cam1", "20261102_150000.mp4");
    const seg2 = path.join(tempTestDir, "raw", "cam1", "20261102_153000.mp4");
    await fsp.writeFile(seg1, Buffer.alloc(2048, 1));
    await fsp.writeFile(seg2, Buffer.alloc(2048, 2));

    let dbUnreachable = true;
    const { pool } = createConsolidatorMockPool({
      recordings: [
        {
          id: 710,
          camera_id: 1,
          started_at: "2026-11-02 15:00:00",
          ended_at: "2026-11-02 15:30:00",
          duration_sec: 1800,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 711,
          camera_id: 1,
          started_at: "2026-11-02 15:30:00",
          ended_at: "2026-11-02 16:00:00",
          duration_sec: 1800,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
      commitPersistsBeforeThrowing: true,
      failVerificationQuery: () => dbUnreachable,
    });

    const first = await consolidateHourlyRecordings(pool, tempTestDir, undefined, {
      runFfmpegConcat: async (args) => {
        await fsp.writeFile(args[args.length - 1]!, Buffer.alloc(4096, 0xbb));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });

    expect(first).toEqual({ hoursConsolidated: 0, segmentsMerged: 0 });
    const filesWhileAmbiguous = await fsp.readdir(path.join(tempTestDir, "raw", "cam1"));
    expect(filesWhileAmbiguous.sort()).toEqual([
      "20261102_150000.mp4",
      "20261102_150000_merged.consolidate_journal.json",
      "20261102_150000_merged.mp4",
      "20261102_153000.mp4",
    ]);

    // While DB stays unreachable, reconcileConsolidatorJournals preserves everything cleanly
    expect(await reconcileConsolidatorJournals(pool, tempTestDir)).toBe(0);
    expect((await fsp.readdir(path.join(tempTestDir, "raw", "cam1"))).sort()).toEqual([
      "20261102_150000.mp4",
      "20261102_150000_merged.consolidate_journal.json",
      "20261102_150000_merged.mp4",
      "20261102_153000.mp4",
    ]);

    // Once DB recovers, reconcileConsolidatorJournals cleans superseded raws and journal while keeping mergedFilePath
    dbUnreachable = false;
    expect(await reconcileConsolidatorJournals(pool, tempTestDir)).toBe(1);
    expect(await fsp.readdir(path.join(tempTestDir, "raw", "cam1"))).toEqual([
      "20261102_150000_merged.mp4",
    ]);
  });

  it("removes mergedFilePath and journal on definite rollback and pre-commit errors while keeping original raws", async () => {
    const seg1 = path.join(tempTestDir, "raw", "cam1", "20261102_160000.mp4");
    const seg2 = path.join(tempTestDir, "raw", "cam1", "20261102_163000.mp4");
    await fsp.writeFile(seg1, Buffer.alloc(2048, 1));
    await fsp.writeFile(seg2, Buffer.alloc(2048, 2));

    // Case 1: definite rollback detected after conn.commit throws
    const rollbackSetup = createConsolidatorMockPool({
      recordings: [
        {
          id: 720,
          camera_id: 1,
          started_at: "2026-11-02 16:00:00",
          ended_at: "2026-11-02 16:30:00",
          duration_sec: 1800,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 721,
          camera_id: 1,
          started_at: "2026-11-02 16:30:00",
          ended_at: "2026-11-02 17:00:00",
          duration_sec: 1800,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
      failOnCommit: true,
    });

    await consolidateHourlyRecordings(rollbackSetup.pool, tempTestDir, undefined, {
      runFfmpegConcat: async (args) => {
        await fsp.writeFile(args[args.length - 1]!, Buffer.alloc(4096, 0xcc));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });
    expect((await fsp.readdir(path.join(tempTestDir, "raw", "cam1"))).sort()).toEqual([
      "20261102_160000.mp4",
      "20261102_163000.mp4",
    ]);

    // Case 2: error before commitAttempted (failOnDeleteRecordings)
    clearConsolidatorFailureCooldowns();
    const preCommitSetup = createConsolidatorMockPool({
      recordings: [
        {
          id: 722,
          camera_id: 1,
          started_at: "2026-11-02 16:00:00",
          ended_at: "2026-11-02 16:30:00",
          duration_sec: 1800,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 723,
          camera_id: 1,
          started_at: "2026-11-02 16:30:00",
          ended_at: "2026-11-02 17:00:00",
          duration_sec: 1800,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
      failOnDeleteRecordings: true,
    });

    await consolidateHourlyRecordings(preCommitSetup.pool, tempTestDir, undefined, {
      runFfmpegConcat: async (args) => {
        await fsp.writeFile(args[args.length - 1]!, Buffer.alloc(4096, 0xdd));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      verifyTailDecodable: async () => true,
    });
    expect((await fsp.readdir(path.join(tempTestDir, "raw", "cam1"))).sort()).toEqual([
      "20261102_160000.mp4",
      "20261102_163000.mp4",
    ]);
    expect(preCommitSetup.getCounts()).toEqual({ commitCount: 0, rollbackCount: 1 });
  });

  it("recovers simulated post-commit crash and post-rename pre-commit crash via reconcileConsolidatorJournals", async () => {
    // 1. Simulated post-commit crash before raw cleanup on cam1
    const c1s1 = path.join(tempTestDir, "raw", "cam1", "20261102_170000.mp4");
    const c1s2 = path.join(tempTestDir, "raw", "cam1", "20261102_173000.mp4");
    const c1Merged = path.join(tempTestDir, "raw", "cam1", "20261102_170000_merged.mp4");
    const c1Journal = path.join(
      tempTestDir,
      "raw",
      "cam1",
      "20261102_170000_merged.consolidate_journal.json"
    );
    await fsp.writeFile(c1s1, Buffer.alloc(2048, 1));
    await fsp.writeFile(c1s2, Buffer.alloc(2048, 2));
    await fsp.writeFile(c1Merged, Buffer.alloc(4096, 3));
    await fsp.writeFile(
      c1Journal,
      JSON.stringify({
        primaryId: 800,
        otherIds: [801],
        mergedFilePath: c1Merged,
        primaryRawPath: c1s1,
        supersededRawPaths: [c1s2],
        createdAt: new Date().toISOString(),
      })
    );

    // 2. Simulated post-rename pre-commit crash on cam2
    const c2s1 = path.join(tempTestDir, "raw", "cam2", "20261102_180000.mp4");
    const c2s2 = path.join(tempTestDir, "raw", "cam2", "20261102_183000.mp4");
    const c2Merged = path.join(tempTestDir, "raw", "cam2", "20261102_180000_merged.mp4");
    const c2Journal = path.join(
      tempTestDir,
      "raw",
      "cam2",
      "20261102_180000_merged.consolidate_journal.json"
    );
    await fsp.writeFile(c2s1, Buffer.alloc(2048, 4));
    await fsp.writeFile(c2s2, Buffer.alloc(2048, 5));
    await fsp.writeFile(c2Merged, Buffer.alloc(4096, 6));
    await fsp.writeFile(
      c2Journal,
      JSON.stringify({
        primaryId: 810,
        otherIds: [811],
        mergedFilePath: c2Merged,
        primaryRawPath: c2s1,
        supersededRawPaths: [c2s2],
        createdAt: new Date().toISOString(),
      })
    );

    const { pool } = createConsolidatorMockPool({
      recordings: [
        {
          id: 800,
          camera_id: 1,
          started_at: "2026-11-02 17:00:00",
          ended_at: "2026-11-02 18:00:00",
          duration_sec: 3600,
          raw_path: c1Merged,
          raw_size_bytes: 4096,
          status: "RAW",
        },
        {
          id: 810,
          camera_id: 2,
          started_at: "2026-11-02 18:00:00",
          ended_at: "2026-11-02 18:30:00",
          duration_sec: 1800,
          raw_path: c2s1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 811,
          camera_id: 2,
          started_at: "2026-11-02 18:30:00",
          ended_at: "2026-11-02 19:00:00",
          duration_sec: 1800,
          raw_path: c2s2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
    });

    const reconciled = await reconcileConsolidatorJournals(pool, tempTestDir);
    expect(reconciled).toBe(2);

    // cam1 post-commit: merged preserved, raws and journal cleaned
    expect(await fsp.readdir(path.join(tempTestDir, "raw", "cam1"))).toEqual([
      "20261102_170000_merged.mp4",
    ]);

    // cam2 pre-commit: orphaned merged and journal removed, original raws preserved
    expect((await fsp.readdir(path.join(tempTestDir, "raw", "cam2"))).sort()).toEqual([
      "20261102_180000.mp4",
      "20261102_183000.mp4",
    ]);
  });

  it("never deletes *.consolidate_journal.json files during cleanupOrphanedConsolidatorFiles", async () => {
    const staleJournal = path.join(
      tempTestDir,
      "raw",
      "cam1",
      "20261102_190000_merged.consolidate_journal.json"
    );
    const staleStagingJournalLike = path.join(
      tempTestDir,
      "raw",
      "cam1",
      "staging_20261102_190000_merged.consolidate_journal.json"
    );
    const staleStaging = path.join(
      tempTestDir,
      "raw",
      "cam1",
      "20261102_190000_merged.mp4.staging_999"
    );

    await fsp.writeFile(staleJournal, "{}");
    await fsp.writeFile(staleStagingJournalLike, "{}");
    await fsp.writeFile(staleStaging, "stale");

    const past = new Date(Date.now() - 20 * 60 * 1000);
    await fsp.utimes(staleJournal, past, past);
    await fsp.utimes(staleStagingJournalLike, past, past);
    await fsp.utimes(staleStaging, past, past);

    const cleaned = await cleanupOrphanedConsolidatorFiles(tempTestDir, 600000);
    expect(cleaned).toBe(1);
    await expect(fsp.access(staleJournal)).resolves.toBeUndefined();
    await expect(fsp.access(staleStagingJournalLike)).resolves.toBeUndefined();
    await expect(fsp.access(staleStaging)).rejects.toThrow();
  });
});

describe("Worker scratch headroom & mount-loss retry protection", () => {
  let tempTestDir: string;
  let prevScratchEnv: string | undefined;

  beforeEach(async () => {
    prevScratchEnv = process.env.TRANSCODE_SCRATCH_DIR;
    delete process.env.TRANSCODE_SCRATCH_DIR;
    clearConsolidatorFailureCooldowns();
    tempTestDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vms-worker-scratch-test-"));
    await fsp.mkdir(path.join(tempTestDir, "tmp"), { recursive: true });
    await fsp.mkdir(path.join(tempTestDir, "raw", "cam1"), { recursive: true });
  });

  afterEach(async () => {
    if (prevScratchEnv === undefined) {
      delete process.env.TRANSCODE_SCRATCH_DIR;
    } else {
      process.env.TRANSCODE_SCRATCH_DIR = prevScratchEnv;
    }
    clearConsolidatorFailureCooldowns();
    vi.restoreAllMocks();
    try {
      await fsp.rm(tempTestDir, { recursive: true, force: true });
    } catch {}
  });

  it("runSchedulerTick at high watermark enforces BOTH dataDir gate and TRANSCODE_SCRATCH_DIR headroom (failing closed on statfs error or low scratch free space)", async () => {
    const ext4Scratch = path.join(tempTestDir, "ext4_scratch");
    await fsp.mkdir(ext4Scratch, { recursive: true });
    process.env.TRANSCODE_SCRATCH_DIR = ext4Scratch;

    let consolidatorQueriedGroups = false;
    const pool = {
      query: vi.fn(async (sql: string) => {
        const norm = sql.replace(/\s+/g, " ").trim();
        if (norm.startsWith("SELECT config_key, config_value FROM system_config")) return [[], []];
        if (norm.startsWith("SELECT COALESCE(MAX(group_bytes), 0) AS max_group_bytes")) {
          return [[{ max_group_bytes: 16_384 }], []];
        }
        if (norm.startsWith("SELECT camera_id, DATE_FORMAT(started_at")) {
          consolidatorQueriedGroups = true;
          return [[], []];
        }
        if (
          norm.startsWith("SELECT id, camera_id, raw_path FROM recordings WHERE status = 'RAW'") ||
          norm.startsWith("SELECT r.id, r.camera_id, r.raw_path") ||
          norm.includes("WHERE status IN ('QUEUED', 'PROBING', 'ENCODING', 'VERIFYING')")
        ) {
          return [[], []];
        }
        return [[], []];
      }),
    } as unknown as Pool;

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

    const makeStat = (totalBytes: number, freeBytes: number) => ({
      type: 0,
      bsize: 1024,
      blocks: Math.floor(totalBytes / 1024),
      bfree: Math.floor(freeBytes / 1024),
      bavail: Math.floor(freeBytes / 1024),
      files: 1000,
      ffree: 500,
    });

    // Case 1: dataDir at high (90%, 100KB free >= 32KB), scratch statfs fails -> fail closed
    vi.spyOn(fsp, "statfs").mockImplementation(async (p) => {
      if (path.resolve(String(p)) === path.resolve(ext4Scratch)) {
        throw new Error("ENOENT scratch statfs failed");
      }
      return makeStat(1_000_000, 100_000) as any;
    });
    await runSchedulerTick(pool, mockQueue, mockRedis, tempTestDir);
    expect(consolidatorQueriedGroups).toBe(false);

    // Case 2: dataDir high (100KB free), scratch freeBytes < 2 * maxHourGroupBytes -> fail closed
    vi.spyOn(fsp, "statfs").mockImplementation(async (p) => {
      if (path.resolve(String(p)) === path.resolve(ext4Scratch)) {
        return makeStat(1_000_000, 20_000) as any;
      }
      return makeStat(1_000_000, 100_000) as any;
    });
    await runSchedulerTick(pool, mockQueue, mockRedis, tempTestDir);
    expect(consolidatorQueriedGroups).toBe(false);

    // Case 3: scratch has huge logical df (10MB free), dataDir physical freeBytes < 2 * maxHourGroupBytes -> fail closed
    vi.spyOn(fsp, "statfs").mockImplementation(async (p) => {
      if (path.resolve(String(p)) === path.resolve(ext4Scratch)) {
        return makeStat(100_000_000, 10_000_000) as any;
      }
      return makeStat(1_000_000, 20_000) as any;
    });
    await runSchedulerTick(pool, mockQueue, mockRedis, tempTestDir);
    expect(consolidatorQueriedGroups).toBe(false);

    // Case 4: BOTH dataDir and scratch have sufficient headroom (< critical) -> consolidator runs
    vi.spyOn(fsp, "statfs").mockImplementation(async (p) => {
      if (path.resolve(String(p)) === path.resolve(ext4Scratch)) {
        return makeStat(1_000_000, 500_000) as any;
      }
      return makeStat(1_000_000, 100_000) as any;
    });
    await runSchedulerTick(pool, mockQueue, mockRedis, tempTestDir);
    expect(consolidatorQueriedGroups).toBe(true);
  });

  it("handleTranscodeJobFailure reverts terminal Storage mount unavailable failures to RAW (or preserves QUEUED) instead of marking FAILED/SKIPPED", async () => {
    const makeFailurePool = (initialStatus: string, rejectRawTransition = false) => {
      const row = {
        id: 700,
        camera_id: 1,
        status: initialStatus,
        attempts: 0,
        failure_reason: null as string | null,
      };
      const exec = async (sql: string, params: any[] = []): Promise<[any, any]> => {
        const norm = sql.replace(/\s+/g, " ").trim();
        if (norm === "UPDATE recordings SET attempts = attempts + 1 WHERE id = ?") {
          row.attempts += 1;
          return [{ affectedRows: 1 }, []];
        }
        if (norm === "SELECT status FROM recordings WHERE id = ?") {
          return [[{ status: row.status }], []];
        }
        if (norm.startsWith("SELECT status, camera_id FROM recordings WHERE id = ?")) {
          return [[{ status: row.status, camera_id: row.camera_id }], []];
        }
        if (norm.startsWith("UPDATE recordings SET ")) {
          const m = norm.match(/^UPDATE recordings SET (.+?) WHERE id = \?$/);
          const assigns = m![1]!.split(",").map((s) => s.trim());
          const statusIdx = assigns.findIndex((a) => a.startsWith("status = ?"));
          if (rejectRawTransition && statusIdx >= 0 && params[statusIdx] === "RAW") {
            throw new Error("Simulated RAW transition blocked");
          }
          assigns.forEach((a, idx) => {
            const col = a.split("=")[0]!.trim();
            (row as any)[col] = params[idx];
          });
          return [{ affectedRows: 1 }, []];
        }
        throw new Error(`Unhandled SQL in failure pool: ${norm}`);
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
      return { pool, row };
    };

    const makeMockRedis = () => {
      const events: Array<{ channel: string; payload: any }> = [];
      const redis = {
        publish: vi.fn(async (channel: string, msg: string) => {
          events.push({ channel, payload: JSON.parse(msg) });
          return 1;
        }),
      } as unknown as Redis;
      return { redis, events };
    };

    const mountErr = new Error("Storage mount unavailable at /data while accessing raw file /data/raw/cam1/a.mp4");

    // 1. Terminal mount failure from QUEUED -> reverts cleanly to RAW (not FAILED, not SKIPPED)
    const qSetup = makeFailurePool("QUEUED");
    const qRedis = makeMockRedis();
    await handleTranscodeJobFailure(
      qSetup.pool,
      qRedis.redis,
      { data: { recordingId: 700 }, opts: { attempts: 3 }, attemptsMade: 3 },
      mountErr
    );
    expect(qSetup.row.status).toBe("RAW");
    expect(qSetup.row.attempts).toBe(1);
    expect(qRedis.events).toContainEqual({
      channel: "vmaf:progress",
      payload: { recording_id: 700, stage: "RAW", phase: "RAW", percent: 0, done: false },
    });
    expect(qRedis.events).toContainEqual({
      channel: "recording:status",
      payload: { recording_id: 700, status: "RAW" },
    });

    // 2. Terminal mount failure from PROBING -> transitions PROBING -> QUEUED -> RAW
    const pSetup = makeFailurePool("PROBING");
    const pRedis = makeMockRedis();
    await handleTranscodeJobFailure(
      pSetup.pool,
      pRedis.redis,
      { data: { recordingId: 700 }, opts: { attempts: 3 }, attemptsMade: 3 },
      mountErr
    );
    expect(pSetup.row.status).toBe("RAW");
    expect(pRedis.events.some((e) => e.channel === "recording:status" && e.payload.status === "RAW")).toBe(true);

    // 3. Terminal mount failure when QUEUED -> RAW is disallowed/fails -> preserves QUEUED (never FAILED)
    const lockedSetup = makeFailurePool("ENCODING", true);
    const lockedRedis = makeMockRedis();
    await handleTranscodeJobFailure(
      lockedSetup.pool,
      lockedRedis.redis,
      { data: { recordingId: 700 }, opts: { attempts: 3 }, attemptsMade: 3 },
      mountErr
    );
    expect(lockedSetup.row.status).toBe("QUEUED");
    expect(
      lockedRedis.events.some((e) => e.channel === "vmaf:progress" && e.payload.done === false)
    ).toBe(true);

    // 4. Terminal mount failure when already RAW -> remains RAW without IllegalStatusTransitionError
    const rSetup = makeFailurePool("RAW");
    const rRedis = makeMockRedis();
    await handleTranscodeJobFailure(
      rSetup.pool,
      rRedis.redis,
      { data: { recordingId: 700 }, opts: { attempts: 3 }, attemptsMade: 3 },
      mountErr
    );
    expect(rSetup.row.status).toBe("RAW");

    // 5. Terminal non-mount error still marks FAILED with done=true
    const fSetup = makeFailurePool("PROBING");
    const fRedis = makeMockRedis();
    await handleTranscodeJobFailure(
      fSetup.pool,
      fRedis.redis,
      { data: { recordingId: 700 }, opts: { attempts: 3 }, attemptsMade: 3 },
      new Error("NVENC out of memory")
    );
    expect(fSetup.row.status).toBe("FAILED");
    expect(
      fRedis.events.some((e) => e.channel === "vmaf:progress" && e.payload.done === true && e.payload.stage === "FAILED")
    ).toBe(true);
  });
});

describe("Finding #4 & #11: Consolidator full integrity check & batch cap", () => {
  let tempTestDir: string;

  beforeEach(async () => {
    clearConsolidatorFailureCooldowns();
    tempTestDir = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-consolidator-f4-"));
    await fsp.mkdir(path.join(tempTestDir, "raw", "cam1"), { recursive: true });
    await fsp.mkdir(path.join(tempTestDir, "tmp"), { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tempTestDir, { recursive: true, force: true }).catch(() => {});
  });

  it("aborts consolidation and preserves supersededRawPaths when mid-file corruption fails full integrity check", async () => {
    const seg1 = path.join(tempTestDir, "raw", "cam1", "20261102_040000.mp4");
    const seg2 = path.join(tempTestDir, "raw", "cam1", "20261102_043000.mp4");
    await fsp.writeFile(seg1, Buffer.alloc(2048, 0x01));
    await fsp.writeFile(seg2, Buffer.alloc(2048, 0x02));

    const { pool, recordings, getCounts } = createConsolidatorMockPool({
      recordings: [
        {
          id: 101,
          camera_id: 1,
          started_at: "2026-11-02 04:00:00",
          ended_at: "2026-11-02 04:30:00",
          duration_sec: 1800,
          raw_path: seg1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: 102,
          camera_id: 1,
          started_at: "2026-11-02 04:30:00",
          ended_at: "2026-11-02 05:00:00",
          duration_sec: 1800,
          raw_path: seg2,
          raw_size_bytes: 2048,
          status: "RAW",
        },
      ],
    });

    const result = await consolidateHourlyRecordings(pool, tempTestDir, undefined, {
      runFfmpegConcat: async (args) => {
        const outPath = args[args.length - 1]!;
        await fsp.writeFile(outPath, Buffer.alloc(4096, 0xaa));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3600,
      // Tail decode would have passed, but full integrity catches mid-file corruption
      verifyTailDecodable: async () => true,
      verifyFullIntegrity: async () => false,
    });

    expect(result).toEqual({ hoursConsolidated: 0, segmentsMerged: 0 });
    expect(getCounts()).toEqual({ commitCount: 0, rollbackCount: 0 });
    // Superseded raw segments must remain intact on disk
    await expect(fsp.stat(seg1)).resolves.toBeDefined();
    await expect(fsp.stat(seg2)).resolves.toBeDefined();
    expect(recordings).toHaveLength(2);
  });

  it("caps consolidation groups per run via maxGroupsPerRun", async () => {
    const recs: MockRecording[] = [];
    for (let h = 1; h <= 3; h++) {
      const hh = String(h).padStart(2, "0");
      const s1 = path.join(tempTestDir, "raw", "cam1", `20261102_${hh}0000.mp4`);
      const s2 = path.join(tempTestDir, "raw", "cam1", `20261102_${hh}3000.mp4`);
      await fsp.writeFile(s1, Buffer.alloc(2048, 0x01));
      await fsp.writeFile(s2, Buffer.alloc(2048, 0x02));
      recs.push(
        {
          id: h * 10 + 1,
          camera_id: 1,
          started_at: `2026-11-02 ${hh}:00:00`,
          ended_at: `2026-11-02 ${hh}:30:00`,
          duration_sec: 1800,
          raw_path: s1,
          raw_size_bytes: 2048,
          status: "RAW",
        },
        {
          id: h * 10 + 2,
          camera_id: 1,
          started_at: `2026-11-02 ${hh}:30:00`,
          ended_at: `2026-11-02 ${hh}:59:00`,
          duration_sec: 1740,
          raw_path: s2,
          raw_size_bytes: 2048,
          status: "RAW",
        }
      );
    }

    const { pool } = createConsolidatorMockPool({ recordings: recs });
    const result = await consolidateHourlyRecordings(pool, tempTestDir, undefined, {
      maxGroupsPerRun: 2,
      runFfmpegConcat: async (args) => {
        const outPath = args[args.length - 1]!;
        await fsp.writeFile(outPath, Buffer.alloc(4096, 0xaa));
        return { exitCode: 0, stderr: "" };
      },
      probeDurationSec: async () => 3540,
      verifyFullIntegrity: async () => true,
    });

    expect(result).toEqual({ hoursConsolidated: 2, segmentsMerged: 4 });
  });
});

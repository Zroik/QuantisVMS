import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getDbPool, closeDbPool } from "../db/connection.js";
import { getRedisClient, closeRedisClients } from "../redis/client.js";
import { evaluateDiskWatermark, checkDiskAdmission } from "./watermark.js";
import { runSchedulerTick, createTranscodeWorker, createTranscodeQueue } from "./worker.js";
import { processRecordingTranscode } from "./pipeline.js";

describe("Gate G4.9: Disk Safety Watermark & Early Enqueuing (Spec §8.7, Gate G4.9)", () => {
  const pool = getDbPool();
  let testCamId: number;
  let rec1Id: number;
  let rec2Id: number;

  beforeAll(async () => {
    // Seed camera
    const [camRes] = await pool.query<any>(
      `INSERT INTO cameras (name, rtsp_url_enc, rtsp_host, enabled, active_yolo_classes)
       VALUES ('Watermark Test Cam', 0x1234, '127.0.0.1:554', 1, '[]')`
    );
    testCamId = camRes.insertId;

    // Seed 2 RAW recordings with different started_at
    const [r1] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, ended_at, raw_path, status)
       VALUES (?, '2026-10-27 10:00:00', '2026-10-27 10:01:00', 'data/raw/wm_test_old.mp4', 'RAW')`,
      [testCamId]
    );
    rec1Id = r1.insertId;

    const [r2] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, ended_at, raw_path, status)
       VALUES (?, '2026-10-28 10:00:00', '2026-10-28 10:01:00', 'data/raw/wm_test_new.mp4', 'RAW')`,
      [testCamId]
    );
    rec2Id = r2.insertId;
  });

  afterAll(async () => {
    await pool.query("DELETE FROM recordings WHERE camera_id = ?", [testCamId]);
    await pool.query("DELETE FROM cameras WHERE id = ?", [testCamId]);
  });

  it("item 1: normal disk usage (< highWatermark) does not trigger enqueuing or alerts", async () => {
    const res = await evaluateDiskWatermark(70.0, pool, null, null, {
      highWatermarkPct: 85,
      criticalWatermarkPct: 95,
    });

    expect(res.level).toBe("normal");
    expect(res.enqueuedCount).toBe(0);
    expect(res.alertEmitted).toBe(false);

    // Verify status remained RAW
    const [rows] = await pool.query<any[]>("SELECT status FROM recordings WHERE id = ?", [rec1Id]);
    expect(rows[0].status).toBe("RAW");
  });

  it("item 2: high disk usage (>= highWatermark) triggers early enqueuing oldest first and emits alert", async () => {
    const publishedAlerts: any[] = [];
    const mockRedis = {
      publish: vi.fn().mockImplementation((channel, msg) => {
        publishedAlerts.push(JSON.parse(msg));
        return Promise.resolve(1);
      }),
    } as any;

    const enqueuedJobs: any[] = [];
    const mockQueue = {
      add: vi.fn().mockImplementation((name, data) => {
        enqueuedJobs.push(data);
        return Promise.resolve({ id: `rec-${data.recordingId}` });
      }),
    } as any;

    const res = await evaluateDiskWatermark(88.0, pool, mockQueue, mockRedis, {
      highWatermarkPct: 85,
      criticalWatermarkPct: 95,
    });

    expect(res.level).toBe("high");
    expect(res.enqueuedCount).toBeGreaterThanOrEqual(2);
    expect(res.alertEmitted).toBe(true);

    // Assert the two seeded recordings were enqueued oldest-first. Other RAW
    // rows from concurrent tests may also be eligible, so compare their relative order.
    const enqueuedIds = enqueuedJobs.map((j) => j.recordingId);
    const i1 = enqueuedIds.indexOf(rec1Id);
    const i2 = enqueuedIds.indexOf(rec2Id);
    expect(i1).toBeGreaterThanOrEqual(0);
    expect(i2).toBeGreaterThan(i1);

    // Assert status updated to QUEUED in DB
    const [rows] = await pool.query<any[]>(
      "SELECT id, status FROM recordings WHERE id IN (?, ?)",
      [rec1Id, rec2Id]
    );
    expect(rows.every((r) => r.status === "QUEUED")).toBe(true);

    // Assert alert payload
    expect(publishedAlerts[0].type).toBe("disk_watermark");
    expect(publishedAlerts[0].level).toBe("warning");

    // Critical invariant: nothing unverified is ever deleted
    const [finalRows] = await pool.query<any[]>(
      "SELECT COUNT(*) as count FROM recordings WHERE id IN (?, ?)",
      [rec1Id, rec2Id]
    );
    expect(finalRows[0].count).toBe(2);
  });

  it("item 3: critical disk usage (>= criticalWatermark) emits critical alert without enqueuing new scratch jobs (MED-01)", async () => {
    const publishedAlerts: any[] = [];
    const mockRedis = {
      publish: vi.fn().mockImplementation((_channel, msg) => {
        publishedAlerts.push(JSON.parse(msg));
        return Promise.resolve(1);
      }),
    } as any;
    const mockQueue = {
      add: vi.fn(),
    } as any;

    const res = await evaluateDiskWatermark(96.5, pool, mockQueue, mockRedis, {
      highWatermarkPct: 85,
      criticalWatermarkPct: 95,
    });

    expect(res.level).toBe("critical");
    expect(res.enqueuedCount).toBe(0);
    expect(res.alertEmitted).toBe(true);
    expect(mockQueue.add).not.toHaveBeenCalled();
    expect(publishedAlerts[0].level).toBe("critical");
  });
});

describe("Task 1.2 (Q-02): Critical disk admission & scheduler/worker protection", () => {
  const pool = getDbPool();
  let testCamId: number;
  let tmpRoot: string;
  let prevDeleteRawEnv: string | undefined;
  let prevGraceEnv: string | undefined;
  let prevStorageConfigRow: any = null;
  let hadStorageConfigRow = false;

  beforeAll(async () => {
    prevDeleteRawEnv = process.env.DELETE_RAW_AFTER_VERIFY;
    prevGraceEnv = process.env.RAW_DELETE_GRACE_SEC;

    const [cfgRows] = await pool.query<any[]>(
      "SELECT config_value FROM system_config WHERE config_key = 'storage' LIMIT 1"
    );
    if (cfgRows.length > 0) {
      hadStorageConfigRow = true;
      prevStorageConfigRow = cfgRows[0].config_value;
    }

    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-q02-"));
    await fsp.mkdir(path.join(tmpRoot, "raw"), { recursive: true });
    await fsp.mkdir(path.join(tmpRoot, "compressed"), { recursive: true });
    await fsp.mkdir(path.join(tmpRoot, "tmp"), { recursive: true });

    const [camRes] = await pool.query<any>(
      `INSERT INTO cameras (name, rtsp_url_enc, rtsp_host, enabled, active_yolo_classes)
       VALUES ('Q02 Test Cam', 0x1234, '127.0.0.1:554', 1, '[]')`
    );
    testCamId = camRes.insertId;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevDeleteRawEnv === undefined) delete process.env.DELETE_RAW_AFTER_VERIFY;
    else process.env.DELETE_RAW_AFTER_VERIFY = prevDeleteRawEnv;
    if (prevGraceEnv === undefined) delete process.env.RAW_DELETE_GRACE_SEC;
    else process.env.RAW_DELETE_GRACE_SEC = prevGraceEnv;

    if (hadStorageConfigRow) {
      await pool.query(
        "UPDATE system_config SET config_value = ? WHERE config_key = 'storage'",
        [typeof prevStorageConfigRow === "string" ? prevStorageConfigRow : JSON.stringify(prevStorageConfigRow)]
      );
    } else {
      await pool.query("DELETE FROM system_config WHERE config_key = 'storage'");
    }
    await pool.query("DELETE FROM recordings WHERE camera_id = ?", [testCamId]);
  });

  afterAll(async () => {
    await pool.query("DELETE FROM recordings WHERE camera_id = ?", [testCamId]);
    await pool.query("DELETE FROM cameras WHERE id = ?", [testCamId]);
    if (tmpRoot) {
      await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
    await closeRedisClients();
    await closeDbPool();
  });

  function mockDiskStats(usedPct: number, totalBytes = 100 * 1024 ** 3) {
    const bsize = 4096;
    const blocks = Math.floor(totalBytes / bsize);
    const bavail = Math.floor(blocks * ((100 - usedPct) / 100));
    return vi.spyOn(fsp, "statfs").mockResolvedValue({
      type: 0,
      bsize,
      blocks,
      bfree: bavail,
      bavail,
      files: 1000,
      ffree: 500,
    } as any);
  }

  it("checkDiskAdmission reads system_config thresholds and fails closed on critical or NaN usage", async () => {
    await pool.query(
      `INSERT INTO system_config (config_key, config_value)
       VALUES ('storage', JSON_OBJECT('highWatermarkPct', 80, 'criticalWatermarkPct', 90))
       ON DUPLICATE KEY UPDATE config_value = VALUES(config_value)`
    );

    mockDiskStats(75);
    const normalRes = await checkDiskAdmission(pool, tmpRoot);
    expect(normalRes).toMatchObject({
      allowed: true,
      level: "normal",
      highWatermark: 80,
      criticalWatermark: 90,
    });

    mockDiskStats(85);
    const highRes = await checkDiskAdmission(pool, tmpRoot);
    expect(highRes).toMatchObject({
      allowed: true,
      level: "high",
      highWatermark: 80,
      criticalWatermark: 90,
    });

    mockDiskStats(91);
    const criticalRes = await checkDiskAdmission(pool, tmpRoot);
    expect(criticalRes).toMatchObject({
      allowed: false,
      level: "critical",
      highWatermark: 80,
      criticalWatermark: 90,
    });

    vi.spyOn(fsp, "statfs").mockRejectedValue(new Error("ENOENT"));
    const nanRes = await checkDiskAdmission(pool, tmpRoot);
    expect(nanRes.allowed).toBe(false);
    expect(nanRes.level).toBe("critical");
    expect(Number.isNaN(nanRes.usagePct)).toBe(true);
  });

  it("runSchedulerTick at critical watermark skips enqueue & consolidation, pauses queue, and still executes deferred raw deletion only for verified recordings", async () => {
    process.env.DELETE_RAW_AFTER_VERIFY = "true";
    process.env.RAW_DELETE_GRACE_SEC = "60";

    mockDiskStats(96.5);

    // 1. Eligible old RAW recording (must NOT be enqueued)
    const oldRawPath = path.join(tmpRoot, "raw", "q02_old_raw.mp4");
    await fsp.writeFile(oldRawPath, Buffer.alloc(2048, 1));
    const [oldRawRes] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, ended_at, raw_path, status, raw_size_bytes)
       VALUES (?, '2026-10-25 10:00:00', '2026-10-25 10:05:00', ?, 'RAW', 2048)`,
      [testCamId, oldRawPath]
    );
    const oldRawId = oldRawRes.insertId;

    // 2. Two past-hour RAW fragments (must NOT be consolidated)
    const frag1Path = path.join(tmpRoot, "raw", "q02_frag1.mp4");
    const frag2Path = path.join(tmpRoot, "raw", "q02_frag2.mp4");
    await fsp.writeFile(frag1Path, Buffer.alloc(2048, 2));
    await fsp.writeFile(frag2Path, Buffer.alloc(2048, 3));
    const [f1Res] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, ended_at, raw_path, status, raw_size_bytes)
       VALUES (?, '2026-10-26 11:10:00', '2026-10-26 11:15:00', ?, 'RAW', 2048)`,
      [testCamId, frag1Path]
    );
    const [f2Res] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, ended_at, raw_path, status, raw_size_bytes)
       VALUES (?, '2026-10-26 11:20:00', '2026-10-26 11:25:00', ?, 'RAW', 2048)`,
      [testCamId, frag2Path]
    );

    // 3. Verified COMPLETED recording past grace window (MUST have raw file deleted)
    const verifiedRawPath = path.join(tmpRoot, "raw", "q02_verified_raw.mp4");
    const verifiedCompPath = path.join(tmpRoot, "compressed", "q02_verified_comp.mp4");
    await fsp.writeFile(verifiedRawPath, Buffer.alloc(2048, 4));
    await fsp.writeFile(verifiedCompPath, Buffer.alloc(1024, 5));
    const [verRes] = await pool.query<any>(
      `INSERT INTO recordings (
        camera_id, started_at, ended_at, raw_path, compressed_path,
        status, quality_gate_met, verified_at
       ) VALUES (?, '2026-10-24 10:00:00', '2026-10-24 10:05:00', ?, ?, 'COMPLETED', 1, DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 120 SECOND))`,
      [testCamId, verifiedRawPath, verifiedCompPath]
    );
    const verifiedId = verRes.insertId;

    // 4. Unverified COMPLETED recording (quality_gate_met = 0) — MUST NOT be deleted
    const unverifiedRawPath = path.join(tmpRoot, "raw", "q02_unverified_raw.mp4");
    const unverifiedCompPath = path.join(tmpRoot, "compressed", "q02_unverified_comp.mp4");
    await fsp.writeFile(unverifiedRawPath, Buffer.alloc(2048, 6));
    await fsp.writeFile(unverifiedCompPath, Buffer.alloc(1024, 7));
    const [unverRes] = await pool.query<any>(
      `INSERT INTO recordings (
        camera_id, started_at, ended_at, raw_path, compressed_path,
        status, quality_gate_met, verified_at
       ) VALUES (?, '2026-10-24 11:00:00', '2026-10-24 11:05:00', ?, ?, 'COMPLETED', 0, DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 120 SECOND))`,
      [testCamId, unverifiedRawPath, unverifiedCompPath]
    );
    const unverifiedId = unverRes.insertId;

    const mockQueue = {
      add: vi.fn(),
      getJob: vi.fn().mockResolvedValue(null),
      getJobs: vi.fn().mockResolvedValue([]),
      pause: vi.fn().mockResolvedValue(undefined),
      isPaused: vi.fn().mockResolvedValue(false),
      resume: vi.fn().mockResolvedValue(undefined),
    } as any;
    const mockRedis = {
      set: vi.fn().mockResolvedValue("OK"),
      publish: vi.fn().mockResolvedValue(1),
    } as any;

    const tick = await runSchedulerTick(pool, mockQueue, mockRedis, tmpRoot);

    expect(tick).toEqual({ enqueued: 0, reprioritized: 0, recovered: 0 });
    expect(mockQueue.pause).toHaveBeenCalledTimes(1);
    expect(mockQueue.add).not.toHaveBeenCalled();

    const [rawCheck] = await pool.query<any[]>("SELECT status FROM recordings WHERE id = ?", [oldRawId]);
    expect(rawCheck[0].status).toBe("RAW");

    const [fragRows] = await pool.query<any[]>(
      "SELECT id, status FROM recordings WHERE id IN (?, ?)",
      [f1Res.insertId, f2Res.insertId]
    );
    expect(fragRows).toHaveLength(2);
    expect(fragRows.every((r) => r.status === "RAW")).toBe(true);

    // Verified raw deleted, unverified raw preserved
    await expect(fsp.access(verifiedRawPath)).rejects.toThrow();
    const [verCheck] = await pool.query<any[]>(
      "SELECT raw_deleted_at FROM recordings WHERE id = ?",
      [verifiedId]
    );
    expect(verCheck[0].raw_deleted_at).not.toBeNull();

    await expect(fsp.access(unverifiedRawPath)).resolves.toBeUndefined();
    const [unverCheck] = await pool.query<any[]>(
      "SELECT raw_deleted_at FROM recordings WHERE id = ?",
      [unverifiedId]
    );
    expect(unverCheck[0].raw_deleted_at).toBeNull();
  });

  it("runSchedulerTick resumes paused queue and proceeds when disk usage drops below critical", async () => {
    mockDiskStats(70.0);

    const oldRawPath = path.join(tmpRoot, "raw", "q02_resume_raw.mp4");
    await fsp.writeFile(oldRawPath, Buffer.alloc(2048, 8));
    const [oldRawRes] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, ended_at, raw_path, status, raw_size_bytes)
       VALUES (?, '2026-10-25 10:00:00', '2026-10-25 10:05:00', ?, 'RAW', 2048)`,
      [testCamId, oldRawPath]
    );

    const mockQueue = {
      add: vi.fn().mockResolvedValue({ id: `rec-${oldRawRes.insertId}` }),
      getJob: vi.fn().mockResolvedValue(null),
      getJobs: vi.fn().mockResolvedValue([]),
      pause: vi.fn().mockResolvedValue(undefined),
      isPaused: vi.fn().mockResolvedValue(true),
      resume: vi.fn().mockResolvedValue(undefined),
    } as any;
    const mockRedis = {
      set: vi.fn().mockResolvedValue("OK"),
      publish: vi.fn().mockResolvedValue(1),
    } as any;

    const tick = await runSchedulerTick(pool, mockQueue, mockRedis, tmpRoot);

    expect(mockQueue.resume).toHaveBeenCalledTimes(1);
    expect(mockQueue.pause).not.toHaveBeenCalled();
    expect(tick.enqueued).toBeGreaterThanOrEqual(1);

    const [rows] = await pool.query<any[]>("SELECT status FROM recordings WHERE id = ?", [
      oldRawRes.insertId,
    ]);
    expect(rows[0].status).toBe("QUEUED");
  });

  it("processRecordingTranscode refuses to create jobTmpDir or spawn ffmpeg at critical disk usage and reverts QUEUED -> RAW without incrementing attempts", async () => {
    mockDiskStats(97.0);

    const rawPath = path.join(tmpRoot, "raw", "q02_worker_guard.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(2048, 9));
    const [recRes] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, ended_at, raw_path, status, raw_size_bytes, attempts)
       VALUES (?, '2026-10-25 10:00:00', '2026-10-25 10:05:00', ?, 'QUEUED', 2048, 0)`,
      [testCamId, rawPath]
    );
    const recordingId = recRes.insertId;

    const mockExecutor = vi.fn();
    const publishedAlerts: any[] = [];
    const mockRedis = {
      publish: vi.fn().mockImplementation((channel: string, msg: string) => {
        if (channel === "system:alert") publishedAlerts.push(JSON.parse(msg));
        return Promise.resolve(1);
      }),
    } as any;

    const result = await processRecordingTranscode(recordingId, {
      pool,
      redis: mockRedis,
      tmpDir: path.join(tmpRoot, "tmp"),
      compressedDir: path.join(tmpRoot, "compressed"),
      managedByWorker: true,
      executor: mockExecutor,
    });

    expect(result.status).toBe("SKIPPED");
    expect(mockExecutor).not.toHaveBeenCalled();
    await expect(fsp.access(path.join(tmpRoot, "tmp", `rec_${recordingId}`))).rejects.toThrow();

    const [rows] = await pool.query<any[]>(
      "SELECT status, attempts FROM recordings WHERE id = ?",
      [recordingId]
    );
    expect(rows[0].status).toBe("RAW");
    expect(rows[0].attempts).toBe(0);
    expect(publishedAlerts.some((a) => a.type === "disk_watermark")).toBe(true);
  });

  it("runSchedulerTick at high watermark skips consolidation when freeBytes < 2 * maxHourGroupBytes", async () => {
    // 100 KB total, 10 KB free (90% used = high watermark), past-hour group = 16 KB (2 * 16 KB = 32 KB > 10 KB free)
    const bsize = 1024;
    vi.spyOn(fsp, "statfs").mockResolvedValue({
      type: 0,
      bsize,
      blocks: 100,
      bfree: 10,
      bavail: 10,
      files: 1000,
      ffree: 500,
    } as any);

    const frag1Path = path.join(tmpRoot, "raw", "q02_high_frag1.mp4");
    const frag2Path = path.join(tmpRoot, "raw", "q02_high_frag2.mp4");
    await fsp.writeFile(frag1Path, Buffer.alloc(8192, 1));
    await fsp.writeFile(frag2Path, Buffer.alloc(8192, 2));
    const [f1Res] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, ended_at, raw_path, status, raw_size_bytes)
       VALUES (?, '2026-10-26 12:10:00', '2026-10-26 12:15:00', ?, 'RAW', 8192)`,
      [testCamId, frag1Path]
    );
    const [f2Res] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, ended_at, raw_path, status, raw_size_bytes)
       VALUES (?, '2026-10-26 12:20:00', '2026-10-26 12:25:00', ?, 'RAW', 8192)`,
      [testCamId, frag2Path]
    );

    const mockQueue = {
      add: vi.fn().mockResolvedValue({ id: "rec-high" }),
      getJob: vi.fn().mockResolvedValue(null),
      getJobs: vi.fn().mockResolvedValue([]),
      pause: vi.fn().mockResolvedValue(undefined),
      isPaused: vi.fn().mockResolvedValue(false),
      resume: vi.fn().mockResolvedValue(undefined),
    } as any;
    const mockRedis = {
      set: vi.fn().mockResolvedValue("OK"),
      publish: vi.fn().mockResolvedValue(1),
    } as any;

    await runSchedulerTick(pool, mockQueue, mockRedis, tmpRoot);

    expect(mockQueue.pause).not.toHaveBeenCalled();
    const [fragRows] = await pool.query<any[]>(
      "SELECT id FROM recordings WHERE id IN (?, ?)",
      [f1Res.insertId, f2Res.insertId]
    );
    expect(fragRows).toHaveLength(2);
  });

  it("createTranscodeWorker reverts QUEUED job to RAW without incrementing attempts when disk is critical", async () => {
    mockDiskStats(97.5);

    const rawPath = path.join(tmpRoot, "raw", "q02_bullmq_worker_guard.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(2048, 10));
    const [recRes] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, ended_at, raw_path, status, raw_size_bytes, attempts)
       VALUES (?, '2026-10-25 10:00:00', '2026-10-25 10:05:00', ?, 'QUEUED', 2048, 0)`,
      [testCamId, rawPath]
    );
    const recordingId = recRes.insertId;

    const redis = getRedisClient();
    const queue = createTranscodeQueue(redis);
    const worker = createTranscodeWorker(pool, redis, undefined, { concurrency: 1, dataDir: tmpRoot });

    try {
      const completedPromise = new Promise<void>((resolve, reject) => {
        worker.on("completed", (job) => {
          if (job.data?.recordingId === recordingId) resolve();
        });
        worker.on("failed", (job, err) => {
          if (job?.data?.recordingId === recordingId) reject(err);
        });
      });

      await queue.add(
        "transcode",
        { recordingId, cameraId: testCamId, rawPath },
        { jobId: `rec-${recordingId}`, removeOnComplete: true, removeOnFail: false }
      );
      await completedPromise;

      const [rows] = await pool.query<any[]>(
        "SELECT status, attempts FROM recordings WHERE id = ?",
        [recordingId]
      );
      expect(rows[0].status).toBe("RAW");
      expect(rows[0].attempts).toBe(0);
    } finally {
      await worker.close().catch(() => {});
      const leftover = await queue.getJob(`rec-${recordingId}`).catch(() => null);
      if (leftover) await leftover.remove().catch(() => {});
      await queue.close().catch(() => {});
    }
  });
});


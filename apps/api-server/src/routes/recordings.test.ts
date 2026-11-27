import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import request from "supertest";
import path from "node:path";
import fsp from "node:fs/promises";
import { createApp } from "../app.js";
import { getDbPool, closeDbPool } from "../db/connection.js";
import * as dbConnection from "../db/connection.js";
import * as redisClient from "../redis/client.js";
import { InMemoryConfigAdapter, MysqlRedisConfigAdapter, systemConfigStore } from "../config/store.js";
import { closeRedisClients, getRedisClient } from "../redis/client.js";
import { closeTranscodeQueue } from "../transcode/queue-singleton.js";
import { hashPassword, generateTokens } from "../auth/service.js";

describe("Gate G3.8: Recordings Stream Endpoint (Range 206, 401 Unauth, Traversal Rejected)", () => {
  const app = createApp();
  const pool = getDbPool();

  let adminToken: string;
  let testCamId: number;
  let validRecId: number;
  let traversalRecId: number;
  let inProgressRecId: number;
  let missingFileRecId: number;
  const rawBaseDir = path.resolve(process.env.RAW_DIR || "data/raw");
  const dummyFilePath = path.join(rawBaseDir, "stream_test_dummy.mp4");
  const inProgressFilePath = path.join(rawBaseDir, "stream_test_in_progress.mp4");
  const dummyFileSize = 2048; // 2 KB

  beforeAll(async () => {
    // Clean leftovers from a previous interrupted run before seeding unique rows.
    await pool.query(
      "DELETE r FROM recordings r JOIN cameras c ON c.id = r.camera_id WHERE c.name = 'Stream Test Cam'"
    );
    await pool.query("DELETE FROM cameras WHERE name = 'Stream Test Cam'");

    // 1. Ensure test directory exists and create dummy file
    await fsp.mkdir(path.dirname(dummyFilePath), { recursive: true });
    const buffer = Buffer.alloc(dummyFileSize, "A");
    await fsp.writeFile(dummyFilePath, buffer);
    await fsp.writeFile(inProgressFilePath, buffer);

    // 2. Seed admin user
    await pool.query("DELETE FROM users WHERE username = 'rec_test_admin'");
    const hashed = await hashPassword("AdminPass123!");
    const [userRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES ('rec_test_admin', ?, 'admin')",
      [hashed]
    );
    const tokens = await generateTokens({
      userId: userRes.insertId,
      username: "rec_test_admin",
      role: "admin",
    });
    adminToken = tokens.accessToken;

    // 3. Seed test camera
    const [camRes] = await pool.query<any>(
      `INSERT INTO cameras (name, rtsp_url_enc, rtsp_host, enabled, active_yolo_classes)
       VALUES ('Stream Test Cam', 0x1234, '127.0.0.1:554', 1, '[]')`
    );
    testCamId = camRes.insertId;

    // 4. Seed valid recording pointing to dummy file
    const [validRecRes] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, raw_path, status)
       VALUES (?, NOW(3), ?, 'RAW')`,
      [testCamId, dummyFilePath]
    );
    validRecId = validRecRes.insertId;

    // 5. Seed malicious recording pointing outside allowed directory
    const traversalPath = path.resolve("temp_traversal_test.txt");
    const [travRecRes] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, raw_path, status)
       VALUES (?, NOW(3), ?, 'RAW')`,
      [testCamId, traversalPath]
    );
    traversalRecId = travRecRes.insertId;

    // 6. Seed an in-progress recording (must never be served)
    const [inProgressRes] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, raw_path, status)
       VALUES (?, NOW(3), ?, 'RECORDING')`,
      [testCamId, inProgressFilePath]
    );
    inProgressRecId = inProgressRes.insertId;

    // 7. Seed a finished recording whose file no longer exists
    const missingPath = path.join(rawBaseDir, "stream_test_missing.mp4");
    const [missingRes] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, raw_path, status)
       VALUES (?, NOW(3), ?, 'COMPLETED')`,
      [testCamId, missingPath]
    );
    missingFileRecId = missingRes.insertId;
  });

  afterAll(async () => {
    try {
      await fsp.unlink(dummyFilePath);
    } catch {}
    try {
      await fsp.unlink(inProgressFilePath);
    } catch {}
    await pool.query("DELETE FROM recordings WHERE camera_id = ?", [testCamId]);
    await pool.query("DELETE FROM cameras WHERE id = ?", [testCamId]);
    await pool.query("DELETE FROM users WHERE username = 'rec_test_admin'");
  });

  it("item 1: unauthenticated request to stream endpoint is rejected with 401 Unauthorized", async () => {
    const res = await request(app).get(`/api/recordings/${validRecId}/stream`);
    expect(res.status).toBe(401);
  });

  it("item 2: path traversal attempts are rejected with 403 Forbidden", async () => {
    const res = await request(app)
      .get(`/api/recordings/${traversalRecId}/stream`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("Access denied: file outside permitted storage path");
  });

  it("item 3: HTTP Range request returns 206 Partial Content with proper byte slicing", async () => {
    const rangeHeader = "bytes=100-599"; // 500 bytes requested
    const res = await request(app)
      .get(`/api/recordings/${validRecId}/stream`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("Range", rangeHeader);

    expect(res.status).toBe(206);
    expect(res.headers["content-range"]).toBe(`bytes 100-599/${dummyFileSize}`);
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["content-length"]).toBe("500");
    expect(res.headers["content-type"]).toBe("video/mp4");
    expect(res.body.length).toBe(500);
  });

  it("item 4: full stream request without Range header returns 200 OK with full file", async () => {
    const res = await request(app)
      .get(`/api/recordings/${validRecId}/stream`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.headers["content-length"]).toBe(String(dummyFileSize));
    expect(res.headers["content-type"]).toBe("video/mp4");
    expect(res.body.length).toBe(dummyFileSize);
  });

  it("item 5: an in-progress recording is rejected with 409 Conflict", async () => {
    const res = await request(app)
      .get(`/api/recordings/${inProgressRecId}/stream`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("still in progress");
  });

  it("item 6: list marks only finished recordings with an existing file as playable", async () => {
    const res = await request(app)
      .get(`/api/recordings?camera_id=${testCamId}&limit=100`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    const byId = new Map(res.body.recordings.map((r: any) => [r.id, r]));

    expect(byId.get(validRecId)).toMatchObject({
      playable: true,
      has_raw: true,
      has_compressed: false,
    });
    expect(byId.get(inProgressRecId)).toMatchObject({ playable: false, has_raw: true });
    expect(byId.get(missingFileRecId)).toMatchObject({ playable: false, has_raw: false });
    expect(byId.get(traversalRecId)).toMatchObject({ playable: false, has_raw: false });

    for (const rec of res.body.recordings) {
      expect(rec).not.toHaveProperty("raw_path");
      expect(rec).not.toHaveProperty("compressed_path");
    }
  });

  it("item 7: admin can toggle and read the global recording state", async () => {
    try {
      const off = await request(app)
        .put("/api/recordings/recording-state")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ enabled: false });
      expect(off.status).toBe(200);
      expect(off.body.enabled).toBe(false);
      expect(typeof off.body.recorder_acknowledged).toBe("boolean");
      expect(Array.isArray(off.body.active_recording_camera_ids)).toBe(true);
      expect(off.body.active_recording_camera_ids).toEqual([]);

      const read = await request(app)
        .get("/api/recordings/recording-state")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(read.status).toBe(200);
      expect(read.body.enabled).toBe(false);
      expect(Array.isArray(read.body.active_recording_camera_ids)).toBe(true);
      expect(read.body.active_recording_camera_ids).toEqual([]);
    } finally {
      const on = await request(app)
        .put("/api/recordings/recording-state")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ enabled: true });
      expect(on.status).toBe(200);
      expect(typeof on.body.recorder_acknowledged).toBe("boolean");
    }
  });

  it("item 8: recording-state reports active_recording_camera_ids only when recorder heartbeat is live and camera is enabled", async () => {
    const redis = getRedisClient();
    const prevHeartbeat = await redis.get("recorder:heartbeat");
    const [activeRecCamRes] = await pool.query<any>(
      `INSERT INTO cameras (name, rtsp_url_enc, rtsp_host, enabled, active_yolo_classes)
       VALUES ('Active Rec State Cam', 0x1234, '127.0.0.1:554', 1, '[]')`
    );
    const activeRecCamId = Number(activeRecCamRes.insertId);
    const [disabledCamRes] = await pool.query<any>(
      `INSERT INTO cameras (name, rtsp_url_enc, rtsp_host, enabled, active_yolo_classes)
       VALUES ('Disabled Rec State Cam', 0x1234, '127.0.0.1:554', 0, '[]')`
    );
    const disabledCamId = Number(disabledCamRes.insertId);
    const segPathA = path.join(rawBaseDir, `rec_state_${activeRecCamId}.mp4`);
    const segPathB = path.join(rawBaseDir, `rec_state_${disabledCamId}.mp4`);

    try {
      await pool.query(
        `INSERT INTO recordings (camera_id, started_at, raw_path, status)
         VALUES (?, UTC_TIMESTAMP(3), ?, 'RECORDING'), (?, UTC_TIMESTAMP(3), ?, 'RECORDING')`,
        [activeRecCamId, segPathA, disabledCamId, segPathB]
      );

      // Without heartbeat, active list must stay empty so stale rows don't lie
      await redis.del("recorder:heartbeat");
      const noHb = await request(app)
        .get("/api/recordings/recording-state")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(noHb.status).toBe(200);
      expect(noHb.body.recorder_online).toBe(false);
      expect(noHb.body.active_recording_camera_ids).toEqual([]);

      // With live heartbeat, enabled camera appears and disabled camera is filtered out
      await redis.set("recorder:heartbeat", String(Date.now()), "EX", 30);
      const withHb = await request(app)
        .get("/api/recordings/recording-state")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(withHb.status).toBe(200);
      expect(withHb.body.recorder_online).toBe(true);
      expect(withHb.body.active_recording_camera_ids).toContain(activeRecCamId);
      expect(withHb.body.active_recording_camera_ids).not.toContain(disabledCamId);
    } finally {
      await pool.query("DELETE FROM recordings WHERE camera_id IN (?, ?)", [
        activeRecCamId,
        disabledCamId,
      ]);
      await pool.query("DELETE FROM cameras WHERE id IN (?, ?)", [activeRecCamId, disabledCamId]);
      if (prevHeartbeat !== null) {
        await redis.set("recorder:heartbeat", prevHeartbeat, "EX", 30);
      } else {
        await redis.del("recorder:heartbeat");
      }
    }
  });
});

describe("Task 1.2 (Q-02): Critical disk admission on requeue route & removed trigger-probe 404", () => {
  const app = createApp();
  const pool = getDbPool();

  let adminToken: string;
  let testCamId: number;
  let rawRecId: number;
  const rawBaseDir = path.resolve(process.env.RAW_DIR || "data/raw");
  const dummyFilePath = path.join(rawBaseDir, "q02_route_test_raw.mp4");

  beforeAll(async () => {
    await fsp.mkdir(rawBaseDir, { recursive: true });
    await fsp.writeFile(dummyFilePath, Buffer.alloc(2048, "B"));

    await pool.query("DELETE FROM users WHERE username = 'q02_route_admin'");
    const hashed = await hashPassword("AdminPass123!");
    const [userRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES ('q02_route_admin', ?, 'admin')",
      [hashed]
    );
    const tokens = await generateTokens({
      userId: userRes.insertId,
      username: "q02_route_admin",
      role: "admin",
    });
    adminToken = tokens.accessToken;

    const [camRes] = await pool.query<any>(
      `INSERT INTO cameras (name, rtsp_url_enc, rtsp_host, enabled, active_yolo_classes)
       VALUES ('Q02 Route Cam', 0x1234, '127.0.0.1:554', 1, '[]')`
    );
    testCamId = camRes.insertId;

    const [recRes] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, started_at, ended_at, raw_path, status, attempts)
       VALUES (?, DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 2 HOUR), DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 HOUR), ?, 'RAW', 0)`,
      [testCamId, dummyFilePath]
    );
    rawRecId = recRes.insertId;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const q = await import("../transcode/queue-singleton.js").then((m) => m.getTranscodeQueue());
    const job = await q.getJob(`rec-${rawRecId}`).catch(() => null);
    if (job) await job.remove().catch(() => {});
    await pool.query("UPDATE recordings SET status = 'RAW', attempts = 0 WHERE id = ?", [rawRecId]);
  });

  afterAll(async () => {
    await fsp.unlink(dummyFilePath).catch(() => {});
    await pool.query("DELETE FROM recordings WHERE camera_id = ?", [testCamId]);
    await pool.query("DELETE FROM cameras WHERE id = ?", [testCamId]);
    await pool.query("DELETE FROM users WHERE username = 'q02_route_admin'");
  });

  function mockCriticalDisk(usedPct = 96.2) {
    const bsize = 4096;
    const blocks = 1_000_000;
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

  it("POST /api/recordings/:id/requeue returns 409 DISK_CRITICAL_WATERMARK and leaves recording RAW", async () => {
    mockCriticalDisk(96.2);

    const res = await request(app)
      .post(`/api/recordings/${rawRecId}/requeue`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("DISK_CRITICAL_WATERMARK");
    expect(res.body.criticalWatermarkPct).toBeTypeOf("number");
    expect(res.body.usagePct).toBeGreaterThanOrEqual(res.body.criticalWatermarkPct);

    const [rows] = await pool.query<any[]>("SELECT status FROM recordings WHERE id = ?", [rawRecId]);
    expect(rows[0].status).toBe("RAW");
  });

  it("POST /api/stats/trigger-probe returns 404 after VMAF telemetry route removal", async () => {
    const res = await request(app)
      .post("/api/stats/trigger-probe")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ cameraId: testCamId });

    expect(res.status).toBe(404);
  });

  it("POST /api/recordings/:id/requeue succeeds when disk usage is below critical watermark", async () => {
    mockCriticalDisk(50.0);

    const res = await request(app)
      .post(`/api/recordings/${rawRecId}/requeue`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, status: "QUEUED" });

    const [rows] = await pool.query<any[]>("SELECT status FROM recordings WHERE id = ?", [rawRecId]);
    expect(rows[0].status).toBe("QUEUED");
  });
});

describe("Task 3.2 (Q-08): GET /api/recordings deterministic pagination tie-breaking", () => {
  const app = createApp();
  const pool = getDbPool();

  let viewerToken: string;
  let testCamId: number;
  let recordingIds: number[] = [];

  beforeAll(async () => {
    await pool.query(
      "DELETE r FROM recordings r JOIN cameras c ON c.id = r.camera_id WHERE c.name = 'Recordings Q08 Test Cam'"
    );
    await pool.query("DELETE FROM cameras WHERE name = 'Recordings Q08 Test Cam'");
    await pool.query("DELETE FROM users WHERE username = 'rec_q08_viewer'");

    const hashed = await hashPassword("ViewerPass123!");
    const [userRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES ('rec_q08_viewer', ?, 'viewer')",
      [hashed]
    );
    viewerToken = (
      await generateTokens({
        userId: userRes.insertId,
        username: "rec_q08_viewer",
        role: "viewer",
      })
    ).accessToken;

    const [camRes] = await pool.query<any>(
      `INSERT INTO cameras (name, rtsp_url_enc, rtsp_host, enabled, active_yolo_classes)
       VALUES ('Recordings Q08 Test Cam', 0x1234, '127.0.0.1:554', 1, '[]')`
    );
    testCamId = camRes.insertId;

    const identicalStartedAt = "2026-11-20 12:00:00.000";
    const inserted: number[] = [];
    for (let i = 0; i < 3; i++) {
      const rawPath = path.resolve(process.env.RAW_DIR || "data/raw", `q08_tie_${testCamId}_${i}.mp4`);
      const [recRes] = await pool.query<any>(
        `INSERT INTO recordings (camera_id, started_at, raw_path, status)
         VALUES (?, ?, ?, 'RAW')`,
        [testCamId, identicalStartedAt, rawPath]
      );
      inserted.push(Number(recRes.insertId));
    }
    recordingIds = inserted;
  });

  afterAll(async () => {
    await pool.query("DELETE FROM recordings WHERE camera_id = ?", [testCamId]);
    await pool.query("DELETE FROM cameras WHERE id = ?", [testCamId]);
    await pool.query("DELETE FROM users WHERE username = 'rec_q08_viewer'");
    await closeTranscodeQueue();
    await closeRedisClients();
    await closeDbPool();
  });

  it("paginates recordings with identical started_at deterministically using id DESC tie-breaker", async () => {
    const p1 = await request(app)
      .get(`/api/recordings?camera_id=${testCamId}&limit=1&page=1`)
      .set("Authorization", `Bearer ${viewerToken}`);
    const p2 = await request(app)
      .get(`/api/recordings?camera_id=${testCamId}&limit=1&page=2`)
      .set("Authorization", `Bearer ${viewerToken}`);
    const p3 = await request(app)
      .get(`/api/recordings?camera_id=${testCamId}&limit=1&page=3`)
      .set("Authorization", `Bearer ${viewerToken}`);

    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);
    expect(p3.status).toBe(200);

    expect(p1.body.total).toBe(3);
    expect(p1.body.recordings).toHaveLength(1);
    expect(p2.body.recordings).toHaveLength(1);
    expect(p3.body.recordings).toHaveLength(1);

    const pageIds = [
      p1.body.recordings[0].id,
      p2.body.recordings[0].id,
      p3.body.recordings[0].id,
    ];
    expect(new Set(pageIds).size).toBe(3);
    expect(pageIds).toEqual([...recordingIds].sort((a, b) => b - a));
  });
});

describe("Finding #3: Playback & Download Gate during VERIFYING (unit-mocked)", () => {
  const app = createApp();
  const rawBaseDir = path.resolve(process.env.RAW_DIR || "data/raw");
  const compBaseDir = path.resolve(process.env.COMPRESSED_DIR || "data/compressed");
  const rawFile = path.join(rawBaseDir, "finding3_raw_test.mp4");
  const partialFile = path.join(compBaseDir, "finding3_comp_test.mp4.partial");
  const cleanCompFile = path.join(compBaseDir, "finding3_comp_test.mp4");
  const rawPayload = Buffer.from("RAW_VIDEO_BYTES_123456");
  const compPayload = Buffer.from("COMPRESSED_BYTES_99999");

  let viewerToken: string;

  beforeAll(async () => {
    await fsp.mkdir(rawBaseDir, { recursive: true });
    await fsp.mkdir(compBaseDir, { recursive: true });
    await fsp.writeFile(rawFile, rawPayload);
    await fsp.writeFile(partialFile, compPayload);
    await fsp.writeFile(cleanCompFile, compPayload);
    systemConfigStore.setPersistence(new InMemoryConfigAdapter());
    vi.spyOn(redisClient, "getRedisClient").mockReturnValue({
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue("OK"),
      sadd: vi.fn().mockResolvedValue(1),
      expire: vi.fn().mockResolvedValue(1),
    } as any);
    const tokens = await generateTokens({
      userId: 9001,
      username: "finding3_viewer",
      role: "viewer",
    });
    viewerToken = tokens.accessToken;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    systemConfigStore.setPersistence(new MysqlRedisConfigAdapter());
  });

  afterAll(async () => {
    await fsp.unlink(rawFile).catch(() => {});
    await fsp.unlink(partialFile).catch(() => {});
    await fsp.unlink(cleanCompFile).catch(() => {});
  });

  function mockRecordingsDb(rows: any[]) {
    systemConfigStore.setPersistence(new InMemoryConfigAdapter());
    vi.spyOn(redisClient, "getRedisClient").mockReturnValue({
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue("OK"),
    } as any);
    vi.spyOn(dbConnection, "getDbPool").mockReturnValue({
      query: vi.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes("SELECT COUNT(*) as total FROM recordings")) {
          return [[{ total: rows.length }], []];
        }
        if (sql.includes("FROM recordings WHERE id = ?")) {
          const id = Number(params[0]);
          const found = rows.filter((r) => r.id === id);
          return [found, []];
        }
        if (sql.includes("FROM recordings WHERE")) {
          return [rows, []];
        }
        if (sql.includes("FROM recording_chunks") || sql.includes("FROM vmaf_probe_logs")) {
          return [[], []];
        }
        return [[], []];
      }),
    } as any);
  }

  it("hides compressed_path and reports has_compressed=false during VERIFYING, falling back to RAW on /stream and /download", async () => {
    const verifyingRow = {
      id: 501,
      camera_id: 1,
      started_at: "2026-11-27T10:00:00.000Z",
      status: "VERIFYING",
      raw_path: rawFile,
      compressed_path: partialFile,
    };
    const verifyingCleanNameRow = {
      id: 502,
      camera_id: 1,
      started_at: "2026-11-27T10:05:00.000Z",
      status: "VERIFYING",
      raw_path: rawFile,
      compressed_path: cleanCompFile,
    };
    const completedPartialRow = {
      id: 503,
      camera_id: 1,
      started_at: "2026-11-27T10:10:00.000Z",
      status: "COMPLETED",
      raw_path: rawFile,
      compressed_path: partialFile,
    };
    const completedCleanRow = {
      id: 504,
      camera_id: 1,
      started_at: "2026-11-27T10:15:00.000Z",
      status: "COMPLETED",
      raw_path: rawFile,
      compressed_path: cleanCompFile,
    };

    mockRecordingsDb([verifyingRow, verifyingCleanNameRow, completedPartialRow, completedCleanRow]);

    // 1. Listing gates has_compressed
    const listRes = await request(app)
      .get("/api/recordings")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(listRes.status).toBe(200);
    const byId = new Map<number, any>(listRes.body.recordings.map((r: any) => [r.id, r]));
    expect(byId.get(501)).toMatchObject({ has_raw: true, has_compressed: false, playable: true });
    expect(byId.get(502)).toMatchObject({ has_raw: true, has_compressed: false, playable: true });
    expect(byId.get(503)).toMatchObject({ has_raw: true, has_compressed: false, playable: true });
    expect(byId.get(504)).toMatchObject({ has_raw: true, has_compressed: true, playable: true });

    // 2. Detail endpoint gates has_compressed
    const detailRes = await request(app)
      .get("/api/recordings/501")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.has_compressed).toBe(false);
    expect(detailRes.body.has_raw).toBe(true);

    // 3. Stream during VERIFYING falls back to RAW even when mode=compressed
    const streamDefault = await request(app)
      .get("/api/recordings/501/stream")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(streamDefault.status).toBe(200);
    expect(Buffer.from(streamDefault.body).toString()).toBe(rawPayload.toString());

    const streamCompMode = await request(app)
      .get("/api/recordings/502/stream?mode=compressed")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(streamCompMode.status).toBe(200);
    expect(Buffer.from(streamCompMode.body).toString()).toBe(rawPayload.toString());

    // 4. Download during VERIFYING falls back to RAW even when mode=compressed
    const dlRes = await request(app)
      .get("/api/recordings/501/download?mode=compressed")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(dlRes.status).toBe(200);
    expect(Buffer.from(dlRes.body).toString()).toBe(rawPayload.toString());

    // 5. Completed with clean compressed_path serves compressed
    const streamCompleted = await request(app)
      .get("/api/recordings/504/stream")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(streamCompleted.status).toBe(200);
    expect(Buffer.from(streamCompleted.body).toString()).toBe(compPayload.toString());
  });
});

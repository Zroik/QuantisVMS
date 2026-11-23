import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { getDbPool, closeDbPool } from "../db/connection.js";
import { getRedisClient, getRedisSubClient, closeRedisClients } from "../redis/client.js";
import { hashPassword, generateTokens } from "../auth/service.js";
import { deriveCredentialKey, decryptRtspUrl } from "../crypto/credentials.js";
import {
  CameraProvisioningService,
  PROJECTION_PENDING_SET_KEY,
  clearInMemoryPendingProjections,
  type MediaRelayPort,
} from "../cameras/provisioning.service.js";

describe("Gates G3.3 & G3.4: Cameras API, Encryption, and Toggle Recomputation", () => {
  const app = createApp();
  const pool = getDbPool();
  const redis = getRedisClient();

  let adminToken: string;
  let viewerToken: string;
  let testCamId: number;
  const rawRtspUrl = "rtsp://admin:CameraSecretPass123@192.168.1.100:554/Streaming/Channels/101";

  beforeAll(async () => {
    // Seed admin and viewer users
    await pool.query("DELETE FROM users WHERE username IN ('cam_test_admin', 'cam_test_viewer')");
    const hashed = await hashPassword("AdminPass123!");
    const [userRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES ('cam_test_admin', ?, 'admin')",
      [hashed]
    );
    const [viewerRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES ('cam_test_viewer', ?, 'viewer')",
      [hashed]
    );
    const tokens = await generateTokens({
      userId: userRes.insertId,
      username: "cam_test_admin",
      role: "admin",
    });
    const viewerTokens = await generateTokens({
      userId: viewerRes.insertId,
      username: "cam_test_viewer",
      role: "viewer",
    });
    adminToken = tokens.accessToken;
    viewerToken = viewerTokens.accessToken;
  });

  afterAll(async () => {
    if (testCamId) {
      await pool.query("DELETE FROM cameras WHERE id = ?", [testCamId]);
      await redis.del(`cam:${testCamId}:classes`, `cam:${testCamId}:conf`, `cam:${testCamId}:rev`);
    }
    await pool.query("DELETE FROM users WHERE username IN ('cam_test_admin', 'cam_test_viewer')");
    await closeDbPool();
    await closeRedisClients();
  });

  it("G3.3: creates camera, stores encrypted ciphertext in DB, returns masked RTSP URL without credentials", async () => {
    const res = await request(app)
      .post("/api/cameras")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Hikvision CCTV Test",
        rtsp_url: rawRtspUrl,
        confidence_threshold: 0.35,
        target_vmaf: 85.0,
        target_vmaf_p25: 81.0,
      });

    expect(res.status).toBe(201);
    testCamId = res.body.id;
    expect(testCamId).toBeGreaterThan(0);

    // Verify response never contains unmasked credentials
    expect(res.text).not.toContain("CameraSecretPass123");
    expect(res.body.rtsp_url).toBe("rtsp://***:***@192.168.1.100:554/Streaming/Channels/101");
    expect(res.body.rtsp_host).toBe("192.168.1.100:554");

    // Inspect DB table directly: DB column rtsp_url_enc must hold ciphertext, not plaintext
    const [dbRows] = await pool.query<any[]>(
      "SELECT rtsp_url_enc FROM cameras WHERE id = ?",
      [testCamId]
    );
    expect(dbRows.length).toBe(1);
    const encBuf = Buffer.from(dbRows[0].rtsp_url_enc);
    expect(encBuf.toString("utf-8")).not.toContain("CameraSecretPass123");
    expect(encBuf.toString("utf-8")).not.toContain("rtsp://");

    // Decrypting with server key reconstructs original URL
    const key = deriveCredentialKey();
    const decrypted = decryptRtspUrl(encBuf, key);
    expect(decrypted).toBe(rawRtspUrl);
  });

  it("G3.4: PUT /api/cameras/:id/classes rejects invalid class IDs with 400 Bad Request", async () => {
    // Out-of-range class ID 80
    const res1 = await request(app)
      .put(`/api/cameras/${testCamId}/classes`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ custom_class_ids: [0, 80] });

    expect(res1.status).toBe(400);
    expect(res1.body.error).toContain("must be an integer between 0 and 79");

    // Negative class ID
    const res2 = await request(app)
      .put(`/api/cameras/${testCamId}/classes`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ custom_class_ids: [-1] });

    expect(res2.status).toBe(400);
    expect(res2.body.error).toContain("must be an integer between 0 and 79");
  });

  it("G3.4: PUT /api/cameras/:id/classes recomputes active IDs, updates Redis keys, and publishes to ai:toggle", async () => {
    const subRedis = getRedisSubClient();
    let publishedMessage: any = null;

    await subRedis.subscribe("ai:toggle");
    const onMessage = (channel: string, message: string) => {
      if (channel === "ai:toggle") {
        publishedMessage = JSON.parse(message);
      }
    };
    subRedis.on("message", onMessage);

    // Toggle: preset group 'vehicles' [1,2,3,5,7] and 'person' [0], plus custom classes [14, 15] (bird, cat)
    const res = await request(app)
      .put(`/api/cameras/${testCamId}/classes`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        preset_groups: { person: true, vehicles: true },
        custom_class_ids: [14, 15],
        confidence_threshold: 0.42,
      });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.resolved_active_ids).toEqual([0, 1, 2, 3, 5, 7, 14, 15]);
    expect(res.body.confidence_threshold).toBe(0.42);
    expect(res.body.rev).toBeGreaterThan(0);

    // Verify Redis keys
    const redisClasses = await redis.get(`cam:${testCamId}:classes`);
    expect(redisClasses).toBe(JSON.stringify([0, 1, 2, 3, 5, 7, 14, 15]));

    const redisConf = await redis.get(`cam:${testCamId}:conf`);
    expect(redisConf).toBe("0.42");

    // Wait briefly for pubsub delivery
    await new Promise((r) => setTimeout(r, 100));
    expect(publishedMessage).toBeDefined();
    expect(publishedMessage.camera_id).toBe(testCamId);
    expect(publishedMessage.resolved_active_ids).toEqual([0, 1, 2, 3, 5, 7, 14, 15]);
    expect(publishedMessage.confidence_threshold).toBe(0.42);
    expect(publishedMessage.rev).toBe(res.body.rev);

    subRedis.off("message", onMessage);
    await subRedis.unsubscribe("ai:toggle");
  });

  it("GET /api/yolo/classes returns 80 COCO classes with id, name, and group", async () => {
    const res = await request(app)
      .get("/api/yolo/classes")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(80);
    expect(res.body.classes.length).toBe(80);
    const person = res.body.classes.find((c: any) => c.id === 0);
    expect(person).toEqual({ id: 0, name: "person", group: "person" });
  });

  it("D-009 & HIGH-16: splits camera transactionally, guards child slice deletion, soft-archives by default, restores, and purges", async () => {
    const splitRes = await request(app)
      .post(`/api/cameras/${testCamId}/split`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ split_count: 2 });
    expect(splitRes.status).toBe(200);

    const listRes = await request(app)
      .get("/api/cameras")
      .set("Authorization", `Bearer ${adminToken}`);
    const child = listRes.body.find((c: any) => c.parent_camera_id === testCamId);
    expect(child).toBeDefined();

    // Direct delete on child slice is rejected with 400
    const childDel = await request(app)
      .delete(`/api/cameras/${child.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(childDel.status).toBe(400);

    // Default DELETE soft-archives parent + child slice
    const archiveRes = await request(app)
      .delete(`/api/cameras/${testCamId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.purged).toBe(false);

    const activeList = await request(app)
      .get("/api/cameras")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(activeList.body.find((c: any) => c.id === testCamId)).toBeUndefined();

    const archivedList = await request(app)
      .get("/api/cameras?include_archived=true")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archivedList.body.find((c: any) => c.id === testCamId)?.archived_at).toBeTruthy();

    // Restore brings camera back
    const restoreRes = await request(app)
      .post(`/api/cameras/${testCamId}/restore`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(restoreRes.status).toBe(200);

    // Explicit purge via ?purgeMedia=true deletes parent + child slice rows
    const purgeRes = await request(app)
      .delete(`/api/cameras/${testCamId}?purgeMedia=true`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(purgeRes.status).toBe(200);
    expect(purgeRes.body.purged).toBe(true);
    testCamId = 0;
  });

  it("P2.1 & P5.1: rejects unknown JSON fields via .strict() and defaults target_vmaf overrides to null", async () => {
    const strictRes = await request(app)
      .post("/api/cameras")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Unknown Field Cam",
        rtsp_url: rawRtspUrl,
        unexpected_extra: 123,
      });
    expect(strictRes.status).toBe(400);

    const createRes = await request(app)
      .post("/api/cameras")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Global Policy Cam",
        rtsp_url: rawRtspUrl,
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.target_vmaf).toBeNull();
    expect(createRes.body.target_vmaf_p25).toBeNull();
    expect(createRes.body.preferred_encoder).toBeNull();

    await request(app)
      .delete(`/api/cameras/${createRes.body.id}?purgeMedia=true`)
      .set("Authorization", `Bearer ${adminToken}`);
  });

  it("SEC-001 (D-013): returns 404 to viewer for archived camera detail and stream-ticket while allowing admin detail", async () => {
    const createRes = await request(app)
      .post("/api/cameras")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "SEC001 Archive Isolation Cam",
        rtsp_url: rawRtspUrl,
      });
    expect(createRes.status).toBe(201);
    const camId = Number(createRes.body.id);

    try {
      const archiveRes = await request(app)
        .post(`/api/cameras/${camId}/archive`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(archiveRes.status).toBe(200);

      const viewerDetail = await request(app)
        .get(`/api/cameras/${camId}`)
        .set("Authorization", `Bearer ${viewerToken}`);
      expect(viewerDetail.status).toBe(404);
      expect(viewerDetail.body).toEqual({ error: "Camera not found" });

      const adminDetail = await request(app)
        .get(`/api/cameras/${camId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(adminDetail.status).toBe(200);
      expect(adminDetail.body.archived_at).not.toBeNull();

      const viewerTicket = await request(app)
        .post(`/api/cameras/${camId}/stream-ticket`)
        .set("Authorization", `Bearer ${viewerToken}`);
      expect(viewerTicket.status).toBe(404);
      expect(viewerTicket.body).toEqual({ error: "Camera not found" });

      const adminTicket = await request(app)
        .post(`/api/cameras/${camId}/stream-ticket`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(adminTicket.status).toBe(409);
    } finally {
      await request(app)
        .delete(`/api/cameras/${camId}?purgeMedia=true`)
        .set("Authorization", `Bearer ${adminToken}`);
    }
  });
});

describe("Q-03: Camera Provisioning and Lifecycle Projection Consistency", () => {
  const app = createApp();
  let pool: ReturnType<typeof getDbPool>;
  let redis: ReturnType<typeof getRedisClient>;

  let adminToken: string;
  const createdCamIds: number[] = [];
  const rawRtspUrl = "rtsp://admin:ProjTestPass99@192.168.1.201:554/Streaming/Channels/101";

  beforeAll(async () => {
    pool = getDbPool();
    redis = getRedisClient();
    clearInMemoryPendingProjections();
    await pool.query("DELETE FROM users WHERE username = 'cam_q03_admin'");
    const hashed = await hashPassword("AdminPass123!");
    const [userRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES ('cam_q03_admin', ?, 'admin')",
      [hashed]
    );
    const tokens = await generateTokens({
      userId: userRes.insertId,
      username: "cam_q03_admin",
      role: "admin",
    });
    adminToken = tokens.accessToken;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    clearInMemoryPendingProjections();
    for (const cid of createdCamIds) {
      await pool.query("DELETE FROM cameras WHERE parent_camera_id = ?", [cid]).catch(() => { });
      await pool.query("DELETE FROM cameras WHERE id = ?", [cid]).catch(() => { });
      await redis
        .del(
          `cam:${cid}:rtsp_url`,
          `cam:${cid}:classes`,
          `cam:${cid}:conf`,
          `cam:${cid}:rev`
        )
        .catch(() => { });
      await redis.srem(PROJECTION_PENDING_SET_KEY, String(cid)).catch(() => { });
    }
    await pool.query("DELETE FROM users WHERE username = 'cam_q03_admin'").catch(() => { });
    await closeDbPool();
    await closeRedisClients();
  });

  it("converges MediaRelayPort false -> true across createCamera, updateCamera retry, and reconcileCameraProjections", async () => {
    let relayShouldSucceed = false;
    const syncCalls: number[] = [];
    const relayStub: MediaRelayPort = {
      syncCamera: vi.fn(async (camId: number) => {
        syncCalls.push(camId);
        return relayShouldSucceed;
      }),
      removeCamera: vi.fn(async () => true),
    };

    const service = new CameraProvisioningService(pool, redis, relayStub);
    const created = await service.createCamera({
      name: "Q03 Relay Retry Cam",
      rtsp_url: rawRtspUrl,
      enabled: true,
    });
    createdCamIds.push(created.camera.id);

    expect(created.synced).toBe(false);
    expect(created.warnings.length).toBeGreaterThan(0);
    expect(await redis.sismember(PROJECTION_PENDING_SET_KEY, String(created.camera.id))).toBe(1);

    // Subsequent updateCamera on an already-enabled camera retries MediaMTX sync even without rtsp_url change
    relayShouldSucceed = true;
    const updated = await service.updateCamera(created.camera.id, {
      name: "Q03 Relay Retry Cam Renamed",
    });
    expect(updated.synced).toBe(true);
    expect(updated.warnings).toEqual([]);
    expect(syncCalls.filter((id) => id === created.camera.id).length).toBeGreaterThanOrEqual(2);
    expect(await redis.sismember(PROJECTION_PENDING_SET_KEY, String(created.camera.id))).toBe(0);

    // Also verify HTTP POST /api/cameras returns 201 with warning & projection_synced: false when MediaMTX is unreachable
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:9997"));
    const httpCreate = await request(app)
      .post("/api/cameras")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Q03 HTTP Relay Fail Cam",
        rtsp_url: rawRtspUrl,
      });
    fetchSpy.mockRestore();

    expect(httpCreate.status).toBe(201);
    createdCamIds.push(httpCreate.body.id);
    expect(httpCreate.body.projection_synced).toBe(false);
    expect(typeof httpCreate.body.warning).toBe("string");
    expect(httpCreate.body.warning.length).toBeGreaterThan(0);

    // reconcileCameraProjections drains pending IDs when relay recovers
    await service.reconcileCameraProjections({ maxAttempts: 1, retryBaseDelayMs: 0 });
    expect(await redis.sismember(PROJECTION_PENDING_SET_KEY, String(httpCreate.body.id))).toBe(0);
  });

  it("handles transient Redis error after SQL commit in createCamera and archiveCamera, then converges on reconcile", async () => {
    const relayStub: MediaRelayPort = {
      syncCamera: vi.fn(async () => true),
      removeCamera: vi.fn(async () => true),
    };
    const service = new CameraProvisioningService(pool, redis, relayStub);

    // 1. Transient Redis error during createCamera after SQL commit
    const multiSpy = vi.spyOn(redis, "multi").mockImplementationOnce(() => {
      throw new Error("ETIMEDOUT redis write");
    });

    const created = await service.createCamera({
      name: "Q03 Redis Fail Create Cam",
      rtsp_url: rawRtspUrl,
      enabled: true,
    });
    multiSpy.mockRestore();

    const camId = created.camera.id;
    createdCamIds.push(camId);
    expect(camId).toBeGreaterThan(0);
    expect(created.synced).toBe(false);
    expect(created.warnings.some((w) => w.toLowerCase().includes("redis"))).toBe(true);

    // DB row persisted, Redis keys not yet written
    const [dbRows] = await pool.query<any[]>("SELECT id, enabled FROM cameras WHERE id = ?", [camId]);
    expect(dbRows.length).toBe(1);
    expect(await redis.get(`cam:${camId}:rtsp_url`)).toBeNull();

    // Reconcile converges Redis keys
    await service.reconcileCameraProjections({ maxAttempts: 1, retryBaseDelayMs: 0 });
    expect(await redis.get(`cam:${camId}:rtsp_url`)).toBeTruthy();
    expect(await redis.get(`cam:${camId}:classes`)).toBeTruthy();
    expect(await redis.get(`cam:${camId}:conf`)).toBe("0.35");
    expect(await redis.get(`cam:${camId}:rev`)).toBeTruthy();

    // 2. Transient Redis error during archiveCamera after SQL commit
    const multiArchiveSpy = vi.spyOn(redis, "multi").mockImplementationOnce(() => {
      throw new Error("ECONNRESET redis archive");
    });
    const archived = await service.archiveCamera(camId);
    multiArchiveSpy.mockRestore();

    expect(archived.archivedIds).toContain(camId);
    expect(archived.synced).toBe(false);
    expect(archived.warnings.length).toBeGreaterThan(0);

    // DB row is archived, stale rtsp_url may still exist until reconcile
    const [archRows] = await pool.query<any[]>(
      "SELECT archived_at, enabled FROM cameras WHERE id = ?",
      [camId]
    );
    expect(archRows[0].archived_at).not.toBeNull();
    expect(Boolean(archRows[0].enabled)).toBe(false);

    // Reconcile purges stale rtsp_url and calls removeCamera
    await service.reconcileCameraProjections({ maxAttempts: 1, retryBaseDelayMs: 0 });
    expect(await redis.get(`cam:${camId}:rtsp_url`)).toBeNull();
    expect(relayStub.removeCamera).toHaveBeenCalledWith(camId);
  });

  it("restores Redis classes, conf, rev, and rtsp_url for parent and child slices on restoreCamera(split_count = 2) after Redis flush", async () => {
    const relayStub: MediaRelayPort = {
      syncCamera: vi.fn(async () => true),
      removeCamera: vi.fn(async () => true),
    };
    const service = new CameraProvisioningService(pool, redis, relayStub);

    const created = await service.createCamera({
      name: "Q03 Split Restore Cam",
      rtsp_url: rawRtspUrl,
      split_count: 2,
      custom_class_ids: [0, 2],
      confidence_threshold: 0.44,
    });
    const parentId = created.camera.id;
    createdCamIds.push(parentId);

    const [children] = await pool.query<any[]>(
      "SELECT id FROM cameras WHERE parent_camera_id = ?",
      [parentId]
    );
    expect(children.length).toBe(1);
    const childId = Number(children[0].id);

    await service.archiveCamera(parentId);
    // Simulate Redis flush / key loss while archived
    await redis.del(
      `cam:${parentId}:rtsp_url`,
      `cam:${parentId}:classes`,
      `cam:${parentId}:conf`,
      `cam:${parentId}:rev`,
      `cam:${childId}:rtsp_url`,
      `cam:${childId}:classes`,
      `cam:${childId}:conf`,
      `cam:${childId}:rev`
    );

    const restored = await service.restoreCamera(parentId);
    expect(restored.synced).toBe(true);
    expect(restored.restoredIds).toEqual([parentId, childId]);

    expect(await redis.get(`cam:${parentId}:rtsp_url`)).toBeTruthy();
    expect(await redis.get(`cam:${parentId}:classes`)).toBe(JSON.stringify([0, 2]));
    expect(await redis.get(`cam:${parentId}:conf`)).toBe("0.44");
    expect(await redis.get(`cam:${parentId}:rev`)).toBeTruthy();

    expect(await redis.get(`cam:${childId}:rtsp_url`)).toBeNull();
    expect(await redis.get(`cam:${childId}:classes`)).toBe(JSON.stringify([0, 2]));
    expect(await redis.get(`cam:${childId}:conf`)).toBe("0.44");
    expect(await redis.get(`cam:${childId}:rev`)).toBeTruthy();

    // Also verify syncActiveRootCamerasOnBoot reconciles active family & purges stale archived rtsp_url
    await redis.del(`cam:${childId}:classes`, `cam:${childId}:conf`, `cam:${childId}:rev`);
    const staleArch = await service.createCamera({
      name: "Q03 Stale Archived Cam",
      rtsp_url: rawRtspUrl,
    });
    createdCamIds.push(staleArch.camera.id);
    await service.archiveCamera(staleArch.camera.id);
    await redis.set(`cam:${staleArch.camera.id}:rtsp_url`, "enc:v1:stale");

    await service.syncActiveRootCamerasOnBoot({ maxAttempts: 1, retryBaseDelayMs: 0 });
    expect(await redis.get(`cam:${childId}:classes`)).toBe(JSON.stringify([0, 2]));
    expect(await redis.get(`cam:${childId}:conf`)).toBe("0.44");
    expect(await redis.get(`cam:${staleArch.camera.id}:rtsp_url`)).toBeNull();
  });

  it("PUT /api/cameras/:id/classes commits DB and returns warning + projection_synced: false when Redis fails, then converges on reconcile", async () => {
    const relayStub: MediaRelayPort = {
      syncCamera: vi.fn(async () => true),
      removeCamera: vi.fn(async () => true),
    };
    const service = new CameraProvisioningService(pool, redis, relayStub);
    const created = await service.createCamera({
      name: "Q03 Classes Fail Cam",
      rtsp_url: rawRtspUrl,
      custom_class_ids: [0],
      confidence_threshold: 0.35,
    });
    const camId = created.camera.id;
    createdCamIds.push(camId);

    const multiSpy = vi.spyOn(redis, "multi").mockImplementationOnce(() => {
      throw new Error("Redis unavailable during class toggle");
    });

    const res = await request(app)
      .put(`/api/cameras/${camId}/classes`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        custom_class_ids: [0, 2, 7],
        confidence_threshold: 0.55,
      });
    multiSpy.mockRestore();

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.projection_synced).toBe(false);
    expect(typeof res.body.warning).toBe("string");
    expect(res.body.resolved_active_ids).toEqual([0, 2, 7]);
    expect(res.body.confidence_threshold).toBe(0.55);

    // DB updated even though Redis failed
    const [rows] = await pool.query<any[]>(
      "SELECT active_yolo_classes, confidence_threshold FROM cameras WHERE id = ?",
      [camId]
    );
    expect(Number(rows[0].confidence_threshold)).toBe(0.55);

    // Reconciliation converges Redis keys
    await service.reconcileCameraProjections({ maxAttempts: 1, retryBaseDelayMs: 0 });
    expect(await redis.get(`cam:${camId}:classes`)).toBe(JSON.stringify([0, 2, 7]));
    expect(await redis.get(`cam:${camId}:conf`)).toBe("0.55");
  });

  it("retains pending projection in memory when Redis multi and sadd both fail, and cleans removed child keys on split shrink", async () => {
    const relayStub: MediaRelayPort = {
      syncCamera: vi.fn(async () => true),
      removeCamera: vi.fn(async () => true),
    };
    const serviceA = new CameraProvisioningService(pool, redis, relayStub);

    const multiSpy = vi.spyOn(redis, "multi").mockImplementationOnce(() => {
      throw new Error("Redis completely down (multi)");
    });
    const saddSpy = vi
      .spyOn(redis, "sadd")
      .mockRejectedValueOnce(new Error("Redis completely down (sadd)"));

    const created = await serviceA.createCamera({
      name: "Q03 InMemory Fallback Cam",
      rtsp_url: rawRtspUrl,
      split_count: 2,
    });
    multiSpy.mockRestore();
    saddSpy.mockRestore();

    const camId = created.camera.id;
    createdCamIds.push(camId);
    expect(created.synced).toBe(false);
    expect(created.warnings.length).toBeGreaterThan(0);
    expect(await redis.get(`cam:${camId}:rtsp_url`)).toBeNull();

    // A separate CameraProvisioningService instance still drains the in-memory pending ID
    const serviceB = new CameraProvisioningService(pool, redis, relayStub);
    const rec = await serviceB.reconcileCameraProjections({ maxAttempts: 1, retryBaseDelayMs: 0 });
    expect(rec.drainedPendingIds).toContain(camId);
    expect(await redis.get(`cam:${camId}:rtsp_url`)).toBeTruthy();

    const [children] = await pool.query<any[]>(
      "SELECT id FROM cameras WHERE parent_camera_id = ?",
      [camId]
    );
    const childId = Number(children[0].id);
    expect(await redis.get(`cam:${childId}:classes`)).toBeTruthy();

    // Shrinking split_count 2 -> 1 deletes removed child keys from Redis and calls relay.removeCamera
    const shrunk = await serviceB.splitCamera(camId, 1);
    expect(shrunk.synced).toBe(true);
    expect(await redis.get(`cam:${childId}:classes`)).toBeNull();
    expect(await redis.get(`cam:${childId}:conf`)).toBeNull();
    expect(await redis.get(`cam:${childId}:rev`)).toBeNull();
    expect(relayStub.removeCamera).toHaveBeenCalledWith(childId);
  });
});


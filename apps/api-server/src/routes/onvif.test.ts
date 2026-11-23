import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { getDbPool, closeDbPool } from "../db/connection.js";
import { getRedisClient, closeRedisClients } from "../redis/client.js";
import { hashPassword, generateTokens } from "../auth/service.js";
import {
  PROJECTION_PENDING_SET_KEY,
  clearInMemoryPendingProjections,
} from "../cameras/provisioning.service.js";

vi.mock("../onvif/client.js", () => ({
  getClockOffset: vi.fn(async () => 0),
  getCapabilities: vi.fn(async () => ({ media: null, imaging: null, ptz: null, events: null })),
  getProfiles: vi.fn(async () => []),
  getStreamUri: vi.fn(async () => null),
  getImagingSettings: vi.fn(async () => null),
  setImagingSettings: vi.fn(async () => true),
  continuousMove: vi.fn(async () => true),
  stopMove: vi.fn(async () => true),
  rebootCamera: vi.fn(async () => true),
}));

describe("Q-03: ONVIF add-bulk projection warning propagation", () => {
  const app = createApp();
  let pool: ReturnType<typeof getDbPool>;
  let redis: ReturnType<typeof getRedisClient>;
  let adminToken: string;
  const createdIds: number[] = [];

  beforeAll(async () => {
    pool = getDbPool();
    redis = getRedisClient();
    clearInMemoryPendingProjections();
    await pool.query("DELETE FROM users WHERE username = 'onvif_q03_admin'");
    const hashed = await hashPassword("AdminPass123!");
    const [userRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES ('onvif_q03_admin', ?, 'admin')",
      [hashed]
    );
    const tokens = await generateTokens({
      userId: userRes.insertId,
      username: "onvif_q03_admin",
      role: "admin",
    });
    adminToken = tokens.accessToken;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    clearInMemoryPendingProjections();
    for (const cid of createdIds) {
      await pool.query("DELETE FROM cameras WHERE id = ?", [cid]).catch(() => {});
      await redis
        .del(`cam:${cid}:rtsp_url`, `cam:${cid}:classes`, `cam:${cid}:conf`, `cam:${cid}:rev`)
        .catch(() => {});
      await redis.srem(PROJECTION_PENDING_SET_KEY, String(cid)).catch(() => {});
    }
    await pool.query("DELETE FROM users WHERE username = 'onvif_q03_admin'").catch(() => {});
    await closeDbPool();
    await closeRedisClients();
  });

  it("POST /api/onvif/add-bulk surfaces warning and projection_synced: false when MediaMTX sync fails", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:9997"));

    const res = await request(app)
      .post("/api/onvif/add-bulk")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        cameras: [
          {
            name: "ONVIF Bulk Cam 1",
            xaddr: "http://192.168.1.220:80/onvif/device_service",
          },
        ],
      });
    fetchSpy.mockRestore();

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.count).toBe(1);
    expect(res.body.addedIds.length).toBe(1);
    createdIds.push(...res.body.addedIds);
    expect(res.body.projection_synced).toBe(false);
    expect(typeof res.body.warning).toBe("string");
    expect(res.body.warning).toContain("ONVIF Bulk Cam 1");
  });
});

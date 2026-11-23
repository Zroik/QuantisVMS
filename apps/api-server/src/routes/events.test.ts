import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { getDbPool, closeDbPool } from "../db/connection.js";
import { closeRedisClients } from "../redis/client.js";
import { hashPassword, generateTokens } from "../auth/service.js";

describe("Task 3.2 (Q-08): GET /api/events deterministic pagination tie-breaking", () => {
  const app = createApp();
  const pool = getDbPool();

  let viewerToken: string;
  let testCamId: number;
  let eventIds: number[] = [];

  beforeAll(async () => {
    await pool.query(
      "DELETE e FROM ai_detection_events e JOIN cameras c ON c.id = e.camera_id WHERE c.name = 'Events Q08 Test Cam'"
    );
    await pool.query("DELETE FROM cameras WHERE name = 'Events Q08 Test Cam'");
    await pool.query("DELETE FROM users WHERE username = 'events_q08_viewer'");

    const hashed = await hashPassword("ViewerPass123!");
    const [userRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES ('events_q08_viewer', ?, 'viewer')",
      [hashed]
    );
    viewerToken = (
      await generateTokens({
        userId: userRes.insertId,
        username: "events_q08_viewer",
        role: "viewer",
      })
    ).accessToken;

    const [camRes] = await pool.query<any>(
      `INSERT INTO cameras (name, rtsp_url_enc, rtsp_host, enabled, active_yolo_classes)
       VALUES ('Events Q08 Test Cam', 0x1234, '127.0.0.1:554', 1, '["person"]')`
    );
    testCamId = camRes.insertId;

    const identicalTimestamp = "2026-11-20 12:00:00.000";
    const inserted: number[] = [];
    for (let i = 0; i < 3; i++) {
      const [evRes] = await pool.query<any>(
        `INSERT INTO ai_detection_events (camera_id, class_id, class_name, confidence, bbox_json, detected_at)
         VALUES (?, 0, 'person', 0.91, ?, ?)`,
        [testCamId, JSON.stringify({ x: i, y: 0, w: 10, h: 10 }), identicalTimestamp]
      );
      inserted.push(Number(evRes.insertId));
    }
    eventIds = inserted;
  });

  afterAll(async () => {
    await pool.query("DELETE FROM ai_detection_events WHERE camera_id = ?", [testCamId]);
    await pool.query("DELETE FROM cameras WHERE id = ?", [testCamId]);
    await pool.query("DELETE FROM users WHERE username = 'events_q08_viewer'");
    await closeRedisClients();
    await closeDbPool();
  });

  it("paginates events with identical detected_at deterministically using id DESC tie-breaker", async () => {
    const p1 = await request(app)
      .get(`/api/events?camera_id=${testCamId}&limit=1&page=1`)
      .set("Authorization", `Bearer ${viewerToken}`);
    const p2 = await request(app)
      .get(`/api/events?camera_id=${testCamId}&limit=1&page=2`)
      .set("Authorization", `Bearer ${viewerToken}`);
    const p3 = await request(app)
      .get(`/api/events?camera_id=${testCamId}&limit=1&page=3`)
      .set("Authorization", `Bearer ${viewerToken}`);

    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);
    expect(p3.status).toBe(200);

    expect(p1.body.total).toBe(3);
    expect(p1.body.events).toHaveLength(1);
    expect(p2.body.events).toHaveLength(1);
    expect(p3.body.events).toHaveLength(1);

    const pageIds = [p1.body.events[0].id, p2.body.events[0].id, p3.body.events[0].id];
    expect(new Set(pageIds).size).toBe(3);
    expect(pageIds).toEqual([...eventIds].sort((a, b) => b - a));
  });
});

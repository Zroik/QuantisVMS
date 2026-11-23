import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { requireRole, authenticateToken, authenticateMediaToken } from "./middleware.js";
import { generateTokens, hashPassword } from "./service.js";
import {
  issueRecordingTicket,
  setRevocationCheckPort,
  InMemoryRevocationCheckAdapter,
} from "./media-ticket.js";
import { createApp } from "../app.js";
import { getDbPool, closeDbPool } from "../db/connection.js";
import { getRedisClient, closeRedisClients } from "../redis/client.js";
import { PROJECTION_PENDING_SET_KEY } from "../cameras/provisioning.service.js";
import type { Request, Response, NextFunction } from "express";

describe("RBAC & Auth Middleware (Spec §5.2, B-C4, B-H3)", () => {
  it("rejects unauthenticated request with 401", () => {
    const middleware = requireRole("admin");
    const req = { user: undefined } as unknown as Request;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as NextFunction;

    middleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: "Authentication required" });
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects viewer user when admin role is required with 403 Forbidden", () => {
    const middleware = requireRole("admin");
    const req = {
      user: { userId: 2, username: "viewer_user", role: "viewer" },
    } as unknown as Request;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as NextFunction;

    middleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Admin role required" });
    expect(next).not.toHaveBeenCalled();
  });

  it("allows admin user when admin role is required", () => {
    const middleware = requireRole("admin");
    const req = {
      user: { userId: 1, username: "admin_user", role: "admin" },
    } as unknown as Request;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as NextFunction;

    middleware(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("allows viewer user when viewer role is required", () => {
    const middleware = requireRole("viewer");
    const req = {
      user: { userId: 2, username: "viewer_user", role: "viewer" },
    } as unknown as Request;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as NextFunction;

    middleware(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("authenticateToken disallows token in query parameter (prevents token leakage in logs/Referer)", async () => {
    const req = {
      headers: {},
      query: { token: "some-jwt-token" },
    } as unknown as Request;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as NextFunction;

    await authenticateToken(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: "Missing authentication token" });
    expect(next).not.toHaveBeenCalled();
  });

  it("authenticateMediaToken rejects primary access JWT in ?token= and accepts scoped media_ticket in ?ticket=", async () => {
    setRevocationCheckPort(new InMemoryRevocationCheckAdapter());
    const user = { userId: 3, username: "stream_user", role: "viewer" as const };
    const tokens = await generateTokens(user);

    const badReq = {
      headers: {},
      params: { id: "77" },
      query: { token: tokens.accessToken },
    } as unknown as Request;
    const badRes = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const badNext = vi.fn() as NextFunction;

    await authenticateMediaToken(badReq, badRes, badNext);
    expect(badRes.status).toHaveBeenCalledWith(401);
    expect(badNext).not.toHaveBeenCalled();

    const { ticket } = await issueRecordingTicket(user, 77, 120);
    const okReq = {
      headers: {},
      params: { id: "77" },
      query: { ticket },
    } as unknown as Request;
    const okRes = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const okNext = vi.fn() as NextFunction;

    await authenticateMediaToken(okReq, okRes, okNext);
    expect(okNext).toHaveBeenCalled();
    expect(okReq.user?.username).toBe("stream_user");
  });
});

describe("Q-16: Archived camera detail authorization", () => {
  const app = createApp();
  const pool = getDbPool();
  const redis = getRedisClient();

  let adminToken: string;
  let viewerToken: string;
  let createdCamId = 0;

  beforeAll(async () => {
    await pool.query("DELETE FROM users WHERE username IN ('rbac_arch_admin', 'rbac_arch_viewer')");
    const passwordHash = await hashPassword("RbacPass123!");

    const [adminRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES ('rbac_arch_admin', ?, 'admin')",
      [passwordHash]
    );
    const [viewerRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES ('rbac_arch_viewer', ?, 'viewer')",
      [passwordHash]
    );

    const adminTokens = await generateTokens({
      userId: Number(adminRes.insertId),
      username: "rbac_arch_admin",
      role: "admin",
    });
    const viewerTokens = await generateTokens({
      userId: Number(viewerRes.insertId),
      username: "rbac_arch_viewer",
      role: "viewer",
    });
    adminToken = adminTokens.accessToken;
    viewerToken = viewerTokens.accessToken;
  });

  afterAll(async () => {
    if (createdCamId > 0) {
      await pool.query("DELETE FROM cameras WHERE id = ?", [createdCamId]).catch(() => {});
      await redis
        .del(
          `cam:${createdCamId}:rtsp_url`,
          `cam:${createdCamId}:classes`,
          `cam:${createdCamId}:conf`,
          `cam:${createdCamId}:rev`
        )
        .catch(() => {});
      await redis.srem(PROJECTION_PENDING_SET_KEY, String(createdCamId)).catch(() => {});
    }
    await pool
      .query("DELETE FROM users WHERE username IN ('rbac_arch_admin', 'rbac_arch_viewer')")
      .catch(() => {});
    await closeDbPool();
    await closeRedisClients();
  });

  it("returns 404 to viewer and 200 with archived_at to admin on GET /api/cameras/:id for an archived camera", async () => {
    const createRes = await request(app)
      .post("/api/cameras")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "RBAC Archive Test Cam",
        rtsp_url: "rtsp://admin:TestPass123@192.168.1.150:554/stream1",
      });
    expect(createRes.status).toBe(201);
    createdCamId = Number(createRes.body.id);
    expect(createdCamId).toBeGreaterThan(0);

    const archiveRes = await request(app)
      .post(`/api/cameras/${createdCamId}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archiveRes.status).toBe(200);

    const viewerRes = await request(app)
      .get(`/api/cameras/${createdCamId}`)
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(viewerRes.status).toBe(404);
    expect(viewerRes.body).toEqual({ error: "Camera not found" });

    const adminRes = await request(app)
      .get(`/api/cameras/${createdCamId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.id).toBe(createdCamId);
    expect(adminRes.body.archived_at).not.toBeNull();
  });
});


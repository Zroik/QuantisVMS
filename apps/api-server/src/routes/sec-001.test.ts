import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import request from "supertest";
import { io as ClientSocket, type Socket as ClientSocketType } from "socket.io-client";
import type { Pool } from "mysql2/promise";
import { deriveCredentialKey, encryptRtspUrl } from "../crypto/credentials.js";

const {
  publishedEvents,
  redisKv,
  getFakePool,
  setFakePool,
  sharedRedis,
  sharedRedisSub,
} = vi.hoisted(() => {
  const events: Array<{ channel: string; payload: any }> = [];
  const listeners = new Set<(channel: string, raw: string) => void>();
  const kv = new Map<string, string>();
  let currentPool: any = null;

  const redis = {
    status: "ready",
    publish: vi.fn(async (channel: string, raw: string) => {
      events.push({ channel, payload: JSON.parse(raw) });
      for (const fn of listeners) fn(channel, raw);
      return 1;
    }),
    set: vi.fn(async (key: string, val: string) => {
      kv.set(key, String(val));
      return "OK";
    }),
    setnx: vi.fn(async (key: string, val: string) => {
      if (kv.has(key)) return 0;
      kv.set(key, String(val));
      return 1;
    }),
    get: vi.fn(async (key: string) => kv.get(key) ?? null),
    del: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (kv.delete(k)) deleted++;
      }
      return deleted;
    }),
    incr: vi.fn(async (key: string) => {
      const next = Number(kv.get(key) ?? 0) + 1;
      kv.set(key, String(next));
      return next;
    }),
    sadd: vi.fn(async () => 1),
    srem: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    multi: vi.fn(() => {
      const ops: Array<() => Promise<unknown>> = [];
      const tx: any = {
        set: (k: string, v: string) => {
          ops.push(async () => {
            kv.set(k, String(v));
            return "OK";
          });
          return tx;
        },
        setnx: (k: string, v: string) => {
          ops.push(async () => {
            if (kv.has(k)) return 0;
            kv.set(k, String(v));
            return 1;
          });
          return tx;
        },
        del: (...keys: string[]) => {
          ops.push(async () => {
            let deleted = 0;
            for (const k of keys) {
              if (kv.delete(k)) deleted++;
            }
            return deleted;
          });
          return tx;
        },
        incr: (k: string) => {
          ops.push(async () => {
            const next = Number(kv.get(k) ?? 0) + 1;
            kv.set(k, String(next));
            return next;
          });
          return tx;
        },
        publish: (channel: string, raw: string) => {
          ops.push(async () => {
            events.push({ channel, payload: JSON.parse(raw) });
            for (const fn of listeners) fn(channel, raw);
            return 1;
          });
          return tx;
        },
        exec: async () => {
          const results: Array<[Error | null, unknown]> = [];
          for (const op of ops) {
            results.push([null, await op()]);
          }
          return results;
        },
      };
      return tx;
    }),
  };

  const redisSub = {
    subscribe: vi.fn(async (...args: any[]) => {
      const cb = args.find((a) => typeof a === "function");
      if (cb) cb(null, args.length - 1);
      return args.length;
    }),
    on: vi.fn((event: string, fn: (channel: string, raw: string) => void) => {
      if (event === "message") listeners.add(fn);
      return redisSub;
    }),
    off: vi.fn((event: string, fn: (channel: string, raw: string) => void) => {
      if (event === "message") listeners.delete(fn);
      return redisSub;
    }),
  };

  return {
    publishedEvents: events,
    redisKv: kv,
    getFakePool: () => currentPool,
    setFakePool: (p: any) => {
      currentPool = p;
    },
    sharedRedis: redis,
    sharedRedisSub: redisSub,
  };
});

vi.mock("../db/connection.js", () => ({
  getDbPool: () => getFakePool(),
  closeDbPool: async () => {},
}));

vi.mock("../redis/client.js", () => ({
  getRedisClient: () => sharedRedis,
  getRedisSubClient: () => sharedRedisSub,
  getRateLimitRedis: () => sharedRedis,
  tryPublishRedisEvent: (channel: string, payload: unknown) => {
    void sharedRedis.publish(channel, JSON.stringify(payload));
  },
  closeRedisClients: async () => {},
}));

import { createApp } from "../app.js";
import { setupSocketGateway } from "../sockets/gateway.js";
import { generateTokens } from "../auth/service.js";
import {
  InMemoryRevocationCheckAdapter,
  RedisRevocationCheckAdapter,
  setRevocationCheckPort,
} from "../auth/media-ticket.js";

interface FakeCameraRow {
  id: number;
  name: string;
  rtsp_url_enc: Buffer;
  rtsp_host: string;
  enabled: number;
  archived_at: Date | null;
  active_yolo_classes: string;
  confidence_threshold: number;
  target_vmaf: number | null;
  target_vmaf_p25: number | null;
  preferred_encoder: string | null;
  smart_ai_sampling: number;
  split_count: number;
  slice_index: number;
  parent_camera_id: number | null;
  static_cq_cache: number | null;
  static_cq_cached_at: Date | null;
  onvif_xaddr: string | null;
  onvif_user: string | null;
  onvif_pass_enc: Buffer | null;
  onvif_capabilities: string | null;
  created_at: Date;
  updated_at: Date;
}

function buildCameraFixtures(): FakeCameraRow[] {
  const key = deriveCredentialKey();
  const enc = encryptRtspUrl("rtsp://admin:secret@192.168.1.50:554/stream1", key);
  const now = new Date("2026-11-21T00:00:00.000Z");
  return [
    {
      id: 1,
      name: "Active Root Cam",
      rtsp_url_enc: enc,
      rtsp_host: "192.168.1.50:554",
      enabled: 1,
      archived_at: null,
      active_yolo_classes: JSON.stringify({ resolved_active_ids: [0, 2] }),
      confidence_threshold: 0.35,
      target_vmaf: null,
      target_vmaf_p25: null,
      preferred_encoder: null,
      smart_ai_sampling: 1,
      split_count: 2,
      slice_index: 0,
      parent_camera_id: null,
      static_cq_cache: null,
      static_cq_cached_at: null,
      onvif_xaddr: null,
      onvif_user: null,
      onvif_pass_enc: null,
      onvif_capabilities: null,
      created_at: now,
      updated_at: now,
    },
    {
      id: 2,
      name: "Active Child Slice",
      rtsp_url_enc: enc,
      rtsp_host: "192.168.1.50:554",
      enabled: 1,
      archived_at: null,
      active_yolo_classes: JSON.stringify({ resolved_active_ids: [0, 2] }),
      confidence_threshold: 0.35,
      target_vmaf: null,
      target_vmaf_p25: null,
      preferred_encoder: null,
      smart_ai_sampling: 1,
      split_count: 2,
      slice_index: 1,
      parent_camera_id: 1,
      static_cq_cache: null,
      static_cq_cached_at: null,
      onvif_xaddr: null,
      onvif_user: null,
      onvif_pass_enc: null,
      onvif_capabilities: null,
      created_at: now,
      updated_at: now,
    },
    {
      id: 3,
      name: "Disabled Active Cam",
      rtsp_url_enc: enc,
      rtsp_host: "192.168.1.51:554",
      enabled: 0,
      archived_at: null,
      active_yolo_classes: JSON.stringify({ resolved_active_ids: [0] }),
      confidence_threshold: 0.35,
      target_vmaf: null,
      target_vmaf_p25: null,
      preferred_encoder: null,
      smart_ai_sampling: 1,
      split_count: 1,
      slice_index: 0,
      parent_camera_id: null,
      static_cq_cache: null,
      static_cq_cached_at: null,
      onvif_xaddr: null,
      onvif_user: null,
      onvif_pass_enc: null,
      onvif_capabilities: null,
      created_at: now,
      updated_at: now,
    },
    {
      id: 4,
      name: "Archived Cam",
      rtsp_url_enc: enc,
      rtsp_host: "192.168.1.52:554",
      enabled: 0,
      archived_at: now,
      active_yolo_classes: JSON.stringify({ resolved_active_ids: [0] }),
      confidence_threshold: 0.35,
      target_vmaf: null,
      target_vmaf_p25: null,
      preferred_encoder: null,
      smart_ai_sampling: 1,
      split_count: 1,
      slice_index: 0,
      parent_camera_id: null,
      static_cq_cache: null,
      static_cq_cached_at: null,
      onvif_xaddr: null,
      onvif_user: null,
      onvif_pass_enc: null,
      onvif_capabilities: null,
      created_at: now,
      updated_at: now,
    },
  ];
}

function createFakeCameraPool(cameras: FakeCameraRow[]): Pool {
  const runQuery = async (sql: string, params: any[] = []): Promise<[any, any]> => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("SELECT id, enabled, archived_at, parent_camera_id FROM cameras WHERE id = ?")) {
      const row = cameras.find((c) => c.id === Number(params[0]));
      return [
        row
          ? [
              {
                id: row.id,
                enabled: row.enabled,
                archived_at: row.archived_at,
                parent_camera_id: row.parent_camera_id,
              },
            ]
          : [],
        [],
      ];
    }
    if (s.startsWith("SELECT id, enabled, archived_at FROM cameras WHERE id = ?")) {
      const row = cameras.find((c) => c.id === Number(params[0]));
      return [
        row ? [{ id: row.id, enabled: row.enabled, archived_at: row.archived_at }] : [],
        [],
      ];
    }
    if (s.startsWith("SELECT id, archived_at FROM cameras WHERE id = ?")) {
      const row = cameras.find((c) => c.id === Number(params[0]));
      return [row ? [{ id: row.id, archived_at: row.archived_at }] : [], []];
    }
    if (s.startsWith("SELECT * FROM cameras WHERE id = ?")) {
      const row = cameras.find((c) => c.id === Number(params[0]));
      return [row ? [{ ...row }] : [], []];
    }
    if (s.startsWith("UPDATE cameras SET active_yolo_classes = ?, confidence_threshold = ? WHERE id = ?")) {
      const [activeJson, conf, id] = params;
      const row = cameras.find((c) => c.id === Number(id));
      if (row) {
        row.active_yolo_classes = String(activeJson);
        row.confidence_threshold = Number(conf);
      }
      return [{ affectedRows: row ? 1 : 0 }, []];
    }
    return [[], []];
  };

  return {
    query: vi.fn((sql: string, params?: any[]) => runQuery(sql, params)),
    getConnection: vi.fn(async () => ({
      beginTransaction: vi.fn(async () => {}),
      query: vi.fn((sql: string, params?: any[]) => runQuery(sql, params)),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      release: vi.fn(() => {}),
    })),
  } as unknown as Pool;
}

describe("SEC-001: Archived Camera RBAC & Socket Delegation (Mocked Unit Verification)", () => {
  let server: http.Server;
  let ioServer: ReturnType<typeof setupSocketGateway>;
  let port = 0;
  let adminToken = "";
  let viewerToken = "";
  let cameras: FakeCameraRow[];

  beforeEach(async () => {
    publishedEvents.length = 0;
    redisKv.clear();
    cameras = buildCameraFixtures();
    setFakePool(createFakeCameraPool(cameras));
    setRevocationCheckPort(new InMemoryRevocationCheckAdapter());

    const app = createApp();
    server = http.createServer(app);
    ioServer = setupSocketGateway(server);
    app.set("io", ioServer);

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    port = (server.address() as any).port;

    adminToken = (
      await generateTokens({ userId: 1, username: "sec_admin", role: "admin" })
    ).accessToken;
    viewerToken = (
      await generateTokens({ userId: 2, username: "sec_viewer", role: "viewer" })
    ).accessToken;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setRevocationCheckPort(new RedisRevocationCheckAdapter());
    setFakePool(null);
    ioServer?.close();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("enforces D-013 archived camera 404 isolation on GET /api/cameras/:id and POST /api/cameras/:id/stream-ticket", async () => {
    // Viewer gets 200 on active camera
    const activeViewerRes = await request(server)
      .get("/api/cameras/1")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(activeViewerRes.status).toBe(200);
    expect(activeViewerRes.body.id).toBe(1);

    // Viewer gets 404 (not 200) on archived camera detail
    const archivedViewerRes = await request(server)
      .get("/api/cameras/4")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(archivedViewerRes.status).toBe(404);
    expect(archivedViewerRes.body).toEqual({ error: "Camera not found" });

    // Admin still gets 200 with archived_at on archived camera detail
    const archivedAdminRes = await request(server)
      .get("/api/cameras/4")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archivedAdminRes.status).toBe(200);
    expect(archivedAdminRes.body.id).toBe(4);
    expect(archivedAdminRes.body.archived_at).not.toBeNull();

    // Viewer gets 404 (not 409) when requesting a stream ticket for an archived camera
    const archivedTicketViewer = await request(server)
      .post("/api/cameras/4/stream-ticket")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(archivedTicketViewer.status).toBe(404);
    expect(archivedTicketViewer.body).toEqual({ error: "Camera not found" });

    // Admin gets 409 on archived camera stream ticket; viewer gets 409 on disabled active camera
    const archivedTicketAdmin = await request(server)
      .post("/api/cameras/4/stream-ticket")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archivedTicketAdmin.status).toBe(409);

    const disabledTicketViewer = await request(server)
      .post("/api/cameras/3/stream-ticket")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(disabledTicketViewer.status).toBe(409);

    // Active child slice issues ticket pointing to parent streamPath cam1
    const activeTicketViewer = await request(server)
      .post("/api/cameras/2/stream-ticket")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(activeTicketViewer.status).toBe(200);
    expect(activeTicketViewer.body.streamPath).toBe("cam1");
    expect(typeof activeTicketViewer.body.ticket).toBe("string");
  });

  it("enforces archived & disabled RBAC rules on Socket.IO join:camera", async () => {
    const viewerSocket: ClientSocketType = ClientSocket(`http://127.0.0.1:${port}`, {
      auth: { token: viewerToken },
      transports: ["websocket"],
      reconnection: false,
    });
    const adminSocket: ClientSocketType = ClientSocket(`http://127.0.0.1:${port}`, {
      auth: { token: adminToken },
      transports: ["websocket"],
      reconnection: false,
    });

    try {
      await Promise.all([
        new Promise<void>((resolve) => viewerSocket.on("connect", () => resolve())),
        new Promise<void>((resolve) => adminSocket.on("connect", () => resolve())),
      ]);

      const emitJoin = (socket: ClientSocketType, cameraId: number) =>
        new Promise<any>((resolve) => {
          socket.emit("join:camera", { cameraId }, (res: any) => resolve(res));
        });

      expect(await emitJoin(viewerSocket, 4)).toEqual({
        ok: false,
        error: "Camera 4 not found",
      });
      expect(await emitJoin(viewerSocket, 999)).toEqual({
        ok: false,
        error: "Camera 999 not found",
      });
      expect(await emitJoin(adminSocket, 4)).toEqual({
        ok: false,
        error: "Camera 4 is archived",
      });
      expect(await emitJoin(viewerSocket, 3)).toEqual({
        ok: false,
        error: "Camera 3 is disabled",
      });
      expect(await emitJoin(adminSocket, 3)).toEqual({
        ok: true,
        room: "camera:3",
      });
      expect(await emitJoin(viewerSocket, 1)).toEqual({
        ok: true,
        room: "camera:1",
      });
    } finally {
      viewerSocket.disconnect();
      adminSocket.disconnect();
    }
  });

  it("delegates ai:toggle_class through CameraProvisioningService, rejects non-admin & archived, and emits parent_camera_id + ai:class_state", async () => {
    const viewerSocket: ClientSocketType = ClientSocket(`http://127.0.0.1:${port}`, {
      auth: { token: viewerToken },
      transports: ["websocket"],
      reconnection: false,
    });
    const adminSocket: ClientSocketType = ClientSocket(`http://127.0.0.1:${port}`, {
      auth: { token: adminToken },
      transports: ["websocket"],
      reconnection: false,
    });

    try {
      await Promise.all([
        new Promise<void>((resolve) => viewerSocket.on("connect", () => resolve())),
        new Promise<void>((resolve) => adminSocket.on("connect", () => resolve())),
      ]);

      await new Promise<void>((resolve) => {
        viewerSocket.emit("join:camera", { cameraId: 2 }, () => resolve());
      });

      const emitToggle = (socket: ClientSocketType, payload: any) =>
        new Promise<any>((resolve) => {
          socket.emit("ai:toggle_class", payload, (res: any) => resolve(res));
        });

      // Viewer cannot toggle
      const viewerToggle = await emitToggle(viewerSocket, {
        cameraId: 1,
        preset_groups: { person: true },
      });
      expect(viewerToggle.ok).toBe(false);
      expect(viewerToggle.error).toContain("Forbidden");

      // Invalid class IDs / confidence / camera rejected cleanly
      expect(
        (await emitToggle(adminSocket, { cameraId: 1, active_classes: [0, 80] })).ok
      ).toBe(false);
      expect(
        (await emitToggle(adminSocket, { cameraId: 1, confidence_threshold: 0.99 })).ok
      ).toBe(false);
      expect(
        (await emitToggle(adminSocket, { cameraId: 1, custom_class_ids: "bad" })).ok
      ).toBe(false);
      expect(await emitToggle(adminSocket, { cameraId: 999, preset_groups: { person: true } })).toEqual({
        ok: false,
        error: "Camera not found",
      });
      expect(await emitToggle(adminSocket, { cameraId: 4, preset_groups: { person: true } })).toEqual({
        ok: false,
        error: "Camera 4 is archived",
      });

      // Root camera toggle with preset_groups
      const rootAck = await emitToggle(adminSocket, {
        cameraId: 1,
        preset_groups: { person: true },
        confidence_threshold: 0.5,
      });
      expect(rootAck).toEqual({
        ok: true,
        resolved_active_ids: [0],
        active_classes: [0],
        rev: 1,
      });
      const rootTogglePub = publishedEvents.find(
        (e) => e.channel === "ai:toggle" && e.payload.camera_id === 1
      )?.payload;
      expect(rootTogglePub).toEqual({
        rev: 1,
        camera_id: 1,
        parent_camera_id: null,
        resolved_active_ids: [0],
        confidence_threshold: 0.5,
      });

      // Child slice toggle with explicit active_class_ids emits parent_camera_id=1 and ai:class_state to room
      const classStatePromise = new Promise<any>((resolve) => {
        viewerSocket.once("ai:class_state", (state) => resolve(state));
      });
      const childAck = await emitToggle(adminSocket, {
        cameraId: 2,
        preset_groups: { vehicles: true },
        active_class_ids: [0, 7],
        confidence_threshold: 0.45,
      });
      expect(childAck).toEqual({
        ok: true,
        resolved_active_ids: [0, 7],
        active_classes: [0, 7],
        rev: 1,
      });
      const classState = await classStatePromise;
      expect(classState).toEqual({
        camera_id: 2,
        active_classes: [0, 7],
        confidence_threshold: 0.45,
        rev: 1,
      });

      const childTogglePub = publishedEvents.find(
        (e) => e.channel === "ai:toggle" && e.payload.camera_id === 2
      )?.payload;
      expect(childTogglePub).toEqual({
        rev: 1,
        camera_id: 2,
        parent_camera_id: 1,
        resolved_active_ids: [0, 7],
        confidence_threshold: 0.45,
      });
      expect(redisKv.get("cam:2:classes")).toBe(JSON.stringify([0, 7]));
      expect(redisKv.get("cam:2:conf")).toBe("0.45");
    } finally {
      viewerSocket.disconnect();
      adminSocket.disconnect();
    }
  });

  it("refreshes socket token claims via auth:refresh in place and still disconnects unrefreshed expired sockets", async () => {
    const jwtMod = await import("jsonwebtoken");
    const { getJwtSecret } = await import("../auth/service.js");
    const shortViewerToken = jwtMod.default.sign(
      { userId: 2, username: "sec_viewer", role: "viewer", typ: "access" },
      getJwtSecret(),
      { algorithm: "HS256", expiresIn: 1 }
    );

    const refreshedSocket: ClientSocketType = ClientSocket(`http://127.0.0.1:${port}`, {
      auth: { token: shortViewerToken },
      transports: ["websocket"],
      reconnection: false,
    });
    const staleSocket: ClientSocketType = ClientSocket(`http://127.0.0.1:${port}`, {
      auth: { token: shortViewerToken },
      transports: ["websocket"],
      reconnection: false,
    });

    try {
      await Promise.all([
        new Promise<void>((resolve) => refreshedSocket.on("connect", () => resolve())),
        new Promise<void>((resolve) => staleSocket.on("connect", () => resolve())),
      ]);

      await new Promise((r) => setTimeout(r, 1150));

      const refreshAck = await new Promise<any>((resolve) => {
        refreshedSocket.emit("auth:refresh", { token: viewerToken }, resolve);
      });
      expect(refreshAck.ok).toBe(true);
      expect(refreshedSocket.connected).toBe(true);

      const joinAck = await new Promise<any>((resolve) => {
        refreshedSocket.emit("join:system", {}, resolve);
      });
      expect(joinAck).toEqual({ ok: true, room: "system" });

      const mismatchAck = await new Promise<any>((resolve) => {
        refreshedSocket.emit("auth:refresh", { token: adminToken }, resolve);
      });
      expect(mismatchAck.ok).toBe(false);

      const staleDisconnected = new Promise<string>((resolve) => {
        staleSocket.once("disconnect", (reason) => resolve(reason));
      });
      staleSocket.emit("join:system", {});
      expect(await staleDisconnected).toBe("io server disconnect");
    } finally {
      refreshedSocket.disconnect();
      staleSocket.disconnect();
    }
  });
});

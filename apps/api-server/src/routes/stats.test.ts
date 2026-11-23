import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fsp from "node:fs/promises";
import request from "supertest";
import { createApp } from "../app.js";
import { generateTokens, setSecurityTokenLifetimes } from "../auth/service.js";
import * as dbConnection from "../db/connection.js";
import * as redisClient from "../redis/client.js";
import * as gatewayMod from "../sockets/gateway.js";
import * as storageDirs from "../config/storage-dirs.js";
import { InMemoryConfigAdapter, MysqlRedisConfigAdapter, systemConfigStore } from "../config/store.js";
import { startHardwareTelemetryBroadcaster, stopHardwareTelemetryBroadcaster } from "./stats.js";

describe("Stats routes: VMAF-001 endpoint removal & BACKEND-006 overlap guard", () => {
  const app = createApp();
  let adminToken: string;
  let viewerToken: string;
  let memoryAdapter: InMemoryConfigAdapter;

  beforeEach(async () => {
    memoryAdapter = new InMemoryConfigAdapter();
    systemConfigStore.setPersistence(memoryAdapter);
    setSecurityTokenLifetimes({ jwtAccessExpiryMin: 15, jwtRefreshExpiryDays: 7 });
    vi.spyOn(redisClient, "getRedisClient").mockReturnValue({
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue("OK"),
      sadd: vi.fn().mockResolvedValue(1),
      expire: vi.fn().mockResolvedValue(1),
    } as any);
    adminToken = (
      await generateTokens({ userId: 9, username: "stats_admin", role: "admin" })
    ).accessToken;
    viewerToken = (
      await generateTokens({ userId: 10, username: "stats_viewer", role: "viewer" })
    ).accessToken;
  });

  afterEach(() => {
    stopHardwareTelemetryBroadcaster();
    setSecurityTokenLifetimes(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    systemConfigStore.setPersistence(new MysqlRedisConfigAdapter());
  });

  it("VMAF-001: removed VMAF telemetry endpoints return 404 while GET /api/stats remains operational", async () => {
    const vmafProbesRes = await request(app)
      .get("/api/stats/vmaf-probes")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(vmafProbesRes.status).toBe(404);

    const triggerProbeRes = await request(app)
      .post("/api/stats/trigger-probe")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ cameraId: 1 });
    expect(triggerProbeRes.status).toBe(404);

    const legacyVmafRes = await request(app)
      .get("/api/vmaf/probes?recording_id=1")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(legacyVmafRes.status).toBe(404);

    vi.spyOn(redisClient, "getRedisClient").mockReturnValue({
      get: vi.fn().mockResolvedValue(null),
    } as any);
    vi.spyOn(storageDirs, "getStorageBreakdown").mockResolvedValue({
      rootPath: "/data",
      canonicalRoot: "/data",
      totalDiskBytes: 1000,
      freeDiskBytes: 600,
      usedDiskBytes: 400,
      usedPct: 40,
      raw: { posixPath: "/data/raw", canonicalPath: "/data/raw", bytes: 100, fileCount: 1 },
      compressed: { posixPath: "/data/compressed", canonicalPath: "/data/compressed", bytes: 50, fileCount: 1 },
      tmp: { posixPath: "/data/tmp", canonicalPath: "/data/tmp", bytes: 0, fileCount: 0 },
      cachedAtMs: Date.now(),
    });
    vi.spyOn(storageDirs, "getStorageBreakdown").mockResolvedValue({
      rootPath: "/data",
      canonicalRoot: "/data",
      totalDiskBytes: 1000,
      freeDiskBytes: 600,
      usedDiskBytes: 400,
      usedPct: 40,
      raw: { posixPath: "/data/raw", canonicalPath: "/data/raw", bytes: 100, fileCount: 1 },
      compressed: { posixPath: "/data/compressed", canonicalPath: "/data/compressed", bytes: 50, fileCount: 1 },
      tmp: { posixPath: "/data/tmp", canonicalPath: "/data/tmp", bytes: 0, fileCount: 0 },
      cachedAtMs: Date.now(),
    });

    vi.spyOn(dbConnection, "getDbPool").mockReturnValue({
      query: vi.fn(async (sql: string) => {
        if (sql.includes("GROUP BY status")) return [[{ status: "QUEUED", c: 2 }]];
        if (sql.includes("SUM(raw_size_bytes)")) return [[{ raw: 1000, comp: 400 }]];
        return [[]];
      }),
    } as any);
    vi.spyOn(fsp, "readFile").mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    const statsRes = await request(app)
      .get("/api/stats")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.queue.queued).toBe(2);
    expect(statsRes.body.savings.savingsPct).toBe(60);
  });

  it("BACKEND-006: isCollectingTelemetry guard prevents overlapping hardware broadcaster runs when probes are slow", async () => {
    vi.useFakeTimers();

    const emitSpy = vi.fn();
    const fakeIo = {
      sockets: {
        adapter: {
          rooms: new Map([["system", new Set(["socket-1"])]]),
        },
      },
      to: vi.fn(() => ({ emit: emitSpy })),
    };
    vi.spyOn(gatewayMod, "getActiveSocketServer").mockReturnValue(fakeIo as any);

    let telemetryStarts = 0;
    let releaseSlowProbe!: () => void;
    let blockFirstProbe = true;

    vi.spyOn(redisClient, "getRedisClient").mockReturnValue({
      get: vi.fn(async () => {
        telemetryStarts += 1;
        if (blockFirstProbe) {
          await new Promise<void>((resolve) => {
            releaseSlowProbe = resolve;
          });
        }
        return null;
      }),
    } as any);

    vi.spyOn(storageDirs, "getStorageBreakdown").mockResolvedValue({
      rootPath: "/data",
      canonicalRoot: "/data",
      totalDiskBytes: 1000,
      freeDiskBytes: 600,
      usedDiskBytes: 400,
      usedPct: 40,
      raw: { posixPath: "/data/raw", canonicalPath: "/data/raw", bytes: 100, fileCount: 1 },
      compressed: { posixPath: "/data/compressed", canonicalPath: "/data/compressed", bytes: 50, fileCount: 1 },
      tmp: { posixPath: "/data/tmp", canonicalPath: "/data/tmp", bytes: 0, fileCount: 0 },
      cachedAtMs: Date.now(),
    });

    vi.spyOn(dbConnection, "getDbPool").mockReturnValue({
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SUM(raw_size_bytes)")) return [[{ raw: 0, comp: 0 }]];
        return [[]];
      }),
    } as any);
    vi.spyOn(fsp, "readFile").mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    startHardwareTelemetryBroadcaster(100);

    // 4 intervals pass while first probe is still blocked -> only 1 execution must start
    await vi.advanceTimersByTimeAsync(450);
    expect(telemetryStarts).toBe(1);
    expect(emitSpy).not.toHaveBeenCalled();

    // Unblock first probe and allow its remaining async steps to finish before tick 5 (500ms)
    blockFirstProbe = false;
    releaseSlowProbe();
    await vi.advanceTimersByTimeAsync(10);
    expect(emitSpy).toHaveBeenCalledTimes(1);

    // Subsequent tick at 500ms starts a fresh execution cleanly
    await vi.advanceTimersByTimeAsync(50);
    expect(telemetryStarts).toBe(2);
    expect(emitSpy).toHaveBeenCalledTimes(2);
  });
});

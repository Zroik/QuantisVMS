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

  it("GET /api/stats/processes requires auth and returns 1 deduplicated row per recording with chunk & Redis stage info", async () => {
    const unauth = await request(app).get("/api/stats/processes");
    expect(unauth.status).toBe(401);

    vi.spyOn(redisClient, "getRedisClient").mockReturnValue({
      hgetall: vi.fn().mockResolvedValue({
        "2389": JSON.stringify({
          phase: "ENCODING",
          percent: 76,
          chunk_index: 10,
          total_chunks: 12,
          cq: 48,
          updated_at: Date.now(),
        }),
      }),
      get: vi.fn().mockResolvedValue(String(Date.now())),
    } as any);

    vi.spyOn(dbConnection, "getDbPool").mockReturnValue({
      query: vi.fn(async (sql: string) => {
        if (sql.includes("WHERE r.status IN")) {
          return [
            [
              {
                id: 2389,
                camera_id: 177,
                camera_name: "IP Webcam (Hotspot)",
                status: "ENCODING",
                raw_path: "/data/raw/cam177/20261123_040117_1_2.mp4",
                compressed_path: null,
                duration_sec: 1948,
                raw_size_bytes: 4901745279,
                compressed_size_bytes: null,
                optimal_cq: null,
                vmaf_mean: null,
                vmaf_p25: null,
                attempts: 0,
                failure_reason: null,
                started_at: "2026-11-23T04:01:17.000Z",
                ended_at: "2026-11-23T04:33:44.000Z",
                updated_at: "2026-11-23T06:24:57.000Z",
              },
            ],
          ];
        }
        if (sql.includes("FROM recordings r") && sql.includes("LIMIT 30")) {
          return [
            [
              {
                id: 2389,
                camera_id: 177,
                camera_name: "IP Webcam (Hotspot)",
                status: "ENCODING",
                raw_path: "/data/raw/cam177/20261123_040117_1_2.mp4",
                compressed_path: null,
                duration_sec: 1948,
                raw_size_bytes: 4901745279,
                compressed_size_bytes: null,
                optimal_cq: null,
                vmaf_mean: null,
                vmaf_p25: null,
                attempts: 0,
                failure_reason: null,
                started_at: "2026-11-23T04:01:17.000Z",
                ended_at: "2026-11-23T04:33:44.000Z",
                updated_at: "2026-11-23T06:24:57.000Z",
              },
              {
                id: 2387,
                camera_id: 177,
                camera_name: "IP Webcam (Hotspot)",
                status: "COMPLETED",
                raw_path: "/data/raw/cam177/20261123_031553_1_1.mp4",
                compressed_path: "/data/compressed/cam177/20261123_031553_1_1.mp4",
                duration_sec: 2648,
                raw_size_bytes: 6594320682,
                compressed_size_bytes: 970137514,
                optimal_cq: 18,
                vmaf_mean: 75.57,
                vmaf_p25: 0,
                attempts: 0,
                failure_reason: null,
                started_at: "2026-11-23T03:15:53.000Z",
                ended_at: "2026-11-23T04:00:00.000Z",
                updated_at: "2026-11-23T06:23:08.000Z",
              },
            ],
          ];
        }
        if (sql.includes("FROM recording_chunks")) {
          return [
            [
              { recording_id: 2389, total_chunks: 12, encoded_chunks: 10, avg_cq: 48 },
            ],
          ];
        }
        return [[]];
      }),
    } as any);

    const res = await request(app)
      .get("/api/stats/processes")
      .set("Authorization", `Bearer ${viewerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.summary.activeCount).toBe(1);
    expect(res.body.summary.workerOnline).toBe(true);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0].recordingId).toBe(2389);
    expect(res.body.items[0].fileName).toBe("20261123_040117_1_2.mp4");
    expect(res.body.items[0].progressPct).toBe(76);
    expect(res.body.items[0].stageDetail).toContain("Encoding chunk 11/12");
    expect(res.body.items[1].recordingId).toBe(2387);
    expect(res.body.items[1].progressPct).toBe(100);
  });

  it("Finding #13: exposes queuedAt, processingStartedAt, stageStartedAt and granular stage details", async () => {
    const stageStartMs = Date.UTC(2026, 10, 27, 12, 0, 5);
    vi.spyOn(redisClient, "getRedisClient").mockReturnValue({
      hgetall: vi.fn().mockResolvedValue({
        "3001": JSON.stringify({
          phase: "PROBING",
          percent: 12,
          detail: "timeline_source",
          stage_started_at: stageStartMs,
          updated_at: Date.now(),
        }),
        "3002": JSON.stringify({
          phase: "VERIFYING",
          percent: 99,
          detail: "verify_decode_full",
          stage_started_at: stageStartMs + 1000,
          updated_at: Date.now(),
        }),
      }),
      get: vi.fn().mockResolvedValue(String(Date.now())),
    } as any);

    vi.spyOn(dbConnection, "getDbPool").mockReturnValue({
      query: vi.fn(async (sql: string) => {
        if (sql.includes("WHERE r.status IN")) {
          return [
            [
              {
                id: 3001,
                camera_id: 1,
                camera_name: "Cam 1",
                status: "PROBING",
                raw_path: "/data/raw/cam1/a.mp4",
                compressed_path: null,
                duration_sec: 60,
                raw_size_bytes: 1000000,
                compressed_size_bytes: null,
                optimal_cq: null,
                vmaf_mean: null,
                vmaf_p25: null,
                attempts: 0,
                failure_reason: null,
                started_at: "2026-11-27T11:50:00.000Z",
                ended_at: "2026-11-27T11:51:00.000Z",
                queued_at: "2026-11-27T11:55:00.000Z",
                processing_started_at: "2026-11-27T12:00:00.000Z",
                updated_at: "2026-11-27T12:00:05.000Z",
              },
              {
                id: 3002,
                camera_id: 1,
                camera_name: "Cam 1",
                status: "VERIFYING",
                raw_path: "/data/raw/cam1/b.mp4",
                compressed_path: "/data/compressed/cam1/b.mp4.partial",
                duration_sec: 60,
                raw_size_bytes: 1000000,
                compressed_size_bytes: null,
                optimal_cq: 28,
                vmaf_mean: null,
                vmaf_p25: null,
                attempts: 0,
                failure_reason: null,
                started_at: "2026-11-27T11:40:00.000Z",
                ended_at: "2026-11-27T11:41:00.000Z",
                queued_at: "2026-11-27T11:45:00.000Z",
                processing_started_at: "2026-11-27T11:50:00.000Z",
                updated_at: "2026-11-27T12:00:06.000Z",
              },
            ],
          ];
        }
        return [[]];
      }),
    } as any);

    const res = await request(app)
      .get("/api/stats/processes")
      .set("Authorization", `Bearer ${viewerToken}`);

    expect(res.status).toBe(200);
    const byId = new Map<number, any>(res.body.items.map((it: any) => [it.recordingId, it]));
    expect(byId.get(3001)).toMatchObject({
      stageDetail: "Scanning source video timeline",
      progressPct: 12,
      queuedAt: "2026-11-27T11:55:00.000Z",
      processingStartedAt: "2026-11-27T12:00:00.000Z",
      stageStartedAt: new Date(stageStartMs).toISOString(),
    });
    expect(byId.get(3002)).toMatchObject({
      stageDetail: "Running final decode integrity check",
      progressPct: 99,
      queuedAt: "2026-11-27T11:45:00.000Z",
      processingStartedAt: "2026-11-27T11:50:00.000Z",
      stageStartedAt: new Date(stageStartMs + 1000).toISOString(),
    });
  });
});

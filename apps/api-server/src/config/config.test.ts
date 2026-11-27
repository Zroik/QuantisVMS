import { EventEmitter } from "node:events";
import dgram from "node:dgram";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { generateTokens } from "../auth/service.js";
import { InMemoryConfigAdapter, systemConfigStore, MysqlRedisConfigAdapter } from "./store.js";
import { resolveContainedSubdir, StorageContainmentError } from "./storage-dirs.js";
import { probeSntpOffset, parseSntpResponsePacket } from "./ntp-probe.js";
import { resetPingRateLimiter, setConfigOutboundDnsResolver } from "../routes/config.js";

describe("Phase 3 Backend: SystemConfigStore, StorageDirectoryManager & SNTP/Ping Guards", () => {
  const app = createApp();
  let tempRoot: string;
  let memoryAdapter: InMemoryConfigAdapter;
  let adminToken: string;
  let viewerToken: string;

  beforeEach(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vms-cfg-sandbox-"));
    memoryAdapter = new InMemoryConfigAdapter();
    systemConfigStore.setPersistence(memoryAdapter, { storageRoot: tempRoot });
    resetPingRateLimiter();
    setConfigOutboundDnsResolver(undefined);

    adminToken = (
      await generateTokens({ userId: 1, username: "cfg_admin", role: "admin" })
    ).accessToken;
    viewerToken = (
      await generateTokens({ userId: 2, username: "cfg_viewer", role: "viewer" })
    ).accessToken;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    systemConfigStore.setPersistence(new MysqlRedisConfigAdapter());
    setConfigOutboundDnsResolver(undefined);
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("restores system defaults and appends a reset entry to the existing audit history", async () => {
    const configured = await request(app).put("/api/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ general: { instanceName: "Reset fixture" } });
    expect(configured.status).toBe(200);

    const denied = await request(app).put("/api/config")
      .set("Authorization", `Bearer ${viewerToken}`)
      .send({ reset: true });
    expect(denied.status).toBe(403);
    expect(await memoryAdapter.readAllRawSections()).toHaveProperty("general.instanceName", "Reset fixture");

    const reset = await request(app).put("/api/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ reset: true });
    expect(reset.status).toBe(200);
    expect(reset.body.config.general.instanceName).toBe("Quantis Forensic Node 01");
    expect(await memoryAdapter.readAllRawSections()).toEqual({});
    expect(memoryAdapter.globalStaticCqInvalidations).toBe(1);
    expect(memoryAdapter.publishedEvents.at(-1)).toMatchObject({ reset: true });
    const { logs } = await memoryAdapter.readAuditLogs(10);
    expect(logs.map(log => log.id)).toEqual([2, 1]);
    expect(logs[0]?.action).toBe("CONFIG_FACTORY_RESET");
  });

  it("P3.1: locks GET /api/config to admin (403 for viewer) while allowing GET /api/config/ui-public", async () => {
    const viewerFull = await request(app)
      .get("/api/config")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(viewerFull.status).toBe(403);

    const viewerPublic = await request(app)
      .get("/api/config/ui-public")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(viewerPublic.status).toBe(200);
    expect(viewerPublic.body.uiPublic.timezone).toBe("Asia/Jakarta");
    expect(viewerPublic.body.uiPublic.rawDir).toBeUndefined();
    expect(viewerPublic.body.uiPublic.allowedCors).toBeUndefined();

    const adminFull = await request(app)
      .get("/api/config")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(adminFull.status).toBe(200);
    expect(adminFull.body.config.compression.pixelFormat).toBe("nv12");
    expect(adminFull.body.config.recording.snapshotOverlay).toBe(true);
    expect(adminFull.body.config.storage.snapshotsDir).toBeUndefined();
  });

  it("P3.1: enforces .strict() unknown-key rejection, post-merge .superRefine() invariants, and deep-merge preservation", async () => {
    // Unknown top-level key -> 400
    const badTop = await request(app)
      .put("/api/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ extra: 1 });
    expect(badTop.status).toBe(400);

    // Unknown section key -> 400
    const badSec = await request(app)
      .put("/api/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ general: { instanceName: "Node A", unknownProp: true } });
    expect(badSec.status).toBe(400);

    // Cross-field invariant: highWatermarkPct >= criticalWatermarkPct -> 400
    const badWatermark = await request(app)
      .put("/api/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ storage: { highWatermarkPct: 90, criticalWatermarkPct: 90 } });
    expect(badWatermark.status).toBe(400);

    // Cross-field invariant via partial update: targetVmafP25 > existing targetVmafMean (85) -> 400
    const badVmaf = await request(app)
      .put("/api/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ compression: { targetVmafP25: 90 } });
    expect(badVmaf.status).toBe(400);

    // Encoder preset family mismatch: libx265 with NVENC preset 'p5' -> 400
    const badPreset = await request(app)
      .put("/api/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ compression: { preferredEncoder: "libx265" } });
    expect(badPreset.status).toBe(400);

    // Valid partial update preserves sibling keys & nested ai_engine.weights
    const okUpdate = await request(app)
      .put("/api/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        ai_engine: { inferenceFps: 15, weights: { person: 5 } },
        compression: { preferredEncoder: "libx265", encoderPreset: "medium", pixelFormat: "p010le" },
      });
    expect(okUpdate.status).toBe(200);
    expect(okUpdate.body.config.ai_engine.inferenceFps).toBe(15);
    expect(okUpdate.body.config.ai_engine.weights).toEqual({
      person: 5,
      vehicle: 2,
      pet: 1,
      other: 1,
    });
    expect(okUpdate.body.config.compression.preferredEncoder).toBe("libx265");
    expect(okUpdate.body.config.compression.pixelFormat).toBe("p010le");
    expect(memoryAdapter.globalStaticCqInvalidations).toBe(1);
    expect(memoryAdapter.publishedEvents.length).toBe(1);

    // Subsequent partial compression update does NOT wipe pixelFormat!
    const okSecond = await request(app)
      .put("/api/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ compression: { compressionDelayHours: 6 } });
    expect(okSecond.status).toBe(200);
    expect(okSecond.body.config.compression.pixelFormat).toBe("p010le");
    expect(okSecond.body.config.compression.preferredEncoder).toBe("libx265");

    const auditRes = await request(app)
      .get("/api/config/audit-logs")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(auditRes.status).toBe(200);
    expect(auditRes.body.logs.length).toBe(2);
  });

  it("P3.2: StorageDirectoryManager enforces canonical /data containment and blocks traversal & symlink escapes", async () => {
    const valid = await resolveContainedSubdir("/data/raw_tier2", tempRoot, {
      createIfMissing: true,
    });
    expect(valid.posixPath).toBe("/data/raw_tier2");
    expect(valid.relativeName).toBe("raw_tier2");

    await expect(resolveContainedSubdir("/data/../etc", tempRoot)).rejects.toThrow(
      StorageContainmentError
    );
    await expect(resolveContainedSubdir("/data-malicious", tempRoot)).rejects.toThrow(
      StorageContainmentError
    );
    await expect(resolveContainedSubdir("/data", tempRoot)).rejects.toThrow(
      StorageContainmentError
    );

    const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vms-outside-"));
    const symlinkPath = path.join(tempRoot, "evil_link");
    let symlinkCreated = false;
    try {
      await fsp.symlink(
        outsideDir,
        symlinkPath,
        process.platform === "win32" ? "junction" : "dir"
      );
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    try {
      if (symlinkCreated) {
        await expect(resolveContainedSubdir("/data/evil_link", tempRoot)).rejects.toThrow(
          StorageContainmentError
        );
        await expect(
          resolveContainedSubdir("/data/evil_link/nested", tempRoot, { createIfMissing: true })
        ).rejects.toThrow(StorageContainmentError);
      }
    } finally {
      await fsp.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("P3.3: probeSntpOffset parses real RFC 4330 SNTP stratum & offset and blocks internal hosts by default", async () => {
    await expect(probeSntpOffset("127.0.0.1")).rejects.toThrow(/Blocked|blocked/);
    await expect(probeSntpOffset("redis")).rejects.toThrow(/Blocked|blocked/);

    const pkt = Buffer.alloc(48, 0);
    pkt[0] = 0x24;
    pkt[1] = 2; // Stratum 2
    const refMs = Date.UTC(2026, 10, 18, 12, 0, 0);
    const ntpSec = Math.floor(refMs / 1000) + 2_208_988_800;
    pkt.writeUInt32BE(ntpSec >>> 0, 40);
    pkt.writeUInt32BE(0, 44);

    const parsed = parseSntpResponsePacket(pkt, refMs - 50, refMs - 10);
    expect(parsed.stratum).toBe(2);
    expect(parsed.rttMs).toBe(40);
    expect(parsed.offsetMs).toBe(30); // serverTx = refMs, midpoint = refMs - 30 -> +30ms

    const kodPkt = Buffer.alloc(48, 0);
    kodPkt[1] = 0;
    expect(() => parseSntpResponsePacket(kodPkt, 1000, 1010)).toThrow(/stratum/i);

    const udpServer = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => udpServer.bind(0, "127.0.0.1", () => resolve()));
    const serverPort = (udpServer.address() as any).port as number;

    udpServer.on("message", (_msg, rinfo) => {
      const resp = Buffer.alloc(48, 0);
      resp[0] = 0x24; // LI=0, VN=4, Mode=4 (Server)
      resp[1] = 2; // Stratum 2
      const ntpEpochDelta = 2_208_988_800;
      const nowSec = Math.floor(Date.now() / 1000) + ntpEpochDelta;
      resp.writeUInt32BE(nowSec >>> 0, 40);
      resp.writeUInt32BE(0, 44);
      udpServer.send(resp, rinfo.port, rinfo.address);
    });

    try {
      // Override resolver only to obtain public validation pass while routing socket in-memory?
      // Wait: assertSafeOutboundUrl checks resolvedIps against isBlockedIpAddress, so 127.0.0.1 is blocked!
      // Verify that DNS rebinding to 127.0.0.2 is ALSO blocked!
      await expect(
        probeSntpOffset("ntp.rebind.test", {
          port: serverPort,
          resolver: async () => [{ address: "127.0.0.2", family: 4 }],
        })
      ).rejects.toThrow(/blocked/i);
    } finally {
      udpServer.close();
    }
  });

  it("P3.3 & HIGH-03: test-camera-ping blocks SSRF/DNS-rebinding and enforces 10/min rate limit", async () => {
    setConfigOutboundDnsResolver(async (hostname) => {
      if (hostname === "rebind.attacker.test") {
        return [{ address: "127.0.0.2", family: 4 }];
      }
      return [{ address: "203.0.113.10", family: 4 }];
    });

    const rebindRes = await request(app)
      .post("/api/config/test-camera-ping")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ host: "rebind.attacker.test", port: 554 });
    expect(rebindRes.status).toBe(400);

    const dockerRes = await request(app)
      .post("/api/config/test-camera-ping")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ host: "mediamtx", port: 9997 });
    expect(dockerRes.status).toBe(400);

    // Exhaust remaining 8 of 10 rate-limit slots (using invalid schema payloads so no 2.5s TCP wait is needed)
    for (let i = 0; i < 8; i++) {
      await request(app)
        .post("/api/config/test-camera-ping")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ host: "" });
    }

    const rateLimited = await request(app)
      .post("/api/config/test-camera-ping")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ host: "" });
    expect(rateLimited.status).toBe(429);
  });

  it("Task 3.5 (Q-13): POST /api/config/test-ntp and /sync-ntp return mode=diagnostic_probe and clockAdjusted=false", async () => {
    setConfigOutboundDnsResolver(async () => [{ address: "203.0.113.123", family: 4 }]);

    vi.spyOn(dgram, "createSocket").mockImplementation(() => {
      const fakeSocket = new EventEmitter() as EventEmitter & {
        send: (...args: any[]) => void;
        close: () => void;
      };
      fakeSocket.close = () => {};
      fakeSocket.send = (_buf, _offset, _len, _port, _addr, cb?: (err: Error | null) => void) => {
        cb?.(null);
        const resp = Buffer.alloc(48, 0);
        resp[0] = 0x24;
        resp[1] = 2;
        const nowSec = Math.floor(Date.now() / 1000) + 2_208_988_800;
        resp.writeUInt32BE(nowSec >>> 0, 40);
        resp.writeUInt32BE(0, 44);
        queueMicrotask(() => fakeSocket.emit("message", resp));
      };
      return fakeSocket as unknown as dgram.Socket;
    });

    for (const endpoint of ["/api/config/test-ntp", "/api/config/sync-ntp"]) {
      const res = await request(app)
        .post(endpoint)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ server: "pool.ntp.org" });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.reachable).toBe(true);
      expect(res.body.mode).toBe("diagnostic_probe");
      expect(res.body.clockAdjusted).toBe(false);
      expect(res.body.server).toBe("pool.ntp.org");
    }
  });
});

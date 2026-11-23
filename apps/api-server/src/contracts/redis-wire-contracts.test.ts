import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import { io as ClientSocket, type Socket as ClientSocketType } from "socket.io-client";
import type { ProcessExecutor } from "../vmaf/runner.js";

const {
  publishedEvents,
  redisBus,
  redisKv,
  getFakePool,
  setFakePool,
  createFakeRedis,
  createFakeRedisSub,
} = vi.hoisted(() => {
  const events: Array<{ channel: string; payload: any }> = [];
  const listeners = new Set<(channel: string, raw: string) => void>();
  const bus = {
    emitMessage: (channel: string, raw: string) => {
      for (const fn of listeners) fn(channel, raw);
    },
    onMessage: (fn: (channel: string, raw: string) => void) => {
      listeners.add(fn);
    },
  };
  const kv = new Map<string, string>();
  let currentPool: any = null;

  const makeRedis = () => ({
    status: "ready",
    publish: vi.fn(async (channel: string, raw: string) => {
      const parsed = JSON.parse(raw);
      events.push({ channel, payload: parsed });
      bus.emitMessage(channel, raw);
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
            bus.emitMessage(channel, raw);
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
  });

  const makeRedisSub = () => {
    const msgHandlers = new Set<(channel: string, raw: string) => void>();
    const sub = {
      subscribe: vi.fn(async (...args: any[]) => {
        const cb = args.find((a) => typeof a === "function");
        if (cb) cb(null, args.length - 1);
        return args.length;
      }),
      on: vi.fn((event: string, fn: (channel: string, raw: string) => void) => {
        if (event === "message") msgHandlers.add(fn);
        return sub;
      }),
      off: vi.fn((event: string, fn: (channel: string, raw: string) => void) => {
        if (event === "message") msgHandlers.delete(fn);
        return sub;
      }),
    };
    bus.onMessage((channel: string, raw: string) => {
      for (const fn of msgHandlers) fn(channel, raw);
    });
    return sub;
  };

  return {
    publishedEvents: events,
    redisBus: bus,
    redisKv: kv,
    getFakePool: () => currentPool,
    setFakePool: (p: any) => {
      currentPool = p;
    },
    createFakeRedis: makeRedis,
    createFakeRedisSub: makeRedisSub,
  };
});

const sharedRedis = createFakeRedis();
const sharedRedisSub = createFakeRedisSub();

vi.mock("../redis/client.js", () => ({
  getRedisClient: () => sharedRedis,
  getRedisSubClient: () => sharedRedisSub,
  getRateLimitRedis: () => sharedRedis,
  tryPublishRedisEvent: (channel: string, payload: unknown) => {
    void sharedRedis.publish(channel, JSON.stringify(payload));
  },
  closeRedisClients: async () => {},
}));

vi.mock("../db/connection.js", () => ({
  getDbPool: () => getFakePool(),
  closeDbPool: async () => {},
}));

import {
  CONFIG_SECTION_KEYS,
  DEFAULT_CONFIG,
  FULL_SECTION_VALIDATORS,
  PutConfigSectionsSchema,
} from "../config/schemas.js";
import {
  InMemoryConfigAdapter,
  MysqlRedisConfigAdapter,
  SystemConfigStore,
  systemConfigStore,
} from "../config/store.js";
import { CameraProvisioningService, type MediaRelayPort } from "../cameras/provisioning.service.js";
import { deriveCredentialKey, encryptRtspUrl } from "../crypto/credentials.js";
import { generateTokens } from "../auth/service.js";
import {
  InMemoryRevocationCheckAdapter,
  RedisRevocationCheckAdapter,
  setRevocationCheckPort,
} from "../auth/media-ticket.js";
import { setupSocketGateway } from "../sockets/gateway.js";
import { transitionRecordingStatus } from "../db/transitions.js";
import { evaluateDiskWatermark } from "../transcode/watermark.js";
import { processRecordingTranscode } from "../transcode/pipeline.js";
import { handleTranscodeJobFailure } from "../transcode/worker.js";
import { applyTranscodeWorkerConfigChanged } from "../worker.js";

const FIXTURES_PATH = path.resolve(
  __dirname,
  "../../../../docs/contracts/redis-wire-fixtures.json"
);
const fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH, "utf-8"));

function mockHealthyDisk(usagePct = 40) {
  const bsize = 1024;
  const blocks = 1000;
  const bavail = Math.round(blocks * (1 - usagePct / 100));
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

function makeMediaExecutor(vmafMean: number, vmafP25: number): ProcessExecutor {
  return vi.fn(async (cmd: string, args: string[]) => {
    if (cmd === "ffprobe") {
      return {
        exitCode: 0,
        timedOut: false,
        stdout: JSON.stringify({
          streams: [
            {
              width: 1920,
              height: 1080,
              nb_frames: "10",
              r_frame_rate: "25/1",
              avg_frame_rate: "25/1",
              duration: "60",
            },
          ],
          format: { duration: "60", size: "1024" },
        }),
        stderr: "",
      };
    }
    if (cmd === "ffmpeg") {
      if (args.includes("-f") && args.includes("null")) {
        const isVmaf = args.some((a) => a.includes("libvmaf"));
        if (isVmaf) {
          const joined = args.join(" ");
          const match = joined.match(/log_path='([^']+)'/);
          if (match?.[1]) {
            const logPath = match[1].replace(/\\:/g, ":");
            await fsp.mkdir(path.dirname(logPath), { recursive: true });
            await fsp.writeFile(
              logPath,
              JSON.stringify({
                pooled_metrics: { vmaf: { mean: vmafMean, harmonic_mean: vmafMean - 1, min: vmafP25 } },
                frames: Array.from({ length: 10 }, (_, idx) => ({
                  frameNum: idx,
                  metrics: { vmaf: idx === 0 ? vmafP25 : vmafMean },
                })),
              }),
              "utf-8"
            );
          }
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      const outPath = args[args.length - 1];
      if (outPath && outPath !== "-") {
        await fsp.mkdir(path.dirname(outPath), { recursive: true });
        await fsp.writeFile(outPath, Buffer.alloc(1024, 0x42));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    }
    return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
  });
}

describe("@vms/api-server Redis & system_config Wire Contract Tests (Q-15)", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-api-contracts-"));
    publishedEvents.length = 0;
    redisKv.clear();
    setRevocationCheckPort(new InMemoryRevocationCheckAdapter());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    systemConfigStore.setPersistence(new MysqlRedisConfigAdapter());
    setRevocationCheckPort(new RedisRevocationCheckAdapter());
    setFakePool(null);
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("validates system_config fixtures against CONFIG_SECTION_KEYS, DEFAULT_CONFIG, FULL_SECTION_VALIDATORS, and PutConfigSectionsSchema", async () => {
    expect(fixtures.system_config.sectionKeys).toEqual([...CONFIG_SECTION_KEYS]);
    expect(fixtures.system_config.defaultSections).toEqual(DEFAULT_CONFIG);

    for (const key of CONFIG_SECTION_KEYS) {
      const parsed = FULL_SECTION_VALIDATORS[key].safeParse(
        fixtures.system_config.defaultSections[key]
      );
      expect(parsed.success).toBe(true);
    }

    for (const variantName of ["partial_update", "factory_reset"] as const) {
      const cfg = fixtures.channels["system:config_changed"][variantName].config;
      for (const key of CONFIG_SECTION_KEYS) {
        expect(FULL_SECTION_VALIDATORS[key].safeParse(cfg[key]).success).toBe(true);
      }
    }

    const partialInput = fixtures.channels["system:config_changed"].partial_update;
    const patchPayload: Record<string, unknown> = {};
    for (const sec of partialInput.updatedSections as string[]) {
      patchPayload[sec] = partialInput[sec];
    }
    expect(PutConfigSectionsSchema.safeParse(patchPayload).success).toBe(true);

    const store = new SystemConfigStore(new InMemoryConfigAdapter(), { storageRoot: tmpRoot });
    expect(await store.getFullConfig()).toEqual(fixtures.system_config.defaultSections);
  });

  it("produces and consumes system:config_changed fixtures via SystemConfigStore, MysqlRedisConfigAdapter, and worker.ts", async () => {
    const adapter = new InMemoryConfigAdapter();
    const store = new SystemConfigStore(adapter, { storageRoot: tmpRoot });
    const partialFixture = fixtures.channels["system:config_changed"].partial_update;
    const resetFixture = fixtures.channels["system:config_changed"].factory_reset;

    await store.updateSections(
      {
        camera_streaming: partialFixture.camera_streaming,
        ai_engine: partialFixture.ai_engine,
        recording: partialFixture.recording,
        network: partialFixture.network,
        performance: partialFixture.performance,
      },
      { username: "admin", ip: "127.0.0.1" }
    );

    const partialEmitted = adapter.publishedEvents[0]!;
    expect(Object.keys(partialEmitted).sort()).toEqual(Object.keys(partialFixture).sort());
    expect(partialEmitted.updatedSections).toEqual(partialFixture.updatedSections);
    expect(partialEmitted.config).toEqual(partialFixture.config);
    expect(typeof partialEmitted.timestamp).toBe("number");
    for (const sec of partialFixture.updatedSections as string[]) {
      expect(partialEmitted[sec]).toEqual(partialFixture[sec]);
    }

    await store.resetToFactory({ username: "admin", ip: "127.0.0.1" });
    const resetEmitted = adapter.publishedEvents[1]!;
    expect(Object.keys(resetEmitted).sort()).toEqual(Object.keys(resetFixture).sort());
    expect(resetEmitted.reset).toBe(true);
    expect(resetEmitted.updatedSections).toEqual(resetFixture.updatedSections);
    expect(resetEmitted.config).toEqual(resetFixture.config);
    expect(typeof resetEmitted.timestamp).toBe("number");

    // Verify MysqlRedisConfigAdapter actually publishes to system:config_changed
    const mysqlAdapter = new MysqlRedisConfigAdapter(
      () => getFakePool(),
      () => sharedRedis as any
    );
    await mysqlAdapter.publishConfigChanged(partialEmitted);
    expect(publishedEvents.some((e) => e.channel === "system:config_changed")).toBe(true);

    // Verify transcode worker consumer handles both fixture variants
    const workerState = { concurrency: 1 };
    applyTranscodeWorkerConfigChanged(JSON.stringify(partialFixture), workerState, 15_000);
    expect(workerState.concurrency).toBe(2);

    applyTranscodeWorkerConfigChanged(JSON.stringify(resetFixture), workerState, 15_000);
    expect(workerState.concurrency).toBe(1);
  });

  it("produces all 7 camera:changed variants and rest_update ai:toggle via CameraProvisioningService", async () => {
    const camFixtures = fixtures.channels["camera:changed"];
    const key = deriveCredentialKey();
    const enc101 = encryptRtspUrl("rtsp://admin:pass@192.168.100.67:554/Streaming/Channels/101", key);
    const enc102 = encryptRtspUrl("rtsp://admin:pass@192.168.100.67:554/Streaming/Channels/102", key);

    let cameraRows: any[] = [
      {
        id: 1,
        name: "Front Gate",
        rtsp_url_enc: enc101,
        rtsp_host: "192.168.100.67:554",
        enabled: 1,
        archived_at: null,
        active_yolo_classes: JSON.stringify({ resolved_active_ids: [0, 2, 7] }),
        confidence_threshold: 0.35,
        slice_index: 0,
        parent_camera_id: null,
      },
    ];

    const runQuery = async (sql: string, params: any[] = []): Promise<[any, any]> => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.includes("WHERE id = ? OR parent_camera_id = ?")) {
        const rootId = Number(params[0]);
        return [
          cameraRows.filter((r) => r.id === rootId || r.parent_camera_id === rootId),
          [],
        ];
      }
      if (s.startsWith("SELECT id, parent_camera_id FROM cameras WHERE id = ?")) {
        const id = Number(params[0]);
        return [cameraRows.filter((r) => r.id === id), []];
      }
      if (s.startsWith("SELECT id FROM cameras WHERE parent_camera_id = ?")) {
        const id = Number(params[0]);
        return [cameraRows.filter((r) => r.parent_camera_id === id), []];
      }
      if (s.startsWith("SELECT * FROM cameras WHERE id = ?")) {
        const id = Number(params[0]);
        return [cameraRows.filter((r) => r.id === id), []];
      }
      if (s.startsWith("UPDATE cameras SET active_yolo_classes = ?")) {
        const [activeJson, conf, id] = params;
        const row = cameraRows.find((r) => r.id === Number(id));
        if (row) {
          row.active_yolo_classes = activeJson;
          row.confidence_threshold = conf;
        }
        return [{ affectedRows: row ? 1 : 0 }, []];
      }
      if (s.startsWith("SELECT raw_path, compressed_path FROM recordings")) {
        return [[], []];
      }
      if (s.startsWith("SELECT snapshot_path FROM ai_detection_events")) {
        return [[], []];
      }
      return [{ affectedRows: 1 }, []];
    };

    const fakePool = {
      query: vi.fn((sql: string, params?: any[]) => runQuery(sql, params)),
      getConnection: vi.fn(async () => ({
        beginTransaction: vi.fn(async () => {}),
        query: vi.fn((sql: string, params?: any[]) => runQuery(sql, params)),
        commit: vi.fn(async () => {}),
        rollback: vi.fn(async () => {}),
        release: vi.fn(() => {}),
      })),
    } as unknown as Pool;

    const fakeRelay: MediaRelayPort = {
      syncCamera: vi.fn(async () => true),
      removeCamera: vi.fn(async () => true),
    };

    systemConfigStore.setPersistence(new InMemoryConfigAdapter(), { storageRoot: tmpRoot });
    const svc = new CameraProvisioningService(fakePool, sharedRedis as any, fakeRelay);

    // 1. added
    await svc.projectCameraFamilyState(1, { action: "added", rtspChanged: true });
    expect(publishedEvents.pop()?.payload).toEqual(camFixtures.added);

    // 2. updated_enabled
    cameraRows[0].rtsp_url_enc = enc102;
    await svc.projectCameraFamilyState(1, { action: "updated", rtspChanged: true });
    expect(publishedEvents.pop()?.payload).toEqual(camFixtures.updated_enabled);

    // 3. updated_slices
    await svc.projectCameraFamilyState(1, { action: "updated", slicesChanged: true });
    expect(publishedEvents.pop()?.payload).toEqual(camFixtures.updated_slices);

    // 4. removed_child_slice (emitted alongside slice removal)
    await svc.projectCameraFamilyState(1, {
      action: "updated",
      slicesChanged: true,
      removedChildIds: [2],
    });
    const sliceEvents = publishedEvents.splice(0);
    expect(sliceEvents.some((e) => JSON.stringify(e.payload) === JSON.stringify(camFixtures.removed_child_slice))).toBe(true);

    // 5. updated_disabled
    cameraRows[0].enabled = 0;
    await svc.projectCameraFamilyState(1, { action: "updated" });
    expect(publishedEvents.pop()?.payload).toEqual(camFixtures.updated_disabled);

    // 6. removed_archived
    cameraRows[0].archived_at = new Date("2026-11-20T16:00:00.000Z");
    await svc.projectCameraFamilyState(1, { action: "removed", archived: true });
    expect(publishedEvents.pop()?.payload).toEqual(camFixtures.removed_archived);

    // 7. ai:toggle rest_update
    redisKv.set("cam:1:rev", "2");
    await svc.updateCameraClasses(1, {
      custom_class_ids: [0, 2, 3, 5, 7, 15, 16],
      confidence_threshold: 0.35,
    });
    const aiToggleEvt = publishedEvents.find((e) => e.channel === "ai:toggle")?.payload;
    expect(aiToggleEvt).toEqual(fixtures.channels["ai:toggle"].rest_update);

    // 8. removed_purged
    publishedEvents.length = 0;
    cameraRows = [cameraRows[0]];
    await svc.purgeCamera(1);
    const purgeEvt = publishedEvents.find((e) => e.channel === "camera:changed")?.payload;
    expect(purgeEvt).toEqual(camFixtures.removed_purged);
  });

  it("consumes ai:detections, recording:status, vmaf:progress, system:alert and produces ai:toggle socket_toggle via Socket.IO gateway", async () => {
    const camRow = {
      id: 1,
      enabled: 1,
      archived_at: null,
      parent_camera_id: null,
      confidence_threshold: 0.35,
      active_yolo_classes: JSON.stringify({ resolved_active_ids: [0, 2, 7] }),
    };
    const cam2Row = {
      id: 2,
      enabled: 1,
      archived_at: null,
      parent_camera_id: null,
      confidence_threshold: 0.35,
      active_yolo_classes: JSON.stringify({ resolved_active_ids: [0, 2, 7] }),
    };
    const runSocketQuery = async (sql: string, params: any[] = []): Promise<[any, any]> => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.startsWith("SELECT id, enabled") && s.includes("FROM cameras WHERE id = ?")) {
        const cid = Number(params[0]);
        if (cid === 1) return [[camRow], []];
        if (cid === 2) return [[cam2Row], []];
        return [[], []];
      }
      if (s.startsWith("SELECT id, archived_at FROM cameras WHERE id = ?")) {
        const cid = Number(params[0]);
        if (cid === 1) return [[camRow], []];
        if (cid === 2) return [[cam2Row], []];
        return [[], []];
      }
      if (s.startsWith("SELECT * FROM cameras WHERE id = ?")) {
        const cid = Number(params[0]);
        return [cid === 1 ? [{ ...camRow }] : cid === 2 ? [{ ...cam2Row }] : [], []];
      }
      if (s.startsWith("UPDATE cameras SET active_yolo_classes = ?")) {
        const [activeJson, conf, id] = params;
        const row = Number(id) === 1 ? camRow : Number(id) === 2 ? cam2Row : null;
        if (row) {
          row.active_yolo_classes = String(activeJson);
          row.confidence_threshold = Number(conf);
        }
        return [{ affectedRows: row ? 1 : 0 }, []];
      }
      if (s.toUpperCase().startsWith("SELECT")) {
        return [[], []];
      }
      return [{ affectedRows: 1 }, []];
    };
    setFakePool({
      query: vi.fn((sql: string, params?: any[]) => runSocketQuery(sql, params)),
      getConnection: vi.fn(async () => ({
        beginTransaction: vi.fn(async () => {}),
        query: vi.fn((sql: string, params?: any[]) => runSocketQuery(sql, params)),
        commit: vi.fn(async () => {}),
        rollback: vi.fn(async () => {}),
        release: vi.fn(() => {}),
      })),
    });

    const server = http.createServer();
    const io = setupSocketGateway(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as any).port;

    const adminToken = (
      await generateTokens({ userId: 1, username: "contract_admin", role: "admin" })
    ).accessToken;

    const cam1Client: ClientSocketType = ClientSocket(`http://127.0.0.1:${port}`, {
      auth: { token: adminToken },
      transports: ["websocket"],
      reconnection: false,
    });
    const cam2AndSysClient: ClientSocketType = ClientSocket(`http://127.0.0.1:${port}`, {
      auth: { token: adminToken },
      transports: ["websocket"],
      reconnection: false,
    });

    try {
      await Promise.all([
        new Promise<void>((resolve) => cam1Client.on("connect", () => resolve())),
        new Promise<void>((resolve) => cam2AndSysClient.on("connect", () => resolve())),
      ]);

      await Promise.all([
        new Promise<void>((resolve) => cam1Client.emit("join:camera", { cameraId: 1 }, () => resolve())),
        new Promise<void>((resolve) =>
          cam2AndSysClient.emit("join:camera", { cameraId: 2 }, () => resolve())
        ),
        new Promise<void>((resolve) => cam2AndSysClient.emit("join:system", {}, () => resolve())),
      ]);

      // Producer: ai:toggle socket_toggle
      redisKv.set("cam:1:rev", "3");
      const ack = await new Promise<any>((resolve) => {
        cam1Client.emit(
          "ai:toggle_class",
          {
            cameraId: 1,
            active_class_ids: [0, 2, 7],
            confidence_threshold: 0.4,
          },
          (res: any) => resolve(res)
        );
      });
      expect(ack.ok).toBe(true);
      const socketToggleEvt = publishedEvents.find((e) => e.channel === "ai:toggle")?.payload;
      expect(socketToggleEvt).toEqual(fixtures.channels["ai:toggle"].socket_toggle);

      // Consumers: ai:detections, recording:status, vmaf:progress, system:alert
      const cam1Detections: any[] = [];
      const cam2Detections: any[] = [];
      const sysEvents: Array<{ event: string; payload: any }> = [];

      cam1Client.on("ai:detections", (p) => cam1Detections.push(p));
      cam2AndSysClient.on("ai:detections", (p) => cam2Detections.push(p));
      for (const evtName of ["recording:status", "vmaf:progress", "transcode:probe_step", "system:alert"]) {
        cam2AndSysClient.on(evtName, (p) => sysEvents.push({ event: evtName, payload: p }));
      }

      redisBus.emitMessage(
        "ai:detections",
        JSON.stringify(fixtures.channels["ai:detections"].standard)
      );
      redisBus.emitMessage(
        "ai:detections",
        JSON.stringify(fixtures.channels["ai:detections"].split_slice)
      );

      for (const variant of Object.values(fixtures.channels["recording:status"])) {
        redisBus.emitMessage("recording:status", JSON.stringify(variant));
      }
      for (const variant of Object.values(fixtures.channels["vmaf:progress"])) {
        redisBus.emitMessage("vmaf:progress", JSON.stringify(variant));
      }
      redisBus.emitMessage(
        "transcode:probe_step",
        JSON.stringify(fixtures.channels["vmaf:progress"].probing_step)
      );
      for (const variant of Object.values(fixtures.channels["system:alert"])) {
        redisBus.emitMessage("system:alert", JSON.stringify(variant));
      }

      await vi.waitFor(() => {
        expect(cam1Detections).toHaveLength(1);
        expect(cam2Detections).toHaveLength(1);
        expect(sysEvents).toHaveLength(
          Object.keys(fixtures.channels["recording:status"]).length +
            Object.keys(fixtures.channels["vmaf:progress"]).length +
            1 +
            Object.keys(fixtures.channels["system:alert"]).length
        );
      });

      expect(cam1Detections[0]).toEqual(fixtures.channels["ai:detections"].standard);
      expect(cam2Detections[0]).toEqual(fixtures.channels["ai:detections"].split_slice);

      for (const variant of Object.values(fixtures.channels["recording:status"])) {
        expect(
          sysEvents.some(
            (e) => e.event === "recording:status" && JSON.stringify(e.payload) === JSON.stringify(variant)
          )
        ).toBe(true);
      }
      for (const variant of Object.values(fixtures.channels["vmaf:progress"])) {
        expect(
          sysEvents.some(
            (e) => e.event === "vmaf:progress" && JSON.stringify(e.payload) === JSON.stringify(variant)
          )
        ).toBe(true);
      }
      for (const variant of Object.values(fixtures.channels["system:alert"])) {
        expect(
          sysEvents.some(
            (e) => e.event === "system:alert" && JSON.stringify(e.payload) === JSON.stringify(variant)
          )
        ).toBe(true);
      }
    } finally {
      cam1Client.disconnect();
      cam2AndSysClient.disconnect();
      io.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("produces recording:status, vmaf:progress, and system:alert fixtures via transitions, watermark, transcode pipeline, and worker failure handler", async () => {
    // 1. transition_queued via db/transitions.ts
    let recStatus = "RAW";
    const fakeTransitionPool = {
      getConnection: vi.fn(async () => ({
        beginTransaction: vi.fn(async () => {}),
        query: vi.fn(async (sql: string, params: any[] = []) => {
          if (sql.includes("SELECT status, camera_id FROM recordings")) {
            return [[{ status: recStatus, camera_id: 1 }], []];
          }
          if (sql.startsWith("UPDATE recordings SET")) {
            recStatus = String(params[0]);
            return [{ affectedRows: 1 }, []];
          }
          return [[], []];
        }),
        commit: vi.fn(async () => {}),
        rollback: vi.fn(async () => {}),
        release: vi.fn(() => {}),
      })),
    } as unknown as Pool;

    await transitionRecordingStatus(fakeTransitionPool, 101, "QUEUED");
    await Promise.resolve();
    const expectedQueued = fixtures.channels["recording:status"].transition_queued;
    const emittedQueued = publishedEvents.find((e) => e.channel === "recording:status")?.payload;
    expect(Object.keys(emittedQueued).sort()).toEqual(Object.keys(expectedQueued).sort());
    expect(emittedQueued.recording_id).toBe(101);
    expect(emittedQueued.camera_id).toBe(1);
    expect(emittedQueued.previous_status).toBe("RAW");
    expect(emittedQueued.status).toBe("QUEUED");
    expect(emittedQueued.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // 2. disk_watermark_warning & disk_usage_unavailable via transcode/watermark.ts
    const fakeQueue = { add: vi.fn(async () => ({ id: "job-1" })) } as any;
    const wmPool = {
      query: vi.fn(async () => [
        [{ id: 101, camera_id: 1, raw_path: "/data/raw/cam1/seg.mp4" }],
        [],
      ]),
      getConnection: fakeTransitionPool.getConnection,
    } as unknown as Pool;

    publishedEvents.length = 0;
    await evaluateDiskWatermark(88.5, wmPool, fakeQueue, sharedRedis as any, {
      highWatermarkPct: 85,
      criticalWatermarkPct: 95,
    });
    const wmWarn = publishedEvents.find((e) => e.channel === "system:alert")?.payload;
    const expectedWmWarn = fixtures.channels["system:alert"].disk_watermark_warning;
    expect(Object.keys(wmWarn).sort()).toEqual(Object.keys(expectedWmWarn).sort());
    expect(wmWarn.level).toBe(expectedWmWarn.level);
    expect(wmWarn.type).toBe(expectedWmWarn.type);
    expect(wmWarn.usage_pct).toBe(88.5);
    expect(wmWarn.high_watermark).toBe(85);
    expect(wmWarn.critical_watermark).toBe(95);
    expect(typeof wmWarn.enqueued_count).toBe("number");

    publishedEvents.length = 0;
    await evaluateDiskWatermark(Number.NaN, wmPool, fakeQueue, sharedRedis as any);
    const wmNaN = publishedEvents.find((e) => e.channel === "system:alert")?.payload;
    const expectedNaN = fixtures.channels["system:alert"].disk_usage_unavailable;
    expect(Object.keys(wmNaN).sort()).toEqual(Object.keys(expectedNaN).sort());
    expect(wmNaN.level).toBe("critical");
    expect(wmNaN.type).toBe("disk_usage_unavailable");

    // 3. processRecordingTranscode: probing_step, encoding, verifying, completed, pipeline_encoding, quality_gate_unmet
    const rawDir = path.join(tmpRoot, "raw", "cam1");
    const compDir = path.join(tmpRoot, "compressed");
    const jobTmp = path.join(tmpRoot, "tmp");
    await fsp.mkdir(rawDir, { recursive: true });
    await fsp.mkdir(path.join(compDir, "cam1"), { recursive: true });
    await fsp.mkdir(jobTmp, { recursive: true });
    const rawPath = path.join(rawDir, "rec_101.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(8192, 0x11));

    const makePipelinePool = () => {
      let status = "QUEUED";
      const runQ = async (sql: string, params: any[] = []): Promise<[any, any]> => {
        const s = sql.replace(/\s+/g, " ").trim();
        if (s.includes("FROM recordings r JOIN cameras c")) {
          return [
            [
              {
                id: 101,
                camera_id: 1,
                raw_path: rawPath,
                raw_size_bytes: 8192,
                duration_sec: 60,
                status,
                camera_name: "Gate Cam",
                target_vmaf: 85.0,
                target_vmaf_p25: 81.0,
                preferred_encoder: "libx265",
                smart_ai_sampling: 0,
                static_cq_cache: null,
                static_cq_cached_at: null,
              },
            ],
            [],
          ];
        }
        if (s.includes("FROM system_config")) return [[], []];
        if (s === "SELECT status FROM recordings WHERE id = ?") return [[{ status }], []];
        if (s.startsWith("SELECT status, camera_id FROM recordings WHERE id = ?")) {
          return [[{ status, camera_id: 1 }], []];
        }
        if (s.startsWith("UPDATE recordings SET status = ?")) {
          status = String(params[0]);
          return [{ affectedRows: 1 }, []];
        }
        if (s.startsWith("SELECT id FROM recording_chunks")) return [[{ id: 5 }], []];
        if (s.startsWith("INSERT INTO recording_chunks")) return [{ insertId: 5 }, []];
        return [[], []];
      };
      return {
        query: vi.fn((sql: string, params?: any[]) => runQ(sql, params)),
        getConnection: vi.fn(async () => ({
          beginTransaction: vi.fn(async () => {}),
          query: vi.fn((sql: string, params?: any[]) => runQ(sql, params)),
          commit: vi.fn(async () => {}),
          rollback: vi.fn(async () => {}),
          release: vi.fn(() => {}),
        })),
      } as unknown as Pool;
    };

    // 3a. Quality gate unmet -> exercises probing_step, encoding, verifying, completed, pipeline_encoding, quality_gate_unmet
    mockHealthyDisk(40);
    publishedEvents.length = 0;
    await processRecordingTranscode(101, {
      pool: makePipelinePool(),
      redis: sharedRedis as any,
      tmpDir: jobTmp,
      compressedDir: compDir,
      executor: makeMediaExecutor(82.4, 78.0),
    });

    const vmafEvents = publishedEvents.filter((e) => e.channel === "vmaf:progress").map((e) => e.payload);
    const probeStepEvt = publishedEvents.find((e) => e.channel === "transcode:probe_step")?.payload;
    expect(probeStepEvt).toBeDefined();
    expect(Object.keys(probeStepEvt).sort()).toEqual(
      Object.keys(fixtures.channels["vmaf:progress"].probing_step).sort()
    );
    expect(probeStepEvt.stage).toBe("PROBING");

    const encodingEvt = vmafEvents.find((p) => p.stage === "ENCODING" && "chunk_index" in p);
    expect(encodingEvt).toBeDefined();
    expect(Object.keys(encodingEvt).sort()).toEqual(
      Object.keys(fixtures.channels["vmaf:progress"].encoding).sort()
    );

    const verifyingEvt = vmafEvents.find((p) => p.stage === "VERIFYING" && "chunk_index" in p);
    expect(verifyingEvt).toBeDefined();
    expect(Object.keys(verifyingEvt).sort()).toEqual(
      Object.keys(fixtures.channels["vmaf:progress"].verifying).sort()
    );

    const completedEvt = vmafEvents.find((p) => p.stage === "COMPLETED");
    expect(Object.keys(completedEvt).sort()).toEqual(
      Object.keys(fixtures.channels["vmaf:progress"].completed).sort()
    );
    expect(completedEvt.done).toBe(true);
    expect(completedEvt.percent).toBe(100);

    const recEncodingEvt = publishedEvents.find(
      (e) =>
        e.channel === "recording:status" &&
        e.payload.status === "ENCODING" &&
        !("previous_status" in e.payload)
    )?.payload;
    expect(recEncodingEvt).toEqual(fixtures.channels["recording:status"].pipeline_encoding);

    const qualityAlert = publishedEvents.find(
      (e) => e.channel === "system:alert" && e.payload.type === "quality_gate_unmet"
    )?.payload;
    expect(Object.keys(qualityAlert).sort()).toEqual(
      Object.keys(fixtures.channels["system:alert"].quality_gate_unmet).sort()
    );
    expect(qualityAlert.level).toBe("warning");
    expect(qualityAlert.target_mean).toBe(85.0);

    // 3b. Critical disk watermark inside pipeline -> disk_watermark_critical_worker
    vi.restoreAllMocks();
    mockHealthyDisk(96.2);
    publishedEvents.length = 0;
    await processRecordingTranscode(101, {
      pool: makePipelinePool(),
      redis: sharedRedis as any,
      tmpDir: jobTmp,
      compressedDir: compDir,
      managedByWorker: true,
      executor: makeMediaExecutor(90, 85),
    });

    const criticalWorkerAlert = publishedEvents.find(
      (e) => e.channel === "system:alert" && e.payload.type === "disk_watermark"
    )?.payload;
    expect(Object.keys(criticalWorkerAlert).sort()).toEqual(
      Object.keys(fixtures.channels["system:alert"].disk_watermark_critical_worker).sort()
    );
    expect(criticalWorkerAlert.level).toBe("critical");
    expect(criticalWorkerAlert.recording_id).toBe(101);

    // 4. handleTranscodeJobFailure -> vmaf:progress.failed & recording:status.worker_failed
    publishedEvents.length = 0;
    await handleTranscodeJobFailure(
      makePipelinePool(),
      sharedRedis as any,
      { data: { recordingId: 101 }, opts: { attempts: 3 }, attemptsMade: 3 },
      new Error("NVENC error")
    );
    const failedVmaf = publishedEvents.find((e) => e.channel === "vmaf:progress")?.payload;
    const failedRec = publishedEvents.find(
      (e) => e.channel === "recording:status" && !("previous_status" in e.payload)
    )?.payload;
    expect(failedVmaf).toEqual(fixtures.channels["vmaf:progress"].failed);
    expect(failedRec).toEqual(fixtures.channels["recording:status"].worker_failed);
  });
});

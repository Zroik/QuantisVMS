import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const execFileMock = vi.fn();
const spawnedProcs: Array<
  EventEmitter & {
    stdout: EventEmitter & { resume: ReturnType<typeof vi.fn> };
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
    pid: number;
  }
> = [];
const spawnMock = vi.fn(() => {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { resume: ReturnType<typeof vi.fn> };
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
    pid: number;
  };
  proc.stdout = Object.assign(new EventEmitter(), { resume: vi.fn() });
  proc.stderr = new EventEmitter();
  proc.kill = vi.fn(() => true);
  proc.pid = 40000 + spawnedProcs.length + 1;
  spawnedProcs.push(proc);
  return proc;
});

vi.mock("node:child_process", () => ({
  execFile: (...args: any[]) => (execFileMock as (...a: any[]) => any)(...args),
  spawn: (...args: any[]) => (spawnMock as (...a: any[]) => any)(...args),
}));

import {
  applySystemConfigRows,
  handleCameraChangedEvent,
  handleSystemConfigChangedEvent,
} from "./main.js";
import { RecorderService } from "./recorder.js";
import { FFmpegSupervisor } from "./supervisor.js";
import { reconcileOrphanRecordings } from "./reconciler.js";

const FIXTURES_PATH = path.resolve(
  __dirname,
  "../../../../docs/contracts/redis-wire-fixtures.json"
);
const fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH, "utf-8"));

function createPublishedSpyRedis() {
  const published: Array<{ channel: string; payload: any }> = [];
  const redis = {
    publish: vi.fn(async (channel: string, raw: string) => {
      published.push({ channel, payload: JSON.parse(raw) });
      return 1;
    }),
  } as any;
  return { redis, published };
}

describe("@vms/recorder Redis & system_config Wire Contract Tests (Q-15)", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-recorder-contracts-"));
    execFileMock.mockReset();
    spawnMock.mockClear();
    spawnedProcs.length = 0;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("validates system_config fixtures through applySystemConfigRows and containment guard", async () => {
    const defaults = fixtures.system_config.defaultSections;
    const defaultRows = ["recording", "camera_streaming", "storage", "network"].map((key) => ({
      config_key: key,
      config_value: JSON.stringify(defaults[key]),
    }));

    const initial = {
      rawDir: path.join(tmpRoot, "raw_default"),
      segmentSec: 3600,
      rtspTransport: "tcp" as const,
    };

    const hydrated = await applySystemConfigRows(defaultRows, initial, tmpRoot);
    expect(hydrated.segmentSec).toBe(defaults.recording.segmentDurationMin * 60);
    expect(hydrated.clockAligned).toBe(defaults.recording.clockAligned);
    expect(hydrated.rtspTransport).toBe(defaults.camera_streaming.defaultTransport);
    expect(hydrated.rtspTimeoutMs).toBe(defaults.network.rtspReadTimeoutMs);
    expect(hydrated.rawDir).toBe(path.join(await fsp.realpath(tmpRoot), "raw"));

    const partialCfg = fixtures.channels["system:config_changed"].partial_update.config;
    const partialRows = ["recording", "camera_streaming", "storage", "network"].map((key) => ({
      config_key: key,
      config_value: JSON.stringify(partialCfg[key]),
    }));
    const updated = await applySystemConfigRows(partialRows, initial, tmpRoot);
    expect(updated.segmentSec).toBe(partialCfg.recording.segmentDurationMin * 60);
    expect(updated.rtspTimeoutMs).toBe(partialCfg.network.rtspReadTimeoutMs);

    const traversalRows = [
      { config_key: "storage", config_value: JSON.stringify({ rawDir: "../../escape" }) },
    ];
    const blocked = await applySystemConfigRows(traversalRows, initial, tmpRoot);
    expect(blocked.rawDir).toBe(initial.rawDir);
  });

  it("consumes all system:config_changed fixture variants via handleSystemConfigChangedEvent", async () => {
    const fakePool = { query: vi.fn().mockResolvedValue([[]]) } as any;
    const recorder = new RecorderService({
      pool: fakePool,
      rawDir: path.join(tmpRoot, "initial_raw"),
      segmentSec: 3600,
      rtspTransport: "tcp",
      rtspTimeoutMs: 10_000,
    });

    const partialFixture = fixtures.channels["system:config_changed"].partial_update;
    await handleSystemConfigChangedEvent(JSON.stringify(partialFixture), recorder, tmpRoot);

    expect((recorder as any).options.segmentSec).toBe(1800);
    expect((recorder as any).options.clockAligned).toBe(true);
    expect((recorder as any).options.rtspTransport).toBe("tcp");
    expect((recorder as any).options.rtspTimeoutMs).toBe(12000);
    expect((recorder as any).options.rawDir).toBe(path.join(await fsp.realpath(tmpRoot), "raw"));

    const resetFixture = fixtures.channels["system:config_changed"].factory_reset;
    await handleSystemConfigChangedEvent(JSON.stringify(resetFixture), recorder, tmpRoot);

    expect((recorder as any).options.segmentSec).toBe(3600);
    expect((recorder as any).options.rtspTimeoutMs).toBe(10000);
    expect((recorder as any).options.rtspTransport).toBe("tcp");
  });

  it("consumes every camera:changed fixture variant via handleCameraChangedEvent", async () => {
    const camEvents = fixtures.channels["camera:changed"];
    let dbCameraRow: any = { enabled: 1, archived_at: null, parent_camera_id: null };

    const fakePool = {
      query: vi.fn(async () => [[dbCameraRow]]),
    } as any;

    const recorder = new RecorderService({ pool: fakePool, rawDir: tmpRoot });
    const registerSpy = vi
      .spyOn(recorder, "registerCamera")
      .mockResolvedValue({} as FFmpegSupervisor);
    const unregisterSpy = vi.spyOn(recorder, "unregisterCamera").mockResolvedValue();
    let hasSupervisor = false;
    vi.spyOn(recorder, "getSupervisor").mockImplementation(() =>
      hasSupervisor ? ({} as FFmpegSupervisor) : undefined
    );

    const getInternalStreamUrl = (camId: number) =>
      `rtsp://internal_reader:secret@mediamtx:8554/cam${camId}`;

    // 1. added
    await handleCameraChangedEvent(JSON.stringify(camEvents.added), {
      pool: fakePool,
      recorder,
      getInternalStreamUrl,
    });
    expect(unregisterSpy).toHaveBeenCalledWith(camEvents.added.camera_id);
    expect(registerSpy).toHaveBeenCalledWith(
      camEvents.added.camera_id,
      "rtsp://internal_reader:secret@mediamtx:8554/cam1"
    );

    // 2. updated_enabled (with rtsp_url -> restarts stream)
    registerSpy.mockClear();
    unregisterSpy.mockClear();
    hasSupervisor = true;
    await handleCameraChangedEvent(JSON.stringify(camEvents.updated_enabled), {
      pool: fakePool,
      recorder,
      getInternalStreamUrl,
    });
    expect(unregisterSpy).toHaveBeenCalledWith(camEvents.updated_enabled.camera_id);
    expect(registerSpy).toHaveBeenCalledWith(
      camEvents.updated_enabled.camera_id,
      "rtsp://internal_reader:secret@mediamtx:8554/cam1"
    );

    // 3. updated_slices (no rtsp_url + running supervisor -> no restart)
    registerSpy.mockClear();
    unregisterSpy.mockClear();
    hasSupervisor = true;
    await handleCameraChangedEvent(JSON.stringify(camEvents.updated_slices), {
      pool: fakePool,
      recorder,
      getInternalStreamUrl,
    });
    expect(unregisterSpy).not.toHaveBeenCalled();
    expect(registerSpy).not.toHaveBeenCalled();

    // 4. updated_disabled (DB shows enabled = 0 -> unregisters)
    dbCameraRow = { enabled: 0, archived_at: null, parent_camera_id: null };
    await handleCameraChangedEvent(JSON.stringify(camEvents.updated_disabled), {
      pool: fakePool,
      recorder,
      getInternalStreamUrl,
    });
    expect(unregisterSpy).toHaveBeenCalledWith(camEvents.updated_disabled.camera_id);
    expect(registerSpy).not.toHaveBeenCalled();

    // 5. removed_archived, removed_purged, removed_child_slice
    for (const variant of [
      camEvents.removed_archived,
      camEvents.removed_purged,
      camEvents.removed_child_slice,
    ]) {
      unregisterSpy.mockClear();
      await handleCameraChangedEvent(JSON.stringify(variant), {
        pool: fakePool,
        recorder,
        getInternalStreamUrl,
      });
      expect(unregisterSpy).toHaveBeenCalledWith(variant.camera_id);
    }
  });

  it("produces recording:status fixtures (recorder_started & recorder_finalized) via RecorderService", async () => {
    const { redis, published } = createPublishedSpyRedis();
    const startedAt = new Date("2026-11-20T16:00:00.000Z");

    const fakePool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("INSERT INTO recordings")) {
          return [{ insertId: 101 }];
        }
        if (sql.includes("SELECT started_at FROM recordings")) {
          return [[{ started_at: startedAt }]];
        }
        return [[], []];
      }),
    } as any;

    const recorder = new RecorderService({ pool: fakePool, redis, rawDir: tmpRoot });
    const segmentPath = path.join(tmpRoot, "cam1", "20261120_160000.mp4");

    const recId = await recorder.handleNewSegment(1, segmentPath, startedAt);
    expect(recId).toBe(101);

    execFileMock.mockImplementationOnce(
      (_cmd: string, _args: string[], _opts: any, cb: Function) => {
        cb(null, {
          stdout: JSON.stringify({
            streams: [
              {
                codec_name: "h264",
                width: 1920,
                height: 1080,
                avg_frame_rate: "25/1",
                r_frame_rate: "25/1",
                duration: "60.0",
              },
            ],
            format: { duration: "60.0", size: "1024000" },
          }),
          stderr: "",
        });
      }
    );

    await recorder.handleFinalizeSegment(1, segmentPath);
    await new Promise((r) => setTimeout(r, 10));

    const statusPayloads = published
      .filter((p) => p.channel === "recording:status")
      .map((p) => p.payload);
    expect(statusPayloads).toEqual([
      fixtures.channels["recording:status"].recorder_started,
      fixtures.channels["recording:status"].recorder_finalized,
    ]);
  });

  it("produces system:alert recording_recovery_skipped fixture via reconcileOrphanRecordings", async () => {
    const { redis, published } = createPublishedSpyRedis();
    const missingRawPath = path.join(tmpRoot, "missing_segment.mp4");

    const fakePool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("WHERE status = 'RECORDING'")) {
          return [
            [
              {
                id: 101,
                camera_id: 1,
                raw_path: missingRawPath,
                started_at: new Date("2026-11-20T16:00:00.000Z"),
              },
            ],
          ];
        }
        if (sql.includes("SELECT id FROM cameras")) {
          return [[{ id: 1 }]];
        }
        return [{ affectedRows: 1 }];
      }),
    } as any;

    const result = await reconcileOrphanRecordings(fakePool, redis, tmpRoot);
    expect(result.failed).toBe(1);

    const expected = fixtures.channels["system:alert"].recording_recovery_skipped;
    const alert = published.find((p) => p.channel === "system:alert")?.payload;
    expect(alert).toBeDefined();
    expect(Object.keys(alert).sort()).toEqual(Object.keys(expected).sort());
    expect(alert.level).toBe(expected.level);
    expect(alert.type).toBe(expected.type);
    expect(alert.recording_id).toBe(expected.recording_id);
    expect(typeof alert.reason).toBe("string");
    expect(alert.reason.length).toBeGreaterThan(0);
    expect(alert.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("produces system:alert camera_stream_offline fixture via FFmpegSupervisor", async () => {
    vi.useFakeTimers();
    const { redis, published } = createPublishedSpyRedis();
    const supervisor = new FFmpegSupervisor({
      cameraId: 1,
      rtspUrl: "rtsp://internal_reader:secret@mediamtx:8554/cam1",
      outputDir: path.join(tmpRoot, "cam1"),
      redis,
    });

    try {
      await supervisor.start();
      const delaysSec = [1, 2, 4, 8];
      for (let i = 0; i < 5; i++) {
        const proc = spawnedProcs[i];
        expect(proc).toBeDefined();
        proc!.emit("exit", 1, null);
        await (supervisor as any).fileEventChain;
        if (i < 4) {
          await vi.advanceTimersByTimeAsync(delaysSec[i]! * 1000);
        }
      }

      const expected = fixtures.channels["system:alert"].camera_stream_offline;
      const alert = published.find((p) => p.channel === "system:alert")?.payload;
      expect(alert).toBeDefined();
      expect(Object.keys(alert).sort()).toEqual(Object.keys(expected).sort());
      expect(alert.level).toBe(expected.level);
      expect(alert.type).toBe(expected.type);
      expect(alert.camera_id).toBe(expected.camera_id);
      expect(alert.consecutive_failures).toBe(expected.consecutive_failures);
      expect(alert.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    } finally {
      await supervisor.stop();
    }
  });

  it("ignores malformed JSON rows and invalid segmentDurationMin in applySystemConfigRows without producing NaN", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const initial = {
      rawDir: path.join(tmpRoot, "raw_default"),
      segmentSec: 3600,
      rtspTransport: "tcp" as const,
    };

    const hydrated = await applySystemConfigRows(
      [
        { config_key: "recording", config_value: JSON.stringify({ segmentDurationMin: "bad", clockAligned: false }) },
        { config_key: "network", config_value: "{bad-json" },
        { config_key: "camera_streaming", config_value: JSON.stringify({ defaultTransport: "udp" }) },
      ],
      initial,
      tmpRoot
    );

    expect(hydrated.segmentSec).toBe(3600);
    expect(Number.isNaN(hydrated.segmentSec)).toBe(false);
    expect(hydrated.clockAligned).toBe(false);
    expect(hydrated.rtspTransport).toBe("udp");
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const invalidInputs = [
      { segmentDurationMin: "" },
      { segmentDurationMin: 0 },
      { segmentDurationMin: -10 },
      { segmentDurationMin: true },
    ];
    for (const bad of invalidInputs) {
      const res = await applySystemConfigRows(
        [{ config_key: "recording", config_value: JSON.stringify(bad) }],
        initial,
        tmpRoot
      );
      expect(res.segmentSec).toBe(3600);
    }
  });

  it("ignores invalid segmentDurationMin in handleSystemConfigChangedEvent without mutating segmentSec to NaN", async () => {
    const fakePool = { query: vi.fn().mockResolvedValue([[]]) } as any;
    const recorder = new RecorderService({
      pool: fakePool,
      rawDir: path.join(tmpRoot, "initial_raw"),
      segmentSec: 3600,
      rtspTransport: "tcp",
      rtspTimeoutMs: 10_000,
    });

    await handleSystemConfigChangedEvent(
      JSON.stringify({ recording: { segmentDurationMin: "bad" } }),
      recorder,
      tmpRoot
    );
    expect((recorder as any).options.segmentSec).toBe(3600);
    expect(Number.isNaN((recorder as any).options.segmentSec)).toBe(false);

    for (const bad of ["", 0, -5, true, null]) {
      await handleSystemConfigChangedEvent(
        JSON.stringify({ recording: { segmentDurationMin: bad } }),
        recorder,
        tmpRoot
      );
      expect((recorder as any).options.segmentSec).toBe(3600);
    }
  });

  it("rejects missing or non-positive-integer camera_id in handleCameraChangedEvent before DB or recorder calls", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let queries = 0;
    const regs: number[] = [];
    const unregs: number[] = [];

    const fakePool = {
      query: vi.fn(async () => {
        queries += 1;
        return [[]];
      }),
    } as any;

    const recorder = new RecorderService({ pool: fakePool, rawDir: tmpRoot });
    vi.spyOn(recorder, "registerCamera").mockImplementation(async (camId: number) => {
      regs.push(camId);
      return {} as FFmpegSupervisor;
    });
    vi.spyOn(recorder, "unregisterCamera").mockImplementation(async (camId: number) => {
      unregs.push(camId);
    });

    const getInternalStreamUrl = (camId: number) =>
      `rtsp://internal_reader:secret@mediamtx:8554/cam${camId}`;

    const badPayloads = [
      { action: "added" },
      { camera_id: "abc", action: "removed" },
      { camera_id: null, action: "added" },
      { camera_id: true, action: "added" },
      { camera_id: "", action: "added" },
      { camera_id: 0, action: "removed" },
      { camera_id: -1, action: "removed" },
      { camera_id: 1.5, action: "added" },
      null,
      [1, 2],
    ];

    for (const payload of badPayloads) {
      await handleCameraChangedEvent(JSON.stringify(payload), {
        pool: fakePool,
        recorder,
        getInternalStreamUrl,
      });
    }

    expect(queries).toBe(0);
    expect(unregs.length).toBe(0);
    expect(regs.length).toBe(0);
    expect(warnSpy).toHaveBeenCalledTimes(badPayloads.length);
  });
});

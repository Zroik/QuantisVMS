import { withVideoTimeline } from "./video-timeline.test-helper.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import {
  STORAGE_IDENTITY_FILENAME,
  parseMountInfo,
  formatStatDevMajorMinor,
  isStorageMountHealthy,
  isStorageMountUnavailableError,
} from "./mount-health.js";
import {
  reconcileOrphanedQueued,
  isStorageMountHealthy as isStorageMountHealthyFromEnqueue,
  MISSING_RAW_ON_HEALTHY_MOUNT_REASON,
} from "./enqueue.js";
import { processRecordingTranscode } from "./pipeline.js";
import { runDeferredRawDeletion, runSchedulerTick } from "./worker.js";
import type { ProcessExecutor } from "../vmaf/runner.js";

const OVERLAY_ROOT_ONLY_MOUNTINFO = [
  "29 1 0:25 / / rw,relatime shared:1 - overlay overlay rw,lowerdir=/var/lib/docker/overlay2/l,upperdir=/var/lib/docker/overlay2/u,workdir=/var/lib/docker/overlay2/w",
  "30 29 0:26 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
  "31 29 0:27 / /sys rw,nosuid,nodev,noexec,relatime - sysfs sysfs rw",
].join("\n");

const WSL2_9P_DATA_MOUNTINFO = [
  OVERLAY_ROOT_ONLY_MOUNTINFO,
  "42 29 0:52 / /data rw,relatime shared:18 - 9p D:\\134 rw,dirsync,aname=drvfs;path=D:\\134;uid=1000;gid=1000;symlinkroot=/mnt/",
].join("\n");

const SAME_STDEV_BIND_MOUNTINFO = [
  "29 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw,errors=remount-ro",
  "55 29 259:2 /srv/vms-data /data rw,relatime shared:22 - ext4 /dev/nvme0n1p2 rw,errors=remount-ro",
].join("\n");

const SPLIT_RAW_MOUNTINFO = [
  WSL2_9P_DATA_MOUNTINFO,
  "68 29 8:16 / /mnt/raw-vol rw,relatime shared:25 - ext4 /dev/sdb1 rw",
].join("\n");

interface FakeRec {
  id: number;
  camera_id: number;
  raw_path: string;
  compressed_path: string | null;
  raw_size_bytes: number | null;
  compressed_size_bytes: number | null;
  duration_sec: number | null;
  optimal_cq: number | null;
  vmaf_mean: number | null;
  vmaf_p25: number | null;
  quality_gate_met: number | null;
  status: string;
  failure_reason: string | null;
  attempts: number;
  verified_at: Date | null;
  raw_deleted_at: Date | null;
  updated_at: Date;
}

function createIntegrationFakePool(
  initialRows: FakeRec[],
  options: { onQuery?: (normalizedSql: string) => void | Promise<void> } = {}
) {
  const recordings = initialRows.map((r) => ({ ...r }));
  const chunks: any[] = [];
  let nextChunkId = 1;

  const exec = async (sql: string, params: any[] = []): Promise<[any, any]> => {
    const norm = sql.replace(/\s+/g, " ").trim();
    if (options.onQuery) {
      await options.onQuery(norm);
    }

    if (norm.startsWith("SELECT config_key, config_value FROM system_config")) {
      return [
        [
          {
            config_key: "compression",
            config_value: JSON.stringify({ compressionDelayHours: 0, preferredEncoder: "libx265" }),
          },
        ],
        [],
      ];
    }
    if (norm.startsWith("SELECT config_value FROM system_config")) {
      return [[], []];
    }
    if (norm.includes("FROM recordings r JOIN cameras c")) {
      const rec = recordings.find((r) => r.id === Number(params[0]));
      if (!rec) return [[], []];
      return [
        [
          {
            ...rec,
            camera_name: "Cam 1",
            target_vmaf: 85,
            target_vmaf_p25: 81,
            preferred_encoder: "libx265",
            smart_ai_sampling: 0,
            static_cq_cache: null,
            static_cq_cached_at: null,
          },
        ],
        [],
      ];
    }
    if (norm === "SELECT status FROM recordings WHERE id = ?") {
      const rec = recordings.find((r) => r.id === Number(params[0]));
      return [rec ? [{ status: rec.status }] : [], []];
    }
    if (norm.startsWith("SELECT status, camera_id FROM recordings WHERE id = ?")) {
      const rec = recordings.find((r) => r.id === Number(params[0]));
      return [rec ? [{ status: rec.status, camera_id: rec.camera_id }] : [], []];
    }
    if (norm.includes("FROM recording_activity_windows")) {
      return [[], []];
    }
    if (norm.startsWith("INSERT INTO recording_chunks")) {
      const [recId, chunkIndex, startOffset, durationSec, samplingMode, sampleStart] = params;
      let existing = chunks.find(
        (c) => c.recording_id === Number(recId) && c.chunk_index === Number(chunkIndex)
      );
      if (!existing) {
        existing = {
          id: nextChunkId++,
          recording_id: Number(recId),
          chunk_index: Number(chunkIndex),
          start_offset_sec: Number(startOffset),
          duration_sec: Number(durationSec),
          sampling_mode: String(samplingMode),
          sample_start_sec: Number(sampleStart),
          optimal_cq: null,
          gate_met: null,
          vmaf_mean: null,
          vmaf_p25: null,
          status: "PROBING",
        };
        chunks.push(existing);
      }
      return [{ insertId: existing.id }, []];
    }
    if (norm.startsWith("SELECT id FROM recording_chunks WHERE recording_id = ?")) {
      const [recId, chunkIndex] = params;
      const found = chunks.find(
        (c) => c.recording_id === Number(recId) && c.chunk_index === Number(chunkIndex)
      );
      return [found ? [{ id: found.id }] : [], []];
    }
    if (norm.startsWith("SELECT COUNT(*) AS total_chunks") && norm.includes("FROM recording_chunks")) {
      const recId = Number(params[0]);
      const recChunks = chunks.filter((c) => c.recording_id === recId);
      return [
        [
          {
            total_chunks: recChunks.length,
            verified_chunks: recChunks.filter((c) => c.status === "VERIFIED").length,
            unmet_chunks: recChunks.filter((c) => c.gate_met === 0).length,
            min_optimal_cq: 26,
          },
        ],
        [],
      ];
    }
    if (norm.startsWith("UPDATE recording_chunks SET optimal_cq = ?")) {
      const [optimalCq, gateMet, vmafMean, vmafP25, recId, chunkIndex] = params;
      const c = chunks.find(
        (row) => row.recording_id === Number(recId) && row.chunk_index === Number(chunkIndex)
      );
      if (c) {
        c.optimal_cq = Number(optimalCq);
        c.gate_met = Number(gateMet);
        c.vmaf_mean = Number(vmafMean);
        c.vmaf_p25 = Number(vmafP25);
        c.status = "PENDING";
      }
      return [{ affectedRows: c ? 1 : 0 }, []];
    }
    if (norm.startsWith("UPDATE recording_chunks SET status = 'ENCODED'")) {
      const recId = Number(params[params.length - 2]);
      const chunkIndex = Number(params[params.length - 1]);
      const c = chunks.find((row) => row.recording_id === recId && row.chunk_index === chunkIndex);
      if (c) c.status = "ENCODED";
      return [{ affectedRows: c ? 1 : 0 }, []];
    }
    if (norm.startsWith("UPDATE recording_chunks SET gate_met = ?")) {
      const [gate, mean, p25, cq, recId, index] = params;
      const chunk = chunks.find(c => Number(c.recording_id) === Number(recId) && Number(c.chunk_index) === Number(index));
      if (chunk) Object.assign(chunk, { gate_met: gate, vmaf_mean: mean, vmaf_p25: p25, optimal_cq: cq });
      return [{ affectedRows: chunk ? 1 : 0 }, []];
    }
    if (norm.startsWith("UPDATE recording_chunks SET status = 'VERIFIED'")) {
      const recId = Number(params[0]);
      for (const c of chunks) {
        if (c.recording_id === recId) c.status = "VERIFIED";
      }
      return [{ affectedRows: 1 }, []];
    }
    if (norm.startsWith("INSERT INTO vmaf_probe_logs")) {
      return [{ insertId: 1 }, []];
    }
    if (norm.includes("FROM vmaf_probe_logs")) {
      return [[], []];
    }
    if (norm.startsWith("SELECT id, raw_path, compressed_path, verified_at FROM recordings WHERE status = 'COMPLETED'")) {
      const rows = recordings
        .filter(
          (r) =>
            r.status === "COMPLETED" &&
            r.quality_gate_met === 1 &&
            r.compressed_path !== null &&
            r.raw_deleted_at === null &&
            r.raw_path !== null &&
            r.verified_at !== null
        )
        .map((r) => ({ ...r }));
      return [rows, []];
    }
    if (norm === "UPDATE recordings SET raw_deleted_at = UTC_TIMESTAMP(3) WHERE id = ?") {
      const rec = recordings.find((r) => r.id === Number(params[0]));
      if (rec) rec.raw_deleted_at = new Date();
      return [{ affectedRows: rec ? 1 : 0 }, []];
    }
    if (norm.startsWith("SELECT id FROM recordings WHERE id IN (?) AND status IN ('PROBING', 'ENCODING', 'VERIFYING')")) {
      const ids = (params[0] as number[]).map(Number);
      return [
        recordings
          .filter((r) => ids.includes(r.id) && ["PROBING", "ENCODING", "VERIFYING"].includes(r.status))
          .map((r) => ({ id: r.id })),
        [],
      ];
    }
    if (norm.startsWith("SELECT camera_id, DATE_FORMAT(started_at")) {
      return [[], []];
    }
    if (norm.startsWith("SELECT r.id, r.camera_id, r.raw_path")) {
      return [
        recordings
          .filter((r) => r.status === "RAW")
          .map((r) => ({
            id: r.id,
            camera_id: r.camera_id,
            raw_path: r.raw_path,
            started_at: new Date(Date.now() - 3600_000),
            ended_at: new Date(Date.now() - 3500_000),
            raw_size_bytes: r.raw_size_bytes ?? 4096,
            total_activity: 0,
          })),
        [],
      ];
    }
    if (norm.includes("WHERE status IN ('QUEUED', 'PROBING', 'ENCODING', 'VERIFYING')")) {
      const staleSec = Number(params[0] ?? 600);
      const cutoffMs = Date.now() - staleSec * 1000;
      return [
        recordings
          .filter(
            (r) =>
              ["QUEUED", "PROBING", "ENCODING", "VERIFYING"].includes(r.status) &&
              r.updated_at.getTime() < cutoffMs
          )
          .map((r) => ({ ...r })),
        [],
      ];
    }
    if (norm.startsWith("UPDATE recordings SET ")) {
      const m = norm.match(/^UPDATE recordings SET (.+?) WHERE (.+)$/);
      if (!m) throw new Error(`Unhandled UPDATE SQL: ${norm}`);
      const assigns = m[1]!.split(",").map((s) => s.trim());
      const recId = Number(params[assigns.length]);
      const rec = recordings.find((r) => r.id === recId);
      if (!rec) return [{ affectedRows: 0 }, []];
      assigns.forEach((a, idx) => {
        const col = a.split("=")[0]!.trim() as keyof FakeRec;
        (rec as any)[col] = params[idx];
      });
      rec.updated_at = new Date();
      return [{ affectedRows: 1 }, []];
    }

    throw new Error(`Unhandled SQL in mount-health test pool: ${norm}`);
  };

  const pool = {
    query: vi.fn((sql: string, params?: any[]) => exec(sql, params)),
    getConnection: vi.fn(async () => ({
      beginTransaction: vi.fn(async () => {}),
      query: vi.fn((sql: string, params?: any[]) => exec(sql, params)),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      release: vi.fn(() => {}),
    })),
  } as unknown as Pool;

  return { pool, recordings };
}

function makeFakeQueue() {
  return {
    add: vi.fn().mockResolvedValue({ id: "requeued" }),
    getJob: vi.fn().mockResolvedValue(null),
    getJobs: vi.fn().mockResolvedValue([]),
    isPaused: vi.fn().mockResolvedValue(false),
    pause: vi.fn().mockResolvedValue(undefined),
    resume: vi.fn().mockResolvedValue(undefined),
  } as unknown as Queue;
}

function makeFakeRedis() {
  return {
    set: vi.fn().mockResolvedValue("OK"),
    get: vi.fn().mockResolvedValue(null),
    publish: vi.fn().mockResolvedValue(1),
  } as unknown as Redis;
}

function makeFastMediaExecutor(compSize = 1024, duration = 30): ProcessExecutor {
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
              nb_frames: "300",
              r_frame_rate: "30/1",
              avg_frame_rate: "30/1",
              duration: String(duration),
            },
          ],
          format: { duration: String(duration), size: String(compSize) },
        }),
        stderr: "",
      };
    }

    if (cmd === "ffmpeg") {
      if (args.includes("-f") && args.includes("null")) {
        const joined = args.join(" ");
        const match = joined.match(/log_path='([^']+)'/);
        if (match?.[1]) {
          const logPath = match[1].replace(/\\:/g, ":");
          await fsp.mkdir(path.dirname(logPath), { recursive: true });
          await fsp.writeFile(
            logPath,
            JSON.stringify({
              pooled_metrics: { vmaf: { mean: 92.0, harmonic_mean: 91.0, min: 88.0 } },
              frames: Array.from({ length: 300 }, (_, i) => ({
                frameNum: i,
                metrics: { vmaf: 92.0 },
              })),
            }),
            "utf8"
          );
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      const outPath = args[args.length - 1];
      if (outPath && outPath !== "-") {
        await fsp.mkdir(path.dirname(outPath), { recursive: true });
        await fsp.writeFile(outPath, Buffer.alloc(compSize, 0x33));
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    }

    return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
  });
}

function makeRecRow(overrides: Partial<FakeRec>): FakeRec {
  return {
    id: 1,
    camera_id: 1,
    raw_path: "/data/raw/cam1/default.mp4",
    compressed_path: null,
    raw_size_bytes: 8192,
    compressed_size_bytes: null,
    duration_sec: 30,
    optimal_cq: null,
    vmaf_mean: null,
    vmaf_p25: null,
    quality_gate_met: null,
    status: "RAW",
    failure_reason: null,
    attempts: 0,
    verified_at: null,
    raw_deleted_at: null,
    updated_at: new Date(Date.now() - 1_200_000),
    ...overrides,
  };
}

function spyLinuxVirtualMountFs(
  dirs: Record<string, { dev?: number; blocks?: number; realpath?: string }>
) {
  const normalizeKey = (p: unknown) => String(p).replace(/\\/g, "/");

  vi.spyOn(fsp, "stat").mockImplementation((async (p: any) => {
    const key = normalizeKey(p);
    const entry = dirs[key];
    if (!entry) {
      const err = new Error(`ENOENT: ${key}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return {
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
      dev: entry.dev ?? 52,
    } as any;
  }) as any);

  vi.spyOn(fsp, "lstat").mockImplementation((async (p: any) => {
    const key = normalizeKey(p);
    const entry = dirs[key];
    if (!entry) {
      const err = new Error(`ENOENT: ${key}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return {
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
      dev: entry.dev ?? 52,
    } as any;
  }) as any);

  vi.spyOn(fsp, "access").mockImplementation((async (p: any) => {
    const key = normalizeKey(p);
    if (!dirs[key]) {
      const err = new Error(`ENOENT: ${key}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
  }) as any);

  vi.spyOn(fsp, "statfs").mockImplementation((async (p: any) => {
    const key = normalizeKey(p);
    const entry = dirs[key];
    if (!entry) {
      const err = new Error(`ENOENT: ${key}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return {
      type: 0,
      bsize: 4096,
      blocks: entry.blocks ?? 10000,
      bfree: 5000,
      bavail: 5000,
      files: 1000,
      ffree: 500,
    } as any;
  }) as any);

  vi.spyOn(fsp, "realpath").mockImplementation((async (p: any) => {
    const key = normalizeKey(p);
    const entry = dirs[key];
    if (!entry) {
      const err = new Error(`ENOENT: ${key}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return entry.realpath ?? key;
  }) as any);
}

describe("Mount health parsing, dev_t decoding, and error classification", () => {
  it("re-exports mount-health helpers cleanly from enqueue.ts", () => {
    expect(isStorageMountHealthyFromEnqueue).toBe(isStorageMountHealthy);
  });

  it("parseMountInfo decodes mountId, parentId, devMajorMinor, octal escapes, fsType, and source", () => {
    const content = [
      "29 1 0:25 / / rw,relatime shared:1 - overlay overlay rw",
      "42 29 0:52 / /data rw,relatime master:2 - 9p D:\\134 rw,dirsync",
      "77 29 8:32 /sub\\040dir /mnt/My\\040Drive\\011tab rw,relatime shared:9 propagate_from:3 - ext4 /dev/sdc1\\040part rw",
    ].join("\n");

    const parsed = parseMountInfo(content);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({
      mountId: 29,
      parentId: 1,
      devMajorMinor: "0:25",
      mountPoint: "/",
      fsType: "overlay",
      source: "overlay",
    });
    expect(parsed[1]).toMatchObject({
      mountId: 42,
      parentId: 29,
      devMajorMinor: "0:52",
      mountPoint: "/data",
      fsType: "9p",
      source: "D:\\",
    });
    expect(parsed[2]).toMatchObject({
      mountId: 77,
      parentId: 29,
      devMajorMinor: "8:32",
      root: "/sub dir",
      mountPoint: "/mnt/My Drive\ttab",
      optionalFields: ["shared:9", "propagate_from:3"],
      fsType: "ext4",
      source: "/dev/sdc1 part",
    });
  });

  it("formatStatDevMajorMinor decodes standard and 64-bit extended Linux dev_t via BigInt", () => {
    expect(formatStatDevMajorMinor(52)).toBe("0:52");
    expect(formatStatDevMajorMinor((259 << 8) | 2)).toBe("259:2");
    expect(formatStatDevMajorMinor((8 << 8) | 16)).toBe("8:16");

    // Extended major=0x1234 (4660), minor=0x567 (1383)
    const extMajor = 0x1234n;
    const extMinor = 0x567n;
    const dev64 =
      ((extMajor & 0xfffn) << 8n) |
      ((extMajor & 0xfffff000n) << 32n) |
      (extMinor & 0xffn) |
      ((extMinor & 0xffffff00n) << 12n);
    expect(formatStatDevMajorMinor(dev64)).toBe("4660:1383");
    expect(formatStatDevMajorMinor(Number.NaN)).toBe("");
  });

  it("isStorageMountUnavailableError matches mount outages and never matches plain single-file ENOENT", () => {
    expect(isStorageMountUnavailableError(new Error("Storage mount unavailable at /data"))).toBe(true);
    expect(isStorageMountUnavailableError({ code: "ESTALE", message: "stale file handle" })).toBe(true);
    expect(isStorageMountUnavailableError({ code: "ENOTCONN" })).toBe(true);
    expect(isStorageMountUnavailableError({ code: "ENODEV" })).toBe(true);
    expect(isStorageMountUnavailableError({ code: "ENXIO" })).toBe(true);
    expect(
      isStorageMountUnavailableError(
        new Error("outer", { cause: new Error("Storage mount unavailable") })
      )
    ).toBe(true);

    const enoent = new Error("ENOENT: no such file") as NodeJS.ErrnoException;
    enoent.code = "ENOENT";
    expect(isStorageMountUnavailableError(enoent)).toBe(false);
    expect(isStorageMountUnavailableError(new Error("FFmpeg failed with exit code 1"))).toBe(false);
    expect(isStorageMountUnavailableError(null)).toBe(false);
  });
});

describe("Storage Mount Health 8 Core Scenarios & End-to-End Integrity", () => {
  let tmpRoot: string;
  let prevStorageMountId: string | undefined;
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    prevStorageMountId = process.env.STORAGE_MOUNT_ID;
    prevDataDir = process.env.DATA_DIR;
    delete process.env.STORAGE_MOUNT_ID;
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-mount-health-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevStorageMountId === undefined) delete process.env.STORAGE_MOUNT_ID;
    else process.env.STORAGE_MOUNT_ID = prevStorageMountId;
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (tmpRoot) {
      await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("Scenario 1: Correctly mounted volume passes for WSL2 9p, same-st_dev bind mount, mountInfoPath dev verification, split mount, and .quantis-storage-id", async () => {
    // 1a. WSL2 9p mount via mountInfoContent
    spyLinuxVirtualMountFs({ "/data": { dev: 52 } });
    expect(
      await isStorageMountHealthy("/data/raw/cam1/clip.mp4", "/data", {
        platform: "linux",
        inContainer: true,
        mountInfoContent: WSL2_9P_DATA_MOUNTINFO,
      })
    ).toBe(true);

    // 1b. Same-st_dev ext4 bind mount (mountId differs from /, devMajorMinor identical 259:2)
    vi.restoreAllMocks();
    spyLinuxVirtualMountFs({ "/data": { dev: (259 << 8) | 2 } });
    expect(
      await isStorageMountHealthy("/data/raw/cam1/clip.mp4", "/data", {
        platform: "linux",
        inContainer: true,
        mountInfoContent: SAME_STDEV_BIND_MOUNTINFO,
      })
    ).toBe(true);

    // 1c. Real mountInfoPath reading verifies formatStatDevMajorMinor(dirStat.dev) === targetMount.devMajorMinor
    const mountInfoFile = path.join(tmpRoot, "mountinfo");
    await fsp.writeFile(mountInfoFile, SAME_STDEV_BIND_MOUNTINFO, "utf8");
    expect(
      await isStorageMountHealthy("/data/raw/cam1/clip.mp4", "/data", {
        platform: "linux",
        inContainer: true,
        mountInfoPath: mountInfoFile,
      })
    ).toBe(true);

    // Mismatched st_dev against mountInfoPath fails closed
    vi.restoreAllMocks();
    spyLinuxVirtualMountFs({ "/data": { dev: (8 << 8) | 99 } });
    expect(
      await isStorageMountHealthy("/data/raw/cam1/clip.mp4", "/data", {
        platform: "linux",
        inContainer: true,
        mountInfoPath: mountInfoFile,
      })
    ).toBe(false);

    // 1d. Split mount where filePath lives outside /data on /mnt/raw-vol
    vi.restoreAllMocks();
    spyLinuxVirtualMountFs({
      "/data": { dev: 52 },
      "/mnt/raw-vol": { dev: (8 << 8) | 16 },
      "/mnt/raw-vol/raw": { dev: (8 << 8) | 16 },
    });
    expect(
      await isStorageMountHealthy("/mnt/raw-vol/raw/cam1/clip.mp4", "/data", {
        platform: "linux",
        inContainer: true,
        mountInfoContent: SPLIT_RAW_MOUNTINFO,
      })
    ).toBe(true);

    // 1e. Explicit .quantis-storage-id matching STORAGE_MOUNT_ID and options.expectedStorageId, rejecting symlinks/mismatch/empty
    vi.restoreAllMocks();
    const volDir = path.join(tmpRoot, "vol_with_id");
    const idFile = path.join(volDir, STORAGE_IDENTITY_FILENAME);
    await fsp.mkdir(volDir, { recursive: true });
    await fsp.writeFile(idFile, "  prod-nas-01 \n", "utf8");

    process.env.STORAGE_MOUNT_ID = "prod-nas-01";
    expect(await isStorageMountHealthy(path.join(volDir, "raw", "cam1", "a.mp4"), volDir)).toBe(true);
    expect(
      await isStorageMountHealthy(path.join(volDir, "raw", "cam1", "a.mp4"), volDir, {
        expectedStorageId: "wrong-id",
      })
    ).toBe(false);

    await fsp.writeFile(idFile, "   \n", "utf8");
    expect(await isStorageMountHealthy(path.join(volDir, "raw", "cam1", "a.mp4"), volDir)).toBe(false);

    await fsp.unlink(idFile);
    const targetOutside = path.join(tmpRoot, "real_id.txt");
    await fsp.writeFile(targetOutside, "prod-nas-01", "utf8");
    let symlinkCreated = false;
    try {
      await fsp.symlink(targetOutside, idFile);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode/elevation may reject file symlink creation
    }
    if (symlinkCreated) {
      expect(await isStorageMountHealthy(path.join(volDir, "raw", "cam1", "a.mp4"), volDir)).toBe(
        false
      );
    }

    // Deterministic symlink rejection regardless of host OS symlink privileges
    const realLstat = fsp.lstat.bind(fsp);
    vi.spyOn(fsp, "lstat").mockImplementation((async (p: any) => {
      if (String(p).endsWith(STORAGE_IDENTITY_FILENAME)) {
        return {
          isSymbolicLink: () => true,
          isFile: () => false,
          isDirectory: () => false,
          size: 11,
        } as any;
      }
      return realLstat(p);
    }) as any);
    expect(await isStorageMountHealthy(path.join(volDir, "raw", "cam1", "a.mp4"), volDir)).toBe(
      false
    );

    // 1f. requireMountpoint: true and Linux /data host auto-trigger mountinfo verification
    vi.restoreAllMocks();
    delete process.env.STORAGE_MOUNT_ID;
    const hostDataDir = path.join(tmpRoot, "host_require_mount");
    await fsp.mkdir(hostDataDir, { recursive: true });
    const hostDirReal = await fsp.realpath(hostDataDir);
    const hostDirStat = await fsp.stat(hostDirReal);
    const matchingDev = formatStatDevMajorMinor(hostDirStat.dev);
    const hostMountInfo = [
      "29 1 0:25 / / rw,relatime - overlay overlay rw",
      `88 29 ${matchingDev} / ${hostDirReal.replace(/\\/g, "/")} rw,relatime - ext4 /dev/nvme0n1p1 rw`,
    ].join("\n");
    const realReadFile = fsp.readFile.bind(fsp);
    vi.spyOn(fsp, "readFile").mockImplementation((async (p: any, enc?: any) => {
      if (String(p).replace(/\\/g, "/") === "/proc/self/mountinfo") {
        return hostMountInfo;
      }
      return realReadFile(p, enc);
    }) as any);
    expect(
      await isStorageMountHealthy(path.join(hostDataDir, "raw", "cam1", "a.mp4"), hostDataDir, {
        requireMountpoint: true,
      })
    ).toBe(true);

    // Linux host /data without container (/.dockerenv absent) still enforces /proc/self/mountinfo
    vi.restoreAllMocks();
    spyLinuxVirtualMountFs({ "/data": { dev: 52 } });
    vi.spyOn(fsp, "readFile").mockImplementation((async (p: any) => {
      if (String(p).replace(/\\/g, "/") === "/proc/self/mountinfo") {
        return WSL2_9P_DATA_MOUNTINFO;
      }
      throw new Error(`Unexpected readFile: ${String(p)}`);
    }) as any);
    expect(
      await isStorageMountHealthy("/data/raw/cam1/a.mp4", "/data", {
        platform: "linux",
        inContainer: false,
      })
    ).toBe(true);
  });

  it("Scenario 2: Missing mount fails closed for absent directory, overlay root fallback, 0-block statfs, and missing mountinfo", async () => {
    expect(
      await isStorageMountHealthy(
        path.join(tmpRoot, "missing_data", "raw", "cam1", "a.mp4"),
        path.join(tmpRoot, "missing_data")
      )
    ).toBe(false);

    // /data exists as a directory on container overlay / without a mount entry
    spyLinuxVirtualMountFs({ "/data": { dev: 25 } });
    expect(
      await isStorageMountHealthy("/data/raw/cam1/a.mp4", "/data", {
        platform: "linux",
        inContainer: true,
        mountInfoContent: OVERLAY_ROOT_ONLY_MOUNTINFO,
      })
    ).toBe(false);

    // Even allowOverlayMount: true MUST reject root "/" fallback
    expect(
      await isStorageMountHealthy("/data/raw/cam1/a.mp4", "/data", {
        platform: "linux",
        inContainer: true,
        allowOverlayMount: true,
        mountInfoContent: OVERLAY_ROOT_ONLY_MOUNTINFO,
      })
    ).toBe(false);

    // Zero-block statfs fails closed
    vi.restoreAllMocks();
    spyLinuxVirtualMountFs({ "/data": { dev: 52, blocks: 0 } });
    expect(
      await isStorageMountHealthy("/data/raw/cam1/a.mp4", "/data", {
        platform: "linux",
        inContainer: true,
        mountInfoContent: WSL2_9P_DATA_MOUNTINFO,
      })
    ).toBe(false);

    // Unreadable mountInfoPath fails closed
    vi.restoreAllMocks();
    spyLinuxVirtualMountFs({ "/data": { dev: 52 } });
    expect(
      await isStorageMountHealthy("/data/raw/cam1/a.mp4", "/data", {
        platform: "linux",
        inContainer: true,
        mountInfoPath: path.join(tmpRoot, "nonexistent_mountinfo"),
      })
    ).toBe(false);
  });

  it("Scenario 3: Empty legitimate mounted volume (zero files/subdirs) returns true", async () => {
    const emptyMountedDir = path.join(tmpRoot, "empty_legit_mount");
    await fsp.mkdir(emptyMountedDir, { recursive: true });
    const posixMountPoint = (await fsp.realpath(emptyMountedDir)).replace(/\\/g, "/");
    const emptyMountInfo = [
      "29 1 0:25 / / rw,relatime - overlay overlay rw",
      `42 29 0:52 / ${posixMountPoint} rw,relatime - 9p D:\\134 rw`,
    ].join("\n");

    expect(await fsp.readdir(emptyMountedDir)).toEqual([]);
    expect(
      await isStorageMountHealthy(
        path.join(emptyMountedDir, "raw", "cam1", "clip.mp4"),
        emptyMountedDir,
        { mountInfoContent: emptyMountInfo }
      )
    ).toBe(true);

    // Dedicated non-root overlay mount requires allowOverlayMount: true
    const dedicatedOverlayMountInfo = [
      "29 1 0:25 / / rw,relatime - overlay overlay rw",
      `42 29 0:60 / ${posixMountPoint} rw,relatime - overlay custom_overlay rw`,
    ].join("\n");
    expect(
      await isStorageMountHealthy(
        path.join(emptyMountedDir, "raw", "cam1", "clip.mp4"),
        emptyMountedDir,
        { mountInfoContent: dedicatedOverlayMountInfo }
      )
    ).toBe(false);
    expect(
      await isStorageMountHealthy(
        path.join(emptyMountedDir, "raw", "cam1", "clip.mp4"),
        emptyMountedDir,
        { mountInfoContent: dedicatedOverlayMountInfo, allowOverlayMount: true }
      )
    ).toBe(true);

    // Non-Linux fallback with zero subdirs (only .quantis-storage-id) also passes
    await fsp.writeFile(path.join(emptyMountedDir, STORAGE_IDENTITY_FILENAME), "vol-empty-1\n");
    expect(
      await isStorageMountHealthy(
        path.join(emptyMountedDir, "raw", "cam1", "clip.mp4"),
        emptyMountedDir
      )
    ).toBe(true);
  });

  it("Scenario 4: Nonempty local stub (/data/raw/cam2 & /data/raw/cam1/fake.mp4) on unmounted container overlay returns false", async () => {
    const stubDataDir = path.join(tmpRoot, "stub_overlay_data");
    await fsp.mkdir(path.join(stubDataDir, "raw", "cam2"), { recursive: true });
    await fsp.mkdir(path.join(stubDataDir, "raw", "cam1"), { recursive: true });
    await fsp.writeFile(path.join(stubDataDir, "raw", "cam2", "other.mp4"), "stub-cam2");
    await fsp.writeFile(path.join(stubDataDir, "raw", "cam1", "fake.mp4"), "stub-cam1");

    // Non-Linux host stub without .quantis-storage-id MUST return false despite nonempty subdirs/files
    expect(
      await isStorageMountHealthy(path.join(stubDataDir, "raw", "cam1", "target.mp4"), stubDataDir)
    ).toBe(false);

    // Linux container overlay "/" with nonempty stub (even if an image layer baked .quantis-storage-id) MUST return false
    await fsp.writeFile(path.join(stubDataDir, STORAGE_IDENTITY_FILENAME), "baked-stub-id\n");
    expect(
      await isStorageMountHealthy(path.join(stubDataDir, "raw", "cam1", "target.mp4"), stubDataDir, {
        mountInfoContent: OVERLAY_ROOT_ONLY_MOUNTINFO,
        expectedStorageId: "baked-stub-id",
      })
    ).toBe(false);
  });

  it("Scenario 5: Missing camera directory (/data/raw/cam1 missing) returns true on healthy mount and false on unmounted stub", async () => {
    const healthyVol = path.join(tmpRoot, "healthy_missing_cam");
    await fsp.mkdir(path.join(healthyVol, "raw"), { recursive: true });
    await fsp.writeFile(path.join(healthyVol, STORAGE_IDENTITY_FILENAME), "vol-5\n");

    const unmountedStub = path.join(tmpRoot, "unmounted_missing_cam");
    await fsp.mkdir(path.join(unmountedStub, "raw"), { recursive: true });

    expect(
      await isStorageMountHealthy(path.join(healthyVol, "raw", "cam1", "rec.mp4"), healthyVol)
    ).toBe(true);
    expect(
      await isStorageMountHealthy(path.join(unmountedStub, "raw", "cam1", "rec.mp4"), unmountedStub)
    ).toBe(false);

    // Container mountinfo verification
    spyLinuxVirtualMountFs({ "/data": { dev: 52 } });
    expect(
      await isStorageMountHealthy("/data/raw/cam1/rec.mp4", "/data", {
        platform: "linux",
        inContainer: true,
        mountInfoContent: WSL2_9P_DATA_MOUNTINFO,
      })
    ).toBe(true);
    expect(
      await isStorageMountHealthy("/data/raw/cam1/rec.mp4", "/data", {
        platform: "linux",
        inContainer: true,
        mountInfoContent: OVERLAY_ROOT_ONLY_MOUNTINFO,
      })
    ).toBe(false);
  });

  it("Scenario 6: Existing unrelated camera directory (/data/raw/cam2 present, cam1 missing) returns false on unmounted stub and true on healthy mount", async () => {
    const stubWithCam2 = path.join(tmpRoot, "stub_cam2_only");
    await fsp.mkdir(path.join(stubWithCam2, "raw", "cam2"), { recursive: true });
    await fsp.writeFile(path.join(stubWithCam2, "raw", "cam2", "cam2_clip.mp4"), "cam2-data");

    expect(
      await isStorageMountHealthy(
        path.join(stubWithCam2, "raw", "cam1", "missing.mp4"),
        stubWithCam2
      )
    ).toBe(false);

    // Linux mountinfo: unmounted overlay fails even when /data/raw/cam2 exists
    const stubPosix = (await fsp.realpath(stubWithCam2)).replace(/\\/g, "/");
    expect(
      await isStorageMountHealthy(
        path.join(stubWithCam2, "raw", "cam1", "missing.mp4"),
        stubWithCam2,
        { mountInfoContent: OVERLAY_ROOT_ONLY_MOUNTINFO }
      )
    ).toBe(false);

    // Mounted volume with /cam2 present and /cam1 missing returns true
    const healthyBindMountInfo = [
      "29 1 259:2 / / rw,relatime - ext4 /dev/nvme0n1p2 rw",
      `55 29 259:2 /srv/vms-data ${stubPosix} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
    ].join("\n");
    expect(
      await isStorageMountHealthy(
        path.join(stubWithCam2, "raw", "cam1", "missing.mp4"),
        stubWithCam2,
        { mountInfoContent: healthyBindMountInfo }
      )
    ).toBe(true);
  });

  it("Scenario 7: Mount disappearance mid-flight throws mount unavailable, preserves RAW/QUEUED, and never marks SKIPPED or raw_deleted_at", async () => {
    vi.spyOn(fsp, "statfs").mockResolvedValue({
      type: 0,
      bsize: 4096,
      blocks: 10000,
      bfree: 5000,
      bavail: 5000,
      files: 1000,
      ffree: 500,
    } as any);

    const dataDir = path.join(tmpRoot, "live_mount");
    const rawCam1Dir = path.join(dataDir, "raw", "cam1");
    const rawCam2StubDir = path.join(dataDir, "raw", "cam2");
    const compressedDir = path.join(dataDir, "compressed");
    const tmpDir = path.join(dataDir, "tmp");
    await fsp.mkdir(rawCam1Dir, { recursive: true });
    await fsp.mkdir(rawCam2StubDir, { recursive: true });
    await fsp.mkdir(path.join(compressedDir, "cam1"), { recursive: true });
    await fsp.mkdir(tmpDir, { recursive: true });

    const idFile = path.join(dataDir, STORAGE_IDENTITY_FILENAME);
    await fsp.writeFile(idFile, "vol-midflight\n");
    const rawPath = path.join(rawCam1Dir, "midflight.mp4");
    await fsp.writeFile(rawPath, Buffer.alloc(8192, 0x11));
    await fsp.writeFile(path.join(rawCam2StubDir, "stub.mp4"), "local-stub-trap");
    process.env.DATA_DIR = dataDir;

    // 7a. Mount vanishes after config load, right before rawPath access inside processRecordingTranscode
    const pipelineSetup = createIntegrationFakePool(
      [makeRecRow({ id: 701, status: "QUEUED", raw_path: rawPath })],
      {
        onQuery: async (sql) => {
          if (sql.startsWith("SELECT config_key, config_value FROM system_config")) {
            await fsp.unlink(idFile).catch(() => {});
            await fsp.unlink(rawPath).catch(() => {});
          }
        },
      }
    );

    const executor = makeFastMediaExecutor();
    let caughtErr: unknown;
    try {
      await processRecordingTranscode(701, {
        pool: pipelineSetup.pool,
        tmpDir,
        compressedDir,
        managedByWorker: true,
        executor,
      });
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeDefined();
    expect(isStorageMountUnavailableError(caughtErr)).toBe(true);
    expect(pipelineSetup.recordings[0]!.status).toBe("QUEUED");
    expect(pipelineSetup.recordings[0]!.raw_deleted_at).toBeNull();
    expect(executor).not.toHaveBeenCalled();

    // 7b. Mount vanishes mid-PROBING (executor reports ENOTCONN) -> never transitions to SKIPPED
    await fsp.writeFile(idFile, "vol-midflight\n");
    await fsp.writeFile(rawPath, Buffer.alloc(8192, 0x11));
    const probingDisconnectSetup = createIntegrationFakePool([
      makeRecRow({ id: 702, status: "QUEUED", raw_path: rawPath }),
    ]);
    const disconnectExec: ProcessExecutor = vi.fn(async () => {
      const err = new Error("ENOTCONN: transport endpoint is not connected") as NodeJS.ErrnoException;
      err.code = "ENOTCONN";
      throw err;
    });
    let probErr: unknown;
    try {
      await processRecordingTranscode(702, {
        pool: probingDisconnectSetup.pool,
        tmpDir,
        compressedDir,
        managedByWorker: true,
        executor: disconnectExec,
      });
    } catch (err) {
      probErr = err;
    }
    expect(isStorageMountUnavailableError(probErr)).toBe(true);
    expect(probingDisconnectSetup.recordings[0]!.status).not.toBe("SKIPPED");
    expect(probingDisconnectSetup.recordings[0]!.raw_deleted_at).toBeNull();

    // 7c. Scheduler, orphan reconciler, and deferred raw deletion during outage (with cam2 stub trap!)
    await fsp.unlink(idFile).catch(() => {});
    await fsp.unlink(rawPath).catch(() => {});

    const workersSetup = createIntegrationFakePool([
      makeRecRow({ id: 703, status: "RAW", raw_path: rawPath }),
      makeRecRow({ id: 704, status: "QUEUED", raw_path: path.join(rawCam1Dir, "q.mp4") }),
      makeRecRow({
        id: 705,
        status: "COMPLETED",
        quality_gate_met: 1,
        raw_path: path.join(rawCam1Dir, "done.mp4"),
        compressed_path: path.join(compressedDir, "cam1", "done.mp4"),
        verified_at: new Date(Date.now() - 7200_000),
      }),
    ]);

    const queue = makeFakeQueue();
    const redis = makeFakeRedis();

    const deletedCount = await runDeferredRawDeletion(workersSetup.pool, dataDir, 3600);
    const tick = await runSchedulerTick(workersSetup.pool, queue, redis, dataDir);
    const reconciled = await reconcileOrphanedQueued(workersSetup.pool, queue, 600, {
      dataDir,
      compressedDir,
      tmpDir,
      executor,
    });

    expect(deletedCount).toBe(0);
    expect(tick.enqueued).toBe(0);
    expect(reconciled).toBe(0);
    expect(workersSetup.recordings[0]!.status).toBe("RAW");
    expect(workersSetup.recordings[1]!.status).toBe("QUEUED");
    expect(workersSetup.recordings[2]!.raw_deleted_at).toBeNull();
  });

  it("Scenario 8: Concurrent worker retries preserve DB integrity during mount outage and recover cleanly after mount returns", async () => {
    vi.spyOn(fsp, "statfs").mockResolvedValue({
      type: 0,
      bsize: 4096,
      blocks: 10000,
      bfree: 5000,
      bavail: 5000,
      files: 1000,
      ffree: 500,
    } as any);

    const dataDir = path.join(tmpRoot, "concurrent_mount");
    const rawCam1Dir = path.join(dataDir, "raw", "cam1");
    const rawCam2StubDir = path.join(dataDir, "raw", "cam2");
    const compressedDir = path.join(dataDir, "compressed");
    const tmpDir = path.join(dataDir, "tmp");
    await fsp.mkdir(rawCam1Dir, { recursive: true });
    await fsp.mkdir(rawCam2StubDir, { recursive: true });
    await fsp.mkdir(path.join(compressedDir, "cam1"), { recursive: true });
    await fsp.mkdir(tmpDir, { recursive: true });
    await fsp.writeFile(path.join(rawCam2StubDir, "local_stub.mp4"), "stub");
    process.env.DATA_DIR = dataDir;

    const restorableRaw = path.join(rawCam1Dir, "restorable.mp4");
    const trulyGoneRaw = path.join(rawCam1Dir, "truly_gone.mp4");
    const completedMissingRaw = path.join(rawCam1Dir, "already_purged.mp4");
    const staleDate = new Date(Date.now() - 1_200_000);

    const { pool, recordings } = createIntegrationFakePool([
      makeRecRow({ id: 801, status: "QUEUED", raw_path: restorableRaw, updated_at: staleDate }),
      makeRecRow({ id: 802, status: "ENCODING", raw_path: trulyGoneRaw, updated_at: staleDate }),
      makeRecRow({
        id: 803,
        status: "COMPLETED",
        quality_gate_met: 1,
        raw_path: completedMissingRaw,
        compressed_path: path.join(compressedDir, "cam1", "already_purged.mp4"),
        verified_at: new Date(Date.now() - 7200_000),
      }),
    ]);

    const queue = makeFakeQueue();
    const executor = withVideoTimeline(makeFastMediaExecutor(1024, 30));

    // Phase A: Concurrent worker retries during mount outage (no .quantis-storage-id)
    const outageResults = await Promise.allSettled([
      processRecordingTranscode(801, {
        pool,
        tmpDir,
        compressedDir,
        managedByWorker: true,
        executor,
      }),
      processRecordingTranscode(802, {
        pool,
        tmpDir,
        compressedDir,
        managedByWorker: true,
        executor,
      }),
      reconcileOrphanedQueued(pool, queue, 600, { dataDir, compressedDir, tmpDir, executor }),
      runDeferredRawDeletion(pool, dataDir, 3600),
    ]);

    expect(outageResults[0]!.status).toBe("rejected");
    expect(outageResults[1]!.status).toBe("rejected");
    if (outageResults[0]!.status === "rejected") {
      expect(isStorageMountUnavailableError(outageResults[0]!.reason)).toBe(true);
    }
    if (outageResults[1]!.status === "rejected") {
      expect(isStorageMountUnavailableError(outageResults[1]!.reason)).toBe(true);
    }
    expect(outageResults[2]).toEqual({ status: "fulfilled", value: 0 });
    expect(outageResults[3]).toEqual({ status: "fulfilled", value: 0 });

    expect(recordings[0]!.status).toBe("QUEUED");
    expect(recordings[1]!.status).toBe("ENCODING");
    expect(recordings[2]!.raw_deleted_at).toBeNull();

    // Phase B: Mount recovers (.quantis-storage-id and restorableRaw return; trulyGoneRaw & completedMissingRaw genuinely absent)
    await fsp.writeFile(path.join(dataDir, STORAGE_IDENTITY_FILENAME), "vol-recovered\n");
    await fsp.writeFile(restorableRaw, Buffer.alloc(8192, 0x22));

    const recoveryResults = await Promise.all([
      processRecordingTranscode(801, {
        pool,
        tmpDir,
        compressedDir,
        managedByWorker: true,
        probeIntervalSec: 30,
        probeSampleSec: 10,
        executor,
      }),
      reconcileOrphanedQueued(pool, queue, 600, { dataDir, compressedDir, tmpDir, executor }),
      runDeferredRawDeletion(pool, dataDir, 3600),
    ]);

    expect(recoveryResults[0].status).toBe("COMPLETED");
    expect(recordings[0]!.status).toBe("COMPLETED");
    expect(recordings[1]!.status).toBe("SKIPPED");
    expect(recordings[1]!.failure_reason).toBe(MISSING_RAW_ON_HEALTHY_MOUNT_REASON);
    expect(recoveryResults[2]).toBe(1);
    expect(recordings[2]!.raw_deleted_at).toBeInstanceOf(Date);
  });
});

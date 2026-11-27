import { Router, type Request, type Response } from "express";
import os from "node:os";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { getRedisClient } from "../redis/client.js";
import { getDbPool } from "../db/connection.js";
import { authenticateToken } from "../auth/middleware.js";
import { getMediaMtxApiBaseUrl, getMediaMtxAuthHeader } from "../mediamtx/client.js";
import { getStorageBreakdown, resolveDefaultStorageRoot } from "../config/storage-dirs.js";
import { systemConfigStore } from "../config/store.js";
import { getActiveSocketServer } from "../sockets/gateway.js";

export const statsRouter = Router();

statsRouter.use(authenticateToken);

// Background CPU tick sampler (single 2000ms timer so concurrent HTTP polls never collide)
function readCpuTotals(): { idle: number; total: number } {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    for (const [type, time] of Object.entries(cpu.times)) {
      total += time;
      if (type === "idle") idle += time;
    }
  }
  return { idle, total };
}

let prevCpuTotals = readCpuTotals();
let cachedCpuPercent = 0.5;

function sampleCpuTicks(): number {
  const next = readCpuTotals();
  const idleDelta = next.idle - prevCpuTotals.idle;
  const totalDelta = next.total - prevCpuTotals.total;
  prevCpuTotals = next;
  if (totalDelta > 0) {
    const used = Math.max(0.5, Math.min(100, 100 - (idleDelta / totalDelta) * 100));
    cachedCpuPercent = Number(used.toFixed(1));
  }
  return cachedCpuPercent;
}

const cpuSamplerTimer = setInterval(sampleCpuTicks, 2000);
cpuSamplerTimer.unref?.();

function detectPlatformLabels(): { osPlatform: string; runtimePlatform: string } {
  const rel = os.release().toLowerCase();
  if (process.platform === "win32") {
    return { osPlatform: "Windows Host", runtimePlatform: "Node.js Process" };
  }
  if (rel.includes("microsoft") || rel.includes("wsl")) {
    return { osPlatform: "Windows Host", runtimePlatform: "WSL2 MicroVM" };
  }
  return { osPlatform: "Linux Host", runtimePlatform: "Container Runtime" };
}

async function getRealStorageStats(): Promise<{
  mountPath: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  usedPercent: number;
  rawBytes: number;
  compressedBytes: number;
  snapshotsBytes: number;
  otherBytes: number;
  storageUnavailable: boolean;
}> {
  try {
    const cfg = await systemConfigStore.getFullConfig().catch(() => null);
    const roles = cfg?.storage
      ? {
          rawDir: cfg.storage.rawDir,
          compressedDir: cfg.storage.compressedDir,
          tmpDir: cfg.storage.tmpDir,
        }
      : undefined;

    const breakdown = await getStorageBreakdown(roles, resolveDefaultStorageRoot());
    const vmsUsed = breakdown.raw.bytes + breakdown.compressed.bytes + breakdown.tmp.bytes;
    const otherBytes = Math.max(0, breakdown.usedDiskBytes - vmsUsed);
    const storageUnavailable = breakdown.totalDiskBytes <= 0;

    return {
      mountPath: breakdown.canonicalRoot || breakdown.rootPath || "/data",
      totalBytes: breakdown.totalDiskBytes,
      usedBytes: breakdown.usedDiskBytes,
      freeBytes: breakdown.freeDiskBytes,
      usedPercent: breakdown.usedPct,
      rawBytes: breakdown.raw.bytes,
      compressedBytes: breakdown.compressed.bytes,
      snapshotsBytes: breakdown.tmp.bytes,
      otherBytes,
      storageUnavailable,
    };
  } catch {
    return {
      mountPath: "/data",
      totalBytes: 0,
      usedBytes: 0,
      freeBytes: 0,
      usedPercent: 0,
      rawBytes: 0,
      compressedBytes: 0,
      snapshotsBytes: 0,
      otherBytes: 0,
      storageUnavailable: true,
    };
  }
}

const cameraBitrateHistory = new Map<
  string,
  { lastBytes: number; lastTime: number; mbps: number; kbps: number }
>();

async function getMediaMtxNetworkStats(): Promise<{
  totalIngestMbps: number;
  totalReceivedBytes: number;
  streams: Array<{
    name: string;
    ready: boolean;
    codec: string;
    resolution: string;
    bitrateMbps: number;
    bitrateKbps: number;
    readersCount: number;
    inboundBytes: number;
  }>;
}> {
  let dbCameras: Array<{ id: number; name: string }> = [];
  try {
    const pool = getDbPool();
    const [cams] = await pool.query<any[]>(
      "SELECT id, name FROM cameras WHERE enabled = 1 AND parent_camera_id IS NULL AND archived_at IS NULL"
    );
    dbCameras = cams;
  } catch {
    dbCameras = [];
  }

  try {
    const authHeader = getMediaMtxAuthHeader();
    const res = await fetch(`${getMediaMtxApiBaseUrl()}/v3/paths/list`, {
      headers: authHeader ? { Authorization: authHeader } : {},
      signal: AbortSignal.timeout(1500),
    });

    if (!res.ok) throw new Error("MediaMTX API error");
    const data = (await res.json()) as any;
    const items: any[] = data.items || [];
    const itemMap = new Map<string, any>(items.map((it: any) => [it.name, it]));

    const now = Date.now();
    let totalIngestMbps = 0;
    let totalReceivedBytes = 0;

    const streams = dbCameras.map((cam) => {
      const streamName = `cam${cam.id}`;
      const it = itemMap.get(streamName);

      if (!it || !it.ready) {
        return {
          name: streamName,
          ready: false,
          codec: "unknown",
          resolution: "unknown",
          bitrateMbps: 0,
          bitrateKbps: 0,
          readersCount: 0,
          inboundBytes: 0,
        };
      }

      const currentInbound = Number(it.inboundBytes || 0);
      totalReceivedBytes += currentInbound;

      const track = it.tracks2?.[0];
      const width = track?.codecProps?.width;
      const height = track?.codecProps?.height;

      let bitrateMbps = 0;
      let bitrateKbps = 0;

      const prev = cameraBitrateHistory.get(streamName);
      if (prev && currentInbound >= prev.lastBytes) {
        const dtSec = Math.max(0.5, (now - prev.lastTime) / 1000);
        const deltaBytes = currentInbound - prev.lastBytes;
        bitrateMbps = Number(((deltaBytes * 8) / (dtSec * 1024 * 1024)).toFixed(2));
        bitrateKbps = Math.round((deltaBytes * 8) / (dtSec * 1024));
      }

      cameraBitrateHistory.set(streamName, {
        lastBytes: currentInbound,
        lastTime: now,
        mbps: bitrateMbps,
        kbps: bitrateKbps,
      });

      totalIngestMbps += bitrateMbps;

      return {
        name: streamName,
        ready: true,
        codec: track?.codec || it.tracks?.[0] || "H.264",
        resolution: width && height ? `${width}x${height}` : "unknown",
        bitrateMbps,
        bitrateKbps,
        readersCount: it.readers?.length || 0,
        inboundBytes: currentInbound,
      };
    });

    return {
      totalIngestMbps: Number(totalIngestMbps.toFixed(2)),
      totalReceivedBytes,
      streams,
    };
  } catch {
    return {
      totalIngestMbps: 0,
      totalReceivedBytes: 0,
      streams: dbCameras.map((c) => ({
        name: `cam${c.id}`,
        ready: false,
        codec: "H.264",
        resolution: "unknown",
        bitrateMbps: 0,
        bitrateKbps: 0,
        readersCount: 0,
        inboundBytes: 0,
      })),
    };
  }
}

async function runCollectAggregatedTelemetry() {
  const redis = getRedisClient();
  let gpuStats: any = null;

  try {
    const rawGpu = await redis.get("hw:gpu");
    if (rawGpu) {
      gpuStats = JSON.parse(rawGpu);
    }
  } catch {
    // Keep null when GPU publisher is absent
  }

  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model || "unknown";
  const cpuThreads = cpus.length;
  const cpuCores = cpus.length;
  const cpuPct = cachedCpuPercent;

  const wslTotalMem = os.totalmem();
  const wslFreeMem = os.freemem();
  const wslUsedMem = Math.max(0, wslTotalMem - wslFreeMem);
  const wslRamPct = Number(((wslUsedMem / wslTotalMem) * 100).toFixed(1));

  let hostTotalMem = wslTotalMem;
  let hostUsedMem = wslUsedMem;
  let hostFreeMem = wslFreeMem;
  let hostRamPct = wslRamPct;

  try {
    let hostRamFile = path.resolve(process.env.DATA_DIR || "/data", "host_ram.json");
    if (!fs.existsSync(hostRamFile)) {
      hostRamFile = path.resolve("data", "host_ram.json");
    }
    if (fs.existsSync(hostRamFile)) {
      const raw = await fsp.readFile(hostRamFile, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && parsed.totalBytes && Date.now() - (parsed.timestamp || 0) < 30000) {
        hostTotalMem = Number(parsed.totalBytes);
        hostFreeMem = Number(parsed.freeBytes || 0);
        hostUsedMem = Number(parsed.usedBytes || hostTotalMem - hostFreeMem);
        hostRamPct = Number(parsed.percent || Number(((hostUsedMem / hostTotalMem) * 100).toFixed(1)));
      }
    }
  } catch {
    // Keep OS memory metrics
  }

  const [storage, network] = await Promise.all([
    getRealStorageStats(),
    getMediaMtxNetworkStats(),
  ]);

  const encUtil = Number(gpuStats?.enc_util ?? 0);
  const decUtil = Number(gpuStats?.dec_util ?? 0);
  const nvencActive = encUtil > 0 || decUtil > 0;
  const { osPlatform, runtimePlatform } = detectPlatformLabels();

  const pool = getDbPool();
  const [queueRows] = await pool.query<any[]>(
    "SELECT status, COUNT(*) AS c FROM recordings WHERE status IN ('QUEUED','PROBING','ENCODING','VERIFYING') GROUP BY status"
  );
  const queueCounts: Record<string, number> = {};
  for (const row of queueRows) queueCounts[row.status] = Number(row.c);

  const [savingsRows] = await pool.query<any[]>(
    "SELECT COALESCE(SUM(raw_size_bytes),0) AS raw, COALESCE(SUM(compressed_size_bytes),0) AS comp FROM recordings WHERE status = 'COMPLETED'"
  );
  const completedRawBytes = Number(savingsRows[0]?.raw || 0);
  const completedCompressedBytes = Number(savingsRows[0]?.comp || 0);

  return {
    hardware: {
      cpuModel,
      cpuCores,
      cpuThreads,
      cpuPercent: cpuPct,
      ramPercent: hostRamPct,
      ramUsedBytes: hostUsedMem,
      ramTotalBytes: hostTotalMem,
      wslRamPercent: wslRamPct,
      wslRamUsedBytes: wslUsedMem,
      wslRamTotalBytes: wslTotalMem,
      osPlatform,
      runtimePlatform,
      mountPath: storage.mountPath,
      gpuName: gpuStats?.name ?? "GPU",
      gpuStatus: gpuStats ? "online" : "offline",
      gpuUtil: gpuStats?.gpu_util ?? null,
      vramUsedMb: gpuStats?.vram_used_mb ?? null,
      vramTotalMb: gpuStats?.vram_total_mb ?? null,
      gpuTemp: gpuStats?.temp_c ?? null,
      encUtil,
      decUtil,
      nvencActive,
      diskUsedBytes: storage.usedBytes,
      diskTotalBytes: storage.totalBytes,
      diskFreeBytes: storage.freeBytes,
      diskPercent: storage.usedPercent,
      storageUnavailable: storage.storageUnavailable,
      diskBreakdown: {
        rawBytes: storage.rawBytes,
        compressedBytes: storage.compressedBytes,
        snapshotsBytes: storage.snapshotsBytes,
        otherBytes: storage.otherBytes,
        freeBytes: storage.freeBytes,
      },
      network,
    },
    queue: {
      queued: queueCounts.QUEUED || 0,
      probing: queueCounts.PROBING || 0,
      encoding: queueCounts.ENCODING || 0,
      verifying: queueCounts.VERIFYING || 0,
    },
    savings: {
      totalRawBytes: completedRawBytes,
      totalCompressedBytes: completedCompressedBytes,
      savingsPct:
        completedRawBytes > 0 && completedCompressedBytes > 0
          ? Number((((completedRawBytes - completedCompressedBytes) / completedRawBytes) * 100).toFixed(1))
          : 0,
    },
  };
}

let inflightTelemetryPromise: Promise<Awaited<ReturnType<typeof runCollectAggregatedTelemetry>>> | null = null;

export async function collectAggregatedTelemetry() {
  if (inflightTelemetryPromise) {
    return inflightTelemetryPromise;
  }
  const promise = runCollectAggregatedTelemetry();
  inflightTelemetryPromise = promise;
  try {
    return await promise;
  } finally {
    if (inflightTelemetryPromise === promise) {
      inflightTelemetryPromise = null;
    }
  }
}

let hwBroadcasterTimer: ReturnType<typeof setInterval> | null = null;
let hwBroadcasterEpoch = 0;
let isCollectingTelemetry = false;

export function startHardwareTelemetryBroadcaster(intervalMs: number = 2000): void {
  if (hwBroadcasterTimer) return;
  const epoch = ++hwBroadcasterEpoch;
  isCollectingTelemetry = false;
  hwBroadcasterTimer = setInterval(async () => {
    if (isCollectingTelemetry) return;
    const io = getActiveSocketServer();
    if (!io) return;
    const systemRoom = io.sockets.adapter.rooms.get("system");
    if (!systemRoom || systemRoom.size === 0) return;
    isCollectingTelemetry = true;
    try {
      const snapshot = await collectAggregatedTelemetry();
      if (epoch === hwBroadcasterEpoch) {
        io.to("system").emit("hw:stats", snapshot);
      }
    } catch {
      // Ignore transient telemetry errors on background broadcast
    } finally {
      if (epoch === hwBroadcasterEpoch) {
        isCollectingTelemetry = false;
      }
    }
  }, intervalMs);
  hwBroadcasterTimer.unref?.();
}

export function stopHardwareTelemetryBroadcaster(): void {
  hwBroadcasterEpoch += 1;
  if (hwBroadcasterTimer) {
    clearInterval(hwBroadcasterTimer);
    hwBroadcasterTimer = null;
  }
  isCollectingTelemetry = false;
}

// GET /api/stats (Aggregated statistics for telemetry store & hardware monitor)
statsRouter.get("/", async (_req: Request, res: Response): Promise<void> => {
  try {
    const payload = await collectAggregatedTelemetry();
    res.json(payload);
  } catch {
    res.status(500).json({ error: "Failed to collect system telemetry" });
  }
});

// GET /api/stats/storage (Spec §6.4)
statsRouter.get("/storage", async (_req: Request, res: Response): Promise<void> => {
  const storage = await getRealStorageStats();

  res.json({
    mount_path: storage.mountPath,
    raw: {
      bytes: storage.rawBytes,
      gb: Number((storage.rawBytes / 1024 ** 3).toFixed(2)),
    },
    compressed: {
      bytes: storage.compressedBytes,
      gb: Number((storage.compressedBytes / 1024 ** 3).toFixed(2)),
    },
    snapshots: {
      bytes: storage.snapshotsBytes,
      gb: Number((storage.snapshotsBytes / 1024 ** 3).toFixed(2)),
    },
    total_disk_bytes: storage.totalBytes,
    total_disk_gb: Number((storage.totalBytes / 1024 ** 3).toFixed(2)),
    total_used_bytes: storage.usedBytes,
    total_used_gb: Number((storage.usedBytes / 1024 ** 3).toFixed(2)),
    free_bytes: storage.freeBytes,
    free_gb: Number((storage.freeBytes / 1024 ** 3).toFixed(2)),
    used_percent: storage.usedPercent,
    storage_unavailable: storage.storageUnavailable,
  });
});

// GET /api/stats/hardware (Spec §6.4: GPU + disk + CPU/RAM)
statsRouter.get("/hardware", async (_req: Request, res: Response): Promise<void> => {
  const redis = getRedisClient();
  let gpuStats: any = null;

  try {
    const rawGpu = await redis.get("hw:gpu");
    if (rawGpu) {
      gpuStats = JSON.parse(rawGpu);
    }
  } catch {}

  const cpus = os.cpus();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const storage = await getRealStorageStats();
  const { osPlatform, runtimePlatform } = detectPlatformLabels();

  res.json({
    osPlatform,
    runtimePlatform,
    mountPath: storage.mountPath,
    gpuModel: gpuStats?.name ?? "GPU",
    cpu: {
      model: cpus[0]?.model || "unknown",
      cores: cpus.length,
      load_avg: os.loadavg(),
      percent: cachedCpuPercent,
    },
    memory: {
      total_bytes: totalMem,
      used_bytes: usedMem,
      free_bytes: freeMem,
      used_pct: Number(((usedMem / totalMem) * 100).toFixed(1)),
    },
    gpu: gpuStats
      ? {
          ...gpuStats,
          status: "online",
        }
      : {
          name: "unknown",
          status: "offline",
          vram_used_mb: null,
          vram_total_mb: null,
          gpu_util: null,
          temp_c: null,
        },
    uptime_sec: Math.floor(os.uptime()),
  });
});

interface ActiveStageCache {
  phase?: string;
  percent?: number | null;
  chunk_index?: number | null;
  total_chunks?: number | null;
  cq?: number | null;
  iteration?: number | null;
  detail?: string | null;
  stage_started_at?: number | string | null;
  started_at?: number | string | null;
  updated_at?: number;
}

function toIsoTimestampOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? trimmed : d.toISOString();
  }
  return null;
}

const PROCESS_STATUS_RANK: Record<string, number> = {
  PROBING: 1,
  ENCODING: 1,
  VERIFYING: 1,
  RECORDING: 2,
  QUEUED: 3,
  RAW: 4,
  COMPLETED: 5,
  FAILED: 6,
  SKIPPED: 7,
};

function parseActiveStage(raw: string | undefined, expectedPhase: string): ActiveStageCache | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ActiveStageCache;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.updated_at === "number" && Date.now() - parsed.updated_at > 120_000) {
      return null;
    }
    if (parsed.phase && parsed.phase !== expectedPhase) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

// GET /api/stats/processes — 1 row per video file showing active & recent pipeline state
statsRouter.get("/processes", async (_req: Request, res: Response): Promise<void> => {
  try {
    const pool = getDbPool();
    const redis = getRedisClient();

    const [activeRows] = await pool.query<any[]>(
      `SELECT r.id, r.camera_id, c.name AS camera_name, r.status, r.raw_path, r.compressed_path,
              r.duration_sec, r.raw_size_bytes, r.compressed_size_bytes, r.optimal_cq,
              r.vmaf_mean, r.vmaf_p25, r.attempts, r.failure_reason, r.started_at, r.ended_at,
              r.queued_at, r.processing_started_at, r.updated_at
       FROM recordings r
       LEFT JOIN cameras c ON c.id = r.camera_id
       WHERE r.status IN ('RECORDING', 'QUEUED', 'PROBING', 'ENCODING', 'VERIFYING')
       ORDER BY r.updated_at DESC, r.id DESC
       LIMIT 20`
    );

    const [recentRows] = await pool.query<any[]>(
      `SELECT r.id, r.camera_id, c.name AS camera_name, r.status, r.raw_path, r.compressed_path,
              r.duration_sec, r.raw_size_bytes, r.compressed_size_bytes, r.optimal_cq,
              r.vmaf_mean, r.vmaf_p25, r.attempts, r.failure_reason, r.started_at, r.ended_at,
              r.queued_at, r.processing_started_at, r.updated_at
       FROM recordings r
       LEFT JOIN cameras c ON c.id = r.camera_id
       ORDER BY r.updated_at DESC, r.id DESC
       LIMIT 30`
    );

    // Deduplicate strictly by recording.id (1 row per video file)
    const rowById = new Map<number, any>();
    for (const row of [...(activeRows || []), ...(recentRows || [])]) {
      const id = Number(row.id);
      if (Number.isFinite(id) && id > 0 && !rowById.has(id)) {
        rowById.set(id, row);
      }
    }

    const combinedRows = Array.from(rowById.values())
      .sort((a, b) => {
        const ra = PROCESS_STATUS_RANK[String(a.status)] ?? 99;
        const rb = PROCESS_STATUS_RANK[String(b.status)] ?? 99;
        if (ra !== rb) return ra - rb;
        const ta = new Date(a.updated_at || a.started_at || 0).getTime();
        const tb = new Date(b.updated_at || b.started_at || 0).getTime();
        if (ta !== tb) return tb - ta;
        return Number(b.id) - Number(a.id);
      })
      .slice(0, 30);

    const recordingIds = combinedRows.map((r) => Number(r.id));
    const chunkStatsMap = new Map<
      number,
      { totalChunks: number; encodedChunks: number; avgCq: number | null }
    >();
    const probeMap = new Map<
      number,
      { iterationNum: number; testedCq: number | null; backend: string | null; framesScored: number | null }
    >();

    if (recordingIds.length > 0) {
      const [chunkRows] = await pool.query<any[]>(
        `SELECT recording_id,
                COUNT(*) AS total_chunks,
                SUM(CASE WHEN status = 'ENCODED' THEN 1 ELSE 0 END) AS encoded_chunks,
                AVG(optimal_cq) AS avg_cq
         FROM recording_chunks
         WHERE recording_id IN (?)
         GROUP BY recording_id`,
        [recordingIds]
      );
      for (const ch of chunkRows || []) {
        chunkStatsMap.set(Number(ch.recording_id), {
          totalChunks: Number(ch.total_chunks || 0),
          encodedChunks: Number(ch.encoded_chunks || 0),
          avgCq: ch.avg_cq != null ? Number(ch.avg_cq) : null,
        });
      }

      const probingIds = combinedRows
        .filter((r) => r.status === "PROBING" || r.status === "VERIFYING")
        .map((r) => Number(r.id));

      if (probingIds.length > 0) {
        const [probeRows] = await pool.query<any[]>(
          `SELECT v.recording_id, v.iteration_num, v.tested_cq, v.backend, v.frames_scored
           FROM vmaf_probe_logs v
           INNER JOIN (
             SELECT recording_id, MAX(id) AS max_id
             FROM vmaf_probe_logs
             WHERE recording_id IN (?)
             GROUP BY recording_id
           ) latest ON v.id = latest.max_id`,
          [probingIds]
        );
        for (const pr of probeRows || []) {
          probeMap.set(Number(pr.recording_id), {
            iterationNum: Number(pr.iteration_num || 0),
            testedCq: pr.tested_cq != null ? Number(pr.tested_cq) : null,
            backend: pr.backend ? String(pr.backend) : null,
            framesScored: pr.frames_scored != null ? Number(pr.frames_scored) : null,
          });
        }
      }
    }

    let stageHash: Record<string, string> = {};
    let workerHeartbeatRaw: string | null = null;
    try {
      const rAny = redis as any;
      if (typeof rAny.hgetall === "function") {
        stageHash = (await rAny.hgetall("transcode:active_stage")) || {};
      }
      if (typeof rAny.get === "function") {
        workerHeartbeatRaw = await rAny.get("transcode:heartbeat");
      }
    } catch {
      // Redis optional fallback
    }

    let workerOnline = false;
    if (workerHeartbeatRaw) {
      const parsedTs = Number(workerHeartbeatRaw);
      if (Number.isFinite(parsedTs)) {
        workerOnline = Date.now() - parsedTs < 90_000;
      } else {
        try {
          const hb = JSON.parse(workerHeartbeatRaw);
          const ts = Number(hb?.ts_ms ?? hb?.timestamp ?? 0);
          workerOnline = Number.isFinite(ts) && ts > 0 ? Date.now() - ts < 90_000 : true;
        } catch {
          workerOnline = true;
        }
      }
    }

    const cfg = await systemConfigStore.getFullConfig().catch(() => null);
    const compressionDelayHours = Number(cfg?.compression?.compressionDelayHours ?? 24);

    let activeCount = 0;
    let queuedCount = 0;
    let waitingRawCount = 0;

    const items = combinedRows.map((row) => {
      const id = Number(row.id);
      const status = String(row.status || "RAW");
      const rawPath = typeof row.raw_path === "string" ? row.raw_path : "";
      const compPath = typeof row.compressed_path === "string" ? row.compressed_path : "";
      const fileName = path.basename(rawPath || compPath || `recording_${id}`);
      const chunkStats = chunkStatsMap.get(id);
      const totalChunks = chunkStats?.totalChunks ?? 0;
      const encodedChunks = chunkStats?.encodedChunks ?? 0;
      const latestProbe = probeMap.get(id);
      const liveStage = parseActiveStage(stageHash[String(id)], status);

      let progressPct: number | null = null;
      let stageDetail = status;
      let chunkCurrent: number | null = null;
      const chunkTotal: number | null =
        liveStage?.total_chunks != null
          ? Number(liveStage.total_chunks)
          : totalChunks > 0
            ? totalChunks
            : null;

      if (status === "PROBING" || status === "ENCODING" || status === "VERIFYING" || status === "RECORDING") {
        activeCount++;
      } else if (status === "QUEUED") {
        queuedCount++;
      } else if (status === "RAW") {
        waitingRawCount++;
      }

      if (status === "RECORDING") {
        progressPct = null;
        stageDetail = "Recording live stream";
      } else if (status === "QUEUED") {
        progressPct = null;
        stageDetail = "Queued for transcode worker";
      } else if (status === "PROBING") {
        if (liveStage?.percent != null) {
          progressPct = Number(liveStage.percent);
        } else if (latestProbe) {
          progressPct = 20;
        }
        if (liveStage?.detail === "stage_source_ext4") {
          stageDetail = "Staging source file to scratch";
        } else if (liveStage?.detail === "probe_metadata") {
          stageDetail = "Probing media metadata";
        } else if (liveStage?.detail === "timeline_source") {
          stageDetail = "Scanning source video timeline";
        } else if (liveStage?.cq != null && liveStage?.iteration != null) {
          stageDetail = `Probing CQ ${liveStage.cq} (iter ${liveStage.iteration})`;
        } else if (latestProbe?.testedCq != null) {
          stageDetail = `Probing CQ ${latestProbe.testedCq} (iter ${latestProbe.iterationNum}, ${latestProbe.backend || "cuda"})`;
        } else {
          stageDetail = "Probing quality & scene activity";
        }
        if (liveStage?.chunk_index != null) {
          chunkCurrent = Number(liveStage.chunk_index) + 1;
        }
      } else if (status === "ENCODING") {
        if (liveStage?.detail === "concat") {
          progressPct = liveStage.percent ?? 79;
          stageDetail = "Concatenating encoded chunks";
          chunkCurrent = chunkTotal;
        } else if (totalChunks > 0) {
          chunkCurrent =
            encodedChunks < totalChunks ? Math.min(totalChunks, encodedChunks + 1) : totalChunks;
          progressPct =
            liveStage?.percent ?? 45 + Math.round((encodedChunks / totalChunks) * 35);
          const cqLabel =
            liveStage?.cq != null
              ? ` · CQ ${Math.round(Number(liveStage.cq))}`
              : chunkStats?.avgCq != null
                ? ` · CQ ${Math.round(chunkStats.avgCq)}`
                : "";
          stageDetail =
            encodedChunks >= totalChunks
              ? "Concatenating encoded chunks"
              : `Encoding chunk ${chunkCurrent}/${totalChunks}${cqLabel}`;
        } else {
          progressPct = liveStage?.percent ?? 45;
          stageDetail = "Encoding video chunks";
        }
      } else if (status === "VERIFYING") {
        if (liveStage?.detail === "decode_verify" || liveStage?.detail === "verify_decode_full") {
          progressPct = liveStage.percent ?? 99;
          stageDetail = "Running final decode integrity check";
        } else if (liveStage?.detail === "verify_retry") {
          progressPct = liveStage.percent ?? 90;
          stageDetail = `Re-encoding chunk ${Number(liveStage.chunk_index ?? 0) + 1}/${Number(liveStage.total_chunks ?? 1)} for VMAF retry (CQ ${liveStage.cq ?? "?"})`;
        } else {
          progressPct = liveStage?.percent ?? 85;
          stageDetail = "Verifying VMAF & decode integrity";
        }
      } else if (status === "RAW") {
        progressPct = 0;
        stageDetail = `Waiting (${compressionDelayHours}h delay)`;
      } else if (status === "COMPLETED") {
        progressPct = 100;
        stageDetail = "Verified & published";
      } else if (status === "SKIPPED") {
        progressPct = 100;
        stageDetail = row.failure_reason ? String(row.failure_reason) : "Skipped";
      } else if (status === "FAILED") {
        progressPct = 100;
        stageDetail = row.failure_reason ? String(row.failure_reason) : "Failed";
      }

      return {
        recordingId: id,
        cameraId: Number(row.camera_id),
        cameraName: row.camera_name ? String(row.camera_name) : `Camera #${row.camera_id}`,
        fileName,
        status,
        stageDetail,
        progressPct,
        chunkCurrent,
        chunkTotal,
        durationSec: row.duration_sec != null ? Number(row.duration_sec) : null,
        rawSizeBytes: row.raw_size_bytes != null ? Number(row.raw_size_bytes) : null,
        compressedSizeBytes:
          row.compressed_size_bytes != null ? Number(row.compressed_size_bytes) : null,
        optimalCq: row.optimal_cq != null ? Number(row.optimal_cq) : null,
        vmafMean: row.vmaf_mean != null ? Number(row.vmaf_mean) : null,
        vmafP25: row.vmaf_p25 != null ? Number(row.vmaf_p25) : null,
        attempts: Number(row.attempts || 0),
        queuedAt: toIsoTimestampOrNull(row.queued_at),
        processingStartedAt: toIsoTimestampOrNull(row.processing_started_at),
        stageStartedAt: toIsoTimestampOrNull(liveStage?.stage_started_at ?? liveStage?.started_at),
        updatedAt: row.updated_at || row.ended_at || row.started_at || null,
      };
    });

    res.json({
      timestamp: new Date().toISOString(),
      summary: {
        activeCount,
        queuedCount,
        waitingRawCount,
        workerOnline,
        compressionDelayHours,
      },
      items,
    });
  } catch (err) {
    console.error("[Stats] Failed to fetch active processes:", err);
    res.status(500).json({ error: "Failed to load processing status" });
  }
});

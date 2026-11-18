import { Router, type Request, type Response } from "express";
import os from "node:os";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { getRedisClient } from "../redis/client.js";
import { getDbPool } from "../db/connection.js";
import { authenticateToken, requireRole } from "../auth/middleware.js";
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

export async function collectAggregatedTelemetry() {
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

let hwBroadcasterTimer: ReturnType<typeof setInterval> | null = null;

export function startHardwareTelemetryBroadcaster(intervalMs: number = 2000): void {
  if (hwBroadcasterTimer) return;
  hwBroadcasterTimer = setInterval(async () => {
    const io = getActiveSocketServer();
    if (!io) return;
    const systemRoom = io.sockets.adapter.rooms.get("system");
    if (!systemRoom || systemRoom.size === 0) return;
    try {
      const snapshot = await collectAggregatedTelemetry();
      io.to("system").emit("hw:stats", snapshot);
    } catch {
      // Ignore transient telemetry errors on background broadcast
    }
  }, intervalMs);
  hwBroadcasterTimer.unref?.();
}

export function stopHardwareTelemetryBroadcaster(): void {
  if (hwBroadcasterTimer) {
    clearInterval(hwBroadcasterTimer);
    hwBroadcasterTimer = null;
  }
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

// GET /api/stats/vmaf-probes (Historical VMAF probe logs & 30-day bounded curve)
statsRouter.get("/vmaf-probes", async (req: Request, res: Response): Promise<void> => {
  try {
    const pool = getDbPool();
    const cameraId = req.query.cameraId ? Number(req.query.cameraId) : null;

    let query = `
      SELECT p.id, p.recording_id, r.camera_id, c.name as camera_name,
             p.iteration_num, CAST(p.tested_cq AS FLOAT) as tested_cq,
             p.sample_vmaf_mean, p.sample_vmaf_p25, p.backend,
             p.duration_ms, p.created_at
      FROM vmaf_probe_logs p
      JOIN recordings r ON r.id = p.recording_id
      JOIN cameras c ON c.id = r.camera_id
      WHERE p.created_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 30 DAY)
    `;
    const params: any[] = [];
    if (cameraId && Number.isInteger(cameraId) && cameraId > 0) {
      query += ` AND r.camera_id = ? `;
      params.push(cameraId);
    }
    query += ` ORDER BY p.id DESC LIMIT 50 `;

    const [rows] = await pool.query<any[]>(query, params);

    let curveQuery = `
      SELECT CAST(p.tested_cq AS FLOAT) as cq,
             ROUND(AVG(p.sample_vmaf_mean), 2) as avg_vmaf_mean,
             ROUND(AVG(p.sample_vmaf_p25), 2) as avg_vmaf_p25,
             COUNT(*) as sample_count
      FROM vmaf_probe_logs p
      JOIN recordings r ON r.id = p.recording_id
      WHERE p.created_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 30 DAY)
    `;
    const curveParams: any[] = [];
    if (cameraId && Number.isInteger(cameraId) && cameraId > 0) {
      curveQuery += ` AND r.camera_id = ? `;
      curveParams.push(cameraId);
    }
    curveQuery += ` GROUP BY p.tested_cq ORDER BY p.tested_cq ASC `;

    const [curveRows] = await pool.query<any[]>(curveQuery, curveParams);

    const [queueCounts] = await pool.query<any[]>(`
      SELECT status, COUNT(*) as cnt
      FROM recordings
      WHERE status IN ('QUEUED', 'PROBING', 'ENCODING', 'VERIFYING')
      GROUP BY status
    `);

    const qMap: Record<string, number> = {
      QUEUED: 0,
      PROBING: 0,
      ENCODING: 0,
      VERIFYING: 0,
    };
    for (const q of queueCounts) {
      qMap[q.status] = Number(q.cnt);
    }

    res.json({
      probes: rows,
      curve: curveRows.map((c: any) => ({
        cq: Number(c.cq),
        vmaf: Number(c.avg_vmaf_mean),
        vmaf_p25: Number(c.avg_vmaf_p25),
        sample_count: Number(c.sample_count),
        gateMet: Number(c.avg_vmaf_mean) >= 80.0,
      })),
      queue: {
        queued: qMap.QUEUED,
        probing: qMap.PROBING,
        encoding: qMap.ENCODING,
        verifying: qMap.VERIFYING,
      },
    });
  } catch {
    res.status(500).json({ error: "Failed to fetch VMAF probes" });
  }
});

// POST /api/stats/trigger-probe (Manually enqueue latest finished RAW recording for probing)
statsRouter.post("/trigger-probe", requireRole("admin"), async (req: Request, res: Response): Promise<void> => {
  try {
    const pool = getDbPool();
    const cameraId = req.body?.cameraId ? Number(req.body.cameraId) : null;

    let q = "SELECT id, camera_id, raw_path FROM recordings WHERE status = 'RAW' AND ended_at IS NOT NULL";
    const p: any[] = [];
    if (cameraId && Number.isInteger(cameraId) && cameraId > 0) {
      q += " AND camera_id = ?";
      p.push(cameraId);
    }
    q += " ORDER BY id DESC LIMIT 1";

    const [rows] = await pool.query<any[]>(q, p);
    if (rows.length === 0) {
      res.status(404).json({ error: "No finished RAW recording available for probing." });
      return;
    }

    const rec = rows[0];
    const { getTranscodeQueue } = await import("../transcode/queue-singleton.js");
    const { enqueueRecording } = await import("../transcode/enqueue.js");
    const queue = getTranscodeQueue();

    const existing = await queue.getJob(`rec-${rec.id}`);
    if (existing) {
      const state = await existing.getState().catch(() => "unknown");
      if (state === "waiting" || state === "active" || state === "prioritized" || state === "delayed") {
        res.status(409).json({ error: `Recording #${rec.id} is already queued (${state})` });
        return;
      }
    }

    const queued = await enqueueRecording(pool, queue, {
      recordingId: rec.id,
      cameraId: rec.camera_id,
      rawPath: rec.raw_path,
      priority: 1,
    });
    if (!queued) {
      res.status(500).json({ error: `Failed to enqueue recording #${rec.id}` });
      return;
    }

    res.json({
      ok: true,
      recordingId: rec.id,
      message: `Recording #${rec.id} queued for VMAF probing.`,
    });
  } catch {
    res.status(500).json({ error: "Failed to trigger probe" });
  }
});

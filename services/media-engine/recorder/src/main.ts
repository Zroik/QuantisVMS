import mysql, { type Pool } from "mysql2/promise";
import { Redis } from "ioredis";
import fsp from "node:fs/promises";
import path from "node:path";
import dotenv from "dotenv";
import { RecorderService } from "./recorder.js";

export interface RecorderRuntimeConfig {
  rawDir: string;
  segmentSec: number;
  clockAligned?: boolean;
  rtspTransport: "tcp" | "udp";
  rtspTimeoutMs?: number;
}

function parseSegmentSec(raw: unknown): number | null {
  if (typeof raw !== "number" && (typeof raw !== "string" || raw.trim() === "")) {
    return null;
  }
  const mins = Number(raw);
  if (!Number.isFinite(mins) || mins <= 0) {
    return null;
  }
  return Math.max(60, Math.round(mins * 60));
}

export async function applySystemConfigRows(
  cfgRows: Array<{ config_key?: string; config_value?: unknown }>,
  initial: RecorderRuntimeConfig,
  storageRootInput?: string
): Promise<RecorderRuntimeConfig> {
  const next: RecorderRuntimeConfig = { ...initial };
  for (const row of cfgRows) {
    if (!row.config_value) continue;
    let val: any;
    try {
      val =
        typeof row.config_value === "string" ? JSON.parse(row.config_value) : row.config_value;
    } catch (err: any) {
      console.warn(
        `[Recorder] Ignoring malformed system_config row (${row.config_key ?? "unknown"}):`,
        err?.message ?? err
      );
      continue;
    }
    if (!val || typeof val !== "object") continue;
    if (row.config_key === "recording") {
      const nextSegmentSec = parseSegmentSec(val.segmentDurationMin);
      if (nextSegmentSec !== null) {
        next.segmentSec = nextSegmentSec;
      }
      if (typeof val.clockAligned === "boolean") {
        next.clockAligned = val.clockAligned;
      }
    } else if (
      row.config_key === "camera_streaming" &&
      (val.defaultTransport === "udp" || val.defaultTransport === "tcp")
    ) {
      next.rtspTransport = val.defaultTransport;
    } else if (row.config_key === "storage" && typeof val.rawDir === "string") {
      const contained = await resolveContainedRawDir(val.rawDir, storageRootInput).catch(() => null);
      if (contained) next.rawDir = contained;
    } else if (row.config_key === "network" && val.rtspReadTimeoutMs != null) {
      const parsedMs = Number(val.rtspReadTimeoutMs);
      if (Number.isFinite(parsedMs) && parsedMs >= 2000 && parsedMs <= 60_000) {
        next.rtspTimeoutMs = Math.round(parsedMs);
      }
    }
  }
  return next;
}

export async function handleCameraChangedEvent(
  message: string,
  deps: {
    pool: Pool;
    recorder: RecorderService;
    getInternalStreamUrl: (camId: number) => string;
  }
): Promise<void> {
  try {
    const payload = JSON.parse(message);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      console.warn("[Recorder] Ignoring malformed camera:changed payload");
      return;
    }
    const rawCamId = payload.camera_id;
    const camId =
      typeof rawCamId === "number" || (typeof rawCamId === "string" && rawCamId.trim() !== "")
        ? Number(rawCamId)
        : NaN;
    if (!Number.isInteger(camId) || camId <= 0) {
      console.warn("[Recorder] Ignoring camera:changed event with invalid camera_id:", rawCamId);
      return;
    }
    const action = payload.action;

    if (action === "added" || action === "updated") {
      const [rows] = await deps.pool.query<any[]>(
        "SELECT enabled, archived_at, parent_camera_id FROM cameras WHERE id = ?",
        [camId]
      );
      const row = rows[0];
      if (!row || !row.enabled || row.archived_at || row.parent_camera_id) {
        await deps.recorder.unregisterCamera(camId);
        return;
      }
      if (action === "updated" && !payload.rtsp_url && deps.recorder.getSupervisor(camId)) {
        return;
      }
      const rtspUrl = deps.getInternalStreamUrl(camId);
      await deps.recorder.unregisterCamera(camId);
      await deps.recorder.registerCamera(camId, rtspUrl);
      console.log(`[Recorder] Dynamic update: camera ${camId} registered via MediaMTX`);
    } else if (action === "removed") {
      await deps.recorder.unregisterCamera(camId);
      console.log(`[Recorder] Dynamic update: camera ${camId} stopped`);
    }
  } catch (err: any) {
    console.error("[Recorder] Error handling camera:changed event:", err.message);
  }
}

export async function handleSystemConfigChangedEvent(
  message: string,
  recorder: RecorderService,
  storageRootInput?: string
): Promise<void> {
  try {
    const payload = JSON.parse(message);
    if (!payload || typeof payload !== "object") return;
    const cfg = payload?.config ?? payload;
    if (!cfg || typeof cfg !== "object") return;
    let needsRestart = false;
    const nextSegmentSec = parseSegmentSec(cfg?.recording?.segmentDurationMin);
    if (nextSegmentSec !== null) {
      if (recorder.setSegmentSec(nextSegmentSec)) {
        needsRestart = true;
      }
      console.log(`[Recorder] Dynamic update: segment duration set to ${nextSegmentSec}s.`);
    }
    if (typeof cfg?.recording?.clockAligned === "boolean") {
      if (recorder.setClockAligned(cfg.recording.clockAligned)) {
        needsRestart = true;
      }
    }
    const nextTransport = cfg?.camera_streaming?.defaultTransport;
    if (nextTransport === "tcp" || nextTransport === "udp") {
      if (recorder.setRtspTransport(nextTransport)) {
        needsRestart = true;
      }
    }
    if (cfg?.network?.rtspReadTimeoutMs != null) {
      const parsedMs = Number(cfg.network.rtspReadTimeoutMs);
      if (Number.isFinite(parsedMs) && parsedMs >= 2000 && parsedMs <= 60_000) {
        if (recorder.setRtspTimeoutMs(parsedMs)) {
          needsRestart = true;
        }
      }
    }
    let restartedByRawDir = false;
    if (typeof cfg?.storage?.rawDir === "string") {
      const contained = await resolveContainedRawDir(cfg.storage.rawDir, storageRootInput).catch(() => null);
      if (contained) {
        restartedByRawDir = await recorder.setRawDir(contained);
        console.log(`[Recorder] Dynamic update: raw recording directory set to ${contained}`);
      }
    }
    if (needsRestart && !restartedByRawDir) {
      await recorder.restartActiveSupervisors();
    }
  } catch (err: any) {
    console.error("[Recorder] Error handling system:config_changed event:", err.message);
  }
}

export async function handleRecordingControlEvent(
  message: string,
  recorder: RecorderService
): Promise<void> {
  try {
    const payload = JSON.parse(message);
    if (!payload || typeof payload !== "object" || typeof payload.enabled !== "boolean") {
      console.warn("[Recorder] Ignoring malformed recording:control payload");
      return;
    }
    await recorder.setRecordingEnabled(payload.enabled);
    console.log(`[Recorder] Recording ${payload.enabled ? "resumed" : "paused"} via control channel`);
  } catch (err: any) {
    console.error("[Recorder] Error handling recording:control event:", err.message);
  }
}

export async function resolveContainedRawDir(
  configuredPath: string,
  storageRootInput?: string
): Promise<string | null> {
  if (!configuredPath || typeof configuredPath !== "string" || configuredPath.includes("\0")) {
    return null;
  }
  const storageRoot = path.resolve(
    storageRootInput ||
    process.env.DATA_DIR ||
    (process.env.RAW_DIR ? path.dirname(process.env.RAW_DIR) : "/data")
  );
  const normalized = configuredPath.trim().replace(/\\/g, "/");
  let rel = normalized;
  if (rel.startsWith("/data/")) rel = rel.slice(6);
  else if (rel.startsWith("data/")) rel = rel.slice(5);
  else if (rel.startsWith("/")) rel = rel.slice(1);
  rel = rel.replace(/\/+$/g, "");
  if (!rel || !/^[A-Za-z0-9_-]{1,64}$/.test(rel)) {
    return null;
  }

  await fsp.mkdir(storageRoot, { recursive: true });
  const realRoot = await fsp.realpath(storageRoot);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  const candidate = path.resolve(realRoot, rel);
  await fsp.mkdir(candidate, { recursive: true });
  const lstat = await fsp.lstat(candidate);
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    return null;
  }
  const realSub = await fsp.realpath(candidate);
  if (!realSub.startsWith(rootPrefix)) {
    return null;
  }
  return realSub;
}

dotenv.config({ path: path.resolve(process.cwd(), ".env"), quiet: true });
dotenv.config({ path: path.resolve(process.cwd(), "../../.env"), quiet: true });

process.on("unhandledRejection", (reason) => {
  console.error("[Recorder] Unhandled promise rejection (kept alive):", reason);
});

function isValidCredentialKey(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const decoded = Buffer.from(raw, "base64");
    return decoded.length === 32 && !decoded.every((b) => b === 0);
  } catch {
    return false;
  }
}

function assertProdSecrets(): void {
  if (process.env.NODE_ENV !== "production") return;
  const weak = ["vms_password_secret", "redis_password_secret", "mediamtx_internal_token_secret"];
  for (const key of ["MYSQL_PASSWORD", "REDIS_PASSWORD", "MEDIAMTX_AUTH_SECRET"]) {
    const value = process.env[key];
    if (!value || weak.includes(value)) {
      throw new Error(`Refusing to start recorder with insecure ${key}`);
    }
  }
  if (!isValidCredentialKey(process.env.CREDENTIAL_KEY)) {
    throw new Error("Refusing to start recorder with missing or all-zero CREDENTIAL_KEY");
  }
}

async function startRecorder() {
  assertProdSecrets();
  console.log("[Recorder] Starting Recorder Service...");

  const pool = mysql.createPool({
    host: process.env.MYSQL_HOST || "mysql",
    port: Number(process.env.MYSQL_PORT) || 3306,
    user: process.env.MYSQL_USER || "vms_user",
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE || "vms_db",
    timezone: "Z",
    waitForConnections: true,
    connectionLimit: 10,
  });

  const redis = new Redis({
    host: process.env.REDIS_HOST || "redis",
    port: Number(process.env.REDIS_PORT) || 6379,
    password: process.env.REDIS_PASSWORD,
    retryStrategy: (times) => Math.min(times * 100, 3000),
  });
  redis.on("error", (err) => console.error("[Recorder] Redis error:", err.message));

  const subRedis = new Redis({
    host: process.env.REDIS_HOST || "redis",
    port: Number(process.env.REDIS_PORT) || 6379,
    password: process.env.REDIS_PASSWORD,
    retryStrategy: (times) => Math.min(times * 100, 3000),
  });
  subRedis.on("error", (err) => console.error("[Recorder] Redis subscriber error:", err.message));

  let runtimeCfg: RecorderRuntimeConfig = {
    rawDir: process.env.RAW_DIR || "data/raw",
    segmentSec: Number(process.env.SEGMENT_SEC) || 3600,
    clockAligned: undefined,
    rtspTransport: "tcp",
    rtspTimeoutMs: undefined,
  };

  try {
    const [cfgRows] = await pool.query<any[]>(
      "SELECT config_key, config_value FROM system_config WHERE config_key IN ('recording', 'camera_streaming', 'storage', 'network')"
    );
    runtimeCfg = await applySystemConfigRows(cfgRows, runtimeCfg);
  } catch {
    // fallback to defaults
  }

  let recordingEnabled = true;
  try {
    recordingEnabled = (await redis.get("recording:enabled")) !== "0";
  } catch {
    // Default to recording on if Redis is unreachable
  }

  const recorder = new RecorderService({
    pool,
    redis,
    rawDir: runtimeCfg.rawDir,
    segmentSec: runtimeCfg.segmentSec,
    clockAligned: runtimeCfg.clockAligned,
    rtspTransport: runtimeCfg.rtspTransport,
    rtspTimeoutMs: runtimeCfg.rtspTimeoutMs,
    recordingEnabled,
  });

  await recorder.start();
  console.log("[Recorder] Startup reconciliation complete.");

  const mediamtxSecret = process.env.MEDIAMTX_AUTH_SECRET || "mediamtx_internal_token_secret";
  const mediamtxHost = process.env.MEDIAMTX_HOST || "mediamtx";
  const mediamtxPort = process.env.MEDIAMTX_RTSP_PORT || 8554;

  const getInternalStreamUrl = (camId: number) => {
    return `rtsp://internal_reader:${mediamtxSecret}@${mediamtxHost}:${mediamtxPort}/cam${camId}`;
  };

  const [cameras] = await pool.query<any[]>(
    "SELECT id FROM cameras WHERE enabled = 1 AND archived_at IS NULL AND parent_camera_id IS NULL"
  );

  for (const cam of cameras) {
    try {
      const rtspUrl = getInternalStreamUrl(cam.id);
      await recorder.registerCamera(cam.id, rtspUrl);
      console.log(`[Recorder] Registered camera ${cam.id} via MediaMTX internal stream`);
    } catch (err: any) {
      console.error(`[Recorder] Failed to register camera ${cam.id}:`, err.message);
    }
  }

  await subRedis.subscribe("camera:changed", "system:config_changed", "recording:control");
  subRedis.on("message", async (channel, message) => {
    if (channel === "camera:changed") {
      await handleCameraChangedEvent(message, { pool, recorder, getInternalStreamUrl });
    } else if (channel === "system:config_changed") {
      await handleSystemConfigChangedEvent(message, recorder);
    } else if (channel === "recording:control") {
      await handleRecordingControlEvent(message, recorder);
    }
  });

  let heartbeat: NodeJS.Timeout | null = null;
  const shutdown = async (signal: string) => {
    console.log(`[Recorder] Received ${signal}. Shutting down...`);
    if (heartbeat) clearInterval(heartbeat);
    await recorder.stop();
    await subRedis.quit().catch(() => { });
    await redis.quit().catch(() => { });
    await pool.end().catch(() => { });
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  heartbeat = setInterval(() => {
    void redis
      .set("recorder:heartbeat", String(Date.now()), "EX", 30)
      .catch((err) => console.error("[Recorder] Heartbeat failed:", err.message));
    void redis
      .get("recording:enabled")
      .then((value) => recorder.setRecordingEnabled(value !== "0"))
      .catch(() => { });
  }, 10000);
  heartbeat.unref?.();
  void redis.set("recorder:heartbeat", String(Date.now()), "EX", 30).catch(() => { });

  console.log("[Recorder] Service is active and monitoring streams.");
}

if (
  process.argv[1] &&
  (process.argv[1].endsWith("main.ts") || process.argv[1].endsWith("main.js"))
) {
  startRecorder().catch((err) => {
    console.error("[Recorder] Fatal error during startup:", err);
    process.exit(1);
  });
}

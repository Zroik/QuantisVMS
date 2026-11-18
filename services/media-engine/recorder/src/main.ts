import mysql from "mysql2/promise";
import { Redis } from "ioredis";
import fsp from "node:fs/promises";
import path from "node:path";
import dotenv from "dotenv";
import { RecorderService } from "./recorder.js";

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

  let rawDir = process.env.RAW_DIR || "data/raw";
  let segmentSec = Number(process.env.SEGMENT_SEC) || 3600;
  let clockAligned: boolean | undefined;
  let rtspTransport: "tcp" | "udp" = "tcp";
  let rtspTimeoutMs: number | undefined;

  try {
    const [cfgRows] = await pool.query<any[]>(
      "SELECT config_key, config_value FROM system_config WHERE config_key IN ('recording', 'camera_streaming', 'storage', 'network')"
    );
    for (const row of cfgRows) {
      if (!row.config_value) continue;
      const val =
        typeof row.config_value === "string" ? JSON.parse(row.config_value) : row.config_value;
      if (row.config_key === "recording") {
        if (val?.segmentDurationMin) {
          segmentSec = Math.max(60, Number(val.segmentDurationMin) * 60);
        }
        if (typeof val?.clockAligned === "boolean") {
          clockAligned = val.clockAligned;
        }
      } else if (
        row.config_key === "camera_streaming" &&
        (val?.defaultTransport === "udp" || val?.defaultTransport === "tcp")
      ) {
        rtspTransport = val.defaultTransport;
      } else if (row.config_key === "storage" && typeof val?.rawDir === "string") {
        const contained = await resolveContainedRawDir(val.rawDir).catch(() => null);
        if (contained) rawDir = contained;
      } else if (row.config_key === "network" && val?.rtspReadTimeoutMs != null) {
        const parsedMs = Number(val.rtspReadTimeoutMs);
        if (Number.isFinite(parsedMs) && parsedMs >= 2000 && parsedMs <= 60_000) {
          rtspTimeoutMs = Math.round(parsedMs);
        }
      }
    }
  } catch {
    // fallback to defaults
  }

  const recorder = new RecorderService({
    pool,
    redis,
    rawDir,
    segmentSec,
    clockAligned,
    rtspTransport,
    rtspTimeoutMs,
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

  await subRedis.subscribe("camera:changed", "system:config_changed");
  subRedis.on("message", async (channel, message) => {
    if (channel === "camera:changed") {
      try {
        const payload = JSON.parse(message);
        const camId = Number(payload.camera_id);
        const action = payload.action;

        if (action === "added" || action === "updated") {
          const [rows] = await pool.query<any[]>(
            "SELECT enabled, archived_at, parent_camera_id FROM cameras WHERE id = ?",
            [camId]
          );
          const row = rows[0];
          if (!row || !row.enabled || row.archived_at || row.parent_camera_id) {
            await recorder.unregisterCamera(camId);
            return;
          }
          if (action === "updated" && !payload.rtsp_url && recorder.getSupervisor(camId)) {
            return;
          }
          const rtspUrl = getInternalStreamUrl(camId);
          await recorder.unregisterCamera(camId);
          await recorder.registerCamera(camId, rtspUrl);
          console.log(`[Recorder] Dynamic update: camera ${camId} registered via MediaMTX`);
        } else if (action === "removed") {
          await recorder.unregisterCamera(camId);
          console.log(`[Recorder] Dynamic update: camera ${camId} stopped`);
        }
      } catch (err: any) {
        console.error("[Recorder] Error handling camera:changed event:", err.message);
      }
    } else if (channel === "system:config_changed") {
      try {
        const payload = JSON.parse(message);
        const cfg = payload?.config ?? payload;
        if (cfg?.recording?.segmentDurationMin) {
          const newSec = Math.max(60, Number(cfg.recording.segmentDurationMin) * 60);
          recorder.setSegmentSec(newSec);
          console.log(`[Recorder] Dynamic update: segment duration set to ${newSec}s.`);
        }
        if (typeof cfg?.recording?.clockAligned === "boolean") {
          recorder.setClockAligned(cfg.recording.clockAligned);
        }
        const nextTransport = cfg?.camera_streaming?.defaultTransport;
        if (nextTransport === "tcp" || nextTransport === "udp") {
          recorder.setRtspTransport(nextTransport);
        }
        if (cfg?.network?.rtspReadTimeoutMs != null) {
          const parsedMs = Number(cfg.network.rtspReadTimeoutMs);
          if (Number.isFinite(parsedMs) && parsedMs >= 2000 && parsedMs <= 60_000) {
            recorder.setRtspTimeoutMs(parsedMs);
          }
        }
        if (typeof cfg?.storage?.rawDir === "string") {
          const contained = await resolveContainedRawDir(cfg.storage.rawDir).catch(() => null);
          if (contained) {
            await recorder.setRawDir(contained);
            console.log(`[Recorder] Dynamic update: raw recording directory set to ${contained}`);
          }
        }
      } catch (err: any) {
        console.error("[Recorder] Error handling system:config_changed event:", err.message);
      }
    }
  });

  let heartbeat: NodeJS.Timeout | null = null;
  const shutdown = async (signal: string) => {
    console.log(`[Recorder] Received ${signal}. Shutting down...`);
    if (heartbeat) clearInterval(heartbeat);
    await recorder.stop();
    await subRedis.quit().catch(() => {});
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  heartbeat = setInterval(() => {
    void redis
      .set("recorder:heartbeat", String(Date.now()), "EX", 30)
      .catch((err) => console.error("[Recorder] Heartbeat failed:", err.message));
  }, 10000);
  heartbeat.unref?.();
  void redis.set("recorder:heartbeat", String(Date.now()), "EX", 30).catch(() => {});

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

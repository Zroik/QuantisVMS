import http from "node:http";
import path from "node:path";
import fs from "node:fs/promises";
import dotenv from "dotenv";
import { createApp } from "./app.js";
import { setupSocketGateway } from "./sockets/gateway.js";
import {
  startHardwareTelemetryBroadcaster,
  stopHardwareTelemetryBroadcaster,
} from "./routes/stats.js";
import { migrateUp } from "./db/migrator.js";
import { applyServiceTableGrants } from "./db/privileges.js";
import { getDbPool, closeDbPool } from "./db/connection.js";
import { closeRedisClients } from "./redis/client.js";
import { assertSecureConfig } from "./config/validate.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env"), quiet: true });
dotenv.config({ path: path.resolve(process.cwd(), "../.env"), quiet: true });
dotenv.config({ path: path.resolve(process.cwd(), "../../.env"), quiet: true });

export const API_SERVER_VERSION = "1.0.0";

export function getHealthStatus(): { status: string; timestamp: string } {
  return {
    status: "ok",
    timestamp: new Date().toISOString(),
  };
}

export async function startServer(port: number = Number(process.env.PORT) || 3000) {
  assertSecureConfig(process.env, {
    jwt: true,
    credential: true,
    mediaMtx: true,
    mysql: true,
    redis: true,
  });
  const pool = getDbPool();
  const migrationsDir = path.resolve(import.meta.dirname, "db/migrations");

  let dbConnected = false;
  for (let attempt = 1; attempt <= 15; attempt++) {
    try {
      await pool.query("SELECT 1");
      dbConnected = true;
      break;
    } catch (err) {
      if (attempt === 15) {
        console.error(`[API Server] MySQL connection failed after 15 attempts:`, err);
        if (process.env.NODE_ENV === "production") {
          process.exit(1);
        }
      } else {
        console.log(`[API Server] Waiting for MySQL database... (attempt ${attempt}/15)`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  if (dbConnected) {
    try {
      const applied = await migrateUp(pool, migrationsDir);
      if (applied.length > 0) {
        console.log(`[API Server] Applied migrations: ${applied.join(", ")}`);
      }
      await applyServiceTableGrants(pool).catch(() => {});
      const { systemConfigStore } = await import("./config/store.js");
      await systemConfigStore.syncRuntimeSettings().catch(() => {});

      const [userRows] = await pool.query<any[]>("SELECT id FROM users LIMIT 1");
      if (userRows.length === 0) {
        const defaultUser =
          process.env.INITIAL_ADMIN_USER || process.env.ADMIN_DEFAULT_USER || "admin";
        let defaultPass =
          process.env.INITIAL_ADMIN_PASSWORD || process.env.ADMIN_DEFAULT_PASSWORD;
        if (!defaultPass) {
          const cryptoMod = await import("node:crypto");
          defaultPass = cryptoMod.randomBytes(12).toString("base64url");
          if (process.env.NODE_ENV === "production") {
            const secretFile = path.join(
              process.env.DATA_DIR || "/data",
              ".initial_admin_password"
            );
            try {
              await fs.mkdir(path.dirname(secretFile), { recursive: true });
              await fs.writeFile(secretFile, `${defaultPass}\n`, { mode: 0o600 });
              console.warn(
                `[API Server] Generated initial admin password for '${defaultUser}' and wrote it to ${secretFile} (mode 0600). Delete it after the first login.`
              );
            } catch (err: any) {
              throw new Error(`Cannot persist initial admin password: ${err.message}`);
            }
          } else {
            console.warn(
              `[API Server] SECURITY NOTICE: INITIAL_ADMIN_PASSWORD not set; generated random initial admin password for '${defaultUser}'.`
            );
          }
        }
        const { hashPassword } = await import("./auth/service.js");
        const hashed = await hashPassword(defaultPass);
        await pool.query(
          "INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'admin')",
          [defaultUser, hashed]
        );
        console.log(`[API Server] Seeded initial admin user: ${defaultUser}`);
      }

      // Sync active root cameras ONLY (excluding split child slices and archived cameras)
      try {
        const { deriveCredentialKey, decryptRtspUrl, encodeEncryptedRtspForRedis } = await import(
          "./crypto/credentials.js"
        );
        const { getRedisClient } = await import("./redis/client.js");
        const { syncCameraToMediaMTX } = await import("./mediamtx/client.js");
        const redis = getRedisClient();
        const key = deriveCredentialKey();
        const [cams] = await pool.query<any[]>(
          `SELECT id, rtsp_url_enc
           FROM cameras
           WHERE enabled = 1
             AND parent_camera_id IS NULL
             AND archived_at IS NULL`
        );

        for (const c of cams) {
          if (c.rtsp_url_enc) {
            try {
              const encBuf = Buffer.from(c.rtsp_url_enc);
              decryptRtspUrl(encBuf, key);
              await redis.set(`cam:${c.id}:rtsp_url`, encodeEncryptedRtspForRedis(encBuf));
              let synced = false;
              for (let attempt = 1; attempt <= 5 && !synced; attempt++) {
                synced = await syncCameraToMediaMTX(c.id);
                if (!synced && attempt < 5) {
                  await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt - 1)));
                }
              }
              if (synced) {
                console.log(`[API Server] Synced camera ${c.id} to Redis & MediaMTX`);
              } else {
                console.warn(`[API Server] Camera ${c.id} saved to Redis, but MediaMTX sync failed`);
              }
            } catch (e: any) {
              console.warn(`[API Server] Error syncing camera ${c.id}:`, e.message);
            }
          }
        }
      } catch (e) {
        console.warn("[API Server] Warning syncing cameras to Redis / MediaMTX:", e);
      }
    } catch (err) {
      console.error(`[API Server] Migration / seed error:`, err);
      if (process.env.NODE_ENV === "production") {
        process.exit(1);
      }
    }
  }

  const app = createApp();
  const server = http.createServer(app);
  const io = setupSocketGateway(server);
  app.set("io", io);
  startHardwareTelemetryBroadcaster(2000);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[API Server] ${signal} received; shutting down gracefully...`);
    stopHardwareTelemetryBroadcaster();
    try {
      io.close();
    } catch {}
    try {
      (server as any).closeAllConnections?.();
    } catch {}
    const forceTimer = setTimeout(() => {
      try {
        (server as any).closeAllConnections?.();
      } catch {}
      process.exit(1);
    }, 5000);
    forceTimer.unref?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearTimeout(forceTimer);
    const { closeTranscodeQueue } = await import("./transcode/queue-singleton.js");
    await closeTranscodeQueue().catch(() => {});
    await closeRedisClients().catch(() => {});
    await closeDbPool().catch(() => {});
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  const bindHost = process.env.HOST || (process.env.NODE_ENV === "test" ? "127.0.0.1" : "0.0.0.0");

  return new Promise<{ server: http.Server; io: any; port: number }>((resolve) => {
    server.listen(port, bindHost, () => {
      console.log(`[API Server] Listening on ${bindHost}:${port} (v${API_SERVER_VERSION})`);
      resolve({ server, io, port });
    });
  });
}

if (
  process.argv[1] &&
  (process.argv[1].endsWith("index.ts") || process.argv[1].endsWith("index.js"))
) {
  startServer().catch(console.error);
}

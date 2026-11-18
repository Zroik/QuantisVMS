import dotenv from "dotenv";
import path from "node:path";
import { getDbPool, closeDbPool } from "./db/connection.js";
import { getRedisClient, getRedisSubClient, closeRedisClients } from "./redis/client.js";
import { assertSecureConfig } from "./config/validate.js";
import {
  createTranscodeWorker,
  createTranscodeQueue,
  runSchedulerTick,
} from "./transcode/worker.js";
import { cleanupOrphanedConsolidatorFiles } from "./transcode/consolidator.js";
import { killActiveProcesses } from "./transcode/media-runner.js";
import { closeTranscodeQueue } from "./transcode/queue-singleton.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env"), quiet: true });
dotenv.config({ path: path.resolve(process.cwd(), "../.env"), quiet: true });
dotenv.config({ path: path.resolve(process.cwd(), "../../.env"), quiet: true });

export async function startWorker() {
  assertSecureConfig(process.env, { mysql: true, redis: true });
  console.log("[Transcode Worker] Initializing BullMQ GPU worker (Spec §8.7)...");
  const pool = getDbPool();
  const redis = getRedisClient();
  const redisSub = getRedisSubClient();

  let concurrency = Math.max(1, Math.min(8, Number(process.env.TRANSCODE_CONCURRENCY) || 1));
  let schedulerIntervalMs = Math.max(5000, Number(process.env.SCHEDULER_INTERVAL_MS) || 15000);

  try {
    const [perfRows] = await pool.query<any[]>(
      "SELECT config_value FROM system_config WHERE config_key = 'performance' LIMIT 1"
    );
    if (perfRows.length > 0 && perfRows[0].config_value) {
      const parsed =
        typeof perfRows[0].config_value === "string"
          ? JSON.parse(perfRows[0].config_value)
          : perfRows[0].config_value;
      if (parsed?.transcodeWorkers != null) {
        const w = Number(parsed.transcodeWorkers);
        if (Number.isInteger(w) && w >= 1 && w <= 8) concurrency = w;
      }
      if (parsed?.schedulerTickSec != null) {
        const s = Number(parsed.schedulerTickSec);
        if (Number.isFinite(s) && s >= 5 && s <= 300) schedulerIntervalMs = Math.round(s * 1000);
      }
    }
  } catch {
    // Fall back to environment defaults if DB table is not yet populated
  }

  const queue = createTranscodeQueue(redis);
  const worker = createTranscodeWorker(pool, redis, undefined, { concurrency });

  const dataDir = process.env.DATA_DIR || "data";

  console.log(
    `[Transcode Worker] Worker active (concurrency=${concurrency}). Scheduler tick every ${schedulerIntervalMs / 1000}s`
  );

  let isShuttingDown = false;
  let tickInProgress = false;
  let timerId: NodeJS.Timeout | null = null;

  try {
    await cleanupOrphanedConsolidatorFiles(dataDir);
  } catch {}

  const runTickSafely = async () => {
    if (isShuttingDown || tickInProgress) return;
    tickInProgress = true;
    try {
      const tick = await runSchedulerTick(pool, queue, redis, dataDir);
      if (tick.enqueued > 0) {
        console.log(`[Transcode Scheduler] Enqueued ${tick.enqueued} recordings.`);
      }
    } catch (err: any) {
      console.error("[Transcode Scheduler] Tick error:", err.message);
    } finally {
      tickInProgress = false;
    }
  };

  await runTickSafely();

  const scheduleNext = () => {
    if (isShuttingDown) return;
    if (timerId) clearTimeout(timerId);
    timerId = setTimeout(async () => {
      await runTickSafely();
      scheduleNext();
    }, schedulerIntervalMs);
  };
  scheduleNext();

  await redisSub.subscribe("system:config_changed").catch((err) => {
    console.warn(`[Transcode Worker] Could not subscribe to system:config_changed: ${err.message}`);
  });
  redisSub.on("message", (channel, message) => {
    if (channel !== "system:config_changed" || isShuttingDown) return;
    try {
      const payload = JSON.parse(message);
      const perf = payload?.performance ?? payload?.config?.performance;
      if (!perf || typeof perf !== "object") return;
      if (perf.transcodeWorkers != null) {
        const nextWorkers = Number(perf.transcodeWorkers);
        if (Number.isInteger(nextWorkers) && nextWorkers >= 1 && nextWorkers <= 8 && worker.concurrency !== nextWorkers) {
          worker.concurrency = nextWorkers;
          console.log(`[Transcode Worker] Updated BullMQ concurrency to ${nextWorkers}`);
        }
      }
      if (perf.schedulerTickSec != null) {
        const nextTickMs = Math.round(Number(perf.schedulerTickSec) * 1000);
        if (Number.isFinite(nextTickMs) && nextTickMs >= 5000 && nextTickMs <= 300_000 && nextTickMs !== schedulerIntervalMs) {
          schedulerIntervalMs = nextTickMs;
          scheduleNext();
          console.log(`[Transcode Worker] Updated scheduler tick interval to ${schedulerIntervalMs / 1000}s`);
        }
      }
    } catch {}
  });

  const shutdown = async () => {
    if (isShuttingDown) return;
    console.log("[Transcode Worker] Shutting down worker and active media child processes...");
    isShuttingDown = true;
    if (timerId) {
      clearTimeout(timerId);
      timerId = null;
    }
    killActiveProcesses();
    await worker.close().catch(() => {});
    await queue.close().catch(() => {});
    await closeTranscodeQueue();
    await closeDbPool();
    await closeRedisClients();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (
  process.argv[1] &&
  (process.argv[1].endsWith("worker.ts") || process.argv[1].endsWith("worker.js"))
) {
  startWorker().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

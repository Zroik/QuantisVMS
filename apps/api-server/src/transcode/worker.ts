import fs from "node:fs";
import fsp from "node:fs/promises";
import { Queue, Worker, type Job } from "bullmq";
import type { Pool } from "mysql2/promise";
import type { Redis } from "ioredis";
import { getRedisClient } from "../redis/client.js";
import { processRecordingTranscode } from "./pipeline.js";
import { recomputeHourlyPriorities, computeTranscodePriority } from "./priority.js";
import { evaluateDiskWatermark, getDiskUsage } from "./watermark.js";
import { transitionRecordingStatus } from "../db/transitions.js";
import { enqueueRecording, reconcileOrphanedQueued } from "./enqueue.js";
import { consolidateHourlyRecordings } from "./consolidator.js";

export const TRANSCODE_QUEUE_NAME = "transcode";

export function createTranscodeQueue(redisClient?: Redis): Queue {
  const connection = redisClient || getRedisClient();
  return new Queue(TRANSCODE_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 5000,
      },
      removeOnComplete: true,
      removeOnFail: false,
    },
  });
}

export function createTranscodeWorker(
  pool: Pool,
  redisClient?: Redis,
  io?: any,
  options: { concurrency?: number } = {}
): Worker {
  const connection = redisClient || getRedisClient();
  const envConcurrency = Number(process.env.TRANSCODE_CONCURRENCY);
  const concurrency =
    options.concurrency ?? (Number.isFinite(envConcurrency) && envConcurrency > 0 ? envConcurrency : 1);

  const worker = new Worker(
    TRANSCODE_QUEUE_NAME,
    async (job: Job) => {
      const recordingId = job.data?.recordingId;
      if (!recordingId) {
        throw new Error("Job missing recordingId");
      }

      const result = await processRecordingTranscode(recordingId, {
        pool,
        redis: connection,
        io,
        managedByWorker: true,
      });

      return result;
    },
    {
      connection,
      concurrency,
      lockDuration: 300000,
    }
  );

  worker.on("error", (err) => {
    console.error("[Transcode Worker] Worker error:", err);
  });

  worker.on("failed", async (job, err) => {
    if (job?.data?.recordingId) {
      const recordingId = Number(job.data.recordingId);
      const maxAttempts = job.opts?.attempts ?? 3;
      const isTerminal = (job.attemptsMade ?? 1) >= maxAttempts;
      const targetStatus = isTerminal ? "FAILED" : "QUEUED";

      try {
        await pool.query(
          "UPDATE recordings SET attempts = attempts + 1 WHERE id = ?",
          [recordingId]
        );
      } catch {}

      try {
        await transitionRecordingStatus(pool, recordingId, targetStatus, {
          failure_reason: err.message,
        });
        await connection
          .publish(
            "vmaf:progress",
            JSON.stringify({
              recording_id: recordingId,
              stage: targetStatus,
              phase: targetStatus,
              percent: 0,
              done: isTerminal,
            })
          )
          .catch(() => {});
        await connection
          .publish(
            "recording:status",
            JSON.stringify({
              recording_id: recordingId,
              status: targetStatus,
            })
          )
          .catch(() => {});
      } catch (transitionErr: any) {
        console.error(
          `[Transcode Worker] Could not mark #${recordingId} ${targetStatus}: ${transitionErr.message}`
        );
      }
    }
  });

  return worker;
}

/**
 * Scheduler Tick (Spec §8.7).
 * 1. Checks disk watermarks using DB thresholds.
 * 2. Re-prioritizes waiting & prioritized BullMQ v6 jobs.
 * 3. Consolidates past clock-hour segments if enabled.
 * 4. Executes deferred raw deletion after grace period.
 * 5. Enqueues eligible RAW recordings (honoring compressionDelayHours === 0 immediate mode).
 * 6. Recovers orphaned QUEUED/PROBING/ENCODING/VERIFYING rows.
 */
export async function runSchedulerTick(
  pool: Pool,
  queue: Queue,
  redis: Redis,
  dataDir: string
): Promise<{ enqueued: number; reprioritized: number; recovered: number }> {
  await redis
    .set("transcode:heartbeat", String(Date.now()), "EX", 90)
    .catch((err) => console.warn("[Transcode Scheduler] Heartbeat failed:", err.message));

  let compressionDelayHours = 24;
  let explicitCompressionDelay = false;
  let autoConsolidateHourly = true;
  let highWatermarkPct: number | undefined;
  let criticalWatermarkPct: number | undefined;
  let deleteAfterVerify = process.env.DELETE_RAW_AFTER_VERIFY === "true";
  let rawDeleteGraceSec = Number.isFinite(Number(process.env.RAW_DELETE_GRACE_SEC))
    ? Math.max(0, Number(process.env.RAW_DELETE_GRACE_SEC))
    : 3600;
  let queueWeights: { wAge?: number; wSize?: number; wCheap?: number } = {};

  try {
    const [cfgRows] = await pool.query<any[]>(
      "SELECT config_key, config_value FROM system_config WHERE config_key IN ('compression', 'storage', 'recording')"
    );
    for (const row of cfgRows) {
      if (!row.config_value) continue;
      const parsed =
        typeof row.config_value === "string" ? JSON.parse(row.config_value) : row.config_value;

      if (row.config_key === "compression") {
        if (parsed?.compressionDelayHours != null) {
          compressionDelayHours = Number(parsed.compressionDelayHours);
          explicitCompressionDelay = true;
        }
        queueWeights = {
          wAge: parsed?.queueWeightAge != null ? Number(parsed.queueWeightAge) : undefined,
          wSize: parsed?.queueWeightSize != null ? Number(parsed.queueWeightSize) : undefined,
          wCheap: parsed?.queueWeightCheap != null ? Number(parsed.queueWeightCheap) : undefined,
        };
      } else if (row.config_key === "storage") {
        if (parsed?.highWatermarkPct != null && Number.isFinite(Number(parsed.highWatermarkPct))) {
          highWatermarkPct = Number(parsed.highWatermarkPct);
        }
        if (
          parsed?.criticalWatermarkPct != null &&
          Number.isFinite(Number(parsed.criticalWatermarkPct))
        ) {
          criticalWatermarkPct = Number(parsed.criticalWatermarkPct);
        }
        if (parsed?.autoDeleteRaw !== undefined) {
          deleteAfterVerify = Boolean(parsed.autoDeleteRaw);
        }
        if (parsed?.rawDeleteGraceSec != null && Number.isFinite(Number(parsed.rawDeleteGraceSec))) {
          rawDeleteGraceSec = Math.max(0, Number(parsed.rawDeleteGraceSec));
        } else if (
          parsed?.retentionGraceHours != null &&
          Number.isFinite(Number(parsed.retentionGraceHours))
        ) {
          rawDeleteGraceSec = Math.max(0, Math.round(Number(parsed.retentionGraceHours) * 3600));
        }
        if (!explicitCompressionDelay && parsed?.compressionDelayHours != null) {
          compressionDelayHours = Number(parsed.compressionDelayHours);
        }
      } else if (row.config_key === "recording" && parsed?.autoConsolidateHourly !== undefined) {
        autoConsolidateHourly = Boolean(parsed.autoConsolidateHourly);
      }
    }
  } catch {
    // fallback
  }

  if (!Number.isFinite(compressionDelayHours) || compressionDelayHours < 0) {
    compressionDelayHours = 24;
  }
  const delaySeconds = Math.round(compressionDelayHours * 3600);

  // 1. Watermark check (Gate G4.9)
  const usage = await getDiskUsage(dataDir);
  await evaluateDiskWatermark(usage.usagePct, pool, queue, redis, {
    highWatermarkPct,
    criticalWatermarkPct,
    delaySeconds,
  });

  // 2. Recompute priorities for waiting & prioritized jobs (Gate G4.2)
  const { recomputed } = await recomputeHourlyPriorities(queue, pool, queueWeights);

  // 2.5 Consolidate fragmented past clock-hour segments into 1 clean video (if enabled)
  if (autoConsolidateHourly) {
    await consolidateHourlyRecordings(pool, dataDir, redis);
  }

  // 2.7 Deferred raw deletion pass (UTC_TIMESTAMP(3))
  if (deleteAfterVerify) {
    try {
      const [eligibleForRawDelete] = await pool.query<any[]>(
        `SELECT id, raw_path, compressed_path, verified_at
         FROM recordings
         WHERE status = 'COMPLETED'
           AND quality_gate_met = 1
           AND compressed_path IS NOT NULL
           AND raw_deleted_at IS NULL
           AND raw_path IS NOT NULL
           AND verified_at IS NOT NULL
           AND verified_at <= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? SECOND)
         LIMIT 50`,
        [rawDeleteGraceSec]
      );

      for (const rec of eligibleForRawDelete) {
        try {
          if (!rec.compressed_path || !fs.existsSync(rec.compressed_path)) {
            console.warn(`[Worker] Keeping raw for #${rec.id}: compressed artifact is missing`);
            continue;
          }
          if (rec.raw_path && fs.existsSync(rec.raw_path)) {
            await fsp.unlink(rec.raw_path);
          }
          await pool.query("UPDATE recordings SET raw_deleted_at = UTC_TIMESTAMP(3) WHERE id = ?", [
            rec.id,
          ]);
        } catch (err: any) {
          console.warn(
            `[Worker] Failed deferred raw deletion for recording #${rec.id}:`,
            err.message
          );
        }
      }
    } catch (err: any) {
      console.warn(`[Worker] Error during deferred raw deletion pass:`, err.message);
    }
  }

  // 3. Enqueue eligible RAW recordings whose age has reached delaySeconds (UTC_TIMESTAMP(3))
  const [rows] = await pool.query<any[]>(
    `SELECT r.id, r.camera_id, r.raw_path, r.started_at, r.ended_at, r.raw_size_bytes,
            COALESCE(SUM(w.weighted_activity_score), 0) as total_activity
     FROM recordings r
     LEFT JOIN recording_activity_windows w ON w.recording_id = r.id
     WHERE r.status = 'RAW'
       AND r.ended_at IS NOT NULL
       AND TIMESTAMPDIFF(SECOND, r.started_at, UTC_TIMESTAMP(3)) >= ?
     GROUP BY r.id
     ORDER BY r.started_at ASC
     LIMIT 50`,
    [delaySeconds]
  );

  let enqueued = 0;
  for (const row of rows) {
    const ageHours = (Date.now() - new Date(row.started_at).getTime()) / (1000 * 3600);
    const { priority } = computeTranscodePriority({
      ageHours,
      rawSizeBytes: Number(row.raw_size_bytes || 0),
      totalActivityScore: Number(row.total_activity || 0),
      ...(queueWeights.wAge !== undefined ? { wAge: queueWeights.wAge } : {}),
      ...(queueWeights.wSize !== undefined ? { wSize: queueWeights.wSize } : {}),
      ...(queueWeights.wCheap !== undefined ? { wCheap: queueWeights.wCheap } : {}),
    });

    try {
      const queued = await enqueueRecording(pool, queue, {
        recordingId: row.id,
        cameraId: row.camera_id,
        rawPath: row.raw_path,
        priority,
      });
      if (queued) enqueued++;
    } catch (err: any) {
      console.warn(`[Transcode Scheduler] Skipped #${row.id}: ${err.message}`);
    }
  }

  // 4. Recover orphaned QUEUED/PROBING/ENCODING/VERIFYING rows
  const recovered = await reconcileOrphanedQueued(pool, queue).catch((err: any) => {
    console.warn("[Transcode Scheduler] Orphan reconcile failed:", err.message);
    return 0;
  });

  return { enqueued, reprioritized: recomputed, recovered };
}

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Queue, UnrecoverableError, Worker, type Job } from "bullmq";
import type { Pool } from "mysql2/promise";
import type { Redis } from "ioredis";
import { getRedisClient } from "../redis/client.js";
import { processRecordingTranscode } from "./pipeline.js";
import { recomputeHourlyPriorities, computeTranscodePriority } from "./priority.js";
import {
  evaluateDiskWatermark,
  getDiskUsage,
  checkDiskAdmission,
  resolveWatermarkThresholds,
} from "./watermark.js";
import { transitionRecordingStatus } from "../db/transitions.js";
import {
  enqueueRecording,
  reconcileOrphanedQueued,
  isStorageMountHealthy,
  MISSING_RAW_ON_HEALTHY_MOUNT_REASON,
} from "./enqueue.js";
import { consolidateHourlyRecordings } from "./consolidator.js";
import { resolveContainedSubdir, resolveDefaultStorageRoot } from "../config/storage-dirs.js";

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

async function publishJobStatusEvents(
  connection: Redis,
  recordingId: number,
  status: string,
  done: boolean
): Promise<void> {
  await connection
    .publish(
      "vmaf:progress",
      JSON.stringify({
        recording_id: recordingId,
        stage: status,
        phase: status,
        percent: 0,
        done,
      })
    )
    .catch(() => {});
  await connection
    .publish(
      "recording:status",
      JSON.stringify({
        recording_id: recordingId,
        status,
      })
    )
    .catch(() => {});
}

export async function handleTranscodeJobFailure(
  pool: Pool,
  connection: Redis,
  job: { data?: { recordingId?: number | string }; opts?: { attempts?: number }; attemptsMade?: number } | undefined,
  err: Error
): Promise<void> {
  if (!job?.data?.recordingId) return;
  const recordingId = Number(job.data.recordingId);
  const maxAttempts = job.opts?.attempts ?? 3;
  const isTerminal = err instanceof UnrecoverableError || (job.attemptsMade ?? 1) >= maxAttempts;
  const errMessage = String(err?.message || "Unknown transcode error");
  const isMountUnavailable = errMessage.includes("Storage mount unavailable");

  try {
    await pool.query(
      "UPDATE recordings SET attempts = attempts + 1 WHERE id = ?",
      [recordingId]
    );
  } catch {}

  if (isMountUnavailable && isTerminal) {
    try {
      let currentStatus: string | undefined;
      try {
        const [rows] = await pool.query<any[]>(
          "SELECT status FROM recordings WHERE id = ?",
          [recordingId]
        );
        currentStatus = rows[0]?.status;
      } catch {}

      if (currentStatus === "COMPLETED" || currentStatus === "SKIPPED" || currentStatus === "FAILED") {
        return;
      }

      let recoveredStatus: "RAW" | "QUEUED" = "RAW";
      if (currentStatus === "RAW") {
        recoveredStatus = "RAW";
      } else if (currentStatus === "QUEUED") {
        try {
          await transitionRecordingStatus(pool, recordingId, "RAW", {
            failure_reason: errMessage,
          });
          recoveredStatus = "RAW";
        } catch {
          recoveredStatus = "QUEUED";
        }
      } else if (
        currentStatus === "PROBING" ||
        currentStatus === "ENCODING" ||
        currentStatus === "VERIFYING"
      ) {
        await transitionRecordingStatus(pool, recordingId, "QUEUED", {
          failure_reason: errMessage,
        });
        recoveredStatus = "QUEUED";
        try {
          await transitionRecordingStatus(pool, recordingId, "RAW", {
            failure_reason: errMessage,
          });
          recoveredStatus = "RAW";
        } catch {
          // Preserve QUEUED if RAW is not valid from current state
        }
      } else {
        try {
          await transitionRecordingStatus(pool, recordingId, "RAW", {
            failure_reason: errMessage,
          });
          recoveredStatus = "RAW";
        } catch {
          await transitionRecordingStatus(pool, recordingId, "QUEUED", {
            failure_reason: errMessage,
          });
          recoveredStatus = "QUEUED";
        }
      }

      await publishJobStatusEvents(connection, recordingId, recoveredStatus, false);
    } catch (transitionErr: any) {
      console.error(
        `[Transcode Worker] Could not preserve #${recordingId} for mount recovery: ${transitionErr.message}`
      );
    }
    return;
  }

  const targetStatus = isTerminal ? "FAILED" : "QUEUED";

  try {
    await transitionRecordingStatus(pool, recordingId, targetStatus, {
      failure_reason: errMessage,
    });
    await publishJobStatusEvents(connection, recordingId, targetStatus, isTerminal);
  } catch (transitionErr: any) {
    console.error(
      `[Transcode Worker] Could not mark #${recordingId} ${targetStatus}: ${transitionErr.message}`
    );
  }
}

export function createTranscodeWorker(
  pool: Pool,
  redisClient?: Redis,
  io?: any,
  options: { concurrency?: number; dataDir?: string } = {}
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

      const dataDir = options.dataDir || process.env.DATA_DIR || resolveDefaultStorageRoot();
      const admission = await checkDiskAdmission(pool, dataDir);
      if (!admission.allowed) {
        try {
          const [rows] = await pool.query<any[]>(
            "SELECT status FROM recordings WHERE id = ?",
            [recordingId]
          );
          if (rows[0]?.status === "QUEUED") {
            await transitionRecordingStatus(pool, Number(recordingId), "RAW");
          }
        } catch (revertErr: any) {
          console.warn(
            `[Transcode Worker] Failed to revert #${recordingId} to RAW under critical disk: ${revertErr.message}`
          );
        }
        await connection
          .publish(
            "system:alert",
            JSON.stringify({
              level: "critical",
              type: "disk_watermark",
              recording_id: Number(recordingId),
              usage_pct: Number.isFinite(admission.usagePct) ? admission.usagePct : null,
              high_watermark: admission.highWatermark,
              critical_watermark: admission.criticalWatermark,
              timestamp: new Date().toISOString(),
            })
          )
          .catch(() => {});
        return {
          recordingId: Number(recordingId),
          status: "DEFERRED_DISK_CRITICAL",
        };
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
    await handleTranscodeJobFailure(pool, connection, job, err);
  });

  return worker;
}

/**
 * Mount-safe deferred deletion of verified raw files after grace period.
 * Preserves raw files when compressed artifact is missing, avoids false
 * marking when the storage mount is unavailable, and closes the #1261
 * warning loop when raw_path is already absent on a healthy mount.
 */
export async function runDeferredRawDeletion(
  pool: Pool,
  dataDir: string,
  rawDeleteGraceSec: number
): Promise<number> {
  let processed = 0;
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
        if (rec.raw_path && fs.existsSync(rec.raw_path)) {
          if (!rec.compressed_path || !fs.existsSync(rec.compressed_path)) {
            console.warn(`[Worker] Keeping raw for #${rec.id}: compressed artifact is missing`);
            continue;
          }
          await fsp.unlink(rec.raw_path);
          await pool.query("UPDATE recordings SET raw_deleted_at = UTC_TIMESTAMP(3) WHERE id = ?", [
            rec.id,
          ]);
          processed++;
        } else {
          const mountHealthy = await isStorageMountHealthy(rec.raw_path, dataDir);
          if (!mountHealthy) {
            console.warn(
              `[Worker] Skipping deferred raw deletion for #${rec.id} and remaining batch: storage mount unavailable (${dataDir})`
            );
            break;
          }
          if (!rec.compressed_path || !fs.existsSync(rec.compressed_path)) {
            console.warn(
              `[Worker] Recording #${rec.id} raw_path already missing on healthy storage mount and compressed artifact is missing; marking raw_deleted_at.`
            );
          } else {
            console.warn(
              `[Worker] Recording #${rec.id} raw_path already missing on healthy storage mount; marking raw_deleted_at.`
            );
          }
          await pool.query("UPDATE recordings SET raw_deleted_at = UTC_TIMESTAMP(3) WHERE id = ?", [
            rec.id,
          ]);
          processed++;
        }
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
  return processed;
}

/**
 * Removes stale `rec_<id>` scratch directories in `tmpDir` older than `maxAgeMs`
 * ONLY when recording `<id>` is NOT actively in PROBING, ENCODING, or VERIFYING.
 */
export async function cleanupOrphanedScratchDirs(
  pool: Pool,
  tmpDir: string,
  maxAgeMs: number = 1_800_000
): Promise<number> {
  if (!tmpDir || !fs.existsSync(tmpDir)) {
    return 0;
  }

  const cutoff = Date.now() - maxAgeMs;
  const entries = await fsp.readdir(tmpDir, { withFileTypes: true }).catch(() => []);
  const staleCandidates: Array<{ dirPath: string; recordingId: number }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^rec_(\d+)$/.exec(entry.name);
    if (!match) continue;
    const dirPath = path.join(tmpDir, entry.name);
    try {
      const st = await fsp.stat(dirPath);
      if (st.isDirectory() && st.mtimeMs < cutoff) {
        staleCandidates.push({ dirPath, recordingId: Number(match[1]) });
      }
    } catch {
      // Ignore transient stat failure
    }
  }

  if (staleCandidates.length === 0) {
    return 0;
  }

  const candidateIds = [...new Set(staleCandidates.map((c) => c.recordingId))];
  let activeIds: Set<number>;
  try {
    const [activeRows] = await pool.query<any[]>(
      "SELECT id FROM recordings WHERE id IN (?) AND status IN ('PROBING', 'ENCODING', 'VERIFYING')",
      [candidateIds]
    );
    activeIds = new Set(activeRows.map((r) => Number(r.id)));
  } catch (err: any) {
    console.warn(
      `[Transcode Worker] Skipping scratch dir cleanup because DB query failed: ${err?.message}`
    );
    return 0;
  }

  let removed = 0;
  for (const candidate of staleCandidates) {
    if (activeIds.has(candidate.recordingId)) continue;
    try {
      await fsp.rm(candidate.dirPath, { recursive: true, force: true });
      removed++;
    } catch {
      // Ignore best-effort cleanup error
    }
  }

  if (removed > 0) {
    console.log(
      `[Transcode Worker] Cleaned up ${removed} orphaned scratch directory(ies) in ${tmpDir}.`
    );
  }
  return removed;
}

const DEFAULT_PRIORITY_RECOMPUTE_INTERVAL_MS = 90_000;
let lastPriorityRecomputeAtMs = 0;

export function resetSchedulerStateForTests(): void {
  lastPriorityRecomputeAtMs = 0;
}

export interface SchedulerTickOptions {
  priorityRecomputeIntervalMs?: number;
  maxConsolidationGroups?: number;
}

/**
 * Scheduler Tick (Spec §8.7).
 * 1. Checks disk usage & critical watermark threshold.
 * 2. Executes deferred raw deletion after grace period & cleans orphaned scratch dirs.
 * 3. Consolidates past clock-hour segments BEFORE pressure/normal enqueue (if enabled).
 * 4. Evaluates disk watermark (high-watermark pressure enqueue on remaining RAW files).
 * 5. Re-prioritizes waiting & prioritized BullMQ v6 jobs on a throttled cadence (default 90s).
 * 6. Enqueues eligible RAW recordings (honoring compressionDelayHours === 0 immediate mode).
 * 7. Recovers orphaned QUEUED/PROBING/ENCODING/VERIFYING rows.
 */
export async function runSchedulerTick(
  pool: Pool,
  queue: Queue,
  redis: Redis,
  dataDir: string,
  options: SchedulerTickOptions = {}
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
  const envScratchDir = process.env.TRANSCODE_SCRATCH_DIR?.trim() || "";
  let effectiveTmpDir = envScratchDir
    ? path.resolve(envScratchDir)
    : path.join(dataDir, "tmp");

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
        if (!envScratchDir && parsed?.tmpDir) {
          const sub = await resolveContainedSubdir(String(parsed.tmpDir), dataDir, {
            createIfMissing: false,
          }).catch(() => null);
          if (sub) {
            effectiveTmpDir = sub.canonicalPath;
          }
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

  // 1. Check disk usage and thresholds (Gate G4.9)
  const usage = await getDiskUsage(dataDir);
  const { highWatermark, criticalWatermark } = resolveWatermarkThresholds({
    highWatermarkPct,
    criticalWatermarkPct,
  });

  // 2. Deferred raw deletion pass (UTC_TIMESTAMP(3)) — always runs first to reclaim verified raw space without scratch I/O.
  if (deleteAfterVerify) {
    await runDeferredRawDeletion(pool, dataDir, rawDeleteGraceSec);
  }

  // Sweep stale orphaned rec_<id> scratch directories safely
  await cleanupOrphanedScratchDirs(pool, effectiveTmpDir).catch((err: any) => {
    console.warn("[Transcode Scheduler] Scratch cleanup failed:", err?.message);
  });

  // Gate scratch-producing steps when disk headroom is critical (Q-02).
  if (!Number.isFinite(usage.usagePct) || usage.usagePct >= criticalWatermark) {
    await evaluateDiskWatermark(usage.usagePct, pool, queue, redis, {
      highWatermarkPct,
      criticalWatermarkPct,
      delaySeconds,
    });
    if (typeof (queue as any)?.pause === "function") {
      await queue.pause().catch(() => {});
    }
    return { enqueued: 0, reprioritized: 0, recovered: 0 };
  }

  if (
    typeof (queue as any)?.isPaused === "function" &&
    (await queue.isPaused().catch(() => false)) &&
    typeof (queue as any)?.resume === "function"
  ) {
    await queue.resume().catch(() => {});
  }

  // 2.5 Consolidate fragmented past clock-hour segments BEFORE pressure or normal enqueue (Finding #1)
  if (autoConsolidateHourly) {
    let allowConsolidation = true;
    if (usage.usagePct >= highWatermark) {
      try {
        const [groupSizeRows] = await pool.query<any[]>(
          `SELECT COALESCE(MAX(group_bytes), 0) AS max_group_bytes
           FROM (
             SELECT SUM(COALESCE(raw_size_bytes, 0)) AS group_bytes
             FROM recordings
             WHERE status = 'RAW'
               AND ended_at IS NOT NULL
               AND raw_path NOT LIKE '%_merged.mp4'
               AND started_at < DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:00:00')
             GROUP BY camera_id, DATE_FORMAT(started_at, '%Y-%m-%d %H:00:00')
             HAVING COUNT(*) > 1
           ) AS hour_groups`
        );
        const maxHourGroupBytes = Number(groupSizeRows[0]?.max_group_bytes || 0);
        if (!Number.isFinite(usage.freeBytes) || usage.freeBytes < 2 * maxHourGroupBytes) {
          allowConsolidation = false;
        } else if (path.resolve(effectiveTmpDir) !== path.resolve(path.join(dataDir, "tmp"))) {
          const scratchUsage = await getDiskUsage(effectiveTmpDir);
          if (
            !Number.isFinite(scratchUsage.usagePct) ||
            !Number.isFinite(scratchUsage.freeBytes) ||
            scratchUsage.totalBytes <= 0 ||
            scratchUsage.usagePct >= criticalWatermark ||
            scratchUsage.freeBytes < 2 * maxHourGroupBytes
          ) {
            allowConsolidation = false;
          }
        }
      } catch {
        allowConsolidation = false;
      }
    }
    if (allowConsolidation) {
      await consolidateHourlyRecordings(pool, dataDir, redis, {
        scratchDir: effectiveTmpDir,
        ...(options.maxConsolidationGroups !== undefined
          ? { maxGroupsPerRun: options.maxConsolidationGroups }
          : {}),
      });
      await redis
        .set("transcode:heartbeat", String(Date.now()), "EX", 90)
        .catch(() => {});
    }
  }

  // 2.6 High-watermark pressure enqueue runs AFTER consolidation so hourly fragments are merged first
  await evaluateDiskWatermark(usage.usagePct, pool, queue, redis, {
    highWatermarkPct,
    criticalWatermarkPct,
    delaySeconds,
  });

  // 2.7 Recompute priorities on a throttled cadence (default 90s) to avoid BullMQ churn every tick (Finding #11)
  const priorityRecomputeIntervalMs =
    options.priorityRecomputeIntervalMs ?? DEFAULT_PRIORITY_RECOMPUTE_INTERVAL_MS;
  let recomputed = 0;
  const nowMs = Date.now();
  if (lastPriorityRecomputeAtMs === 0 || nowMs - lastPriorityRecomputeAtMs >= priorityRecomputeIntervalMs) {
    const res = await recomputeHourlyPriorities(queue, pool, queueWeights);
    recomputed = res.recomputed;
    lastPriorityRecomputeAtMs = Date.now();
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
    if (!row.raw_path || !fs.existsSync(row.raw_path)) {
      const mountHealthy = await isStorageMountHealthy(row.raw_path, dataDir);
      if (!mountHealthy) {
        console.warn(
          `[Transcode Scheduler] Preserving RAW #${row.id}: storage mount unavailable (${dataDir})`
        );
        continue;
      }
      try {
        await fsp
          .rm(path.join(effectiveTmpDir, `rec_${row.id}`), { recursive: true, force: true })
          .catch(() => {});
        await transitionRecordingStatus(pool, row.id, "SKIPPED", {
          failure_reason: MISSING_RAW_ON_HEALTHY_MOUNT_REASON,
        });
        console.warn(
          `[Transcode Scheduler] Marked #${row.id} SKIPPED: ${MISSING_RAW_ON_HEALTHY_MOUNT_REASON}`
        );
      } catch (skipErr: any) {
        console.warn(
          `[Transcode Scheduler] Could not mark missing-raw #${row.id} SKIPPED: ${skipErr.message}`
        );
      }
      continue;
    }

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
  const recovered = await reconcileOrphanedQueued(pool, queue, 600, {
    dataDir,
    tmpDir: effectiveTmpDir,
  }).catch((err: any) => {
    console.warn("[Transcode Scheduler] Orphan reconcile failed:", err.message);
    return 0;
  });

  return { enqueued, reprioritized: recomputed, recovered };
}

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import type { Queue } from "bullmq";
import { transitionRecordingStatus } from "../db/transitions.js";
import { probeMedia } from "./media-runner.js";
import { defaultProcessExecutor, type ProcessExecutor } from "../vmaf/runner.js";
import { resolveContainedSubdir, resolveDefaultStorageRoot } from "../config/storage-dirs.js";

import { isStorageMountHealthy } from "./mount-health.js";

export {
  STORAGE_IDENTITY_FILENAME,
  parseMountInfo,
  formatStatDevMajorMinor,
  isStorageMountUnavailableError,
  isStorageMountHealthy,
  type MountInfoEntry,
  type StorageMountHealthOptions,
} from "./mount-health.js";

export const MISSING_RAW_ON_HEALTHY_MOUNT_REASON =
  "Source raw file missing on healthy storage mount (ENOENT)";

export interface EnqueueRecordingInput {
  recordingId: number;
  cameraId: number;
  rawPath: string | null;
  priority?: number;
}

export interface ReconcileOrphanedOptions {
  compressedDir?: string;
  tmpDir?: string;
  dataDir?: string;
  executor?: ProcessExecutor;
}

/**
 * Enqueues a transcode job with a deterministic `jobId`, then moves the
 * recording to QUEUED. If the enqueue fails, the row is reverted to RAW so it is
 * not stranded in QUEUED with no job (the scheduler only scans RAW rows).
 *
 * Returns true when the job was accepted, false when it was reverted.
 */
export async function enqueueRecording(
  pool: Pool,
  queue: Queue,
  input: EnqueueRecordingInput
): Promise<boolean> {
  const { recordingId, cameraId, rawPath, priority } = input;

  await transitionRecordingStatus(pool, recordingId, "QUEUED");

  try {
    // Drop any stale failed/stalled job so the deterministic id can be re-added.
    try {
      const existing = await queue.getJob(`rec-${recordingId}`);
      if (existing) await existing.remove();
    } catch {}

    await queue.add(
      "transcode",
      { recordingId, cameraId, rawPath },
      {
        jobId: `rec-${recordingId}`,
        priority,
        attempts: 3,
        backoff: { type: "exponential", delay: 5000 },
        removeOnComplete: true,
        removeOnFail: false,
      }
    );
    return true;
  } catch (err: any) {
    // Revert so the scheduler can pick this recording up again later.
    try {
      await transitionRecordingStatus(pool, recordingId, "RAW");
    } catch {}
    console.error(
      `[Transcode Enqueue] Failed to enqueue #${recordingId} (reverted to RAW): ${err?.message}`
    );
    return false;
  }
}

async function resolveRecoveryStorageDirs(
  pool: Pool,
  options: ReconcileOrphanedOptions
): Promise<{ compressedDir: string; tmpDir: string; dataDir: string }> {
  const envScratchDir = process.env.TRANSCODE_SCRATCH_DIR?.trim();
  const defaultRoot = options.dataDir
    ? path.resolve(options.dataDir)
    : options.compressedDir
      ? path.dirname(path.resolve(options.compressedDir))
      : !envScratchDir && options.tmpDir
        ? path.dirname(path.resolve(options.tmpDir))
        : resolveDefaultStorageRoot();

  let compressedDir = options.compressedDir
    ? path.resolve(options.compressedDir)
    : path.resolve(process.env.COMPRESSED_DIR || path.join(defaultRoot, "compressed"));
  let tmpDir = options.tmpDir
    ? path.resolve(options.tmpDir)
    : path.resolve(
        envScratchDir ||
          process.env.TEMP_DIR ||
          process.env.TMP_DIR ||
          path.join(defaultRoot, "tmp")
      );

  if (!options.compressedDir || (!options.tmpDir && !envScratchDir)) {
    try {
      const [cfgRows] = await pool.query<any[]>(
        "SELECT config_value FROM system_config WHERE config_key = 'storage' LIMIT 1"
      );
      const rawVal = cfgRows[0]?.config_value;
      if (rawVal) {
        const val = typeof rawVal === "string" ? JSON.parse(rawVal) : rawVal;
        if (!options.compressedDir && val?.compressedDir) {
          const sub = await resolveContainedSubdir(String(val.compressedDir), defaultRoot, {
            createIfMissing: false,
          }).catch(() => null);
          if (sub) compressedDir = sub.canonicalPath;
        }
        if (!options.tmpDir && !envScratchDir && val?.tmpDir) {
          const sub = await resolveContainedSubdir(String(val.tmpDir), defaultRoot, {
            createIfMissing: false,
          }).catch(() => null);
          if (sub) tmpDir = sub.canonicalPath;
        }
      }
    } catch {
      // Fallback to env/default storage dirs.
    }
  }

  return { compressedDir, tmpDir, dataDir: defaultRoot };
}

async function verifyFinalCompressedArtifact(
  filePath: string,
  row: { compressed_size_bytes?: number | null; raw_size_bytes?: number | null },
  executor: ProcessExecutor
): Promise<number | null> {
  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat || !stat.isFile() || stat.size <= 0) {
    return null;
  }

  if (
    row.compressed_size_bytes != null &&
    Number(row.compressed_size_bytes) > 0 &&
    stat.size !== Number(row.compressed_size_bytes)
  ) {
    return null;
  }

  if (
    row.raw_size_bytes != null &&
    Number(row.raw_size_bytes) > 0 &&
    stat.size >= Number(row.raw_size_bytes)
  ) {
    return null;
  }

  let probe;
  try {
    probe = await probeMedia(filePath, executor);
  } catch {
    return null;
  }
  if (!Number.isFinite(probe.duration) || probe.duration <= 0) {
    return null;
  }

  const tailSec = Math.max(1, Math.min(10, Math.ceil(probe.duration)));
  const tailRes = await executor(
    "ffmpeg",
    ["-v", "error", "-sseof", `-${tailSec}`, "-i", filePath, "-f", "null", "-"],
    30000
  );
  if (tailRes.timedOut || tailRes.exitCode !== 0 || tailRes.stderr.trim().length > 0) {
    return null;
  }

  return stat.size;
}

async function unlinkIfSafe(candidate: string | null | undefined, rawPath: string | null | undefined): Promise<void> {
  if (!candidate) return;
  if (rawPath && (candidate === rawPath || path.resolve(candidate) === path.resolve(rawPath))) {
    return;
  }
  await fsp.unlink(candidate).catch(() => {});
}

async function recoverVerifyingRecording(
  pool: Pool,
  row: any,
  dirs: { compressedDir: string; tmpDir: string },
  executor: ProcessExecutor
): Promise<boolean> {
  const rawBasename = row.raw_path ? path.basename(String(row.raw_path)) : "";
  const finalFilename = rawBasename
    ? rawBasename.endsWith(".mp4")
      ? rawBasename
      : `${rawBasename}.mp4`
    : "";
  const deterministicPath = finalFilename
    ? path.join(dirs.compressedDir, `cam${row.camera_id}`, finalFilename)
    : null;

  const storedCompressedPath = row.compressed_path ? String(row.compressed_path) : null;
  const finalFinalPath = storedCompressedPath
    ? storedCompressedPath.endsWith(".partial")
      ? storedCompressedPath.slice(0, -".partial".length)
      : storedCompressedPath
    : deterministicPath;

  const partialCandidates = new Set<string>();
  if (finalFinalPath) partialCandidates.add(`${finalFinalPath}.partial`);
  if (storedCompressedPath && storedCompressedPath !== finalFinalPath) {
    partialCandidates.add(storedCompressedPath);
  }
  if (deterministicPath && deterministicPath !== finalFinalPath) {
    partialCandidates.add(`${deterministicPath}.partial`);
  }

  const [chunkRows] = await pool.query<any[]>(
    `SELECT COUNT(*) AS total_chunks,
            SUM(CASE WHEN status = 'VERIFIED' THEN 1 ELSE 0 END) AS verified_chunks,
            MIN(optimal_cq) AS min_optimal_cq
     FROM recording_chunks
     WHERE recording_id = ?`,
    [row.id]
  );
  const totalChunks = Number(chunkRows[0]?.total_chunks ?? 0);
  const verifiedChunks = Number(chunkRows[0]?.verified_chunks ?? 0);
  const allChunksVerified = totalChunks > 0 && verifiedChunks === totalChunks;

  const [probeLogRows] = await pool.query<any[]>(
    `SELECT tested_cq, sample_vmaf_mean, sample_vmaf_p25
     FROM vmaf_probe_logs
     WHERE recording_id = ? AND iteration_num = 0
     ORDER BY id DESC
     LIMIT 1`,
    [row.id]
  );
  const summaryProbe = probeLogRows[0];

  const verifiedSize =
    allChunksVerified && summaryProbe && Number(row.quality_gate_met) === 1 && finalFinalPath
      ? await verifyFinalCompressedArtifact(finalFinalPath, row, executor)
      : null;

  const jobTmpDir = path.join(dirs.tmpDir, `rec_${row.id}`);

  if (verifiedSize !== null && finalFinalPath) {
    const optimalCq =
      row.optimal_cq != null
        ? Number(row.optimal_cq)
        : summaryProbe.tested_cq != null
          ? Number(summaryProbe.tested_cq)
          : chunkRows[0]?.min_optimal_cq != null
            ? Number(chunkRows[0].min_optimal_cq)
            : undefined;
    const vmafMean =
      row.vmaf_mean != null
        ? Number(row.vmaf_mean)
        : summaryProbe.sample_vmaf_mean != null
          ? Number(summaryProbe.sample_vmaf_mean)
          : undefined;
    const vmafP25 =
      row.vmaf_p25 != null
        ? Number(row.vmaf_p25)
        : summaryProbe.sample_vmaf_p25 != null
          ? Number(summaryProbe.sample_vmaf_p25)
          : undefined;
    await transitionRecordingStatus(pool, row.id, "COMPLETED", {
      compressed_path: finalFinalPath,
      compressed_size_bytes: verifiedSize,
      ...(optimalCq !== undefined ? { optimal_cq: optimalCq } : {}),
      ...(vmafMean !== undefined ? { vmaf_mean: vmafMean } : {}),
      ...(vmafP25 !== undefined ? { vmaf_p25: vmafP25 } : {}),
      quality_gate_met: 1,
      verified_at: new Date(),
    });

    for (const candidate of partialCandidates) {
      if (candidate !== finalFinalPath) {
        await unlinkIfSafe(candidate, row.raw_path);
      }
    }
    await fsp.rm(jobTmpDir, { recursive: true, force: true }).catch(() => {});
    return true;
  }

  await unlinkIfSafe(finalFinalPath, row.raw_path);
  if (deterministicPath && deterministicPath !== finalFinalPath) {
    await unlinkIfSafe(deterministicPath, row.raw_path);
  }
  for (const candidate of partialCandidates) {
    await unlinkIfSafe(candidate, row.raw_path);
  }
  await fsp.rm(jobTmpDir, { recursive: true, force: true }).catch(() => {});

  await transitionRecordingStatus(pool, row.id, "QUEUED");
  await transitionRecordingStatus(pool, row.id, "RAW", {
    compressed_path: null as any,
    compressed_size_bytes: null as any,
  });
  return true;
}

/**
 * Re-queues rows stuck in QUEUED/PROBING/ENCODING/VERIFYING whose BullMQ job
 * has vanished or terminated without updating DB (e.g. SIGKILL / power loss).
 * For VERIFYING rows, completes publication if the final artifact is intact & verified,
 * or cleans up partial/temp artifacts before resetting to RAW.
 * For QUEUED/PROBING/ENCODING rows whose raw source file is missing (ENOENT) on a
 * healthy storage mount, transitions to SKIPPED and cleans up orphaned scratch dirs;
 * preserves state if the storage mount itself is unavailable.
 */
export async function reconcileOrphanedQueued(
  pool: Pool,
  queue: Queue,
  staleSeconds = 600,
  options: ReconcileOrphanedOptions = {}
): Promise<number> {
  const PAGE_SIZE = 50;
  const MAX_SCAN_ROWS = 1000;
  const seenIds = new Set<number>();
  let offset = 0;

  let recoveryDirs: { compressedDir: string; tmpDir: string; dataDir: string } | null = null;
  const executor = options.executor ?? defaultProcessExecutor;
  let recovered = 0;

  while (offset < MAX_SCAN_ROWS) {
    const [rows] = await pool.query<any[]>(
      `SELECT id, camera_id, raw_path, compressed_path, compressed_size_bytes,
              raw_size_bytes, optimal_cq, vmaf_mean, vmaf_p25, quality_gate_met, status
       FROM recordings
       WHERE status IN ('QUEUED', 'PROBING', 'ENCODING', 'VERIFYING')
         AND updated_at < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? SECOND)
       ORDER BY CASE WHEN status IN ('PROBING', 'ENCODING', 'VERIFYING') THEN 0 ELSE 1 END ASC,
                updated_at ASC,
                id ASC
       LIMIT ? OFFSET ?`,
      [staleSeconds, PAGE_SIZE, offset]
    );

    if (!Array.isArray(rows) || rows.length === 0) {
      break;
    }

    let newRowsInPage = 0;
    for (const row of rows) {
      const rowId = Number(row.id);
      if (seenIds.has(rowId)) continue;
      seenIds.add(rowId);
      newRowsInPage++;

      try {
        const job = await queue.getJob(`rec-${row.id}`);
        if (job) {
          const state = await job.getState();
          if (
            state === "waiting" ||
            state === "active" ||
            state === "delayed" ||
            state === "waiting-children" ||
            state === "prioritized"
          ) {
            continue; // Job is alive; leave it alone.
          }
          await job.remove().catch(() => {});
        }

        if (row.status === "VERIFYING") {
          if (!recoveryDirs) {
            recoveryDirs = await resolveRecoveryStorageDirs(pool, options);
          }
          const ok = await recoverVerifyingRecording(pool, row, recoveryDirs, executor);
          if (ok) recovered++;
          continue;
        }

        if (!row.raw_path || !fs.existsSync(row.raw_path)) {
          if (!recoveryDirs) {
            recoveryDirs = await resolveRecoveryStorageDirs(pool, options);
          }
          const mountHealthy = await isStorageMountHealthy(row.raw_path, recoveryDirs.dataDir);
          if (!mountHealthy) {
            console.warn(
              `[Transcode Enqueue] Skipping orphan #${row.id}: storage mount unavailable (${recoveryDirs.dataDir})`
            );
            continue;
          }
          const jobTmpDir = path.join(recoveryDirs.tmpDir, `rec_${row.id}`);
          await fsp.rm(jobTmpDir, { recursive: true, force: true }).catch(() => {});
          await transitionRecordingStatus(pool, row.id, "SKIPPED", {
            failure_reason: MISSING_RAW_ON_HEALTHY_MOUNT_REASON,
          });
          console.warn(
            `[Transcode Enqueue] Marked orphaned ${row.status} recording #${row.id} SKIPPED: ${MISSING_RAW_ON_HEALTHY_MOUNT_REASON}`
          );
          recovered++;
          continue;
        }

        const ok = await enqueueRecording(pool, queue, {
          recordingId: row.id,
          cameraId: row.camera_id,
          rawPath: row.raw_path,
        });
        if (ok) recovered++;
      } catch (err: any) {
        console.warn(`[Transcode Enqueue] Orphan reconcile failed for #${row.id}: ${err?.message}`);
      }
    }

    if (rows.length < PAGE_SIZE || newRowsInPage === 0) {
      break;
    }
    offset += PAGE_SIZE;
  }

  return recovered;
}

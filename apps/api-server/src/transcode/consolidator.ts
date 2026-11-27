import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import type { Redis } from "ioredis";
import { defaultProcessExecutor } from "./media-runner.js";

export interface ConsolidationResult {
  hoursConsolidated: number;
  segmentsMerged: number;
}

export interface ConsolidatorDeps {
  runFfmpegConcat?: (args: string[], timeoutMs?: number) => Promise<{ exitCode: number; stderr: string }>;
  probeDurationSec?: (filePath: string, timeoutMs?: number) => Promise<number>;
  verifyTailDecodable?: (filePath: string, seconds: number, timeoutMs?: number) => Promise<boolean>;
  verifyFullIntegrity?: (filePath: string, timeoutMs?: number) => Promise<boolean>;
  maxGroupsPerRun?: number;
  scratchDir?: string;
}

/**
 * Resolves the scratch directory for consolidator temp files (concat list and intermediate MP4),
 * preferring explicit override, then `TRANSCODE_SCRATCH_DIR`, then `<dataDir>/tmp`.
 */
export function resolveConsolidatorScratchDir(dataDir: string, explicitScratchDir?: string): string {
  const candidate =
    explicitScratchDir?.trim() ||
    process.env.TRANSCODE_SCRATCH_DIR?.trim() ||
    path.join(dataDir, "tmp");
  return path.resolve(candidate);
}

const FAILURE_COOLDOWN_TTL_SEC = 300;
const MAX_FAILURE_COOLDOWN_ENTRIES = 1000;
const ACTIVITY_REBASE_CHUNK_SIZE = 200;
const DEFAULT_MAX_GROUPS_PER_RUN = 5;

// In-process concurrency mutex to guarantee never running multiple consolidation loops simultaneously
let isConsolidating = false;

// Bounded in-memory fallback for per-group failure cooldown when Redis is absent or unavailable
const failureCooldownMap = new Map<string, number>();

export function clearConsolidatorFailureCooldowns(): void {
  failureCooldownMap.clear();
}

function setBoundedFailureCooldown(key: string, ttlMs: number): void {
  const now = Date.now();
  for (const [k, expiresAt] of failureCooldownMap.entries()) {
    if (expiresAt <= now) {
      failureCooldownMap.delete(k);
    }
  }
  if (!failureCooldownMap.has(key) && failureCooldownMap.size >= MAX_FAILURE_COOLDOWN_ENTRIES) {
    const oldestKey = failureCooldownMap.keys().next().value;
    if (oldestKey !== undefined) {
      failureCooldownMap.delete(oldestKey);
    }
  }
  failureCooldownMap.set(key, now + ttlMs);
}

async function isGroupInFailureCooldown(failKey: string, redis?: Redis): Promise<boolean> {
  const now = Date.now();
  if (redis && typeof (redis as any).get === "function") {
    try {
      const val = await redis.get(failKey);
      if (val !== null && val !== undefined) {
        return true;
      }
    } catch {
      // Fall through to in-memory cooldown map if Redis fails
    }
  }
  const memExpiry = failureCooldownMap.get(failKey);
  if (memExpiry !== undefined) {
    if (memExpiry > now) {
      return true;
    }
    failureCooldownMap.delete(failKey);
  }
  return false;
}

async function recordGroupFailureCooldown(
  failKey: string,
  ttlSec: number,
  redis?: Redis
): Promise<void> {
  let storedInRedis = false;
  if (
    redis &&
    typeof (redis as any).set === "function" &&
    typeof (redis as any).get === "function"
  ) {
    try {
      await redis.set(failKey, String(Date.now()), "EX", ttlSec);
      storedInRedis = true;
    } catch {
      storedInRedis = false;
    }
  }
  if (!storedInRedis) {
    setBoundedFailureCooldown(failKey, ttlSec * 1000);
  }
}

async function moveFileAcrossFs(src: string, dest: string): Promise<void> {
  try {
    await fsp.rename(src, dest);
  } catch (err: any) {
    if (err?.code !== "EXDEV") {
      throw err;
    }
    const srcStat = await fsp.stat(src);
    try {
      await fsp.copyFile(src, dest);
      const destStat = await fsp.stat(dest);
      if (destStat.size !== srcStat.size) {
        throw new Error(
          `Cross-filesystem copy size mismatch for ${dest}: expected ${srcStat.size} bytes, got ${destStat.size} bytes`
        );
      }
    } catch (copyErr) {
      await fsp.unlink(dest).catch(() => {});
      throw copyErr;
    }
    await fsp.unlink(src).catch(() => {});
  }
}

async function runFfmpegConcat(
  args: string[],
  timeoutMs: number = 300000
): Promise<{ exitCode: number; stderr: string }> {
  const res = await defaultProcessExecutor("ffmpeg", args, timeoutMs);
  if (res.timedOut) {
    return { exitCode: -1, stderr: `FFmpeg concat timed out after ${timeoutMs / 1000}s` };
  }
  return { exitCode: res.exitCode ?? -1, stderr: res.stderr };
}

async function verifyFullIntegrity(
  filePath: string,
  timeoutMs: number = 300000
): Promise<boolean> {
  const res = await defaultProcessExecutor(
    "ffmpeg",
    ["-v", "error", "-i", filePath, "-map", "0:v:0", "-f", "null", "-"],
    timeoutMs
  );
  return !res.timedOut && res.exitCode === 0 && !res.stderr.trim();
}

async function probeDurationSec(filePath: string, timeoutMs: number = 30000): Promise<number> {
  const res = await defaultProcessExecutor(
    "ffprobe",
    [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      filePath,
    ],
    timeoutMs
  );
  if (!res.timedOut && res.exitCode === 0 && res.stdout.trim()) {
    const d = parseFloat(res.stdout.trim());
    return isNaN(d) ? 0 : Math.round(d);
  }
  return 0;
}

const CONSOLIDATE_JOURNAL_SUFFIX = ".consolidate_journal.json";

interface ConsolidationJournal {
  primaryId: number;
  otherIds: number[];
  mergedFilePath: string;
  primaryRawPath: string | null;
  supersededRawPaths: string[];
  createdAt: string;
}

function getConsolidationJournalPath(mergedFilePath: string): string {
  return path.join(
    path.dirname(mergedFilePath),
    `${path.basename(mergedFilePath, ".mp4")}${CONSOLIDATE_JOURNAL_SUFFIX}`
  );
}

async function writeConsolidationJournalAtomic(
  journalPath: string,
  stamp: string,
  journal: ConsolidationJournal
): Promise<void> {
  const tempJournalPath = `${journalPath}.tmp_${stamp}`;
  try {
    await fsp.writeFile(tempJournalPath, JSON.stringify(journal), "utf-8");
    await fsp.rename(tempJournalPath, journalPath);
  } catch (err) {
    await fsp.unlink(tempJournalPath).catch(() => {});
    throw err;
  }
}

async function cleanupCommittedRawFiles(
  supersededRawPaths: string[],
  primaryRawPath: string | null | undefined,
  mergedFilePath: string
): Promise<void> {
  const targets = new Set<string>();
  for (const p of supersededRawPaths) {
    if (p && p !== mergedFilePath) {
      targets.add(p);
    }
  }
  if (primaryRawPath && primaryRawPath !== mergedFilePath) {
    targets.add(primaryRawPath);
  }

  for (const target of targets) {
    try {
      await fsp.unlink(target);
    } catch (unlinkErr: any) {
      if (unlinkErr?.code !== "ENOENT") {
        console.warn(
          `[Consolidator] Failed to unlink superseded raw segment ${target}: ${unlinkErr?.message}`
        );
      }
    }
  }
}

async function verifyConsolidationCommitState(
  pool: Pool,
  primaryId: number,
  mergedFilePath: string,
  primaryRawPath: string | null | undefined
): Promise<"committed" | "rolled_back" | "ambiguous"> {
  try {
    const verifySql = "SELECT id, raw_path FROM recordings WHERE id = ? LIMIT 1";
    const [rows] = await pool.query<any[]>(verifySql, [primaryId]);
    const row = rows[0];
    if (!row) {
      return "ambiguous";
    }
    if (row.raw_path === mergedFilePath) {
      return "committed";
    }
    if (primaryRawPath ? row.raw_path === primaryRawPath && row.raw_path !== mergedFilePath : row.raw_path !== mergedFilePath) {
      return "rolled_back";
    }
    return "ambiguous";
  } catch {
    return "ambiguous";
  }
}

async function collectConsolidatorJournalFiles(dir: string, acc: string[] = []): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectConsolidatorJournalFiles(fullPath, acc);
    } else if (entry.isFile() && entry.name.endsWith(CONSOLIDATE_JOURNAL_SUFFIX)) {
      acc.push(fullPath);
    }
  }
  return acc;
}

/**
 * Reconciles leftover consolidation journals under `<dataDir>/raw` after an ambiguous commit or crash.
 * Preserves everything when DB verification fails so recovery can succeed on a later pass.
 */
export async function reconcileConsolidatorJournals(
  pool: Pool,
  dataDir: string = "/data"
): Promise<number> {
  const rawDir = path.join(dataDir, "raw");
  const journalPaths = await collectConsolidatorJournalFiles(rawDir);
  let reconciled = 0;

  for (const journalPath of journalPaths) {
    let journal: ConsolidationJournal;
    try {
      const raw = await fsp.readFile(journalPath, "utf-8");
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        !Number.isInteger(Number(parsed.primaryId)) ||
        Number(parsed.primaryId) <= 0 ||
        typeof parsed.mergedFilePath !== "string" ||
        !parsed.mergedFilePath
      ) {
        console.warn(`[Consolidator] Skipping malformed consolidation journal ${journalPath}`);
        continue;
      }
      journal = {
        primaryId: Number(parsed.primaryId),
        otherIds: Array.isArray(parsed.otherIds) ? parsed.otherIds.map(Number) : [],
        mergedFilePath: parsed.mergedFilePath,
        primaryRawPath: typeof parsed.primaryRawPath === "string" ? parsed.primaryRawPath : null,
        supersededRawPaths: Array.isArray(parsed.supersededRawPaths)
          ? parsed.supersededRawPaths.filter((p: unknown): p is string => typeof p === "string")
          : [],
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
      };
    } catch (readErr: any) {
      if (readErr?.code !== "ENOENT") {
        console.warn(`[Consolidator] Could not read consolidation journal ${journalPath}: ${readErr?.message}`);
      }
      continue;
    }

    const state = await verifyConsolidationCommitState(
      pool,
      journal.primaryId,
      journal.mergedFilePath,
      journal.primaryRawPath
    );

    if (state === "ambiguous") {
      continue;
    }

    if (state === "committed") {
      await cleanupCommittedRawFiles(
        journal.supersededRawPaths,
        journal.primaryRawPath,
        journal.mergedFilePath
      );
      await fsp.unlink(journalPath).catch((err: any) => {
        if (err?.code !== "ENOENT") {
          console.warn(`[Consolidator] Failed to unlink journal ${journalPath}: ${err?.message}`);
        }
      });
      reconciled++;
      continue;
    }

    // Confirmed rollback: delete orphaned merged artifact while leaving original raw files intact.
    let mergedUnlinkOk = true;
    try {
      await fsp.unlink(journal.mergedFilePath);
    } catch (unlinkErr: any) {
      if (unlinkErr?.code !== "ENOENT") {
        mergedUnlinkOk = false;
        console.warn(
          `[Consolidator] Failed to unlink rolled-back merged file ${journal.mergedFilePath}: ${unlinkErr?.message}`
        );
      }
    }
    if (mergedUnlinkOk) {
      await fsp.unlink(journalPath).catch((err: any) => {
        if (err?.code !== "ENOENT") {
          console.warn(`[Consolidator] Failed to unlink journal ${journalPath}: ${err?.message}`);
        }
      });
      reconciled++;
    }
  }

  return reconciled;
}

/**
 * Cleans up orphaned or stale temporary files created during previous crashes or interrupted runs.
 * Cleans scratch files in both the resolved scratch dir and `<dataDir>/tmp`, plus stray .tmp_*.mp4 / .staging_* files in `<dataDir>/raw`.
 */
export async function cleanupOrphanedConsolidatorFiles(
  dataDir: string = "/data",
  maxAgeMs: number = 600000,
  options?: { scratchDir?: string }
): Promise<number> {
  let cleaned = 0;
  const cutoff = Date.now() - maxAgeMs;

  const scratchDirs = Array.from(
    new Set([
      resolveConsolidatorScratchDir(dataDir, options?.scratchDir),
      path.resolve(dataDir, "tmp"),
    ])
  );

  for (const tmpDir of scratchDirs) {
    try {
      if (!fs.existsSync(tmpDir)) continue;
      const files = await fsp.readdir(tmpDir);
      for (const file of files) {
        if (file.endsWith(CONSOLIDATE_JOURNAL_SUFFIX)) continue;
        if (file.startsWith("concat_") || file.startsWith("consolidate_")) {
          const fullPath = path.join(tmpDir, file);
          try {
            const st = await fsp.stat(fullPath);
            if (st.mtimeMs < cutoff) {
              await fsp.unlink(fullPath);
              cleaned++;
            }
          } catch {}
        }
      }
    } catch {}
  }

  try {
    const rawDir = path.join(dataDir, "raw");
    if (fs.existsSync(rawDir)) {
      const camDirs = await fsp.readdir(rawDir);
      for (const cam of camDirs) {
        const camPath = path.join(rawDir, cam);
        try {
          const st = await fsp.stat(camPath);
          if (!st.isDirectory()) continue;
          const files = await fsp.readdir(camPath);
          for (const file of files) {
            if (file.endsWith(CONSOLIDATE_JOURNAL_SUFFIX)) continue;
            if (
              file.includes(".tmp_") ||
              file.includes("_merged.mp4.tmp") ||
              file.includes(".staging_") ||
              file.startsWith("staging_")
            ) {
              const fullPath = path.join(camPath, file);
              try {
                const fileStat = await fsp.stat(fullPath);
                if (fileStat.mtimeMs < cutoff) {
                  await fsp.unlink(fullPath);
                  cleaned++;
                }
              } catch {}
            }
          }
        } catch {}
      }
    }
  } catch {}

  if (cleaned > 0) {
    console.log(`[Consolidator] Cleaned up ${cleaned} orphaned temporary consolidation files.`);
  }

  return cleaned;
}

/**
 * Consolidates fragmented segments from past completed clock hours into 1 lossless video.
 * e.g., if multiple files exist for 20:00:00 - 20:59:59, merges them into 1 MP4 with `-c copy`.
 *
 * Crash-consistency & isolation guarantees:
 * 1. Single in-process execution via mutex `isConsolidating`.
 * 2. Distributed lock in Redis (`lock:consolidate:hourly:${cameraId}:${hourTimestamp}`) to prevent multi-worker collision.
 * 3. Writes & validates intermediate output in /data/tmp BEFORE moving to target FS or starting DB tx.
 * 4. Stages validated file on target FS (`${mergedFilePath}.staging_*`), runs DB updates & batched window rebase
 *    inside a transaction, then atomically renames staging -> final right before commit (unlinking final on rollback).
 * 5. Per-group error isolation with failure cooldown (`consolidate:fail:${cameraId}:${hourTimestamp}`) so one
 *    failing group does not block subsequent groups or hammer 9P/disk every scheduler tick.
 */
export async function consolidateHourlyRecordings(
  pool: Pool,
  dataDir: string = "/data",
  redis?: Redis,
  deps: ConsolidatorDeps = {}
): Promise<ConsolidationResult> {
  if (isConsolidating) {
    return { hoursConsolidated: 0, segmentsMerged: 0 };
  }

  const execConcat = deps.runFfmpegConcat ?? runFfmpegConcat;
  const execProbeDuration = deps.probeDurationSec ?? probeDurationSec;
  const execVerifyIntegrity =
    deps.verifyFullIntegrity ??
    (deps.verifyTailDecodable
      ? (filePath: string) => deps.verifyTailDecodable!(filePath, 10)
      : verifyFullIntegrity);
  const maxGroupsPerRun =
    deps.maxGroupsPerRun !== undefined
      ? Math.max(1, Math.floor(deps.maxGroupsPerRun))
      : DEFAULT_MAX_GROUPS_PER_RUN;
  const scratchDir = resolveConsolidatorScratchDir(dataDir, deps.scratchDir);

  isConsolidating = true;
  let hoursConsolidated = 0;
  let segmentsMerged = 0;

  try {
    await reconcileConsolidatorJournals(pool, dataDir);
    // Proactively clean up any stale temporary files
    await cleanupOrphanedConsolidatorFiles(dataDir, 600000, { scratchDir });

    // Find hours in the past that have more than 1 RAW completed segments
    const [groups] = await pool.query<any[]>(
      `SELECT camera_id,
              DATE_FORMAT(started_at, '%Y-%m-%d %H:00:00') as hour_bucket,
              COUNT(*) as segment_count
       FROM recordings
        WHERE status = 'RAW'
          AND ended_at IS NOT NULL
          AND raw_path NOT LIKE '%_merged.mp4'
          AND started_at < DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:00:00')
        GROUP BY camera_id, DATE_FORMAT(started_at, '%Y-%m-%d %H:00:00')
       HAVING segment_count > 1
       ORDER BY hour_bucket ASC`
    );

    let attemptedGroups = 0;

    for (const group of groups) {
      if (attemptedGroups >= maxGroupsPerRun) {
        break;
      }

      const cameraId = Number(group.camera_id);
      const hourBucket = String(group.hour_bucket);
      const hourTimestamp = hourBucket.replace(/[- :]/g, "").slice(0, 10) + "0000";

      const failKey = `consolidate:fail:${cameraId}:${hourTimestamp}`;
      if (await isGroupInFailureCooldown(failKey, redis)) {
        continue;
      }

      // Distributed lock in Redis (TTL: 15 min / 900s)
      const lockKey = `lock:consolidate:hourly:${cameraId}:${hourTimestamp}`;
      let acquiredLock = false;
      if (redis) {
        try {
          const res = await redis.set(lockKey, String(process.pid), "EX", 900, "NX");
          if (!res) {
            console.log(`[Consolidator] Lock active for cam${cameraId} at ${hourBucket}, skipping.`);
            continue;
          }
          acquiredLock = true;
        } catch {
          // Fall through if redis lock check fails
        }
      }

      const tmpDir = scratchDir;
      const stamp = `${Date.now()}_${process.pid}`;
      const listFilePath = path.join(tmpDir, `concat_${cameraId}_${hourTimestamp}_${stamp}.txt`);
      const tempOutputFile = path.join(tmpDir, `consolidate_${cameraId}_${hourTimestamp}_${stamp}.mp4`);
      const datePart = hourTimestamp.slice(0, 8);
      const timePart = hourTimestamp.slice(8, 14);
      const mergedFileName = `${datePart}_${timePart}_merged.mp4`;
      const mergedFilePath = path.join(dataDir, "raw", `cam${cameraId}`, mergedFileName);
      const stagingPath = `${mergedFilePath}.staging_${stamp}`;
      const journalPath = getConsolidationJournalPath(mergedFilePath);

      let committed = false;
      attemptedGroups++;

      try {
        await fsp.mkdir(tmpDir, { recursive: true });

        // Fetch all RAW segments in this hour bucket (exclude already merged outputs)
        const [segments] = await pool.query<any[]>(
          `SELECT id, raw_path, started_at, ended_at, duration_sec, raw_size_bytes
           FROM recordings
           WHERE camera_id = ?
             AND started_at >= ?
             AND started_at < DATE_ADD(?, INTERVAL 1 HOUR)
             AND status = 'RAW'
             AND ended_at IS NOT NULL
             AND raw_path NOT LIKE '%_merged.mp4'
           ORDER BY started_at ASC, id ASC`,
          [cameraId, hourBucket, hourBucket]
        );

        // Verify files on disk
        const validSegments: any[] = [];
        for (const seg of segments) {
          if (!seg.raw_path) continue;
          try {
            const st = await fsp.stat(seg.raw_path);
            if (st.size > 1000) {
              validSegments.push(seg);
            }
          } catch {}
        }

        if (validSegments.length <= 1) {
          continue;
        }

        // Never merge into an hour that already has a merged artifact: the
        // concat step would overwrite that file on disk and the primary-row
        // UPDATE would collide with the existing row's UNIQUE(raw_path).
        const [existingMerged] = await pool.query<any[]>(
          `SELECT id FROM recordings
           WHERE camera_id = ?
             AND started_at >= ?
             AND started_at < DATE_ADD(?, INTERVAL 1 HOUR)
             AND raw_path LIKE '%_merged.mp4'
           LIMIT 1`,
          [cameraId, hourBucket, hourBucket]
        );
        if (existingMerged.length > 0) {
          console.warn(
            `[Consolidator] Hour ${hourBucket} for cam${cameraId} already has a merged artifact, skipping to preserve it.`
          );
          continue;
        }

        const listLines = validSegments.map((s) => `file '${s.raw_path.replace(/'/g, "'\\''")}'`).join("\n");
        await fsp.writeFile(listFilePath, listLines, "utf-8");

        console.log(
          `[Consolidator] Merging ${validSegments.length} fragments for cam${cameraId} at ${hourBucket} -> ${mergedFilePath}...`
        );

        // Execute concat into isolated temp file in /data/tmp
        const concatRes = await execConcat([
          "-hide_banner",
          "-y",
          "-loglevel", "warning",
          "-f", "concat",
          "-safe", "0",
          "-i", listFilePath,
          "-c", "copy",
          "-movflags", "+faststart",
          tempOutputFile,
        ], 300000);

        if (concatRes.exitCode !== 0) {
          throw new Error(`FFmpeg concat failed: ${concatRes.stderr}`);
        }

        let mergedSize = 0;
        try {
          const st = await fsp.stat(tempOutputFile);
          mergedSize = st.size;
        } catch {}

        if (mergedSize <= 1000) {
          throw new Error(`Merged file was empty or too small (${mergedSize} bytes)`);
        }

        // Validate tempOutputFile in tmpDir BEFORE moving onto destination filesystem or starting DB tx.
        const exactDuration = await execProbeDuration(tempOutputFile);
        const expectedDurationSec = validSegments.reduce(
          (acc, segment) => acc + Number(segment.duration_sec || 0),
          0
        );
        const durationTolerance = Math.max(2, expectedDurationSec * 0.01);
        const durationValid =
          exactDuration > 0 &&
          (expectedDurationSec <= 0 || Math.abs(exactDuration - expectedDurationSec) <= durationTolerance);
        if (!durationValid) {
          throw new Error(
            `Merged duration ${exactDuration}s invalid vs expected ${expectedDurationSec}s`
          );
        }

        const integrityOk = await execVerifyIntegrity(tempOutputFile);
        if (!integrityOk) {
          throw new Error("Merged file failed full integrity validation");
        }

        // Stage validated artifact onto the destination filesystem before entering the DB transaction
        // so the final publish rename inside the tx is fast and atomic on the same FS.
        await fsp.mkdir(path.dirname(mergedFilePath), { recursive: true });
        await moveFileAcrossFs(tempOutputFile, stagingPath);

        // Primary segment will become the merged segment
        const primary = validSegments[0];
        const primaryId = Number(primary.id);
        const primaryRawPath = primary.raw_path ? String(primary.raw_path) : null;
        const otherSegments = validSegments.slice(1);
        const otherIds = otherSegments.map((s) => Number(s.id));
        const supersededRawPaths = otherSegments
          .map((s) => (s.raw_path ? String(s.raw_path) : ""))
          .filter((p) => p.length > 0 && p !== mergedFilePath);
        const lastSegment = validSegments[validSegments.length - 1];

        let publishedMerged = false;
        let commitAttempted = false;
        let journalWritten = false;
        let concurrentStatusConflict = false;

        // Execute database updates inside a transaction with row-level locks
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();

          const allIds = validSegments.map((s) => s.id);
          const [lockedRows] = await conn.query<any[]>(
            `SELECT id, status FROM recordings WHERE id IN (?) FOR UPDATE`,
            [allIds]
          );

          // Guarantee that every candidate segment is still in RAW status
          const allRaw = lockedRows.length === allIds.length && lockedRows.every((r) => r.status === "RAW");
          if (!allRaw) {
            console.warn(
              `[Consolidator] Status changed concurrently for segments in cam${cameraId} at ${hourBucket}, rolling back and skipping.`
            );
            await conn.rollback().catch(() => {});
            concurrentStatusConflict = true;
          } else {
            // Update primary recording row
            await conn.query(
              `UPDATE recordings
               SET raw_path = ?,
                   ended_at = ?,
                   duration_sec = ?,
                   raw_size_bytes = ?,
                   status = 'RAW',
                   compressed_path = NULL,
                   compressed_size_bytes = NULL,
                   optimal_cq = NULL,
                   vmaf_mean = NULL
               WHERE id = ?`,
              [mergedFilePath, lastSegment.ended_at || lastSegment.started_at, exactDuration, mergedSize, primary.id]
            );

            // Re-assign AI detection events, activity windows, and probe logs to primary ID
            if (otherIds.length > 0) {
              await conn.query(
                `UPDATE ai_detection_events SET recording_id = ? WHERE recording_id IN (?)`,
                [primary.id, otherIds]
              );

              // Batch rebase recording_activity_windows without N+1 queries or unique index collisions
              const [primaryWinRows] = await conn.query<any[]>(
                `SELECT COALESCE(MAX(window_index), -1) AS max_win_index FROM recording_activity_windows WHERE recording_id = ?`,
                [primary.id]
              );
              let currentBaseWinIndex = Number(primaryWinRows[0]?.max_win_index ?? -1) + 1;

              const [otherWindows] = await conn.query<any[]>(
                `SELECT id, recording_id, window_index, start_offset_sec
                 FROM recording_activity_windows
                 WHERE recording_id IN (?)
                 ORDER BY recording_id ASC, window_index ASC, id ASC`,
                [otherIds]
              );

              const windowsBySegId = new Map<number, any[]>();
              for (const win of otherWindows) {
                const segId = Number(win.recording_id);
                let arr = windowsBySegId.get(segId);
                if (!arr) {
                  arr = [];
                  windowsBySegId.set(segId, arr);
                }
                arr.push(win);
              }

              const rebasedWindows: Array<{
                id: number;
                windowIndex: number;
                startOffsetSec: number;
                segmentIndex: number;
              }> = [];
              let cumulativeOffsetSec = Number(primary.duration_sec || 0);

              for (let i = 1; i < validSegments.length; i++) {
                const seg = validSegments[i];
                const segWins = windowsBySegId.get(Number(seg.id)) ?? [];
                segWins.sort((a, b) => Number(a.window_index) - Number(b.window_index) || Number(a.id) - Number(b.id));

                for (const win of segWins) {
                  rebasedWindows.push({
                    id: Number(win.id),
                    windowIndex: currentBaseWinIndex++,
                    startOffsetSec: Math.round(cumulativeOffsetSec + Number(win.start_offset_sec || 0)),
                    segmentIndex: i,
                  });
                }

                cumulativeOffsetSec += Number(seg.duration_sec || 0);
              }

              for (let offset = 0; offset < rebasedWindows.length; offset += ACTIVITY_REBASE_CHUNK_SIZE) {
                const chunk = rebasedWindows.slice(offset, offset + ACTIVITY_REBASE_CHUNK_SIZE);
                const winCaseParts: string[] = [];
                const offsetCaseParts: string[] = [];
                const segCaseParts: string[] = [];
                const winParams: any[] = [];
                const offsetParams: any[] = [];
                const segParams: any[] = [];
                const chunkIds: number[] = [];

                for (const item of chunk) {
                  winCaseParts.push("WHEN ? THEN ?");
                  winParams.push(item.id, item.windowIndex);
                  offsetCaseParts.push("WHEN ? THEN ?");
                  offsetParams.push(item.id, item.startOffsetSec);
                  segCaseParts.push("WHEN ? THEN ?");
                  segParams.push(item.id, item.segmentIndex);
                  chunkIds.push(item.id);
                }

                // Only constant "WHEN ? THEN ?" fragments are joined; every value is bound.
                const rebaseSql = [
                  "UPDATE recording_activity_windows",
                  "SET recording_id = ?,",
                  `window_index = CASE id ${winCaseParts.join(" ")} ELSE window_index END,`,
                  `start_offset_sec = CASE id ${offsetCaseParts.join(" ")} ELSE start_offset_sec END,`,
                  `segment_index = CASE id ${segCaseParts.join(" ")} ELSE segment_index END`,
                  "WHERE id IN (?)",
                ].join(" ");
                await conn.query(rebaseSql, [
                  primary.id,
                  ...winParams,
                  ...offsetParams,
                  ...segParams,
                  chunkIds,
                ]);
              }

              await conn.query(
                `UPDATE vmaf_probe_logs SET recording_id = ? WHERE recording_id IN (?)`,
                [primary.id, otherIds]
              );
              // Delete superseded recording rows
              await conn.query(
                `DELETE FROM recordings WHERE id IN (?)`,
                [otherIds]
              );
            }

            // Persist journal before publishing mergedFilePath or attempting commit so crashes/ambiguous commits reconcile safely.
            await writeConsolidationJournalAtomic(journalPath, stamp, {
              primaryId,
              otherIds,
              mergedFilePath,
              primaryRawPath,
              supersededRawPaths,
              createdAt: new Date().toISOString(),
            });
            journalWritten = true;

            // Atomically publish staged artifact on same filesystem right before commit
            await fsp.rename(stagingPath, mergedFilePath);
            publishedMerged = true;

            commitAttempted = true;
            await conn.commit();
            committed = true;
          }
        } catch (txErr) {
          await conn.rollback().catch(() => {});

          if (!commitAttempted) {
            if (publishedMerged) {
              await fsp.unlink(mergedFilePath).catch(() => {});
              publishedMerged = false;
            }
            if (journalWritten) {
              await fsp.unlink(journalPath).catch(() => {});
              journalWritten = false;
            }
            throw txErr;
          }

          const commitState = await verifyConsolidationCommitState(
            pool,
            primaryId,
            mergedFilePath,
            primaryRawPath
          );
          if (commitState === "committed") {
            committed = true;
          } else if (commitState === "rolled_back") {
            if (publishedMerged) {
              await fsp.unlink(mergedFilePath).catch(() => {});
              publishedMerged = false;
            }
            if (journalWritten) {
              await fsp.unlink(journalPath).catch(() => {});
              journalWritten = false;
            }
            throw txErr;
          } else {
            // Ambiguous state (DB verification failed): preserve mergedFilePath, raw files, and journal for later reconciliation.
            throw txErr;
          }
        } finally {
          conn.release();
        }

        if (concurrentStatusConflict) {
          continue;
        }

        // Delete superseded raw files and journal only after commit is confirmed
        if (committed) {
          await cleanupCommittedRawFiles(supersededRawPaths, primaryRawPath, mergedFilePath);
          await fsp.unlink(journalPath).catch((err: any) => {
            if (err?.code !== "ENOENT") {
              console.warn(
                `[Consolidator] Failed to unlink consolidation journal ${journalPath}: ${err?.message}`
              );
            }
          });
        }

        console.log(
          `[Consolidator] Successfully consolidated ${validSegments.length} segments into recording #${primary.id} (${exactDuration}s, ${(mergedSize / (1024 * 1024)).toFixed(1)} MB).`
        );
        hoursConsolidated++;
        segmentsMerged += validSegments.length;
      } catch (groupErr: any) {
        console.error(
          `[Consolidator] Failed consolidating cam${cameraId} at ${hourBucket}: ${groupErr?.message || groupErr}`
        );
        await recordGroupFailureCooldown(failKey, FAILURE_COOLDOWN_TTL_SEC, redis);
      } finally {
        // Guaranteed cleanup of temp/staging files when not committed, and distributed lock release
        try {
          await fsp.unlink(listFilePath);
        } catch {}
        try {
          await fsp.unlink(tempOutputFile);
        } catch {}
        if (!committed) {
          try {
            await fsp.unlink(stagingPath);
          } catch {}
        }
        if (acquiredLock && redis) {
          try {
            await redis.del(lockKey);
          } catch {}
        }
      }
    }
  } catch (err: any) {
    console.error(`[Consolidator] Error during consolidation:`, err.message);
  } finally {
    isConsolidating = false;
  }

  return { hoursConsolidated, segmentsMerged };
}

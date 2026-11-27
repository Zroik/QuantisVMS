import { Router, type Request, type Response } from "express";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getDbPool } from "../db/connection.js";
import { resolveCameraFamilyIds } from "../db/camera-family.js";
import { authenticateToken, authenticateMediaToken, requireRole } from "../auth/middleware.js";
import { issueRecordingTicket } from "../auth/media-ticket.js";
import { getRedisClient } from "../redis/client.js";
import { getTranscodeQueue } from "../transcode/queue-singleton.js";
import { enqueueRecording } from "../transcode/enqueue.js";
import { checkDiskAdmission } from "../transcode/watermark.js";
import { getRegisteredSafeStorageDirs, resolveDefaultStorageRoot } from "../config/storage-dirs.js";
import { systemConfigStore } from "../config/store.js";

export const recordingsRouter = Router();

recordingsRouter.use((req, res, next) => {
  if (req.path.endsWith("/stream") || req.path.endsWith("/download")) {
    return authenticateMediaToken(req, res, next);
  }
  return authenticateToken(req, res, next);
});

function getLexicalStorageDirs(): string[] {
  const dataRoot = resolveDefaultStorageRoot();
  const rawDir = path.resolve(process.env.RAW_DIR || path.join(dataRoot, "raw"));
  const compDir = path.resolve(process.env.COMPRESSED_DIR || path.join(dataRoot, "compressed"));
  return [rawDir, compDir, dataRoot];
}

let resolvedAllowedDirsPromise: Promise<string[]> | null = null;

systemConfigStore.subscribe((_cfg, updatedSections) => {
  if (updatedSections.includes("storage")) {
    clearPathSafetyCache();
  }
});

async function getAllowedStorageDirsAsync(): Promise<string[]> {
  const lexicalDirs = getLexicalStorageDirs();
  if (!resolvedAllowedDirsPromise) {
    const candidates = [...lexicalDirs, ...getRegisteredSafeStorageDirs()];
    resolvedAllowedDirsPromise = Promise.all(
      candidates.map(async (dir) => {
        try {
          return await fsp.realpath(dir);
        } catch {
          return dir;
        }
      })
    );
  }
  const realDirs = await resolvedAllowedDirsPromise;
  return Array.from(new Set([...realDirs, ...lexicalDirs, ...getRegisteredSafeStorageDirs()]));
}

interface PathCacheEntry {
  safe: boolean;
  exists: boolean;
  expiresAt: number;
}

const PATH_CACHE_MAX_ENTRIES = 5000;
const PATH_CACHE_TTL_MS = 30_000;
const pathSafetyCache = new Map<string, PathCacheEntry>();

async function isWithinAllowedDirsAsync(candidatePath: string): Promise<boolean> {
  const allowedDirs = await getAllowedStorageDirsAsync();
  return allowedDirs.some((allowedDir) => {
    return candidatePath === allowedDir || candidatePath.startsWith(allowedDir + path.sep);
  });
}

export function clearPathSafetyCache(): void {
  pathSafetyCache.clear();
  resolvedAllowedDirsPromise = null;
}

export async function inspectPathAsync(
  targetPath: string
): Promise<{ safe: boolean; exists: boolean }> {
  try {
    const resolved = path.resolve(targetPath);
    const now = Date.now();
    const cached = pathSafetyCache.get(resolved);
    if (cached && cached.expiresAt > now) {
      pathSafetyCache.delete(resolved);
      pathSafetyCache.set(resolved, cached);
      return { safe: cached.safe, exists: cached.exists };
    }

    let realPath = resolved;
    let exists = false;
    try {
      realPath = await fsp.realpath(resolved);
      const stat = await fsp.stat(realPath);
      exists = stat.isFile() && stat.size > 0;
    } catch {
      exists = false;
    }

    const safe = await isWithinAllowedDirsAsync(realPath);
    if (exists) {
      if (pathSafetyCache.size >= PATH_CACHE_MAX_ENTRIES) {
        const oldestKey = pathSafetyCache.keys().next().value;
        if (oldestKey !== undefined) {
          pathSafetyCache.delete(oldestKey);
        }
      }
      pathSafetyCache.set(resolved, {
        safe,
        exists,
        expiresAt: now + PATH_CACHE_TTL_MS,
      });
    }
    return { safe, exists };
  } catch {
    return { safe: false, exists: false };
  }
}

export async function isPathSafeAsync(targetPath: string): Promise<boolean> {
  const { safe } = await inspectPathAsync(targetPath);
  return safe;
}

async function isPlayableFileAsync(targetPath: string | null | undefined): Promise<boolean> {
  if (!targetPath) return false;
  const { safe, exists } = await inspectPathAsync(targetPath);
  return safe && exists;
}

function resolvePublishedCompressedPath(row: {
  status?: unknown;
  compressed_path?: unknown;
}): string | null {
  if (row.status !== "COMPLETED") return null;
  if (typeof row.compressed_path !== "string" || !row.compressed_path) return null;
  if (row.compressed_path.endsWith(".partial")) return null;
  return row.compressed_path;
}

function resolveMediaTargetPath(
  rec: { status?: unknown; raw_path?: string | null; compressed_path?: string | null },
  mode: string | undefined
): string | null {
  const publishedCompressedPath = resolvePublishedCompressedPath(rec);
  if (mode === "raw" && rec.raw_path) {
    return rec.raw_path;
  }
  if (mode === "compressed" && publishedCompressedPath) {
    return publishedCompressedPath;
  }
  return publishedCompressedPath || rec.raw_path || null;
}

const recordingStatusEnum = z.enum([
  "RECORDING",
  "RAW",
  "QUEUED",
  "PROBING",
  "ENCODING",
  "VERIFYING",
  "COMPLETED",
  "SKIPPED",
  "FAILED",
]);

const isoDateParamSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((val) => !Number.isNaN(Date.parse(val)), { message: "Invalid timestamp format" });

const recordingsListQuerySchema = z
  .object({
    camera_id: z.coerce.number().int().positive().optional(),
    status: recordingStatusEnum.optional(),
    from: isoDateParamSchema.optional(),
    to: isoDateParamSchema.optional(),
    page: z.coerce.number().int().min(1).max(100000).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

// GET /api/recordings
recordingsRouter.get("/", async (req: Request, res: Response): Promise<void> => {
  const parsed = recordingsListQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query parameters", details: parsed.error.issues });
    return;
  }

  const pool = getDbPool();
  const { camera_id: cameraId, status, from, to } = parsed.data;
  const page = parsed.data.page ?? 1;
  const limit = parsed.data.limit ?? 20;
  const offset = (page - 1) * limit;

  const whereClauses: string[] = ["1=1"];
  const params: any[] = [];

  if (cameraId) {
    const family = await resolveCameraFamilyIds(pool, cameraId);
    whereClauses.push(`camera_id IN (${family.map(() => "?").join(",")})`);
    params.push(...family);
  }
  if (status) {
    whereClauses.push("status = ?");
    params.push(status);
  }
  if (from) {
    whereClauses.push("started_at >= ?");
    params.push(new Date(from));
  }
  if (to) {
    whereClauses.push("started_at <= ?");
    params.push(new Date(to));
  }

  const whereSql = whereClauses.join(" AND ");
  const countSql = "SELECT COUNT(*) as total FROM recordings WHERE " + whereSql;
  const selectSql =
    "SELECT * FROM recordings WHERE " + whereSql + " ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?";

  const [countResult] = await pool.query<any[]>(countSql, params);
  const total = Number(countResult[0]?.total || 0);

  const [rows] = await pool.query<any[]>(selectSql, [...params, limit, offset]);

  const CONCURRENCY = 16;
  const safeRecordings: any[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    const batch = rows.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (r) => {
        const publishedCompressedPath = resolvePublishedCompressedPath(r);
        const [rawOk, compOk] = await Promise.all([
          isPlayableFileAsync(r.raw_path),
          isPlayableFileAsync(publishedCompressedPath),
        ]);
        const { raw_path, compressed_path, ...rest } = r;
        return {
          ...rest,
          has_raw: rawOk,
          has_compressed: compOk,
          playable: r.status !== "RECORDING" && r.status !== "SKIPPED" && (rawOk || compOk),
        };
      })
    );
    for (let j = 0; j < batchResults.length; j++) {
      safeRecordings[i + j] = batchResults[j];
    }
  }

  res.json({
    total,
    page,
    limit,
    recordings: safeRecordings,
  });
});

const recordingStateSchema = z.object({ enabled: z.boolean() }).strict();

async function readRecordingRuntimeState(): Promise<{
  enabled: boolean;
  recorder_online: boolean;
  active_recording_camera_ids: number[];
}> {
  const redis = getRedisClient();
  const [rawEnabled, rawHeartbeat] = await Promise.all([
    redis.get("recording:enabled"),
    redis.get("recorder:heartbeat"),
  ]);
  const enabled = rawEnabled !== "0";
  const recorderOnline = Boolean(rawHeartbeat);

  let activeRecordingCameraIds: number[] = [];
  if (enabled && recorderOnline) {
    const pool = getDbPool();
    const [rows] = await pool.query<any[]>(
      `SELECT DISTINCT r.camera_id
       FROM recordings r
       INNER JOIN cameras c ON c.id = r.camera_id
       WHERE r.status = 'RECORDING'
         AND c.archived_at IS NULL
         AND c.enabled = 1
       ORDER BY r.camera_id ASC`
    );
    activeRecordingCameraIds = rows
      .map((row) => Number(row.camera_id))
      .filter((id) => Number.isInteger(id) && id > 0);
  }

  return {
    enabled,
    recorder_online: recorderOnline,
    active_recording_camera_ids: activeRecordingCameraIds,
  };
}

// GET /api/recordings/recording-state
recordingsRouter.get("/recording-state", async (_req: Request, res: Response): Promise<void> => {
  try {
    const state = await readRecordingRuntimeState();
    res.json(state);
  } catch (err: any) {
    res.status(500).json({ error: `Failed to read recording state: ${err.message}` });
  }
});

// PUT /api/recordings/recording-state
recordingsRouter.put(
  "/recording-state",
  requireRole("admin"),
  async (req: Request, res: Response): Promise<void> => {
    const parsed = recordingStateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid payload", details: parsed.error.issues });
      return;
    }
    const { enabled } = parsed.data;
    try {
      const redis = getRedisClient();
      await redis.set("recording:enabled", enabled ? "1" : "0");
      const receivers = await redis.publish("recording:control", JSON.stringify({ enabled }));
      const state = await readRecordingRuntimeState();
      res.json({
        enabled,
        recorder_acknowledged: receivers > 0,
        recorder_online: state.recorder_online,
        active_recording_camera_ids: enabled ? state.active_recording_camera_ids : [],
      });
    } catch (err: any) {
      res.status(500).json({ error: `Failed to update recording state: ${err.message}` });
    }
  }
);

// POST /api/recordings/:id/ticket
recordingsRouter.post("/:id/ticket", async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid recording ID" });
    return;
  }
  const user = req.user;
  if (!user?.userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const pool = getDbPool();
  const [durRows] = await pool.query<any[]>(
    "SELECT id, duration_sec, status FROM recordings WHERE id = ?",
    [id]
  );
  if (durRows.length === 0) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }
  if (durRows[0].status === "RECORDING") {
    res.status(409).json({ error: "Recording is still in progress" });
    return;
  }
  const durationSec = Number(durRows[0]?.duration_sec) || 0;
  const { ticket, expiresInSec } = await issueRecordingTicket(user, id, durationSec);
  res.json({
    ticket,
    expiresIn: expiresInSec,
  });
});

// GET /api/recordings/:id (masks internal raw_path / compressed_path)
recordingsRouter.get("/:id", async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid recording ID" });
    return;
  }

  const pool = getDbPool();
  const [rows] = await pool.query<any[]>("SELECT * FROM recordings WHERE id = ?", [id]);
  if (rows.length === 0) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }

  const rawRow = rows[0];
  const publishedCompressedPath = resolvePublishedCompressedPath(rawRow);
  const [rawOk, compOk] = await Promise.all([
    isPlayableFileAsync(rawRow.raw_path),
    isPlayableFileAsync(publishedCompressedPath),
  ]);
  const { raw_path, compressed_path, ...safeRecording } = rawRow;

  const [chunkRows] = await pool.query<any[]>(
    "SELECT * FROM recording_chunks WHERE recording_id = ? ORDER BY chunk_index ASC",
    [id]
  );
  const safeChunks = chunkRows.map(({ compressed_path: chunkPath, ...chunkRest }) => ({
    ...chunkRest,
    has_compressed: Boolean(chunkPath),
  }));

  const [probes] = await pool.query<any[]>(
    "SELECT * FROM vmaf_probe_logs WHERE recording_id = ? ORDER BY iteration_num ASC",
    [id]
  );

  res.json({
    ...safeRecording,
    has_raw: rawOk,
    has_compressed: compOk,
    playable: rawRow.status !== "RECORDING" && (rawOk || compOk),
    chunks: safeChunks,
    probes,
  });
});

// GET /api/recordings/:id/activity-windows
recordingsRouter.get("/:id/activity-windows", async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid recording ID" });
    return;
  }

  const pool = getDbPool();
  const [recRows] = await pool.query<any[]>(
    "SELECT id, camera_id, started_at, ended_at, duration_sec FROM recordings WHERE id = ?",
    [id]
  );
  if (recRows.length === 0) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }

  const recording = recRows[0];

  const [rows] = await pool.query<any[]>(
    "SELECT window_index, start_offset_sec, person_count, vehicle_count, pet_count, other_count, frames_processed, weighted_activity_score FROM recording_activity_windows WHERE recording_id = ? ORDER BY window_index ASC",
    [id]
  );

  if (rows.length > 0) {
    const recStartEpoch = Math.floor(new Date(recording.started_at).getTime() / 1000);
    const knownDuration = Number(recording.duration_sec) || 0;
    const normalizedRows = rows.map((r) => {
      let offset = Number(r.start_offset_sec);
      if (offset >= 1_000_000_000) {
        offset = Math.max(0, offset - recStartEpoch);
      }
      if (knownDuration > 0 && offset >= knownDuration) {
        offset = Math.max(0, knownDuration - 1);
      }
      return {
        ...r,
        start_offset_sec: Math.max(0, offset),
      };
    });

    res.json({
      recording_id: id,
      windows: normalizedRows,
      windows_source: "indexed",
    });
    return;
  }

  const startTime = new Date(recording.started_at);
  const endTime = recording.ended_at
    ? new Date(recording.ended_at)
    : new Date(startTime.getTime() + (recording.duration_sec || 60) * 1000);

  const [events] = await pool.query<any[]>(
    "SELECT id, class_name, confidence, detected_at FROM ai_detection_events WHERE camera_id = ? AND detected_at >= ? AND detected_at <= ? ORDER BY detected_at ASC",
    [recording.camera_id, startTime, endTime]
  );

  const derivedEventBuckets = events.map((ev) => {
    const evTime = new Date(ev.detected_at).getTime();
    const offsetSec = Math.max(0, Math.floor((evTime - startTime.getTime()) / 1000));
    return {
      event_id: ev.id,
      class_name: ev.class_name,
      confidence: ev.confidence,
      start_offset_sec: offsetSec,
      frames_processed: null,
      source: "derived_from_events",
    };
  });

  res.json({
    recording_id: id,
    windows: [],
    windows_source: "unavailable",
    derived_event_buckets: derivedEventBuckets,
  });
});

// GET /api/recordings/:id/stream
recordingsRouter.get("/:id/stream", async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid recording ID" });
    return;
  }

  const pool = getDbPool();
  const [rows] = await pool.query<any[]>(
    "SELECT id, raw_path, compressed_path, status FROM recordings WHERE id = ?",
    [id]
  );

  if (rows.length === 0) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }

  const rec = rows[0];
  if (rec.status === "RECORDING") {
    res.status(409).json({ error: "Recording is still in progress and cannot be played yet" });
    return;
  }
  const mode = req.query.mode as string | undefined;

  let candidatePath = resolveMediaTargetPath(rec, mode);

  if (!candidatePath) {
    res.status(404).json({ error: "No video file associated with recording" });
    return;
  }

  try {
    await fsp.access(candidatePath);
  } catch {
    if (rec.raw_path && candidatePath !== rec.raw_path) {
      candidatePath = String(rec.raw_path);
    }
  }
  const targetPath: string = candidatePath;

  if (!(await isPathSafeAsync(targetPath))) {
    res.status(403).json({ error: "Access denied: file outside permitted storage path" });
    return;
  }

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(targetPath);
  } catch {
    res.status(404).json({ error: "File not found on storage" });
    return;
  }

  const fileSize = stat.size;
  const rangeHeader = req.headers.range;

  if (rangeHeader) {
    if (fileSize <= 0) {
      res.status(416).setHeader("Content-Range", "bytes */0").end();
      return;
    }

    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || (match[1] === "" && match[2] === "")) {
      res.status(416).setHeader("Content-Range", `bytes */${fileSize}`).end();
      return;
    }

    let start: number;
    let end: number;

    if (match[1] === "") {
      const suffixLength = Number(match[2]);
      if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
        res.status(416).setHeader("Content-Range", `bytes */${fileSize}`).end();
        return;
      }
      start = Math.max(0, fileSize - suffixLength);
      end = fileSize - 1;
    } else {
      start = Number(match[1]);
      end = match[2] !== "" ? Number(match[2]) : fileSize - 1;
    }

    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= fileSize ||
      end >= fileSize ||
      start > end
    ) {
      res.status(416).setHeader("Content-Range", `bytes */${fileSize}`).end();
      return;
    }

    const chunkSize = end - start + 1;
    res.status(206);
    res.set({
      "Content-Range": `bytes ${start}-${end}/${fileSize}`,
      "Accept-Ranges": "bytes",
      "Content-Length": chunkSize,
      "Content-Type": "video/mp4",
      "Cache-Control": "private, no-store",
    });

    const stream = fs.createReadStream(targetPath, { start, end });
    stream.on("error", () => {
      if (!res.headersSent) res.status(500).end();
      stream.destroy();
    });
    res.on("close", () => {
      stream.destroy();
    });
    stream.pipe(res);
  } else {
    res.status(200);
    res.set({
      "Content-Length": fileSize,
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
    });

    const stream = fs.createReadStream(targetPath);
    stream.on("error", () => {
      if (!res.headersSent) res.status(500).end();
      stream.destroy();
    });
    res.on("close", () => {
      stream.destroy();
    });
    stream.pipe(res);
  }
});

// GET /api/recordings/:id/download
recordingsRouter.get("/:id/download", async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid recording ID" });
    return;
  }

  const pool = getDbPool();
  const [rows] = await pool.query<any[]>(
    "SELECT id, camera_id, raw_path, compressed_path, started_at, status FROM recordings WHERE id = ?",
    [id]
  );

  if (rows.length === 0) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }

  const rec = rows[0];
  if (rec.status === "RECORDING") {
    res.status(409).json({ error: "Recording is still in progress and cannot be downloaded yet" });
    return;
  }

  const mode = req.query.mode as string | undefined;

  let candidatePath = resolveMediaTargetPath(rec, mode);

  if (!candidatePath) {
    res.status(404).json({ error: "No video file associated with recording" });
    return;
  }

  try {
    await fsp.access(candidatePath);
  } catch {
    if (rec.raw_path && candidatePath !== rec.raw_path) {
      candidatePath = String(rec.raw_path);
    }
  }
  const targetPath: string = candidatePath;

  if (!(await isPathSafeAsync(targetPath))) {
    res.status(403).json({ error: "Access denied: file outside permitted storage path" });
    return;
  }

  try {
    await fsp.stat(targetPath);
  } catch {
    res.status(404).json({ error: "File not found on storage" });
    return;
  }

  res.setHeader("Cache-Control", "private, no-store");
  const d = new Date(rec.started_at);
  const dateStr = d.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const filename = `Cam${rec.camera_id}_${dateStr}_#${id}.mp4`;

  res.download(targetPath, filename);
});

// POST /api/recordings/:id/requeue
recordingsRouter.post("/:id/requeue", requireRole("admin"), async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid recording ID" });
    return;
  }

  const pool = getDbPool();
  const [rows] = await pool.query<any[]>(
    "SELECT id, camera_id, raw_path, status, started_at, raw_size_bytes FROM recordings WHERE id = ?",
    [id]
  );
  if (rows.length === 0) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }

  const recording = rows[0];
  const currentStatus = String(recording.status);
  const requeueableStatuses = new Set([
    "RAW",
    "FAILED",
    "SKIPPED",
    "QUEUED",
    "PROBING",
    "ENCODING",
    "VERIFYING",
  ]);
  if (!requeueableStatuses.has(currentStatus)) {
    res.status(400).json({ error: `Cannot requeue recording with status ${currentStatus}` });
    return;
  }

  const admission = await checkDiskAdmission(
    pool,
    process.env.DATA_DIR || resolveDefaultStorageRoot()
  );
  if (!admission.allowed) {
    res.status(409).json({
      error:
        "Disk usage is at or above the critical watermark; new transcode and probe jobs are suspended to protect live recording.",
      code: "DISK_CRITICAL_WATERMARK",
      usagePct: Number.isFinite(admission.usagePct) ? admission.usagePct : null,
      criticalWatermarkPct: admission.criticalWatermark,
    });
    return;
  }

  try {
    const queue = getTranscodeQueue();
    const existing = await queue.getJob(`rec-${id}`);
    if (existing) {
      const state = await existing.getState().catch(() => "unknown");
      if (state === "active") {
        res.status(409).json({ error: `Recording #${id} is currently active in transcode worker` });
        return;
      }
    }

    await pool.query("UPDATE recordings SET attempts = 0 WHERE id = ?", [id]);

    const queued = await enqueueRecording(pool, queue, {
      recordingId: id,
      cameraId: recording.camera_id,
      rawPath: recording.raw_path,
      priority: 1,
    });
    if (!queued) {
      res.status(500).json({ error: "Failed to enqueue recording for transcoding" });
      return;
    }

    res.json({ ok: true, status: "QUEUED" });
  } catch (err: any) {
    res.status(500).json({ error: `Failed to requeue recording: ${err.message}` });
  }
});

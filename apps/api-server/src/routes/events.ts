import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { getDbPool } from "../db/connection.js";
import { resolveCameraFamilyIds } from "../db/camera-family.js";
import { authenticateToken } from "../auth/middleware.js";

export const eventsRouter = Router();

eventsRouter.use(authenticateToken);

const isoOrEpochDateSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((val) => !Number.isNaN(Date.parse(val)), { message: "Invalid timestamp format" });

const eventsQuerySchema = z
  .object({
    camera_id: z.coerce.number().int().positive().optional(),
    class_id: z.coerce.number().int().min(0).max(999).optional(),
    from: isoOrEpochDateSchema.optional(),
    to: isoOrEpochDateSchema.optional(),
    page: z.coerce.number().int().min(1).max(100000).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

// GET /api/events (camera, class, from, to; paginated; internal snapshot_path masked)
eventsRouter.get("/", async (req: Request, res: Response): Promise<void> => {
  const parsed = eventsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query parameters", details: parsed.error.issues });
    return;
  }

  const pool = getDbPool();
  const { camera_id: cameraId, class_id: classId, from, to } = parsed.data;
  const page = parsed.data.page ?? 1;
  const limit = parsed.data.limit ?? 20;
  const offset = (page - 1) * limit;

  const whereClauses: string[] = ["1=1"];
  const params: any[] = [];

  if (cameraId !== undefined) {
    const family = await resolveCameraFamilyIds(pool, cameraId);
    whereClauses.push(`camera_id IN (${family.map(() => "?").join(",")})`);
    params.push(...family);
  }
  if (classId !== undefined) {
    whereClauses.push("class_id = ?");
    params.push(classId);
  }
  if (from) {
    whereClauses.push("detected_at >= ?");
    params.push(new Date(from));
  }
  if (to) {
    whereClauses.push("detected_at <= ?");
    params.push(new Date(to));
  }

  const whereSql = whereClauses.join(" AND ");
  const countSql = "SELECT COUNT(*) as total FROM ai_detection_events WHERE " + whereSql;
  const selectSql =
    "SELECT id, camera_id, recording_id, class_id, class_name, confidence, bbox_json, snapshot_path, detected_at FROM ai_detection_events WHERE " +
    whereSql +
    " ORDER BY detected_at DESC, id DESC LIMIT ? OFFSET ?";

  const [countResult] = await pool.query<any[]>(countSql, params);
  const total = Number(countResult[0]?.total || 0);

  const [rows] = await pool.query<any[]>(selectSql, [...params, limit, offset]);
  const safeEvents = rows.map(({ snapshot_path, ...rest }) => ({
    ...rest,
    has_snapshot: Boolean(snapshot_path),
  }));

  res.json({
    total,
    page,
    limit,
    events: safeEvents,
  });
});

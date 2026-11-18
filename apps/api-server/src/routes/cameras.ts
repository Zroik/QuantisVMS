import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { getDbPool } from "../db/connection.js";
import { getRedisClient } from "../redis/client.js";
import { resolveActiveClassIds } from "../yolo/classes.js";
import { authenticateToken, requireRole } from "../auth/middleware.js";
import { issueLiveStreamTicket } from "../auth/media-ticket.js";
import {
  CameraProvisioningService,
  CameraProvisioningError,
  formatCameraResponse,
} from "../cameras/provisioning.service.js";

export const camerasRouter = Router();

camerasRouter.use(authenticateToken);

const encoderEnum = z.enum(["hevc_nvenc", "av1_nvenc", "libx265", "libsvtav1"]);

const createCameraSchema = z
  .object({
    name: z.string().min(1).max(100),
    rtsp_url: z.string().regex(/^rtsps?:\/\//, "URL must start with rtsp:// or rtsps://"),
    enabled: z
      .union([z.boolean(), z.number()])
      .transform((v) => Boolean(v))
      .optional()
      .default(true),
    confidence_threshold: z.number().min(0.05).max(0.95).optional().default(0.35),
    target_vmaf: z.number().min(50).max(100).nullable().optional().default(null),
    target_vmaf_p25: z.number().min(40).max(100).nullable().optional().default(null),
    preferred_encoder: encoderEnum.nullable().optional().default(null),
    smart_ai_sampling: z
      .union([z.boolean(), z.number()])
      .transform((v) => Boolean(v))
      .optional()
      .default(true),
    split_count: z.number().int().min(1).max(4).optional().default(1),
    preset_groups: z.union([z.array(z.string()), z.record(z.string(), z.boolean())]).optional(),
    custom_class_ids: z.array(z.number()).optional(),
    onvif_xaddr: z.string().url().nullable().optional(),
    onvif_user: z.string().max(64).nullable().optional(),
    onvif_pass: z.string().max(128).nullable().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.target_vmaf != null &&
      val.target_vmaf_p25 != null &&
      val.target_vmaf_p25 > val.target_vmaf
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["target_vmaf_p25"],
        message: "target_vmaf_p25 cannot exceed target_vmaf",
      });
    }
  });

const patchCameraSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    rtsp_url: z.string().regex(/^rtsps?:\/\//, "URL must start with rtsp:// or rtsps://").optional(),
    enabled: z
      .union([z.boolean(), z.number()])
      .transform((v) => Boolean(v))
      .optional(),
    confidence_threshold: z.number().min(0.05).max(0.95).optional(),
    target_vmaf: z.number().min(50).max(100).nullable().optional(),
    target_vmaf_p25: z.number().min(40).max(100).nullable().optional(),
    preferred_encoder: encoderEnum.nullable().optional(),
    smart_ai_sampling: z
      .union([z.boolean(), z.number()])
      .transform((v) => Boolean(v))
      .optional(),
    split_count: z.number().int().min(1).max(4).optional(),
    onvif_xaddr: z.string().url().nullable().optional(),
    onvif_user: z.string().max(64).nullable().optional(),
    onvif_pass: z.string().max(128).nullable().optional(),
    onvif_capabilities: z.any().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.target_vmaf != null &&
      val.target_vmaf_p25 != null &&
      val.target_vmaf_p25 > val.target_vmaf
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["target_vmaf_p25"],
        message: "target_vmaf_p25 cannot exceed target_vmaf",
      });
    }
  });

const toggleClassesSchema = z
  .object({
    preset_groups: z.union([z.array(z.string()), z.record(z.string(), z.boolean())]).optional(),
    custom_class_ids: z.array(z.number()).optional(),
    active_classes: z.array(z.number()).optional(),
    active_class_ids: z.array(z.number()).optional(),
    confidence_threshold: z.number().min(0.05).max(0.95).optional(),
  })
  .strict();

const compressionPolicySchema = z
  .object({
    target_vmaf: z.number().min(50).max(100).nullable().optional(),
    target_vmaf_p25: z.number().min(40).max(100).nullable().optional(),
    preferred_encoder: encoderEnum.nullable().optional(),
    smart_ai_sampling: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.target_vmaf != null &&
      val.target_vmaf_p25 != null &&
      val.target_vmaf_p25 > val.target_vmaf
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["target_vmaf_p25"],
        message: "target_vmaf_p25 cannot exceed target_vmaf",
      });
    }
  });

function getProvisioningService(): CameraProvisioningService {
  return new CameraProvisioningService(getDbPool(), getRedisClient());
}

function handleProvisioningError(res: Response, err: unknown): void {
  if (err instanceof CameraProvisioningError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : "Camera operation failed";
  res.status(500).json({ error: msg });
}

// GET /api/cameras
camerasRouter.get("/", async (req: Request, res: Response): Promise<void> => {
  const includeArchived =
    req.user?.role === "admin" &&
    (req.query.include_archived === "true" || req.query.include_archived === "1");
  const service = getProvisioningService();
  const cameras = await service.listCameras({ includeArchived });
  res.json(cameras);
});

// POST /api/cameras
camerasRouter.post("/", requireRole("admin"), async (req: Request, res: Response): Promise<void> => {
  const parseResult = createCameraSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ error: "Validation failed", details: parseResult.error.issues });
    return;
  }

  try {
    const service = getProvisioningService();
    const { camera, synced } = await service.createCamera(parseResult.data);
    res
      .status(201)
      .json(synced ? camera : { ...camera, warning: "MediaMTX path was not synced" });
  } catch (err) {
    handleProvisioningError(res, err);
  }
});

// GET /api/cameras/:id
camerasRouter.get("/:id", async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid camera ID" });
    return;
  }

  const service = getProvisioningService();
  const camera = await service.getCameraById(id);
  if (!camera) {
    res.status(404).json({ error: "Camera not found" });
    return;
  }
  res.json(camera);
});

// POST /api/cameras/:id/stream-ticket
camerasRouter.post("/:id/stream-ticket", async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id) || id <= 0) {
    res.status(400).json({ error: "Invalid camera ID" });
    return;
  }
  const user = req.user;
  if (!user?.userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const pool = getDbPool();
  const [rows] = await pool.query<any[]>(
    "SELECT id, enabled, archived_at, parent_camera_id FROM cameras WHERE id = ? LIMIT 1",
    [id]
  );
  if (rows.length === 0) {
    res.status(404).json({ error: "Camera not found" });
    return;
  }
  if (!rows[0].enabled || rows[0].archived_at) {
    res.status(409).json({ error: "Camera is currently disabled or archived" });
    return;
  }

  const rootCamId = rows[0].parent_camera_id ? Number(rows[0].parent_camera_id) : id;
  const streamPath = `cam${rootCamId}`;
  const { ticket, expiresInSec } = await issueLiveStreamTicket(user, id, streamPath, 120);
  res.json({
    ticket,
    streamPath,
    expiresInSec,
  });
});

async function handleUpdateCamera(req: Request, res: Response): Promise<void> {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid camera ID" });
    return;
  }

  const parseResult = patchCameraSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ error: "Validation failed", details: parseResult.error.issues });
    return;
  }

  try {
    const service = getProvisioningService();
    const { camera, synced } = await service.updateCamera(id, parseResult.data);
    res.json(synced ? camera : { ...camera, warning: "MediaMTX path was not synced" });
  } catch (err) {
    handleProvisioningError(res, err);
  }
}

camerasRouter.patch("/:id", requireRole("admin"), handleUpdateCamera);
camerasRouter.put("/:id", requireRole("admin"), handleUpdateCamera);

// POST /api/cameras/:id/split
camerasRouter.post("/:id/split", requireRole("admin"), async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  const count = Number(req.body?.split_count);
  if (!id || isNaN(id) || !Number.isInteger(count) || count < 1 || count > 4) {
    res.status(400).json({ error: "Invalid camera ID or split_count (must be 1-4)" });
    return;
  }

  try {
    const service = getProvisioningService();
    const cameras = await service.splitCamera(id, count);
    res.json({
      success: true,
      message: `Camera split configured to ${count} vertical sensor slice(s).`,
      cameras,
    });
  } catch (err) {
    handleProvisioningError(res, err);
  }
});

// POST /api/cameras/:id/archive
camerasRouter.post("/:id/archive", requireRole("admin"), async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid camera ID" });
    return;
  }

  try {
    const service = getProvisioningService();
    const { archivedIds } = await service.archiveCamera(id);
    res.json({ ok: true, archived_ids: archivedIds, purged: false });
  } catch (err) {
    handleProvisioningError(res, err);
  }
});

// POST /api/cameras/:id/restore
camerasRouter.post("/:id/restore", requireRole("admin"), async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid camera ID" });
    return;
  }

  try {
    const service = getProvisioningService();
    const { camera, restoredIds, synced } = await service.restoreCamera(id);
    res.json({
      ok: true,
      restored_ids: restoredIds,
      camera,
      ...(synced ? {} : { warning: "MediaMTX path was not synced" }),
    });
  } catch (err) {
    handleProvisioningError(res, err);
  }
});

// POST /api/cameras/:id/purge
camerasRouter.post("/:id/purge", requireRole("admin"), async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid camera ID" });
    return;
  }

  try {
    const service = getProvisioningService();
    const { deletedIds, filesDeleted } = await service.purgeCamera(id);
    res.json({ ok: true, deleted_ids: deletedIds, purged: true, files_deleted: filesDeleted });
  } catch (err) {
    handleProvisioningError(res, err);
  }
});

// DELETE /api/cameras/:id (D-009: Soft-archive by default; ?purgeMedia=true or ?purge=true performs full purge)
camerasRouter.delete("/:id", requireRole("admin"), async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid camera ID" });
    return;
  }

  const shouldPurge =
    req.query.purgeMedia === "true" ||
    req.query.purgeMedia === "1" ||
    req.query.purge === "true" ||
    req.query.purge === "1";
  try {
    const service = getProvisioningService();
    if (shouldPurge) {
      const { deletedIds, filesDeleted } = await service.purgeCamera(id);
      res.json({ ok: true, deleted_ids: deletedIds, purged: true, files_deleted: filesDeleted });
    } else {
      const { archivedIds } = await service.archiveCamera(id);
      res.json({
        ok: true,
        archived_ids: archivedIds,
        deleted_ids: archivedIds,
        purged: false,
      });
    }
  } catch (err) {
    handleProvisioningError(res, err);
  }
});

// PUT /api/cameras/:id/classes (Gate G3.4: Dynamic Class Toggle)
camerasRouter.put("/:id/classes", requireRole("admin"), async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid camera ID" });
    return;
  }

  const parseResult = toggleClassesSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ error: "Validation failed", details: parseResult.error.issues });
    return;
  }

  const { preset_groups, custom_class_ids, active_classes, active_class_ids, confidence_threshold } =
    parseResult.data;
  const rawCustomIds = active_class_ids ?? active_classes ?? custom_class_ids ?? [];

  for (const cid of rawCustomIds) {
    if (!Number.isInteger(cid) || cid < 0 || cid > 79) {
      res.status(400).json({ error: `Invalid class id ${cid}: must be an integer between 0 and 79` });
      return;
    }
  }

  const pool = getDbPool();
  const [rows] = await pool.query<any[]>("SELECT * FROM cameras WHERE id = ?", [id]);
  if (rows.length === 0) {
    res.status(404).json({ error: "Camera not found" });
    return;
  }

  const currentCam = rows[0];
  const conf = confidence_threshold ?? Number(currentCam.confidence_threshold);
  const resolvedActiveIds = resolveActiveClassIds(preset_groups, rawCustomIds);

  const activePayload = {
    preset_groups: preset_groups || {},
    custom_class_ids: rawCustomIds,
    resolved_active_ids: resolvedActiveIds,
  };

  await pool.query(
    "UPDATE cameras SET active_yolo_classes = ?, confidence_threshold = ? WHERE id = ?",
    [JSON.stringify(activePayload), conf, id]
  );

  const redis = getRedisClient();
  const rev = await redis.incr(`cam:${id}:rev`);
  await redis.set(`cam:${id}:classes`, JSON.stringify(resolvedActiveIds));
  await redis.set(`cam:${id}:conf`, String(conf));

  const toggleMessage = {
    rev,
    camera_id: id,
    parent_camera_id: currentCam.parent_camera_id ? Number(currentCam.parent_camera_id) : null,
    resolved_active_ids: resolvedActiveIds,
    confidence_threshold: conf,
  };
  await redis.publish("ai:toggle", JSON.stringify(toggleMessage));

  const io = req.app.get("io");
  if (io) {
    io.to(`camera:${id}`).emit("ai:class_state", {
      camera_id: id,
      active_classes: resolvedActiveIds,
      confidence_threshold: conf,
      rev,
    });
  }

  res.json({
    ok: true,
    camera_id: id,
    active_classes: resolvedActiveIds,
    active_yolo_classes: activePayload,
    resolved_active_ids: resolvedActiveIds,
    confidence_threshold: conf,
    rev,
  });
});

// PUT /api/cameras/:id/compression-policy
camerasRouter.put("/:id/compression-policy", requireRole("admin"), async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(400).json({ error: "Invalid camera ID" });
    return;
  }

  const parseResult = compressionPolicySchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ error: "Validation failed", details: parseResult.error.issues });
    return;
  }

  try {
    const service = getProvisioningService();
    const { camera } = await service.updateCamera(id, parseResult.data);
    res.json(camera);
  } catch (err) {
    handleProvisioningError(res, err);
  }
});

export { formatCameraResponse };

import { Router, type Request, type Response } from "express";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { getDbPool } from "../db/connection.js";
import { getRedisClient } from "../redis/client.js";
import {
  deriveCredentialKey,
  encryptRtspUrl,
  decryptRtspUrl,
  encodeEncryptedRtspForRedis,
  extractRtspHost,
  maskRtspUrl,
} from "../crypto/credentials.js";
import { assertSafeOutboundUrl } from "../security/outbound-guard.js";
import { authenticateToken, requireRole } from "../auth/middleware.js";
import { syncCameraToMediaMTX } from "../mediamtx/client.js";
import {
  getClockOffset,
  getCapabilities,
  getProfiles,
  getStreamUri,
  getImagingSettings,
  setImagingSettings,
  continuousMove,
  stopMove,
  rebootCamera,
  type OnvifCapabilities,
  type OnvifProfile,
} from "../onvif/client.js";
import { runOnvifDiscovery, type DiscoveredCamera } from "../onvif/discovery.js";

export const onvifRouter = Router();

interface CachedOnvifEndpoint {
  expiresAt: number;
  offsetMs: number;
  caps: OnvifCapabilities;
  profiles: OnvifProfile[];
  profileToken: string;
  videoSourceToken: string;
}

const ONVIF_CACHE_TTL_MS = 5 * 60_000;
const onvifEndpointCache = new Map<number, CachedOnvifEndpoint>();

export function invalidateOnvifCameraCache(camId?: number): void {
  if (camId !== undefined) {
    onvifEndpointCache.delete(camId);
  } else {
    onvifEndpointCache.clear();
  }
}

async function resolveCachedCameraOnvif(
  camId: number,
  xaddr: string,
  username: string,
  password: string
): Promise<CachedOnvifEndpoint> {
  const now = Date.now();
  const cached = onvifEndpointCache.get(camId);
  if (cached && cached.expiresAt > now) {
    return cached;
  }

  await assertSafeOutboundUrl(xaddr, { allowedProtocols: ["http:", "https:"] });
  const offsetMs = await getClockOffset(xaddr);
  const caps = await getCapabilities(xaddr, username, password, offsetMs);
  const profiles = caps.media ? await getProfiles(caps.media, username, password, offsetMs) : [];
  const profileToken = profiles[0]?.token || "Profile_1";
  const videoSourceToken = profiles[0]?.videoSourceToken || "VideoSource_1";

  const entry: CachedOnvifEndpoint = {
    expiresAt: now + ONVIF_CACHE_TTL_MS,
    offsetMs,
    caps,
    profiles,
    profileToken,
    videoSourceToken,
  };
  onvifEndpointCache.set(camId, entry);
  return entry;
}

function encryptString(val: string): Buffer {
  const key = deriveCredentialKey();
  return encryptRtspUrl(val, key);
}

function decryptString(buf: Buffer): string {
  const key = deriveCredentialKey();
  return decryptRtspUrl(buf, key);
}

onvifRouter.get(
  "/discover",
  authenticateToken,
  requireRole("admin"),
  async (_req: Request, res: Response): Promise<void> => {
    try {
      try {
        const dataDir = process.env.DATA_DIR || path.resolve(process.cwd(), "data");
        const triggerPath = path.resolve(dataDir, "onvif_discover_trigger.json");
        fs.writeFileSync(triggerPath, JSON.stringify({ timestamp: Date.now() }), "utf8");
      } catch {}

      const discovered = await runOnvifDiscovery({ multicastTimeoutMs: 2500 });

      const pool = getDbPool();
      const [existingRows] = (await pool.query(
        "SELECT id, name, rtsp_host, onvif_xaddr FROM cameras"
      )) as any[];

      const result = discovered.map((d: DiscoveredCamera) => {
        const existing = existingRows.find((r: any) => {
          if (r.onvif_xaddr && String(r.onvif_xaddr).includes(d.ip)) return true;
          if (r.rtsp_host && String(r.rtsp_host).split(":")[0] === d.ip) return true;
          return false;
        });

        return {
          ...d,
          verified: false,
          capabilities: {},
          primaryStreamUri: null,
          isAlreadyAdded: Boolean(existing),
          existingCameraId: existing ? existing.id : null,
          existingCameraName: existing ? existing.name : null,
        };
      });

      res.json({ devices: result });
    } catch {
      res.status(500).json({ error: "Failed to run ONVIF discovery" });
    }
  }
);

const verifySchema = z
  .object({
    xaddr: z.string().url(),
    username: z.string().max(64).optional(),
    password: z.string().max(128).optional(),
  })
  .strict();

onvifRouter.post(
  "/verify",
  authenticateToken,
  requireRole("admin"),
  async (req: Request, res: Response): Promise<void> => {
    const parseResult = verifySchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({ error: "Validation failed", details: parseResult.error.issues });
      return;
    }

    const { xaddr, username, password } = parseResult.data;

    try {
      await assertSafeOutboundUrl(xaddr, { allowedProtocols: ["http:", "https:"] });
    } catch (guardErr: any) {
      res.status(400).json({ success: false, error: `Invalid ONVIF endpoint: ${guardErr.message}` });
      return;
    }

    try {
      const offset = await getClockOffset(xaddr);
      const caps = await getCapabilities(xaddr, username, password, offset);

      let profiles: OnvifProfile[] = [];
      let streamUri: string | null = null;

      if (caps.media) {
        profiles = await getProfiles(caps.media, username, password, offset);
        if (profiles.length > 0 && profiles[0]) {
          streamUri = await getStreamUri(caps.media, profiles[0].token, username, password, offset);
        }
      }

      res.json({
        success: true,
        hasMedia: Boolean(caps.media),
        hasImaging: Boolean(caps.imaging),
        hasPtz: Boolean(caps.ptz),
        hasEvents: Boolean(caps.events),
        profiles,
        primaryStreamUri: streamUri ? maskRtspUrl(streamUri) : null,
      });
    } catch {
      res.status(401).json({
        success: false,
        error: "Credential verification failed or ONVIF device did not respond",
      });
    }
  }
);

const addBulkSchema = z
  .object({
    cameras: z
      .array(
        z
          .object({
            name: z.string().min(1).max(100),
            xaddr: z.string().url(),
            username: z.string().max(64).optional(),
            password: z.string().max(128).optional(),
            profileToken: z.string().max(128).optional(),
            preferred_encoder: z
              .enum(["av1_nvenc", "hevc_nvenc", "libx265", "libsvtav1"])
              .nullable()
              .optional()
              .default(null),
            target_vmaf: z.number().min(50).max(99).nullable().optional().default(null),
          })
          .strict()
      )
      .min(1)
      .max(32),
  })
  .strict();

onvifRouter.post(
  "/add-bulk",
  authenticateToken,
  requireRole("admin"),
  async (req: Request, res: Response): Promise<void> => {
    const parseResult = addBulkSchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({ error: "Validation failed", details: parseResult.error.issues });
      return;
    }

    const pool = getDbPool();
    const redis = getRedisClient();
    const addedIds: number[] = [];
    const errors: Array<{ name: string; error: string }> = [];

    for (const cam of parseResult.data.cameras) {
      try {
        await assertSafeOutboundUrl(cam.xaddr, { allowedProtocols: ["http:", "https:"] });
        const offset = await getClockOffset(cam.xaddr);
        const caps = await getCapabilities(cam.xaddr, cam.username, cam.password, offset);

        let streamUri: string | null = null;
        if (caps.media) {
          const profiles = await getProfiles(caps.media, cam.username, cam.password, offset);
          const selectedToken = cam.profileToken || profiles[0]?.token;
          if (selectedToken) {
            streamUri = await getStreamUri(
              caps.media,
              selectedToken,
              cam.username,
              cam.password,
              offset
            );
          }
        }

        if (!streamUri) {
          const u = new URL(cam.xaddr);
          const safePass = cam.password ? encodeURIComponent(cam.password) : "";
          const authPart = cam.username ? `${encodeURIComponent(cam.username)}:${safePass}@` : "";
          streamUri = `rtsp://${authPart}${u.hostname}:554`;
        }

        await assertSafeOutboundUrl(streamUri, { allowedProtocols: ["rtsp:", "rtsps:"] });

        const rtspHost = extractRtspHost(streamUri);
        const rtspEnc = encryptString(streamUri);
        const passEnc = cam.password ? encryptString(cam.password) : null;
        const capabilitiesJson = JSON.stringify({
          ptz: Boolean(caps.ptz),
          imaging: Boolean(caps.imaging),
          events: Boolean(caps.events),
          mediaUrl: caps.media,
          imagingUrl: caps.imaging,
          ptzUrl: caps.ptz,
        });

        const defaultYolo = JSON.stringify({
          preset_groups: {},
          custom_class_ids: [],
          resolved_active_ids: [0, 1, 2, 3, 5, 7, 14, 15, 16],
        });

        const targetVmaf = cam.target_vmaf ?? null;
        const targetVmafP25 = targetVmaf !== null ? Math.max(40, targetVmaf - 4) : null;

        const [insertRes] = (await pool.query(
          `INSERT INTO cameras (
            name, rtsp_url_enc, rtsp_host, onvif_xaddr, onvif_user, onvif_pass_enc, onvif_capabilities,
            enabled, active_yolo_classes, confidence_threshold, target_vmaf, target_vmaf_p25,
            preferred_encoder, smart_ai_sampling, split_count, slice_index
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 0.35, COALESCE(?, 85.0), COALESCE(?, 81.0), ?, 1, 1, 0)`,
          [
            cam.name,
            rtspEnc,
            rtspHost,
            cam.xaddr,
            cam.username || null,
            passEnc,
            capabilitiesJson,
            defaultYolo,
            targetVmaf,
            targetVmafP25,
            cam.preferred_encoder,
          ]
        )) as any[];

        const newId = insertRes.insertId;
        addedIds.push(newId);

        await redis.set(`cam:${newId}:rtsp_url`, encodeEncryptedRtspForRedis(rtspEnc));
        await redis.set(`cam:${newId}:classes`, JSON.stringify([0, 1, 2, 3, 5, 7, 14, 15, 16]));
        await redis.set(`cam:${newId}:conf`, "0.35");
        await redis.set(`cam:${newId}:rev`, "1");
        await syncCameraToMediaMTX(newId);
        await redis.publish(
          "camera:changed",
          JSON.stringify({ camera_id: newId, action: "added", enabled: true })
        );
      } catch (err: any) {
        errors.push({ name: cam.name, error: err?.message || "Failed to provision camera" });
      }
    }

    if (addedIds.length === 0 && errors.length > 0) {
      res.status(422).json({ success: false, count: 0, addedIds: [], errors });
      return;
    }

    res.json({ success: true, count: addedIds.length, addedIds, errors });
  }
);

onvifRouter.get(
  "/camera/:id/controls",
  authenticateToken,
  requireRole("admin"),
  async (req: Request, res: Response): Promise<void> => {
    const camId = parseInt(String(req.params.id), 10);
    if (isNaN(camId) || camId <= 0) {
      res.status(400).json({ error: "Invalid camera ID" });
      return;
    }

    const pool = getDbPool();
    const [rows] = (await pool.query(
      "SELECT id, name, onvif_xaddr, onvif_user, onvif_pass_enc, onvif_capabilities FROM cameras WHERE id = ?",
      [camId]
    )) as any[];

    if (rows.length === 0) {
      res.status(404).json({ error: "Camera not found" });
      return;
    }

    const cam = rows[0];
    if (!cam.onvif_xaddr) {
      res.json({ supported: false, message: "Camera has no ONVIF endpoint configured" });
      return;
    }

    const password = cam.onvif_pass_enc ? decryptString(cam.onvif_pass_enc) : "";
    const username = cam.onvif_user || "";

    try {
      const resolved = await resolveCachedCameraOnvif(camId, cam.onvif_xaddr, username, password);
      let imagingSettings = null;
      if (resolved.caps.imaging) {
        imagingSettings = await getImagingSettings(
          resolved.caps.imaging,
          resolved.videoSourceToken,
          username,
          password,
          resolved.offsetMs
        );
      }

      res.json({
        supported: true,
        hasPtz: Boolean(resolved.caps.ptz),
        hasImaging: Boolean(resolved.caps.imaging),
        profiles: resolved.profiles,
        imagingSettings,
      });
    } catch {
      invalidateOnvifCameraCache(camId);
      res.status(502).json({ error: "Failed to read ONVIF controls from camera" });
    }
  }
);

const ptzSchema = z
  .object({
    action: z.enum(["move", "stop"]),
    x: z.number().min(-1).max(1).optional(),
    y: z.number().min(-1).max(1).optional(),
    zoom: z.number().min(-1).max(1).optional(),
  })
  .strict();

onvifRouter.post(
  "/camera/:id/ptz",
  authenticateToken,
  requireRole("admin"),
  async (req: Request, res: Response): Promise<void> => {
    const camId = parseInt(String(req.params.id), 10);
    const parseResult = ptzSchema.safeParse(req.body);
    if (isNaN(camId) || camId <= 0 || !parseResult.success) {
      res.status(400).json({ error: "Invalid parameters" });
      return;
    }

    const pool = getDbPool();
    const [rows] = (await pool.query(
      "SELECT onvif_xaddr, onvif_user, onvif_pass_enc FROM cameras WHERE id = ?",
      [camId]
    )) as any[];

    if (rows.length === 0 || !rows[0].onvif_xaddr) {
      res.status(404).json({ error: "Camera or ONVIF endpoint not found" });
      return;
    }

    const cam = rows[0];
    const password = cam.onvif_pass_enc ? decryptString(cam.onvif_pass_enc) : "";
    const username = cam.onvif_user || "";

    try {
      const resolved = await resolveCachedCameraOnvif(camId, cam.onvif_xaddr, username, password);
      if (!resolved.caps.ptz) {
        res.status(400).json({ error: "PTZ not supported on this camera" });
        return;
      }

      const { action, x, y, zoom } = parseResult.data;
      const ok =
        action === "move"
          ? await continuousMove(
              resolved.caps.ptz,
              resolved.profileToken,
              { x, y, zoom },
              username,
              password,
              resolved.offsetMs
            )
          : await stopMove(
              resolved.caps.ptz,
              resolved.profileToken,
              username,
              password,
              resolved.offsetMs
            );

      if (!ok) {
        invalidateOnvifCameraCache(camId);
        res.status(502).json({ error: "Camera rejected PTZ command" });
        return;
      }

      res.json({ success: true, action });
    } catch {
      invalidateOnvifCameraCache(camId);
      res.status(502).json({ error: "PTZ operation failed" });
    }
  }
);

const imagingSchema = z
  .object({
    irCutFilter: z.enum(["AUTO", "ON", "OFF"]).optional(),
    brightness: z.number().min(0).max(100).optional(),
    contrast: z.number().min(0).max(100).optional(),
    colorSaturation: z.number().min(0).max(100).optional(),
    sharpness: z.number().min(0).max(100).optional(),
    wdr: z.boolean().optional(),
  })
  .strict();

onvifRouter.post(
  "/camera/:id/imaging",
  authenticateToken,
  requireRole("admin"),
  async (req: Request, res: Response): Promise<void> => {
    const camId = parseInt(String(req.params.id), 10);
    const parseResult = imagingSchema.safeParse(req.body);
    if (isNaN(camId) || camId <= 0 || !parseResult.success) {
      res.status(400).json({ error: "Invalid parameters" });
      return;
    }

    const pool = getDbPool();
    const [rows] = (await pool.query(
      "SELECT onvif_xaddr, onvif_user, onvif_pass_enc FROM cameras WHERE id = ?",
      [camId]
    )) as any[];

    if (rows.length === 0 || !rows[0].onvif_xaddr) {
      res.status(404).json({ error: "Camera or ONVIF endpoint not found" });
      return;
    }

    const cam = rows[0];
    const password = cam.onvif_pass_enc ? decryptString(cam.onvif_pass_enc) : "";
    const username = cam.onvif_user || "";

    try {
      const resolved = await resolveCachedCameraOnvif(camId, cam.onvif_xaddr, username, password);
      if (!resolved.caps.imaging) {
        res.status(400).json({ error: "Imaging not supported on this camera" });
        return;
      }

      const ok = await setImagingSettings(
        resolved.caps.imaging,
        resolved.videoSourceToken,
        parseResult.data,
        username,
        password,
        resolved.offsetMs
      );
      if (!ok) {
        invalidateOnvifCameraCache(camId);
        res.status(502).json({ error: "Camera rejected imaging settings" });
        return;
      }
      res.json({ success: true, updated: parseResult.data });
    } catch {
      invalidateOnvifCameraCache(camId);
      res.status(502).json({ error: "Imaging operation failed" });
    }
  }
);

onvifRouter.post(
  "/camera/:id/reboot",
  authenticateToken,
  requireRole("admin"),
  async (req: Request, res: Response): Promise<void> => {
    const camId = parseInt(String(req.params.id), 10);
    if (isNaN(camId) || camId <= 0) {
      res.status(400).json({ error: "Invalid camera ID" });
      return;
    }

    const pool = getDbPool();
    const [rows] = (await pool.query(
      "SELECT onvif_xaddr, onvif_user, onvif_pass_enc FROM cameras WHERE id = ?",
      [camId]
    )) as any[];

    if (rows.length === 0 || !rows[0].onvif_xaddr) {
      res.status(404).json({ error: "Camera or ONVIF endpoint not found" });
      return;
    }

    const cam = rows[0];
    const password = cam.onvif_pass_enc ? decryptString(cam.onvif_pass_enc) : "";
    const username = cam.onvif_user || "";

    try {
      await assertSafeOutboundUrl(cam.onvif_xaddr, { allowedProtocols: ["http:", "https:"] });
      const offset = await getClockOffset(cam.onvif_xaddr);
      const ok = await rebootCamera(cam.onvif_xaddr, username, password, offset);
      invalidateOnvifCameraCache(camId);
      if (!ok) {
        res.status(502).json({ success: false, error: "Camera rejected reboot command" });
        return;
      }
      res.json({ success: true, message: "Camera reboot command accepted" });
    } catch {
      invalidateOnvifCameraCache(camId);
      res.status(502).json({ error: "Reboot failed" });
    }
  }
);

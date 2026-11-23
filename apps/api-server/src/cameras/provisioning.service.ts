import fsp from "node:fs/promises";
import path from "node:path";
import type { Pool, PoolConnection } from "mysql2/promise";
import type { Redis } from "ioredis";
import {
  deriveCredentialKey,
  encryptRtspUrl,
  decryptRtspUrl,
  encodeEncryptedRtspForRedis,
  maskRtspUrl,
  extractRtspHost,
} from "../crypto/credentials.js";
import {
  DEFAULT_ACTIVE_CLASS_IDS,
  resolveActiveClassIds,
} from "../yolo/classes.js";
import { assertSafeOutboundUrl } from "../security/outbound-guard.js";
import {
  syncCameraToMediaMTX,
  removeCameraFromMediaMTX,
  type RtspTransportMode,
  type SyncMediaMtxOptions,
} from "../mediamtx/client.js";
import { inspectPathAsync } from "../routes/recordings.js";
import { invalidateOnvifCameraCache } from "../routes/onvif.js";

export interface MediaRelayPort {
  syncCamera(camId: number, options?: SyncMediaMtxOptions): Promise<boolean>;
  removeCamera(camId: number): Promise<boolean>;
}

const defaultMediaRelay: MediaRelayPort = {
  syncCamera: (camId, options) => syncCameraToMediaMTX(camId, options),
  removeCamera: (camId) => removeCameraFromMediaMTX(camId),
};

export interface SyncActiveRootCamerasOptions {
  rtspTransport?: RtspTransportMode;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  syncRedis?: boolean;
  isBoot?: boolean;
}

export interface SyncActiveRootCamerasResult {
  total: number;
  syncedIds: number[];
  failedIds: number[];
  rtspTransport: RtspTransportMode;
  drainedPendingIds?: number[];
}

export const PROJECTION_PENDING_SET_KEY = "cameras:projection_pending";
const inMemoryPendingProjectionIds = new Set<number>();

export function clearInMemoryPendingProjections(): void {
  inMemoryPendingProjectionIds.clear();
}

export interface ProjectCameraFamilyOptions {
  action?: "added" | "updated" | "removed";
  rtspChanged?: boolean;
  slicesChanged?: boolean;
  removedChildIds?: number[];
  archived?: boolean;
  rtspTransport?: RtspTransportMode;
  rtspHint?: string;
  bumpRev?: boolean;
  syncRelay?: boolean;
}

export interface ProjectCameraFamilyResult {
  redisSynced: boolean;
  relaySynced: boolean;
  warnings: string[];
}

export class CameraProvisioningError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = "CameraProvisioningError";
  }
}

const MASKED_URL_CACHE_MAX = 512;
const maskedUrlCache = new Map<string, string>();

export function formatCameraResponse(row: any): any {
  let maskedUrl = "rtsp://***:***@" + (row.rtsp_host || "unknown");
  if (row.rtsp_url_enc) {
    try {
      const buf = Buffer.from(row.rtsp_url_enc);
      const cacheKey = buf.toString("base64");
      const cached = maskedUrlCache.get(cacheKey);
      if (cached) {
        maskedUrl = cached;
      } else {
        const key = deriveCredentialKey();
        const plain = decryptRtspUrl(buf, key);
        maskedUrl = maskRtspUrl(plain);
        if (maskedUrlCache.size >= MASKED_URL_CACHE_MAX) {
          const oldest = maskedUrlCache.keys().next().value;
          if (oldest !== undefined) maskedUrlCache.delete(oldest);
        }
        maskedUrlCache.set(cacheKey, maskedUrl);
      }
    } catch {
      // keep host-based masked fallback
    }
  }

  let activeClasses = row.active_yolo_classes;
  if (typeof activeClasses === "string") {
    try {
      activeClasses = JSON.parse(activeClasses);
    } catch {
      // keep raw
    }
  }

  let onvifCaps = null;
  if (row.onvif_capabilities) {
    if (typeof row.onvif_capabilities === "string") {
      try {
        onvifCaps = JSON.parse(row.onvif_capabilities);
      } catch {
        onvifCaps = null;
      }
    } else {
      onvifCaps = row.onvif_capabilities;
    }
  }

  return {
    id: Number(row.id),
    name: row.name,
    rtsp_url: maskedUrl,
    rtsp_host: row.rtsp_host,
    enabled: Boolean(row.enabled),
    archived_at: row.archived_at ?? null,
    active_yolo_classes: activeClasses,
    confidence_threshold: Number(row.confidence_threshold),
    target_vmaf: row.target_vmaf != null ? Number(row.target_vmaf) : null,
    target_vmaf_p25: row.target_vmaf_p25 != null ? Number(row.target_vmaf_p25) : null,
    preferred_encoder: row.preferred_encoder ?? null,
    smart_ai_sampling: Boolean(row.smart_ai_sampling),
    split_count: Number(row.split_count || 1),
    slice_index: Number(row.slice_index || 0),
    parent_camera_id: row.parent_camera_id ? Number(row.parent_camera_id) : null,
    stream_path: `cam${row.parent_camera_id || row.id}`,
    static_cq_cache: row.static_cq_cache != null ? Number(row.static_cq_cache) : null,
    static_cq_cached_at: row.static_cq_cached_at ?? null,
    onvif_xaddr: row.onvif_xaddr || null,
    onvif_user: row.onvif_user || null,
    has_onvif_credentials: Boolean(row.onvif_pass_enc || row.onvif_user),
    onvif_capabilities: onvifCaps,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export interface CreateCameraInput {
  name: string;
  rtsp_url: string;
  enabled?: boolean;
  confidence_threshold?: number;
  target_vmaf?: number | null;
  target_vmaf_p25?: number | null;
  preferred_encoder?: "hevc_nvenc" | "av1_nvenc" | "libx265" | "libsvtav1" | null;
  smart_ai_sampling?: boolean;
  split_count?: number;
  preset_groups?: string[] | Record<string, boolean>;
  custom_class_ids?: number[];
  onvif_xaddr?: string | null;
  onvif_user?: string | null;
  onvif_pass?: string | null;
  onvif_capabilities?: unknown;
}

export interface UpdateCameraInput {
  name?: string;
  rtsp_url?: string;
  enabled?: boolean;
  confidence_threshold?: number;
  target_vmaf?: number | null;
  target_vmaf_p25?: number | null;
  preferred_encoder?: "hevc_nvenc" | "av1_nvenc" | "libx265" | "libsvtav1" | null;
  smart_ai_sampling?: boolean;
  split_count?: number;
  onvif_xaddr?: string | null;
  onvif_user?: string | null;
  onvif_pass?: string | null;
  onvif_capabilities?: unknown;
}

function stripSensorSuffix(name: string): string {
  return name.replace(/\s*\(Sensor.*?\)$/i, "").trim();
}

function extractResolvedIdsFromJson(raw: any): number[] {
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (Array.isArray(parsed)) return parsed.map(Number);
    if (Array.isArray(parsed?.resolved_active_ids)) {
      return parsed.resolved_active_ids.map(Number);
    }
  } catch { }
  return [...DEFAULT_ACTIVE_CLASS_IDS];
}

function hasDefaultSensorSuffix(name: string): boolean {
  return /\s*\(Sensor\s+\d+[^)]*\)$/i.test(name);
}

async function syncCameraSlicesInTx(
  conn: PoolConnection,
  parentId: number,
  splitCount: number,
  baseName?: string,
  previousSplitCount?: number
): Promise<{ upsertedChildIds: number[]; removedChildIds: number[] }> {
  const [parentRows] = await conn.query<any[]>(
    "SELECT * FROM cameras WHERE id = ? FOR UPDATE",
    [parentId]
  );
  if (parentRows.length === 0) {
    return { upsertedChildIds: [], removedChildIds: [] };
  }
  const parent = parentRows[0];
  if (parent.parent_camera_id) {
    throw new CameraProvisioningError(
      400,
      "Child sensor slice must be split or resized via its parent camera"
    );
  }

  const count = Math.max(1, Math.min(4, Math.floor(splitCount)));
  const prevCount = Math.max(1, Math.floor(previousSplitCount ?? Number(parent.split_count || 1)));
  const splitLayoutChanged = prevCount !== count;
  const cleanName = stripSensorSuffix(baseName || parent.name);
  const upsertedChildIds: number[] = [];
  const removedChildIds: number[] = [];

  if (count <= 1) {
    const nextParentName =
      baseName !== undefined || splitLayoutChanged ? cleanName : String(parent.name);
    await conn.query(
      "UPDATE cameras SET split_count = 1, slice_index = 0, name = ? WHERE id = ?",
      [nextParentName, parentId]
    );
    const [children] = await conn.query<any[]>(
      "SELECT id FROM cameras WHERE parent_camera_id = ?",
      [parentId]
    );
    for (const child of children) {
      removedChildIds.push(Number(child.id));
    }
    if (removedChildIds.length > 0) {
      await conn.query("DELETE FROM cameras WHERE parent_camera_id = ?", [parentId]);
    }
    return { upsertedChildIds, removedChildIds };
  }

  const slice0Name = `${cleanName} (Sensor 1${count === 2 ? " - Top" : ""})`;
  const nextSlice0Name =
    baseName !== undefined || splitLayoutChanged ? slice0Name : String(parent.name);
  await conn.query(
    "UPDATE cameras SET split_count = ?, slice_index = 0, name = ? WHERE id = ?",
    [count, nextSlice0Name, parentId]
  );

  const parentClassesStr =
    typeof parent.active_yolo_classes === "string"
      ? parent.active_yolo_classes
      : JSON.stringify(parent.active_yolo_classes || {});
  const parentCapsStr =
    parent.onvif_capabilities == null
      ? null
      : typeof parent.onvif_capabilities === "string"
        ? parent.onvif_capabilities
        : JSON.stringify(parent.onvif_capabilities);

  for (let i = 1; i < count; i++) {
    const sliceLabel = count === 2 && i === 1 ? "Sensor 2 - Bottom" : `Sensor ${i + 1}`;
    const defaultChildName = `${cleanName} (${sliceLabel})`;

    const [existingChild] = await conn.query<any[]>(
      "SELECT id, name FROM cameras WHERE parent_camera_id = ? AND slice_index = ? FOR UPDATE",
      [parentId, i]
    );

    if (existingChild.length > 0) {
      const childId = Number(existingChild[0].id);
      const currentChildName = String(existingChild[0].name || defaultChildName);
      // Preserve custom operator-assigned slice names unless split topology changed or slice still had auto-label during parent rename
      const nextChildName = splitLayoutChanged
        ? defaultChildName
        : baseName !== undefined && hasDefaultSensorSuffix(currentChildName)
          ? defaultChildName
          : currentChildName;
      await conn.query(
        `UPDATE cameras SET
          name = ?, rtsp_url_enc = ?, rtsp_host = ?, enabled = ?, archived_at = ?,
          onvif_xaddr = ?, onvif_user = ?, onvif_pass_enc = ?, onvif_capabilities = ?,
          target_vmaf = ?, target_vmaf_p25 = ?, preferred_encoder = ?, smart_ai_sampling = ?,
          split_count = ?, slice_index = ?
         WHERE id = ?`,
        [
          nextChildName,
          parent.rtsp_url_enc,
          parent.rtsp_host,
          parent.enabled,
          parent.archived_at ?? null,
          parent.onvif_xaddr ?? null,
          parent.onvif_user ?? null,
          parent.onvif_pass_enc ?? null,
          parentCapsStr,
          parent.target_vmaf ?? null,
          parent.target_vmaf_p25 ?? null,
          parent.preferred_encoder ?? null,
          parent.smart_ai_sampling,
          count,
          i,
          childId,
        ]
      );
      upsertedChildIds.push(childId);
    } else {
      const [insertRes] = await conn.query<any>(
        `INSERT INTO cameras (
          name, rtsp_url_enc, rtsp_host, enabled, archived_at,
          onvif_xaddr, onvif_user, onvif_pass_enc, onvif_capabilities,
          active_yolo_classes, confidence_threshold, target_vmaf, target_vmaf_p25,
          preferred_encoder, smart_ai_sampling, split_count, slice_index, parent_camera_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          defaultChildName,
          parent.rtsp_url_enc,
          parent.rtsp_host,
          parent.enabled,
          parent.archived_at ?? null,
          parent.onvif_xaddr ?? null,
          parent.onvif_user ?? null,
          parent.onvif_pass_enc ?? null,
          parentCapsStr,
          parentClassesStr,
          parent.confidence_threshold,
          parent.target_vmaf ?? null,
          parent.target_vmaf_p25 ?? null,
          parent.preferred_encoder ?? null,
          parent.smart_ai_sampling,
          count,
          i,
          parentId,
        ]
      );
      upsertedChildIds.push(Number(insertRes.insertId));
    }
  }

  const [obsolete] = await conn.query<any[]>(
    "SELECT id FROM cameras WHERE parent_camera_id = ? AND slice_index >= ?",
    [parentId, count]
  );
  for (const obs of obsolete) {
    removedChildIds.push(Number(obs.id));
  }
  if (removedChildIds.length > 0) {
    await conn.query(
      "DELETE FROM cameras WHERE parent_camera_id = ? AND slice_index >= ?",
      [parentId, count]
    );
  }

  return { upsertedChildIds, removedChildIds };
}

export class CameraProvisioningService {
  constructor(
    private readonly pool: Pool,
    private readonly redis: Redis,
    private readonly relay: MediaRelayPort = defaultMediaRelay
  ) { }

  private async resolveDefaultTransport(explicit?: RtspTransportMode): Promise<RtspTransportMode> {
    if (explicit === "udp" || explicit === "tcp") return explicit;
    try {
      const { systemConfigStore } = await import("../config/store.js");
      const streaming = await systemConfigStore.getSection("camera_streaming");
      return streaming.defaultTransport === "udp" ? "udp" : "tcp";
    } catch {
      return "tcp";
    }
  }

  private async markProjectionPending(rootCameraId: number): Promise<void> {
    inMemoryPendingProjectionIds.add(rootCameraId);
    try {
      await this.redis.sadd(PROJECTION_PENDING_SET_KEY, String(rootCameraId));
    } catch {
      // Retained in-memory when Redis is unreachable
    }
  }

  private async clearProjectionPending(rootCameraId: number): Promise<void> {
    inMemoryPendingProjectionIds.delete(rootCameraId);
    try {
      await this.redis.srem(PROJECTION_PENDING_SET_KEY, String(rootCameraId));
    } catch {
      // Will be cleared on next healthy reconciliation
    }
  }

  private async execRedisMulti(
    build: (tx: ReturnType<Redis["multi"]>) => void
  ): Promise<{ ok: boolean; results: Array<[Error | null, unknown]> | null; error?: string }> {
    try {
      const tx = this.redis.multi();
      build(tx);
      const results = await tx.exec();
      if (!results) {
        return { ok: false, results: null, error: "Redis transaction returned null" };
      }
      const failed = results.find(([err]) => err != null);
      if (failed && failed[0]) {
        return {
          ok: false,
          results,
          error: failed[0].message || "Redis pipeline command failed",
        };
      }
      return { ok: true, results };
    } catch (err: any) {
      return { ok: false, results: null, error: err?.message || "Redis operation failed" };
    }
  }

  async projectCameraFamilyState(
    rootCameraId: number,
    options: ProjectCameraFamilyOptions = {}
  ): Promise<ProjectCameraFamilyResult> {
    const warnings: string[] = [];
    let redisSynced = true;
    let relaySynced = true;
    const removedChildIds = options.removedChildIds ?? [];

    let rows: any[] = [];
    try {
      const [queried] = await this.pool.query<any[]>(
        `SELECT id, parent_camera_id, rtsp_url_enc, enabled, archived_at,
                active_yolo_classes, confidence_threshold, slice_index
         FROM cameras
         WHERE id = ? OR parent_camera_id = ?
         ORDER BY parent_camera_id IS NOT NULL ASC, slice_index ASC, id ASC`,
        [rootCameraId, rootCameraId]
      );
      rows = queried;
    } catch (err: any) {
      await this.markProjectionPending(rootCameraId);
      return {
        redisSynced: false,
        relaySynced: false,
        warnings: [`Database read failed during projection: ${err?.message || "unknown error"}`],
      };
    }

    const rootRow = rows.find((r) => Number(r.id) === rootCameraId && r.parent_camera_id == null);
    const childRows = rows.filter((r) => Number(r.parent_camera_id) === rootCameraId);

    if (!rootRow) {
      const idsToClean = [rootCameraId, ...removedChildIds];
      const redisRes = await this.execRedisMulti((tx) => {
        for (const cid of idsToClean) {
          tx.del(
            `cam:${cid}:rtsp_url`,
            `cam:${cid}:classes`,
            `cam:${cid}:conf`,
            `cam:${cid}:rev`
          );
          if (options.action) {
            tx.publish("camera:changed", JSON.stringify({ camera_id: cid, action: "removed" }));
          }
        }
      });
      if (!redisRes.ok) {
        redisSynced = false;
        warnings.push(`Redis cleanup failed: ${redisRes.error}`);
      }

      if (options.syncRelay !== false) {
        for (const cid of idsToClean) {
          try {
            const ok = await this.relay.removeCamera(cid);
            if (!ok && cid === rootCameraId) {
              relaySynced = false;
              warnings.push("MediaMTX path removal was not synced");
            }
          } catch (err: any) {
            relaySynced = false;
            warnings.push(`MediaMTX removal failed: ${err?.message || "unknown error"}`);
          }
        }
      }

      if (redisSynced && relaySynced) {
        await this.clearProjectionPending(rootCameraId);
      } else {
        await this.markProjectionPending(rootCameraId);
      }
      return { redisSynced, relaySynced, warnings };
    }

    const isRootActive = Boolean(rootRow.enabled) && rootRow.archived_at == null;

    if (isRootActive) {
      const rootClasses = extractResolvedIdsFromJson(rootRow.active_yolo_classes);
      let rtspPayload: string | undefined;
      if (options.rtspChanged) {
        if (options.rtspHint) {
          rtspPayload = options.rtspHint;
        } else if (rootRow.rtsp_url_enc) {
          try {
            rtspPayload = maskRtspUrl(
              decryptRtspUrl(Buffer.from(rootRow.rtsp_url_enc), deriveCredentialKey())
            );
          } catch {
            rtspPayload = "updated";
          }
        }
      }

      const redisRes = await this.execRedisMulti((tx) => {
        if (rootRow.rtsp_url_enc) {
          tx.set(
            `cam:${rootCameraId}:rtsp_url`,
            encodeEncryptedRtspForRedis(Buffer.from(rootRow.rtsp_url_enc))
          );
        }
        tx.set(`cam:${rootCameraId}:classes`, JSON.stringify(rootClasses));
        tx.set(`cam:${rootCameraId}:conf`, String(Number(rootRow.confidence_threshold)));
        if (options.bumpRev) {
          tx.incr(`cam:${rootCameraId}:rev`);
        } else {
          tx.setnx(`cam:${rootCameraId}:rev`, "1");
        }

        for (const child of childRows) {
          const childId = Number(child.id);
          const isChildActive = Boolean(child.enabled) && child.archived_at == null;
          if (isChildActive) {
            const childClasses = extractResolvedIdsFromJson(child.active_yolo_classes);
            tx.set(`cam:${childId}:classes`, JSON.stringify(childClasses));
            tx.set(`cam:${childId}:conf`, String(Number(child.confidence_threshold)));
            if (options.bumpRev) {
              tx.incr(`cam:${childId}:rev`);
            } else {
              tx.setnx(`cam:${childId}:rev`, "1");
            }
          }
          tx.del(`cam:${childId}:rtsp_url`);
        }

        for (const removedId of removedChildIds) {
          tx.del(
            `cam:${removedId}:rtsp_url`,
            `cam:${removedId}:classes`,
            `cam:${removedId}:conf`,
            `cam:${removedId}:rev`
          );
          tx.publish("camera:changed", JSON.stringify({ camera_id: removedId, action: "removed" }));
        }

        if (options.action) {
          tx.publish(
            "camera:changed",
            JSON.stringify({
              camera_id: rootCameraId,
              action: options.action,
              enabled: true,
              rtsp_url: rtspPayload,
              rtsp_changed: Boolean(options.rtspChanged),
              slices_changed: Boolean(options.slicesChanged),
            })
          );
        }
      });

      if (!redisRes.ok) {
        redisSynced = false;
        warnings.push(`Redis projection failed: ${redisRes.error}`);
      }

      for (const removedId of removedChildIds) {
        try {
          await this.relay.removeCamera(removedId);
        } catch (err: any) {
          relaySynced = false;
          warnings.push(`MediaMTX slice ${removedId} removal failed: ${err?.message || "unknown error"}`);
        }
      }

      if (options.syncRelay !== false) {
        try {
          const rtspTransport = await this.resolveDefaultTransport(options.rtspTransport);
          const ok = await this.relay.syncCamera(rootCameraId, { rtspTransport });
          if (!ok) {
            relaySynced = false;
            warnings.push("MediaMTX path was not synced");
          }
        } catch (err: any) {
          relaySynced = false;
          warnings.push(`MediaMTX sync failed: ${err?.message || "unknown error"}`);
        }
      }
    } else {
      const familyIds = [rootCameraId, ...childRows.map((c) => Number(c.id))];
      const isArchived = Boolean(options.archived) || rootRow.archived_at != null;

      const redisRes = await this.execRedisMulti((tx) => {
        for (const cid of familyIds) {
          tx.del(`cam:${cid}:rtsp_url`);
        }
        for (const removedId of removedChildIds) {
          tx.del(
            `cam:${removedId}:rtsp_url`,
            `cam:${removedId}:classes`,
            `cam:${removedId}:conf`,
            `cam:${removedId}:rev`
          );
          tx.publish("camera:changed", JSON.stringify({ camera_id: removedId, action: "removed" }));
        }
        if (options.action === "removed") {
          for (const cid of familyIds) {
            tx.publish(
              "camera:changed",
              JSON.stringify({
                camera_id: cid,
                action: "removed",
                ...(isArchived ? { archived: true } : {}),
              })
            );
          }
        } else if (options.action) {
          tx.publish(
            "camera:changed",
            JSON.stringify({
              camera_id: rootCameraId,
              action: options.action,
              enabled: false,
              rtsp_changed: Boolean(options.rtspChanged),
              slices_changed: Boolean(options.slicesChanged),
            })
          );
        }
      });

      if (!redisRes.ok) {
        redisSynced = false;
        warnings.push(`Redis projection cleanup failed: ${redisRes.error}`);
      }

      if (options.syncRelay !== false) {
        try {
          const ok = await this.relay.removeCamera(rootCameraId);
          if (!ok) {
            relaySynced = false;
            warnings.push("MediaMTX path removal was not synced");
          }
        } catch (err: any) {
          relaySynced = false;
          warnings.push(`MediaMTX path removal failed: ${err?.message || "unknown error"}`);
        }

        for (const removedId of removedChildIds) {
          try {
            await this.relay.removeCamera(removedId);
          } catch (err: any) {
            relaySynced = false;
            warnings.push(`MediaMTX slice ${removedId} removal failed: ${err?.message || "unknown error"}`);
          }
        }
      }
    }

    if (redisSynced && relaySynced) {
      await this.clearProjectionPending(rootCameraId);
    } else {
      await this.markProjectionPending(rootCameraId);
    }

    return { redisSynced, relaySynced, warnings };
  }

  async reconcileCameraProjections(
    options: SyncActiveRootCamerasOptions = {}
  ): Promise<SyncActiveRootCamerasResult> {
    const rtspTransport = await this.resolveDefaultTransport(options.rtspTransport);
    const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 1));
    const retryBaseDelayMs = Math.max(0, Math.floor(options.retryBaseDelayMs ?? 0));
    const syncRedis = options.syncRedis !== false;

    const pendingSet = new Set<number>(inMemoryPendingProjectionIds);
    if (syncRedis) {
      try {
        const redisPending = await this.redis.smembers(PROJECTION_PENDING_SET_KEY);
        for (const rawId of redisPending) {
          const parsed = Number(rawId);
          if (Number.isInteger(parsed) && parsed > 0) pendingSet.add(parsed);
        }
      } catch {
        // Proceed with in-memory pending set + full MySQL reconciliation
      }
    }

    const [rows] = await this.pool.query<any[]>(
      `SELECT id, parent_camera_id, rtsp_url_enc, enabled, archived_at
       FROM cameras
       ORDER BY parent_camera_id IS NOT NULL ASC, id ASC`
    );

    const roots = rows.filter((r) => r.parent_camera_id == null);
    const childrenByParent = new Map<number, number[]>();
    for (const r of rows) {
      if (r.parent_camera_id != null) {
        const pid = Number(r.parent_camera_id);
        const list = childrenByParent.get(pid) ?? [];
        list.push(Number(r.id));
        childrenByParent.set(pid, list);
      }
    }

    const activeRoots = roots.filter((c) => Boolean(c.enabled) && c.archived_at == null);
    const inactiveRoots = roots.filter((c) => !Boolean(c.enabled) || c.archived_at != null);
    const knownRootIds = new Set<number>(roots.map((c) => Number(c.id)));

    const syncedIds: number[] = [];
    const failedIds: number[] = [];
    const drainedPendingIds: number[] = [];

    for (const c of activeRoots) {
      const camId = Number(c.id);
      if (!c.rtsp_url_enc || !Number.isInteger(camId) || camId <= 0) continue;

      const wasPending = pendingSet.has(camId);
      if (!syncRedis) {
        let synced = false;
        for (let attempt = 1; attempt <= maxAttempts && !synced; attempt++) {
          synced = await this.relay.syncCamera(camId, { rtspTransport }).catch(() => false);
          if (!synced && attempt < maxAttempts && retryBaseDelayMs > 0) {
            await new Promise((r) => setTimeout(r, retryBaseDelayMs * Math.pow(2, attempt - 1)));
          }
        }
        if (synced) syncedIds.push(camId);
        else failedIds.push(camId);
        continue;
      }

      let proj = await this.projectCameraFamilyState(camId, {
        rtspTransport,
        bumpRev: wasPending,
        syncRelay: true,
      });

      for (let attempt = 2; attempt <= maxAttempts && !proj.relaySynced; attempt++) {
        if (retryBaseDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryBaseDelayMs * Math.pow(2, attempt - 2)));
        }
        proj = await this.projectCameraFamilyState(camId, {
          rtspTransport,
          bumpRev: false,
          syncRelay: true,
        });
      }

      if (proj.redisSynced && proj.relaySynced) {
        syncedIds.push(camId);
        if (wasPending) drainedPendingIds.push(camId);
        if (options.isBoot) {
          console.log(
            `[CameraProvisioning] Synced active root camera ${camId} to Redis & MediaMTX (transport=${rtspTransport})`
          );
        }
      } else {
        failedIds.push(camId);
        if (options.isBoot) {
          console.warn(
            `[CameraProvisioning] Camera ${camId} projection incomplete: ${proj.warnings.join("; ")}`
          );
        }
      }
    }

    if (syncRedis) {
      for (const c of inactiveRoots) {
        const camId = Number(c.id);
        const wasPending = pendingSet.has(camId);
        if (wasPending) {
          const proj = await this.projectCameraFamilyState(camId, {
            action: c.archived_at != null ? "removed" : "updated",
            archived: c.archived_at != null,
          });
          if (proj.redisSynced && proj.relaySynced) {
            drainedPendingIds.push(camId);
          }
        } else {
          const familyIds = [camId, ...(childrenByParent.get(camId) ?? [])];
          const rtspKeys = familyIds.map((fid) => `cam:${fid}:rtsp_url`);
          let deletedCount = 0;
          try {
            deletedCount = await this.redis.del(...rtspKeys);
          } catch {
            // Retry on next reconciliation pass
          }
          if (deletedCount > 0 || options.isBoot) {
            await this.relay.removeCamera(camId).catch(() => false);
          }
        }
      }

      for (const pendingId of pendingSet) {
        if (!knownRootIds.has(pendingId)) {
          const proj = await this.projectCameraFamilyState(pendingId, { action: "removed" });
          if (proj.redisSynced && proj.relaySynced) {
            drainedPendingIds.push(pendingId);
          }
        }
      }
    }

    return {
      total: activeRoots.length,
      syncedIds,
      failedIds,
      rtspTransport,
      drainedPendingIds,
    };
  }

  async syncActiveRootCamerasOnBoot(
    options: SyncActiveRootCamerasOptions = {}
  ): Promise<SyncActiveRootCamerasResult> {
    return this.reconcileCameraProjections({
      ...options,
      isBoot: true,
      maxAttempts: options.maxAttempts ?? 5,
      retryBaseDelayMs: options.retryBaseDelayMs ?? 500,
    });
  }

  async resyncActiveRootCamerasTransport(
    rtspTransport: RtspTransportMode
  ): Promise<SyncActiveRootCamerasResult> {
    return this.syncActiveRootCamerasOnBoot({
      rtspTransport,
      maxAttempts: 1,
      retryBaseDelayMs: 0,
      syncRedis: false,
    });
  }

  async listCameras(options: { includeArchived?: boolean } = {}): Promise<any[]> {
    const sql = options.includeArchived
      ? "SELECT * FROM cameras ORDER BY archived_at IS NOT NULL ASC, id ASC"
      : "SELECT * FROM cameras WHERE archived_at IS NULL ORDER BY id ASC";
    const [rows] = await this.pool.query<any[]>(sql);
    return rows.map(formatCameraResponse);
  }

  async getCameraById(id: number): Promise<any | null> {
    const [rows] = await this.pool.query<any[]>("SELECT * FROM cameras WHERE id = ?", [id]);
    if (rows.length === 0) return null;
    return formatCameraResponse(rows[0]);
  }

  async createCamera(
    data: CreateCameraInput
  ): Promise<{ camera: any; synced: boolean; warnings: string[] }> {
    try {
      await assertSafeOutboundUrl(data.rtsp_url, { allowedProtocols: ["rtsp:", "rtsps:"] });
      if (data.onvif_xaddr) {
        await assertSafeOutboundUrl(data.onvif_xaddr, { allowedProtocols: ["http:", "https:"] });
      }
    } catch (guardErr: any) {
      throw new CameraProvisioningError(400, `Invalid camera endpoint: ${guardErr.message}`);
    }

    const key = deriveCredentialKey();
    const encryptedBuf = encryptRtspUrl(data.rtsp_url, key);
    const host = extractRtspHost(data.rtsp_url);

    const resolvedIds = resolveActiveClassIds(data.preset_groups, data.custom_class_ids);
    const activeIds = resolvedIds.length > 0 ? resolvedIds : DEFAULT_ACTIVE_CLASS_IDS;
    const activePayload = {
      preset_groups: data.preset_groups || {},
      custom_class_ids: data.custom_class_ids || [],
      resolved_active_ids: activeIds,
    };

    const onvifPassEnc = data.onvif_pass ? encryptRtspUrl(data.onvif_pass, key) : null;
    const onvifCapsJson =
      data.onvif_capabilities == null
        ? null
        : typeof data.onvif_capabilities === "string"
          ? data.onvif_capabilities
          : JSON.stringify(data.onvif_capabilities);

    const enabled = data.enabled !== undefined ? Boolean(data.enabled) : true;
    const conf = data.confidence_threshold ?? 0.35;
    const splitCount = data.split_count ?? 1;
    const smartSampling = data.smart_ai_sampling !== undefined ? Boolean(data.smart_ai_sampling) : true;

    let cameraId = 0;
    let sliceChanges: { upsertedChildIds: number[]; removedChildIds: number[] } = {
      upsertedChildIds: [],
      removedChildIds: [],
    };

    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [result] = await conn.query<any>(
        `INSERT INTO cameras (
          name, rtsp_url_enc, rtsp_host, onvif_xaddr, onvif_user, onvif_pass_enc, onvif_capabilities,
          enabled, active_yolo_classes, confidence_threshold, target_vmaf, target_vmaf_p25,
          preferred_encoder, smart_ai_sampling, split_count, slice_index
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        [
          data.name,
          encryptedBuf,
          host,
          data.onvif_xaddr || null,
          data.onvif_user || null,
          onvifPassEnc,
          onvifCapsJson,
          enabled ? 1 : 0,
          JSON.stringify(activePayload),
          conf,
          data.target_vmaf !== undefined ? data.target_vmaf : null,
          data.target_vmaf_p25 !== undefined ? data.target_vmaf_p25 : null,
          data.preferred_encoder !== undefined ? data.preferred_encoder : null,
          smartSampling ? 1 : 0,
          splitCount,
        ]
      );
      cameraId = Number(result.insertId);

      if (splitCount > 1) {
        sliceChanges = await syncCameraSlicesInTx(conn, cameraId, splitCount, data.name);
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    const projection = await this.projectCameraFamilyState(cameraId, {
      action: "added",
      rtspChanged: enabled,
      rtspHint: enabled ? maskRtspUrl(data.rtsp_url) : undefined,
      slicesChanged: sliceChanges.upsertedChildIds.length > 0,
      syncRelay: enabled,
    });

    const camera = await this.getCameraById(cameraId);
    return {
      camera,
      synced: projection.redisSynced && projection.relaySynced,
      warnings: projection.warnings,
    };
  }

  async updateCamera(
    id: number,
    data: UpdateCameraInput
  ): Promise<{ camera: any; synced: boolean; warnings: string[] }> {
    if (data.rtsp_url !== undefined) {
      try {
        await assertSafeOutboundUrl(data.rtsp_url, { allowedProtocols: ["rtsp:", "rtsps:"] });
      } catch (guardErr: any) {
        throw new CameraProvisioningError(400, `Invalid RTSP endpoint: ${guardErr.message}`);
      }
    }
    if (data.onvif_xaddr) {
      try {
        await assertSafeOutboundUrl(data.onvif_xaddr, { allowedProtocols: ["http:", "https:"] });
      } catch (guardErr: any) {
        throw new CameraProvisioningError(400, `Invalid ONVIF endpoint: ${guardErr.message}`);
      }
    }

    const conn = await this.pool.getConnection();
    let existingRow: any;
    let updatedRow: any;
    let sliceChanges: { upsertedChildIds: number[]; removedChildIds: number[] } = {
      upsertedChildIds: [],
      removedChildIds: [],
    };
    let childIdsAfterUpdate: number[] = [];

    try {
      await conn.beginTransaction();
      const [existing] = await conn.query<any[]>(
        "SELECT * FROM cameras WHERE id = ? FOR UPDATE",
        [id]
      );
      if (existing.length === 0) {
        await conn.rollback();
        throw new CameraProvisioningError(404, "Camera not found");
      }
      existingRow = existing[0];

      if (existingRow.parent_camera_id && (data.split_count !== undefined || data.rtsp_url !== undefined || data.enabled !== undefined)) {
        await conn.rollback();
        throw new CameraProvisioningError(
          400,
          "Transport, enable state, and sensor split must be edited on the parent camera"
        );
      }

      const updates: string[] = [];
      const params: any[] = [];
      let invalidateStaticCq = false;

      if (data.name !== undefined) {
        updates.push("name = ?");
        params.push(data.name);
      }
      if (data.rtsp_url !== undefined) {
        const key = deriveCredentialKey();
        updates.push("rtsp_url_enc = ?", "rtsp_host = ?");
        params.push(encryptRtspUrl(data.rtsp_url, key), extractRtspHost(data.rtsp_url));
        invalidateStaticCq = true;
      }
      if (data.enabled !== undefined) {
        updates.push("enabled = ?");
        params.push(data.enabled ? 1 : 0);
      }
      if (data.confidence_threshold !== undefined) {
        updates.push("confidence_threshold = ?");
        params.push(data.confidence_threshold);
      }
      if (data.target_vmaf !== undefined) {
        updates.push("target_vmaf = ?");
        params.push(data.target_vmaf);
        invalidateStaticCq = true;
      }
      if (data.target_vmaf_p25 !== undefined) {
        updates.push("target_vmaf_p25 = ?");
        params.push(data.target_vmaf_p25);
        invalidateStaticCq = true;
      }
      if (data.preferred_encoder !== undefined) {
        updates.push("preferred_encoder = ?");
        params.push(data.preferred_encoder);
        invalidateStaticCq = true;
      }
      if (data.smart_ai_sampling !== undefined) {
        updates.push("smart_ai_sampling = ?");
        params.push(data.smart_ai_sampling ? 1 : 0);
      }
      if (data.split_count !== undefined) {
        updates.push("split_count = ?");
        params.push(data.split_count);
      }
      if (data.onvif_xaddr !== undefined) {
        updates.push("onvif_xaddr = ?");
        params.push(data.onvif_xaddr);
      }
      if (data.onvif_user !== undefined) {
        updates.push("onvif_user = ?");
        params.push(data.onvif_user);
      }
      if (data.onvif_pass !== undefined) {
        const key = deriveCredentialKey();
        updates.push("onvif_pass_enc = ?");
        params.push(data.onvif_pass ? encryptRtspUrl(data.onvif_pass, key) : null);
      }
      if (data.onvif_capabilities !== undefined) {
        updates.push("onvif_capabilities = ?");
        params.push(
          data.onvif_capabilities == null
            ? null
            : typeof data.onvif_capabilities === "string"
              ? data.onvif_capabilities
              : JSON.stringify(data.onvif_capabilities)
        );
      }
      if (invalidateStaticCq) {
        updates.push("static_cq_cache = NULL", "static_cq_cached_at = NULL");
      }

      if (updates.length > 0) {
        params.push(id);
        const updateSql = "UPDATE cameras SET " + updates.join(", ") + " WHERE id = ?";
        await conn.query(updateSql, params);
      }

      if (!existingRow.parent_camera_id) {
        const previousSplit = Number(existingRow.split_count || 1);
        const targetSplit =
          data.split_count !== undefined ? data.split_count : previousSplit;
        if (targetSplit > 1 || data.split_count !== undefined || previousSplit > 1) {
          sliceChanges = await syncCameraSlicesInTx(
            conn,
            id,
            targetSplit,
            data.name,
            previousSplit
          );
        }
        if (invalidateStaticCq) {
          await conn.query(
            "UPDATE cameras SET static_cq_cache = NULL, static_cq_cached_at = NULL WHERE parent_camera_id = ?",
            [id]
          );
        }
        const [childrenRows] = await conn.query<any[]>(
          "SELECT id FROM cameras WHERE parent_camera_id = ?",
          [id]
        );
        childIdsAfterUpdate = childrenRows.map((c) => Number(c.id));
      }

      const [updatedRows] = await conn.query<any[]>("SELECT * FROM cameras WHERE id = ?", [id]);
      updatedRow = updatedRows[0];
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    if (
      data.onvif_xaddr !== undefined ||
      data.onvif_user !== undefined ||
      data.onvif_pass !== undefined
    ) {
      invalidateOnvifCameraCache(id);
      for (const cid of childIdsAfterUpdate) invalidateOnvifCameraCache(cid);
    }

    const rootId = existingRow.parent_camera_id ? Number(existingRow.parent_camera_id) : id;
    const wasEnabled = Boolean(existingRow.enabled);
    const nowEnabled = Boolean(updatedRow.enabled) && !updatedRow.archived_at;
    const enabling = !wasEnabled && nowEnabled;
    const disabling = wasEnabled && !nowEnabled;
    const streamChanged =
      !existingRow.parent_camera_id && (data.rtsp_url !== undefined || enabling);

    const projection = await this.projectCameraFamilyState(rootId, {
      action: existingRow.parent_camera_id ? undefined : "updated",
      rtspChanged: streamChanged,
      rtspHint: streamChanged
        ? data.rtsp_url
          ? maskRtspUrl(data.rtsp_url)
          : "enabled"
        : undefined,
      slicesChanged:
        sliceChanges.upsertedChildIds.length > 0 || sliceChanges.removedChildIds.length > 0,
      removedChildIds: sliceChanges.removedChildIds,
      bumpRev: data.confidence_threshold !== undefined,
      syncRelay:
        nowEnabled || disabling || inMemoryPendingProjectionIds.has(rootId),
    });

    return {
      camera: formatCameraResponse(updatedRow),
      synced: projection.redisSynced && projection.relaySynced,
      warnings: projection.warnings,
    };
  }

  async splitCamera(
    id: number,
    splitCount: number
  ): Promise<{ cameras: any[]; camera: any | null; synced: boolean; warnings: string[] }> {
    const conn = await this.pool.getConnection();
    let sliceChanges: { upsertedChildIds: number[]; removedChildIds: number[] } = {
      upsertedChildIds: [],
      removedChildIds: [],
    };
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query<any[]>(
        "SELECT * FROM cameras WHERE id = ? FOR UPDATE",
        [id]
      );
      if (rows.length === 0) {
        await conn.rollback();
        throw new CameraProvisioningError(404, "Camera not found");
      }
      if (rows[0].parent_camera_id) {
        await conn.rollback();
        throw new CameraProvisioningError(
          400,
          "Child sensor slice cannot be split directly; split its parent camera"
        );
      }
      sliceChanges = await syncCameraSlicesInTx(conn, id, splitCount);
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    const projection = await this.projectCameraFamilyState(id, {
      action: "updated",
      slicesChanged: true,
      removedChildIds: sliceChanges.removedChildIds,
    });

    const cameras = await this.listCameras();
    return {
      cameras,
      camera: cameras.find((c) => c.id === id) ?? null,
      synced: projection.redisSynced && projection.relaySynced,
      warnings: projection.warnings,
    };
  }

  async archiveCamera(
    id: number
  ): Promise<{ camera: any | null; archivedIds: number[]; synced: boolean; warnings: string[] }> {
    const conn = await this.pool.getConnection();
    let archivedIds: number[] = [];
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query<any[]>(
        "SELECT id, parent_camera_id FROM cameras WHERE id = ? FOR UPDATE",
        [id]
      );
      if (rows.length === 0) {
        await conn.rollback();
        throw new CameraProvisioningError(404, "Camera not found");
      }
      if (rows[0].parent_camera_id) {
        await conn.rollback();
        throw new CameraProvisioningError(
          400,
          "Child sensor slice cannot be archived directly; archive its parent camera"
        );
      }
      const [children] = await conn.query<any[]>(
        "SELECT id FROM cameras WHERE parent_camera_id = ? FOR UPDATE",
        [id]
      );
      archivedIds = [id, ...children.map((c) => Number(c.id))];
      await conn.query(
        "UPDATE cameras SET archived_at = UTC_TIMESTAMP(3), enabled = 0 WHERE id IN (?)",
        [archivedIds]
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    for (const cid of archivedIds) {
      invalidateOnvifCameraCache(cid);
    }

    const projection = await this.projectCameraFamilyState(id, {
      action: "removed",
      archived: true,
    });

    const camera = await this.getCameraById(id);
    return {
      camera,
      archivedIds,
      synced: projection.redisSynced && projection.relaySynced,
      warnings: projection.warnings,
    };
  }

  async restoreCamera(
    id: number
  ): Promise<{ camera: any; restoredIds: number[]; synced: boolean; warnings: string[] }> {
    const conn = await this.pool.getConnection();
    let restoredIds: number[] = [];
    let parentRow: any;
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query<any[]>(
        "SELECT * FROM cameras WHERE id = ? FOR UPDATE",
        [id]
      );
      if (rows.length === 0) {
        await conn.rollback();
        throw new CameraProvisioningError(404, "Camera not found");
      }
      if (rows[0].parent_camera_id) {
        await conn.rollback();
        throw new CameraProvisioningError(
          400,
          "Child sensor slice cannot be restored directly; restore its parent camera"
        );
      }
      const [children] = await conn.query<any[]>(
        "SELECT id FROM cameras WHERE parent_camera_id = ? FOR UPDATE",
        [id]
      );
      restoredIds = [id, ...children.map((c) => Number(c.id))];
      await conn.query(
        "UPDATE cameras SET archived_at = NULL, enabled = 1 WHERE id IN (?)",
        [restoredIds]
      );
      const [refreshed] = await conn.query<any[]>("SELECT * FROM cameras WHERE id = ?", [id]);
      parentRow = refreshed[0];
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    const projection = await this.projectCameraFamilyState(id, {
      action: "added",
      rtspChanged: true,
      rtspHint: "restored",
      slicesChanged: restoredIds.length > 1,
    });

    return {
      camera: formatCameraResponse(parentRow),
      restoredIds,
      synced: projection.redisSynced && projection.relaySynced,
      warnings: projection.warnings,
    };
  }

  async updateCameraClasses(
    id: number,
    input: {
      preset_groups?: string[] | Record<string, boolean>;
      custom_class_ids?: number[];
      confidence_threshold?: number;
    }
  ): Promise<{
    ok: true;
    camera_id: number;
    camera: any;
    active_classes: number[];
    active_yolo_classes: {
      preset_groups: string[] | Record<string, boolean>;
      custom_class_ids: number[];
      resolved_active_ids: number[];
    };
    resolved_active_ids: number[];
    confidence_threshold: number;
    rev: number | null;
    synced: boolean;
    warnings: string[];
  }> {
    const rawCustomIds = input.custom_class_ids ?? [];
    for (const cid of rawCustomIds) {
      if (!Number.isInteger(cid) || cid < 0 || cid > 79) {
        throw new CameraProvisioningError(
          400,
          `Invalid class id ${cid}: must be an integer between 0 and 79`
        );
      }
    }

    const conn = await this.pool.getConnection();
    let updatedRow: any;
    let conf = 0.35;
    const resolvedActiveIds = resolveActiveClassIds(input.preset_groups, rawCustomIds);
    const activePayload = {
      preset_groups: input.preset_groups || {},
      custom_class_ids: rawCustomIds,
      resolved_active_ids: resolvedActiveIds,
    };

    try {
      await conn.beginTransaction();
      const [rows] = await conn.query<any[]>(
        "SELECT * FROM cameras WHERE id = ? FOR UPDATE",
        [id]
      );
      if (rows.length === 0) {
        await conn.rollback();
        throw new CameraProvisioningError(404, "Camera not found");
      }

      conf = input.confidence_threshold ?? Number(rows[0].confidence_threshold);
      await conn.query(
        "UPDATE cameras SET active_yolo_classes = ?, confidence_threshold = ? WHERE id = ?",
        [JSON.stringify(activePayload), conf, id]
      );
      const [refreshed] = await conn.query<any[]>("SELECT * FROM cameras WHERE id = ?", [id]);
      updatedRow = refreshed[0];
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    const rootId = updatedRow.parent_camera_id ? Number(updatedRow.parent_camera_id) : id;
    const warnings: string[] = [];
    let rev: number | null = null;

    const redisRes = await this.execRedisMulti((tx) => {
      tx.incr(`cam:${id}:rev`);
      tx.set(`cam:${id}:classes`, JSON.stringify(resolvedActiveIds));
      tx.set(`cam:${id}:conf`, String(conf));
    });

    if (!redisRes.ok) {
      warnings.push(`Redis AI class projection failed: ${redisRes.error}`);
      await this.markProjectionPending(rootId);
    } else {
      const parsedRev = Number(redisRes.results?.[0]?.[1]);
      rev = Number.isFinite(parsedRev) ? parsedRev : null;
      const toggleMessage = {
        rev,
        camera_id: id,
        parent_camera_id: updatedRow.parent_camera_id
          ? Number(updatedRow.parent_camera_id)
          : null,
        resolved_active_ids: resolvedActiveIds,
        confidence_threshold: conf,
      };
      try {
        await this.redis.publish("ai:toggle", JSON.stringify(toggleMessage));
      } catch (err: any) {
        warnings.push(`Redis ai:toggle publish failed: ${err?.message || "unknown error"}`);
        await this.markProjectionPending(rootId);
      }
    }

    return {
      ok: true,
      camera_id: id,
      camera: formatCameraResponse(updatedRow),
      active_classes: resolvedActiveIds,
      active_yolo_classes: activePayload,
      resolved_active_ids: resolvedActiveIds,
      confidence_threshold: conf,
      rev,
      synced: warnings.length === 0,
      warnings,
    };
  }

  async purgeCamera(id: number): Promise<{ deletedIds: number[]; filesDeleted: number }> {
    const conn = await this.pool.getConnection();
    let allIds: number[] = [];
    const candidateFiles = new Set<string>();

    try {
      await conn.beginTransaction();
      const [parentRows] = await conn.query<any[]>(
        "SELECT id, parent_camera_id FROM cameras WHERE id = ? FOR UPDATE",
        [id]
      );
      if (parentRows.length === 0) {
        await conn.rollback();
        throw new CameraProvisioningError(404, "Camera not found");
      }
      if (parentRows[0].parent_camera_id) {
        await conn.rollback();
        throw new CameraProvisioningError(
          400,
          "Child sensor slice cannot be purged directly; purge its parent camera"
        );
      }

      const [children] = await conn.query<any[]>(
        "SELECT id FROM cameras WHERE parent_camera_id = ? FOR UPDATE",
        [id]
      );
      allIds = [id, ...children.map((c) => Number(c.id))];

      const [recFiles] = await conn.query<any[]>(
        "SELECT raw_path, compressed_path FROM recordings WHERE camera_id IN (?)",
        [allIds]
      );
      for (const r of recFiles) {
        if (r.raw_path) candidateFiles.add(String(r.raw_path));
        if (r.compressed_path) candidateFiles.add(String(r.compressed_path));
      }

      const [snapFiles] = await conn.query<any[]>(
        "SELECT snapshot_path FROM ai_detection_events WHERE camera_id IN (?) AND snapshot_path IS NOT NULL",
        [allIds]
      );
      for (const s of snapFiles) {
        if (s.snapshot_path) candidateFiles.add(String(s.snapshot_path));
      }

      if (children.length > 0) {
        await conn.query("DELETE FROM cameras WHERE parent_camera_id = ?", [id]);
      }
      await conn.query("DELETE FROM cameras WHERE id = ?", [id]);
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    for (const cid of allIds) {
      invalidateOnvifCameraCache(cid);
      await this.redis.del(
        `cam:${cid}:classes`,
        `cam:${cid}:conf`,
        `cam:${cid}:rev`,
        `cam:${cid}:rtsp_url`
      );
      await this.redis.publish(
        "camera:changed",
        JSON.stringify({ camera_id: cid, action: "removed", purged: true })
      );
      await this.relay.removeCamera(cid);
    }

    let filesDeleted = 0;
    for (const filePath of candidateFiles) {
      const check = await inspectPathAsync(filePath);
      if (check.safe && check.exists) {
        try {
          await fsp.unlink(path.resolve(filePath));
          filesDeleted++;
        } catch { }
      }
    }

    const storageRootSet = new Set<string>([
      process.env.RAW_DIR || "data/raw",
      process.env.COMPRESSED_DIR || "data/compressed",
    ]);
    try {
      const { systemConfigStore } = await import("../config/store.js");
      const { resolveContainedSubdir } = await import("../config/storage-dirs.js");
      const storageCfg = await systemConfigStore.getSection("storage");
      for (const configuredSubdir of [storageCfg.rawDir, storageCfg.compressedDir]) {
        const sub = await resolveContainedSubdir(configuredSubdir).catch(() => null);
        if (sub) storageRootSet.add(sub.canonicalPath);
      }
    } catch { }
    const storageRoots = Array.from(storageRootSet);
    for (const baseRoot of storageRoots) {
      try {
        const realBase = await fsp.realpath(path.resolve(baseRoot));
        const basePrefix = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
        for (const cid of allIds) {
          const camSubdir = path.join(realBase, `cam${cid}`);
          const realCamDir = await fsp.realpath(camSubdir).catch(() => null);
          if (!realCamDir || !realCamDir.startsWith(basePrefix)) continue;
          const leftovers = await fsp.readdir(realCamDir).catch(() => []);
          for (const entryName of leftovers) {
            const entryPath = path.join(realCamDir, entryName);
            const st = await fsp.lstat(entryPath).catch(() => null);
            if (st?.isFile()) {
              try {
                await fsp.unlink(entryPath);
                filesDeleted++;
              } catch { }
            }
          }
          await fsp.rmdir(realCamDir).catch(() => { });
        }
      } catch { }
    }

    return { deletedIds: allIds, filesDeleted };
  }
}

import { Router, type Request, type Response } from "express";
import net from "node:net";
import { z } from "zod";
import { authenticateToken, requireRole } from "../auth/middleware.js";
import { assertSafeOutboundUrl, type DnsResolver } from "../security/outbound-guard.js";
import {
  DEFAULT_CONFIG,
  FactoryResetPayloadSchema,
  PutConfigSectionsSchema,
} from "../config/schemas.js";
import { ConfigValidationError, systemConfigStore } from "../config/store.js";
import {
  StorageContainmentError,
  getStorageBreakdown,
  listStorageSubdirectories,
  resolveContainedSubdir,
} from "../config/storage-dirs.js";
import { probeSntpOffset } from "../config/ntp-probe.js";

export const configRouter = Router();

configRouter.use(authenticateToken);

let outboundDnsResolverOverride: DnsResolver | undefined;
export function setConfigOutboundDnsResolver(resolver?: DnsResolver): void {
  outboundDnsResolverOverride = resolver;
}

const pingRateWindowMs = 60_000;
const pingMaxPerMinute = 10;
const pingCounters = new Map<string, { count: number; resetAt: number }>();

export function resetPingRateLimiter(): void {
  pingCounters.clear();
}

function checkPingRateLimit(clientKey: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  if (pingCounters.size > 512) {
    for (const [k, v] of pingCounters) {
      if (now >= v.resetAt) pingCounters.delete(k);
    }
  }
  const existing = pingCounters.get(clientKey);
  if (!existing || now >= existing.resetAt) {
    pingCounters.set(clientKey, { count: 1, resetAt: now + pingRateWindowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (existing.count >= pingMaxPerMinute) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }
  existing.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

function getActor(req: Request): { username: string; ip: string } {
  return {
    username: req.user?.username || "admin",
    ip: String(req.ip || req.socket?.remoteAddress || "127.0.0.1"),
  };
}

// GET /api/config/ui-public — Sanitized display preferences for all authenticated roles (viewer & admin)
configRouter.get("/ui-public", async (_req: Request, res: Response): Promise<void> => {
  try {
    const uiPublic = await systemConfigStore.getPublicUiConfig();
    res.json({ success: true, uiPublic });
  } catch {
    res.json({
      success: true,
      uiPublic: {
        timezone: DEFAULT_CONFIG.general.timezone,
        language: DEFAULT_CONFIG.general.language,
        theme: DEFAULT_CONFIG.general.theme,
        instanceName: DEFAULT_CONFIG.general.instanceName,
        stunServer: DEFAULT_CONFIG.camera_streaming.stunServer,
        snapshotFormat: DEFAULT_CONFIG.recording.snapshotFormat,
        snapshotQuality: DEFAULT_CONFIG.recording.snapshotQuality,
        snapshotOverlay: DEFAULT_CONFIG.recording.snapshotOverlay,
        highWatermarkPct: DEFAULT_CONFIG.storage.highWatermarkPct,
        criticalWatermarkPct: DEFAULT_CONFIG.storage.criticalWatermarkPct,
      },
    });
  }
});

// GET /api/config — Admin-only full configuration
configRouter.get("/", requireRole("admin"), async (_req: Request, res: Response): Promise<void> => {
  try {
    const config = await systemConfigStore.getFullConfig();
    res.json({ success: true, config });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: "Failed to load system configuration",
      config: DEFAULT_CONFIG,
    });
  }
});

// PUT /api/config — Strict schema validation, transactional deep-merge, audit trail & pub/sub
configRouter.put("/", requireRole("admin"), async (req: Request, res: Response): Promise<void> => {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    res.status(400).json({ success: false, error: "Invalid configuration payload" });
    return;
  }

  if (Object.keys(req.body).length === 0) {
    res.status(400).json({ success: false, error: "Configuration payload cannot be empty" });
    return;
  }

  const actor = getActor(req);

  if ("reset" in req.body) {
    const resetParse = FactoryResetPayloadSchema.safeParse(req.body);
    if (!resetParse.success) {
      res.status(400).json({
        success: false,
        error: "Validation failed",
        details: resetParse.error.issues,
      });
      return;
    }
    try {
      const config = await systemConfigStore.resetToFactory(actor);
      res.json({
        success: true,
        message: "System configuration restored to factory defaults.",
        config,
      });
    } catch {
      res.status(500).json({ success: false, error: "Failed to reset system configuration" });
    }
    return;
  }

  const sectionParse = PutConfigSectionsSchema.safeParse(req.body);
  if (!sectionParse.success) {
    const first = sectionParse.error.issues[0];
    const pathLabel = first?.path?.length ? first.path.join(".") : "payload";
    res.status(400).json({
      success: false,
      error: `Validation failed at [${pathLabel}]: ${first?.message || "Unknown or invalid field"}`,
      details: sectionParse.error.issues,
    });
    return;
  }

  try {
    const { config, updatedSections } = await systemConfigStore.updateSections(
      sectionParse.data,
      actor
    );
    res.json({
      success: true,
      message: "System configuration saved.",
      updatedSections,
      config,
    });
  } catch (err) {
    if (err instanceof ConfigValidationError) {
      res.status(400).json({
        success: false,
        error: err.message,
        details: err.details,
      });
      return;
    }
    res.status(500).json({ success: false, error: "Failed to save system configuration" });
  }
});

async function handleGetAuditLogs(_req: Request, res: Response): Promise<void> {
  const result = await systemConfigStore.getAuditLogs(50);
  res.json({
    success: true,
    source: result.source,
    degraded: result.degraded,
    ...(result.degraded ? { warning: "Database audit log unavailable" } : {}),
    logs: result.logs,
  });
}

configRouter.get("/audit-logs", requireRole("admin"), handleGetAuditLogs);
configRouter.get("/audit", requireRole("admin"), handleGetAuditLogs);

// GET /api/config/storage/browse — Canonical /data subfolder listing & cached disk breakdown
configRouter.get(
  "/storage/browse",
  requireRole("admin"),
  async (_req: Request, res: Response): Promise<void> => {
    try {
      const storageCfg = await systemConfigStore.getSection("storage");
      const roles = {
        rawDir: storageCfg.rawDir,
        compressedDir: storageCfg.compressedDir,
        tmpDir: storageCfg.tmpDir,
      };
      const [directories, breakdown] = await Promise.all([
        listStorageSubdirectories(roles),
        getStorageBreakdown(roles),
      ]);
      res.json({
        success: true,
        rootPath: "/data",
        hostMountHint: process.env.VMS_DATA_MOUNT || "./data:/data",
        directories,
        breakdown,
      });
    } catch {
      res.status(500).json({ success: false, error: "Failed to inspect storage root" });
    }
  }
);

const validateStorageSchema = z
  .object({
    path: z.string().min(1).max(255),
    createIfMissing: z.boolean().optional().default(false),
  })
  .strict();

// POST /api/config/storage/validate — Verify /data containment & optional subfolder creation
configRouter.post(
  "/storage/validate",
  requireRole("admin"),
  async (req: Request, res: Response): Promise<void> => {
    const parsed = validateStorageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: "Validation failed",
        details: parsed.error.issues,
      });
      return;
    }

    try {
      const resolved = await resolveContainedSubdir(parsed.data.path, undefined, {
        createIfMissing: parsed.data.createIfMissing,
      });
      res.json({
        success: true,
        valid: true,
        posixPath: resolved.posixPath,
        relativeName: resolved.relativeName,
      });
    } catch (err) {
      if (err instanceof StorageContainmentError) {
        res.status(400).json({
          success: false,
          valid: false,
          error: err.message,
        });
        return;
      }
      res.status(400).json({
        success: false,
        valid: false,
        error: "Storage directory is not accessible or writable",
      });
    }
  }
);

const testNtpSchema = z
  .object({
    server: z.string().min(1).max(100).optional().default("id.pool.ntp.org"),
  })
  .strict();

async function handleTestNtp(req: Request, res: Response): Promise<void> {
  const parsed = testNtpSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: "Invalid NTP server parameter",
      details: parsed.error.issues,
    });
    return;
  }

  const server = parsed.data.server.trim();
  try {
    await assertSafeOutboundUrl(`http://${server}`, {
      allowedProtocols: ["http:"],
      resolver: outboundDnsResolverOverride,
    });
  } catch (guardErr: any) {
    res.status(400).json({
      success: false,
      reachable: false,
      server,
      error: `Blocked NTP server target: ${guardErr.message}`,
    });
    return;
  }

  try {
    const probe = await probeSntpOffset(server, {
      timeoutMs: 3500,
      resolver: outboundDnsResolverOverride,
    });
    res.json({
      success: true,
      ...probe,
      server: probe.host,
      latencyMs: probe.rttMs,
    });
  } catch (err: any) {
    res.status(502).json({
      success: false,
      reachable: false,
      server,
      error: `SNTP probe to ${server} failed: ${err?.message || "Unreachable"}`,
    });
  }
}

configRouter.post("/test-ntp", requireRole("admin"), handleTestNtp);
configRouter.post("/sync-ntp", requireRole("admin"), handleTestNtp);

const testPingSchema = z
  .object({
    host: z.string().min(1).max(255),
    port: z.coerce.number().int().min(1).max(65535).optional().default(554),
  })
  .strict();

// POST /api/config/test-camera-ping — Rate-limited (10/min) + DNS-pinned SSRF guard
configRouter.post(
  "/test-camera-ping",
  requireRole("admin"),
  async (req: Request, res: Response): Promise<void> => {
    const actor = getActor(req);
    const rl = checkPingRateLimit(`${actor.ip}:${req.user?.userId || 0}`);
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      res.status(429).json({
        success: false,
        error: "Too many host connectivity probes; please wait before retrying",
      });
      return;
    }

    const parsed = testPingSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: "Invalid host or port parameter",
        details: parsed.error.issues,
      });
      return;
    }

    const cleanHost = parsed.data.host.trim();
    const cleanPort = parsed.data.port;

    let pinnedIp: string;
    try {
      const targetUrl = cleanHost.includes(":") && !cleanHost.startsWith("[")
        ? `http://[${cleanHost}]:${cleanPort}`
        : `http://${cleanHost}:${cleanPort}`;
      const safe = await assertSafeOutboundUrl(targetUrl, {
        allowedProtocols: ["http:"],
        resolver: outboundDnsResolverOverride,
      });
      pinnedIp = safe.resolvedIps[0]!;
    } catch (guardErr: any) {
      res.status(400).json({
        success: false,
        error: `Outbound target rejected: ${guardErr.message}`,
      });
      return;
    }

    const startTime = Date.now();
    const socket = new net.Socket();
    socket.setTimeout(2500);

    let responded = false;
    socket.connect(cleanPort, pinnedIp, () => {
      if (responded) return;
      responded = true;
      const latency = Date.now() - startTime;
      socket.destroy();
      res.json({
        success: true,
        host: cleanHost,
        resolvedIp: pinnedIp,
        port: cleanPort,
        reachable: true,
        latencyMs: latency,
      });
    });

    socket.on("error", (err) => {
      if (responded) return;
      responded = true;
      socket.destroy();
      res.json({
        success: false,
        host: cleanHost,
        resolvedIp: pinnedIp,
        port: cleanPort,
        reachable: false,
        latencyMs: Date.now() - startTime,
        error: err.message,
      });
    });

    socket.on("timeout", () => {
      if (responded) return;
      responded = true;
      socket.destroy();
      res.json({
        success: false,
        host: cleanHost,
        resolvedIp: pinnedIp,
        port: cleanPort,
        reachable: false,
        latencyMs: Date.now() - startTime,
        error: "Connection timed out",
      });
    });
  }
);

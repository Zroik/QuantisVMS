import { Router, type Request, type Response } from "express";
import crypto from "node:crypto";
import { getDbPool } from "../db/connection.js";
import { verifyPassword } from "../auth/service.js";
import { verifyLiveStreamTicket } from "../auth/media-ticket.js";
import { argon2Semaphore, SemaphoreFullError } from "../auth/semaphore.js";
import { resolveClientIp } from "../auth/middleware.js";
import { getRateLimitRedis } from "../redis/client.js";

export const internalRouter = Router();

function getInternalAuthSecret(): string | null {
  const secret = process.env.MEDIAMTX_AUTH_SECRET;
  if (!secret) {
    console.error(
      "[MediaMTX Auth] MEDIAMTX_AUTH_SECRET is not set; refusing all MediaMTX auth requests."
    );
    return null;
  }
  return secret;
}

export function isValidStreamPath(pathValue: unknown): boolean {
  return typeof pathValue === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(pathValue);
}

export function isAllowedMediaMtxAction(action: unknown): action is string {
  return (
    typeof action === "string" &&
    ["read", "playback", "publish", "api", "metrics", "pprof"].includes(action)
  );
}

export function isReadOnlyMediaMtxAction(action: unknown): boolean {
  return action === "read" || action === "playback";
}

function safeSecretCompare(provided?: string, expected?: string | null): boolean {
  if (!provided || !expected) return false;
  const bufA = Buffer.from(provided, "utf-8");
  const bufB = Buffer.from(expected, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isTrustedWebhookCaller(req: Request, internalSecret: string): boolean {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Basic ")) {
    return false;
  }
  try {
    const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon === -1) return false;
    const hookUser = decoded.slice(0, colon);
    const hookSecret = decoded.slice(colon + 1);
    return hookUser === "mtx_hook" && safeSecretCompare(hookSecret, internalSecret);
  } catch {
    return false;
  }
}

const FAIL_WINDOW_SEC = 60;
const MAX_FAILURES_PER_WINDOW = 20;
const BASIC_CACHE_TTL_SEC = 30;

function computeBasicCacheKey(internalSecret: string, user: string, pass: string): string {
  const digest = crypto
    .createHmac("sha256", internalSecret)
    .update(`${user}\0${pass}`, "utf8")
    .digest("hex");
  return `mtx:basic_ok:${digest}`;
}

internalRouter.post("/mediamtx/auth", async (req: Request, res: Response): Promise<void> => {
  const { user, password, path: streamPath, action, query } = req.body || {};
  const internalSecret = getInternalAuthSecret();

  if (!internalSecret) {
    res.status(403).json({ error: "MediaMTX authentication is not configured" });
    return;
  }

  const hasWebhookHeader = Boolean(req.headers.authorization);
  const webhookVerified = isTrustedWebhookCaller(req, internalSecret);
  if (
    (process.env.MEDIAMTX_REQUIRE_WEBHOOK_SECRET === "true" || hasWebhookHeader) &&
    !webhookVerified
  ) {
    res.status(401).json({ error: "Invalid MediaMTX webhook secret" });
    return;
  }

  if (!isAllowedMediaMtxAction(action)) {
    res.status(400).json({ error: "Invalid MediaMTX action" });
    return;
  }

  const streamAction = ["read", "playback", "publish"].includes(action);
  if (streamAction && !isValidStreamPath(streamPath)) {
    res.status(400).json({ error: "Invalid MediaMTX path" });
    return;
  }

  // 1. Internal services (recorder, ai-vision-worker, api-server MediaMTX client) present internalSecret
  if (safeSecretCompare(password, internalSecret)) {
    res.status(200).json({ ok: true });
    return;
  }

  // 2. Non-internal callers may only read/play back (publish/api/metrics/pprof require internalSecret)
  if (!isReadOnlyMediaMtxAction(action)) {
    res.status(403).json({ error: "Action requires internal service secret" });
    return;
  }

  // 3. Browser WHEP / LL-HLS stream_ticket verification (O(1) HMAC + Redis sessionGen check)
  if (typeof query === "string" && query.length > 0) {
    const params = new URLSearchParams(query);
    if (params.has("jwt") || params.has("token") || params.has("access_token")) {
      res.status(401).json({
        error: "Primary access tokens are forbidden in stream URLs; use a scoped stream_ticket",
      });
      return;
    }
    const streamTicket = params.get("ticket");
    if (streamTicket) {
      const verified = await verifyLiveStreamTicket(streamTicket, String(streamPath));
      if (verified) {
        res.status(200).json({ ok: true });
        return;
      }
      res.status(401).json({ error: "Invalid or expired stream ticket" });
      return;
    }
  }

  // 4. RTSP Basic-auth client verification (bounded by IP failure limiter, HMAC cache & Argon2 semaphore)
  if (typeof user === "string" && user.length > 0 && typeof password === "string" && password.length > 0) {
    const clientIp = webhookVerified && typeof req.body?.ip === "string" && req.body.ip
      ? req.body.ip
      : resolveClientIp(req);
    const failKey = `ratelimit:mtx-fail:${clientIp}`;
    const cacheKey = computeBasicCacheKey(internalSecret, user, password);

    let rlRedis;
    try {
      rlRedis = getRateLimitRedis();
      const failures = Number((await rlRedis.get(failKey)) || 0);
      if (failures >= MAX_FAILURES_PER_WINDOW) {
        res.setHeader("Retry-After", FAIL_WINDOW_SEC);
        res.status(429).json({ error: "Too many failed stream authentication attempts" });
        return;
      }
      const cachedOk = await rlRedis.get(cacheKey);
      if (cachedOk === "1") {
        res.status(200).json({ ok: true });
        return;
      }
    } catch {
      res.status(503).json({ error: "Authentication rate limiter unavailable" });
      return;
    }

    try {
      const pool = getDbPool();
      const [rows] = await pool.query<any[]>(
        "SELECT password_hash FROM users WHERE username = ? LIMIT 1",
        [user.slice(0, 64)]
      );

      let valid = false;
      if (rows.length > 0) {
        valid = await argon2Semaphore.run(() => verifyPassword(rows[0].password_hash, password));
      }

      if (valid) {
        await rlRedis.set(cacheKey, "1", "EX", BASIC_CACHE_TTL_SEC).catch(() => {});
        res.status(200).json({ ok: true });
        return;
      }

      const count = await rlRedis.incr(failKey).catch(() => 1);
      if (count === 1) {
        await rlRedis.expire(failKey, FAIL_WINDOW_SEC).catch(() => {});
      }
    } catch (err) {
      if (err instanceof SemaphoreFullError) {
        res.status(503).json({ error: "Authentication worker queue is full" });
        return;
      }
      res.status(401).json({ error: "Authentication failed" });
      return;
    }
  }

  res.status(401).json({ error: "Authentication required for stream access" });
});

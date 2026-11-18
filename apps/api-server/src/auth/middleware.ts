import type { Request, Response, NextFunction } from "express";
import { verifyAccessToken, type UserPayload } from "./service.js";
import { verifyRecordingTicket } from "./media-ticket.js";
import { getRateLimitRedis } from "../redis/client.js";

declare global {
  namespace Express {
    interface Request {
      user?: UserPayload;
    }
  }
}

const RATE_LIMIT_LUA = `
local current = redis.call("INCR", KEYS[1])
local ttl = redis.call("TTL", KEYS[1])
if current == 1 or ttl < 0 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

export function resolveClientIp(req: Request): string {
  let ip = req.ip || req.socket?.remoteAddress || "unknown";
  if (ip.startsWith("::ffff:")) {
    ip = ip.substring(7);
  }
  return ip;
}

let configuredCorsOrigins: string[] = [];

export function setConfiguredAllowedOrigins(origins?: string[] | null): void {
  if (!origins || !Array.isArray(origins)) {
    configuredCorsOrigins = [];
    return;
  }
  const sanitized: string[] = [];
  for (const item of origins) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed === "*") continue;
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin === trimmed) {
        sanitized.push(parsed.origin);
      }
    } catch {
      // Ignore malformed origin strings
    }
  }
  configuredCorsOrigins = sanitized;
}

export function getAllowedOrigins(): Set<string> {
  const raw = process.env.WEB_ORIGIN || "http://localhost:8080,http://127.0.0.1:8080";
  const set = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed && trimmed !== "*") set.add(trimmed);
  }
  for (const origin of configuredCorsOrigins) {
    set.add(origin);
  }
  set.add("http://localhost:8080");
  set.add("http://127.0.0.1:8080");
  return set;
}

/**
 * CSRF defense for cookie-authenticated endpoints (/api/auth/refresh, /api/auth/logout).
 * Enforces custom X-Requested-With header (blocking HTML form / top-level navigation CSRF),
 * rejects form-encoded content types, and verifies Origin / Referer / Sec-Fetch-Site.
 */
export function requireSameOriginCsrf(req: Request, res: Response, next: NextFunction): void {
  const xrw = req.headers["x-requested-with"];
  if (xrw !== "XMLHttpRequest") {
    res.status(403).json({ error: "CSRF validation failed: missing X-Requested-With header" });
    return;
  }

  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (
    contentType.startsWith("application/x-www-form-urlencoded") ||
    contentType.startsWith("multipart/form-data") ||
    contentType.startsWith("text/plain")
  ) {
    res.status(403).json({ error: "CSRF validation failed: disallowed Content-Type" });
    return;
  }

  const secFetchSite = req.headers["sec-fetch-site"];
  if (
    typeof secFetchSite === "string" &&
    secFetchSite !== "same-origin" &&
    secFetchSite !== "none"
  ) {
    res.status(403).json({ error: "CSRF validation failed: cross-site request blocked" });
    return;
  }

  const allowedOrigins = getAllowedOrigins();
  const origin = req.headers.origin;
  if (typeof origin === "string") {
    if (!allowedOrigins.has(origin)) {
      res.status(403).json({ error: "CSRF validation failed: untrusted Origin" });
      return;
    }
  } else if (typeof req.headers.referer === "string") {
    try {
      const refOrigin = new URL(req.headers.referer).origin;
      if (!allowedOrigins.has(refOrigin)) {
        res.status(403).json({ error: "CSRF validation failed: untrusted Referer" });
        return;
      }
    } catch {
      res.status(403).json({ error: "CSRF validation failed: malformed Referer" });
      return;
    }
  }

  next();
}

export function createAuthenticateMiddleware(allowMediaTickets = false) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authHeader = req.headers["authorization"];
    const headerToken = authHeader && authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;

    if (headerToken) {
      try {
        const user = await verifyAccessToken(headerToken);
        req.user = user;
        next();
        return;
      } catch {
        res.status(401).json({ error: "Invalid or expired token" });
        return;
      }
    }

    if (allowMediaTickets) {
      // Primary Bearer access tokens in ?token= / ?jwt= query params are strictly rejected (HIGH-02).
      if (typeof req.query?.token === "string" || typeof req.query?.jwt === "string") {
        res.status(401).json({
          error: "Access tokens are forbidden in URL query parameters; use a scoped media ticket",
        });
        return;
      }

      const ticketParam = typeof req.query?.ticket === "string" ? req.query.ticket : null;
      if (ticketParam) {
        const paramId = Number(req.params?.id);
        const pathMatch = (req.path || "").match(/^\/(\d+)\/(?:stream|download)$/);
        const recordingId = !isNaN(paramId) && paramId > 0 ? paramId : Number(pathMatch?.[1] || 0);
        const ticketUser =
          recordingId > 0 ? await verifyRecordingTicket(ticketParam, recordingId) : null;
        if (!ticketUser) {
          res.status(401).json({ error: "Invalid or expired media ticket" });
          return;
        }
        req.user = ticketUser;
        next();
        return;
      }
    }

    res.status(401).json({ error: "Missing authentication token" });
  };
}

export const authenticateToken = createAuthenticateMiddleware(false);
export const authenticateMediaToken = createAuthenticateMiddleware(true);

export function requireRole(requiredRole: "admin" | "viewer") {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    if (requiredRole === "admin" && req.user.role !== "admin") {
      res.status(403).json({ error: "Admin role required" });
      return;
    }

    next();
  };
}

export interface RateLimiterOptions {
  windowSec: number;
  maxRequests: number;
  keyPrefix?: string;
  keyGenerator?: (req: Request) => string;
  failClosed?: boolean;
}

export function createRateLimiter(options: RateLimiterOptions) {
  const { windowSec, maxRequests, keyPrefix = "rl", keyGenerator, failClosed = false } = options;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const key = `ratelimit:${keyPrefix}:${keyGenerator ? keyGenerator(req) : resolveClientIp(req)}`;

    try {
      const redis = getRateLimitRedis();
      let current = 1;
      let ttl = windowSec;

      if (typeof (redis as any).eval === "function") {
        const evalRes = (await (redis as any).eval(
          RATE_LIMIT_LUA,
          1,
          key,
          String(windowSec)
        )) as [number, number];
        current = Number(evalRes?.[0]) || 1;
        ttl = Number(evalRes?.[1]) || windowSec;
      } else {
        const pipeline = redis.multi();
        pipeline.incr(key);
        pipeline.ttl(key);
        const results = await pipeline.exec();
        current = (results?.[0]?.[1] as number) || 1;
        ttl = (results?.[1]?.[1] as number) || -1;
        if (current === 1 || ttl < 0) {
          await redis.expire(key, windowSec);
          ttl = windowSec;
        }
      }

      res.setHeader("X-RateLimit-Limit", maxRequests);
      res.setHeader("X-RateLimit-Remaining", Math.max(0, maxRequests - current));

      if (current > maxRequests) {
        res.setHeader("Retry-After", ttl > 0 ? ttl : windowSec);
        res.status(429).json({
          error: "Too many requests, please try again later",
          retryAfterSec: ttl > 0 ? ttl : windowSec,
        });
        return;
      }

      next();
    } catch (err: any) {
      if (failClosed) {
        console.error(`[RateLimit:${keyPrefix}] Redis unavailable, failing closed: ${err?.message}`);
        res.setHeader("Retry-After", windowSec);
        res.status(503).json({ error: "Service temporarily unavailable", retryAfterSec: windowSec });
        return;
      }
      next();
    }
  };
}

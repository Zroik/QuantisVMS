import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import { authRouter } from "./auth/routes.js";
import { camerasRouter } from "./routes/cameras.js";
import { recordingsRouter } from "./routes/recordings.js";
import { eventsRouter } from "./routes/events.js";
import { vmafRouter } from "./routes/vmaf.js";
import { statsRouter } from "./routes/stats.js";
import { yoloRouter } from "./routes/yolo.js";
import { configRouter } from "./routes/config.js";
import { onvifRouter } from "./routes/onvif.js";
import { internalRouter } from "./routes/internal.js";
import { getDbPool } from "./db/connection.js";
import { getRedisClient } from "./redis/client.js";
import { getAllowedOrigins } from "./auth/middleware.js";

const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);

export function createApp(): Express {
  const app = express();

  const trustProxy = process.env.TRUST_PROXY;
  if (trustProxy !== "false" && trustProxy !== "0") {
    const hops = Number(trustProxy);
    app.set("trust proxy", Number.isFinite(hops) && hops > 0 ? hops : 1);
  }

  // Reject unsafe/unneeded HTTP methods (TRACE, TRACK, CONNECT) early with 405
  app.use((req, res, next) => {
    if (!ALLOWED_HTTP_METHODS.has(req.method.toUpperCase())) {
      res.setHeader("Allow", "GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE");
      res.status(405).json({ error: `Method ${req.method} Not Allowed` });
      return;
    }
    next();
  });

  app.use(helmet());
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) {
          callback(null, true);
          return;
        }
        const allowed = getAllowedOrigins();
        if (allowed.has(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
    })
  );
  app.use(express.json({ limit: "512kb" }));

  // Default no-store cache headers on API responses
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });

  // Mount API routers
  app.use("/api/auth", authRouter);
  app.use("/api/cameras", camerasRouter);
  app.use("/api/recordings", recordingsRouter);
  app.use("/api/events", eventsRouter);
  app.use("/api/vmaf", vmafRouter);
  app.use("/api/stats", statsRouter);
  app.use("/api/yolo", yoloRouter);
  app.use("/api/config", configRouter);
  app.use("/api/onvif", onvifRouter);

  // Mount Internal hooks (MediaMTX auth, etc.)
  app.use("/internal", internalRouter);

  app.get("/healthz", async (req, res) => {
    if (req.query.check === "deps") {
      try {
        const pool = getDbPool();
        await pool.query("SELECT 1");
        const redis = getRedisClient();
        await redis.ping();
        res.json({ status: "ok", role: "liveness", db: "ok", redis: "ok" });
        return;
      } catch (err: any) {
        res.status(503).json({ status: "degraded", role: "liveness", error: "Dependency check failed" });
        return;
      }
    }
    res.json({ status: "ok", role: "liveness" });
  });

  app.get("/readyz", async (_req, res) => {
    try {
      const pool = getDbPool();
      await pool.query("SELECT 1");

      const redis = getRedisClient();
      const redisPing = await redis.ping();
      if (redisPing !== "PONG") {
        res.status(503).json({ status: "not_ready", error: "Redis not healthy" });
        return;
      }

      const { getMediaMtxApiBaseUrl, getMediaMtxAuthHeader } = await import("./mediamtx/client.js");
      const authHeader = getMediaMtxAuthHeader();
      if (!authHeader) {
        res.status(503).json({ status: "not_ready", error: "MediaMTX auth is not configured" });
        return;
      }
      const mtx = await fetch(`${getMediaMtxApiBaseUrl()}/v3/config/paths/list`, {
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(2000),
      });
      if (!mtx.ok) {
        res.status(503).json({ status: "not_ready", error: `MediaMTX API returned ${mtx.status}` });
        return;
      }

      res.status(200).json({ status: "ready", db: "ok", redis: "ok", mediamtx: "ok" });
    } catch {
      res.status(503).json({ status: "not_ready", error: "Service dependencies not ready" });
    }
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Endpoint not found" });
  });

  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof err.status === "number" ? err.status : 500;
    const message = status >= 500 ? "Internal server error" : err.message || "Request error";
    res.status(status).json({ error: message });
  });

  return app;
}

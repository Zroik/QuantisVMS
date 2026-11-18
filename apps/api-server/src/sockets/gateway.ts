import { Server as SocketIOServer, Socket } from "socket.io";
import type { Server as HttpServer } from "node:http";
import { verifyAccessTokenWithClaims, type UserPayload } from "../auth/service.js";
import { getAllowedOrigins } from "../auth/middleware.js";
import { getUserSessionGen } from "../auth/media-ticket.js";
import { getRedisClient, getRedisSubClient } from "../redis/client.js";
import { resolveActiveClassIds } from "../yolo/classes.js";
import { getDbPool } from "../db/connection.js";

export interface AuthenticatedSocket extends Socket {
  data: {
    user: UserPayload;
    tokenExp?: number;
    sessionGen?: number;
  };
}

let activeSocketServer: SocketIOServer | null = null;

export function disconnectUserSockets(userId: number): void {
  if (!activeSocketServer) return;
  activeSocketServer.in(`user:${userId}`).disconnectSockets(true);
}

export function getActiveSocketServer(): SocketIOServer | null {
  return activeSocketServer;
}

export function setupSocketGateway(httpServer: HttpServer): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin(origin, callback) {
        if (!origin || getAllowedOrigins().has(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
    },
  });
  activeSocketServer = io;

  io.use(async (socket, next) => {
    try {
      const authHeader =
        socket.handshake.auth?.token ||
        (socket.handshake.headers["authorization"]?.startsWith("Bearer ")
          ? socket.handshake.headers["authorization"].slice(7)
          : null);

      if (!authHeader) {
        return next(new Error("Authentication error: missing token"));
      }

      const claims = await verifyAccessTokenWithClaims(authHeader);
      const gen = await getUserSessionGen(claims.userId);
      socket.data.user = {
        userId: claims.userId,
        username: claims.username,
        role: claims.role,
      };
      socket.data.tokenExp = claims.exp;
      socket.data.sessionGen = gen;
      next();
    } catch {
      next(new Error("Authentication error: invalid or expired token"));
    }
  });

  io.on("connection", (socket: AuthenticatedSocket) => {
    const uid = socket.data.user?.userId;
    if (uid) {
      socket.join(`user:${uid}`);
    }

    const messageTimestamps: number[] = [];
    const MAX_MESSAGES_PER_SEC = 30;

    socket.use((_packet, next) => {
      const now = Date.now();
      if (socket.data.tokenExp && now / 1000 >= socket.data.tokenExp) {
        socket.disconnect(true);
        return next(new Error("Authentication error: token expired"));
      }
      while (messageTimestamps.length > 0 && messageTimestamps[0]! < now - 1000) {
        messageTimestamps.shift();
      }
      if (messageTimestamps.length >= MAX_MESSAGES_PER_SEC) {
        return next(new Error("Rate limit exceeded for socket messages"));
      }
      messageTimestamps.push(now);
      next();
    });

    socket.on("join:camera", async (data: any, ack?: (res: any) => void) => {
      const role = socket.data.user?.role;
      if (!role || (role !== "admin" && role !== "viewer")) {
        ack?.({ ok: false, error: "Forbidden: valid role required to join camera room" });
        return;
      }

      const cameraId = Number(data?.cameraId ?? data);
      if (!cameraId || !Number.isInteger(cameraId) || cameraId <= 0) {
        ack?.({ ok: false, error: "Invalid camera ID" });
        return;
      }

      try {
        const pool = getDbPool();
        const [rows] = await pool.query<any[]>(
          "SELECT id, enabled FROM cameras WHERE id = ? LIMIT 1",
          [cameraId]
        );
        if (rows.length === 0) {
          ack?.({ ok: false, error: `Camera ${cameraId} not found` });
          return;
        }
        if (!rows[0].enabled && role !== "admin") {
          ack?.({ ok: false, error: `Camera ${cameraId} is disabled` });
          return;
        }

        socket.join(`camera:${cameraId}`);
        ack?.({ ok: true, room: `camera:${cameraId}` });
      } catch (err: any) {
        ack?.({ ok: false, error: err.message });
      }
    });

    socket.on("leave:camera", (data: any, ack?: (res: any) => void) => {
      const cameraId = Number(data?.cameraId ?? data);
      if (cameraId && Number.isInteger(cameraId) && cameraId > 0) {
        socket.leave(`camera:${cameraId}`);
        ack?.({ ok: true });
      }
    });

    socket.on("join:system", (_data: any, ack?: (res: any) => void) => {
      socket.join("system");
      ack?.({ ok: true, room: "system" });
    });

    socket.on("ai:toggle_class", async (data: any, ack?: (res: any) => void) => {
      try {
        if (socket.data.user?.role !== "admin") {
          ack?.({
            ok: false,
            error: "Forbidden: admin role required to toggle camera detection classes",
          });
          return;
        }

        const {
          preset_groups,
          custom_class_ids = [],
          confidence_threshold,
          active_classes,
          active_class_ids,
        } = data || {};
        const id = Number(data?.cameraId || data?.camera_id);
        if (!id || !Number.isInteger(id) || id <= 0) {
          ack?.({ ok: false, error: "Invalid cameraId" });
          return;
        }

        if (
          confidence_threshold !== undefined &&
          (typeof confidence_threshold !== "number" ||
            !Number.isFinite(confidence_threshold) ||
            confidence_threshold < 0.05 ||
            confidence_threshold > 0.95)
        ) {
          ack?.({ ok: false, error: "confidence_threshold must be between 0.05 and 0.95" });
          return;
        }

        const explicitClasses = Array.isArray(active_classes)
          ? active_classes
          : Array.isArray(active_class_ids)
            ? active_class_ids
            : null;
        if (explicitClasses) {
          for (const cid of explicitClasses) {
            if (!Number.isInteger(cid) || cid < 0 || cid > 79) {
              ack?.({ ok: false, error: "Invalid class ID: must be between 0 and 79" });
              return;
            }
          }
        }

        for (const cid of custom_class_ids) {
          if (!Number.isInteger(cid) || cid < 0 || cid > 79) {
            ack?.({ ok: false, error: "Invalid class ID: must be between 0 and 79" });
            return;
          }
        }

        const pool = getDbPool();
        const [rows] = await pool.query<any[]>("SELECT * FROM cameras WHERE id = ?", [id]);
        if (rows.length === 0) {
          ack?.({ ok: false, error: "Camera not found" });
          return;
        }

        const currentCam = rows[0];
        const conf = confidence_threshold ?? Number(currentCam.confidence_threshold);
        const resolvedActiveIds = explicitClasses
          ? Array.from(new Set(explicitClasses.map(Number))).sort((a, b) => a - b)
          : resolveActiveClassIds(preset_groups, custom_class_ids);

        const activePayload = {
          preset_groups: preset_groups || {},
          custom_class_ids,
          resolved_active_ids: resolvedActiveIds,
          active_classes: resolvedActiveIds,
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
          resolved_active_ids: resolvedActiveIds,
          confidence_threshold: conf,
        };
        await redis.publish("ai:toggle", JSON.stringify(toggleMessage));

        io.to(`camera:${id}`).emit("ai:class_state", {
          camera_id: id,
          active_classes: resolvedActiveIds,
          confidence_threshold: conf,
          rev,
        });

        ack?.({
          ok: true,
          resolved_active_ids: resolvedActiveIds,
          active_classes: resolvedActiveIds,
          rev,
        });
      } catch (err: any) {
        ack?.({ ok: false, error: err.message });
      }
    });
  });

  const redisSub = getRedisSubClient();
  redisSub.subscribe(
    "ai:detections",
    "transcode:probe_step",
    "vmaf:progress",
    "system:alert",
    "recording:status",
    "hw:stats",
    (err) => {
      if (err) {
        console.error("[SocketGateway] Failed to subscribe to Redis channels:", err);
      }
    }
  );

  redisSub.on("message", (channel, message) => {
    try {
      const payload = JSON.parse(message);
      if (channel === "ai:detections") {
        const cameraId = payload.camera_id;
        if (cameraId) {
          io.to(`camera:${cameraId}`).emit("ai:detections", payload);
        }
      } else if (
        channel === "transcode:probe_step" ||
        channel === "vmaf:progress" ||
        channel === "system:alert" ||
        channel === "recording:status" ||
        channel === "hw:stats"
      ) {
        io.to("system").emit(channel, payload);
      }
    } catch {
      // Ignore malformed pub/sub message
    }
  });

  return io;
}

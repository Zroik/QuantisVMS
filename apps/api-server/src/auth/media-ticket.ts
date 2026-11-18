import jwt from "jsonwebtoken";
import { getJwtSecret, type UserPayload } from "./service.js";
import { getRedisClient } from "../redis/client.js";

export interface StreamTicketClaims extends UserPayload {
  typ: "stream_ticket";
  purpose: "live_stream";
  camId: number;
  streamPath: string;
  gen: number;
}

export interface RecordingTicketClaims extends UserPayload {
  typ: "media_ticket";
  purpose: "media_stream";
  recId: number;
  gen: number;
}

export interface RevocationCheckPort {
  getSessionGen(userId: number): Promise<number>;
  bumpSessionGen(userId: number): Promise<number>;
}

export class RedisRevocationCheckAdapter implements RevocationCheckPort {
  async getSessionGen(userId: number): Promise<number> {
    try {
      const redis = getRedisClient();
      const raw = await redis.get(`auth:session_gen:${userId}`);
      return raw ? Number(raw) || 0 : 0;
    } catch {
      return 0;
    }
  }

  async bumpSessionGen(userId: number): Promise<number> {
    const redis = getRedisClient();
    return redis.incr(`auth:session_gen:${userId}`);
  }
}

export class InMemoryRevocationCheckAdapter implements RevocationCheckPort {
  private readonly gens = new Map<number, number>();

  async getSessionGen(userId: number): Promise<number> {
    return this.gens.get(userId) ?? 0;
  }

  async bumpSessionGen(userId: number): Promise<number> {
    const next = (this.gens.get(userId) ?? 0) + 1;
    this.gens.set(userId, next);
    return next;
  }
}

let activeRevocationPort: RevocationCheckPort = new RedisRevocationCheckAdapter();

export function setRevocationCheckPort(port: RevocationCheckPort): void {
  activeRevocationPort = port;
}

export async function getUserSessionGen(userId: number): Promise<number> {
  return activeRevocationPort.getSessionGen(userId);
}

export async function bumpUserSessionGen(userId: number): Promise<number> {
  return activeRevocationPort.bumpSessionGen(userId);
}

export async function issueRecordingTicket(
  user: UserPayload,
  recordingId: number,
  durationSec: number
): Promise<{ ticket: string; expiresInSec: number }> {
  const gen = await getUserSessionGen(user.userId);
  const expiresInSec = Math.max(300, Math.min(21600, Math.ceil(durationSec * 2) + 300));
  const ticket = jwt.sign(
    {
      userId: user.userId,
      username: user.username,
      role: user.role,
      recId: Number(recordingId),
      gen,
      typ: "media_ticket",
      purpose: "media_stream",
    },
    getJwtSecret(),
    { algorithm: "HS256", expiresIn: expiresInSec }
  );
  return { ticket, expiresInSec };
}

export async function issueLiveStreamTicket(
  user: UserPayload,
  cameraId: number,
  streamPath: string,
  ttlSec = 120
): Promise<{ ticket: string; expiresInSec: number }> {
  const gen = await getUserSessionGen(user.userId);
  const expiresInSec = Math.max(30, Math.min(300, Math.floor(ttlSec)));
  const ticket = jwt.sign(
    {
      userId: user.userId,
      username: user.username,
      role: user.role,
      camId: Number(cameraId),
      streamPath,
      gen,
      typ: "stream_ticket",
      purpose: "live_stream",
    },
    getJwtSecret(),
    { algorithm: "HS256", expiresIn: expiresInSec }
  );
  return { ticket, expiresInSec };
}

export async function verifyRecordingTicket(
  ticket: string,
  expectedRecordingId: number
): Promise<UserPayload | null> {
  try {
    const decoded = jwt.verify(ticket, getJwtSecret(), {
      algorithms: ["HS256"],
    }) as RecordingTicketClaims;
    if (decoded.typ !== "media_ticket" || decoded.purpose !== "media_stream") return null;
    if (Number(decoded.recId) !== Number(expectedRecordingId) || !decoded.userId) return null;
    const currentGen = await getUserSessionGen(Number(decoded.userId));
    if (decoded.gen !== undefined && Number(decoded.gen) !== currentGen) return null;
    return {
      userId: Number(decoded.userId),
      username: String(decoded.username || "user"),
      role: decoded.role === "admin" ? "admin" : "viewer",
    };
  } catch {
    return null;
  }
}

export async function verifyLiveStreamTicket(
  ticket: string,
  expectedStreamPath: string
): Promise<UserPayload | null> {
  try {
    const decoded = jwt.verify(ticket, getJwtSecret(), {
      algorithms: ["HS256"],
    }) as StreamTicketClaims;
    if (decoded.typ !== "stream_ticket" || decoded.purpose !== "live_stream") return null;
    if (decoded.streamPath !== expectedStreamPath || !decoded.userId) return null;
    const currentGen = await getUserSessionGen(Number(decoded.userId));
    if (Number(decoded.gen ?? 0) !== currentGen) return null;
    return {
      userId: Number(decoded.userId),
      username: String(decoded.username || "user"),
      role: decoded.role === "admin" ? "admin" : "viewer",
    };
  } catch {
    return null;
  }
}

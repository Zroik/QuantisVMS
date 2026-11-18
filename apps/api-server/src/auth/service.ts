import argon2 from "argon2";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { getRedisClient } from "../redis/client.js";
import { getDbPool } from "../db/connection.js";
import { assertSecureConfig } from "../config/validate.js";

export interface UserPayload {
  userId: number;
  username: string;
  role: "admin" | "viewer";
}

export interface VerifiedAccessPayload extends UserPayload {
  exp?: number;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  refreshExpiresSec: number;
}

const MULTI_TAB_GRACE_MS = 5000;
const inflightRotations = new Map<string, Promise<TokenPair>>();

let ephemeralDevJwtSecret: string | null = null;

export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("JWT_SECRET environment variable is mandatory in production");
    }
    if (!ephemeralDevJwtSecret) {
      ephemeralDevJwtSecret = crypto.randomBytes(32).toString("hex");
      console.warn(
        "[Auth] WARNING: JWT_SECRET is not set; generated ephemeral process-scoped secret for non-production runtime."
      );
    }
    return ephemeralDevJwtSecret;
  }
  assertSecureConfig(process.env, { jwt: true });
  return secret;
}

function deriveGraceEncryptionKey(): Buffer {
  return crypto.createHash("sha256").update(`quantis-refresh-grace:${getJwtSecret()}`, "utf8").digest();
}

function encryptGracePair(pair: TokenPair): string {
  const key = deriveGraceEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(pair), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, body]).toString("base64");
}

function decryptGracePair(encoded: string): TokenPair | null {
  try {
    const raw = Buffer.from(encoded, "base64");
    if (raw.length < 29) return null;
    const key = deriveGraceEncryptionKey();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const json = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    return JSON.parse(json) as TokenPair;
  } catch {
    return null;
  }
}

const DEFAULT_ACCESS_EXPIRES_SEC = Number(process.env.JWT_ACCESS_EXPIRES_SEC) || 900;
const DEFAULT_REFRESH_EXPIRES_SEC = Number(process.env.JWT_REFRESH_EXPIRES_SEC) || 604800;

let cachedAccessExpiresSec = DEFAULT_ACCESS_EXPIRES_SEC;
let cachedRefreshExpiresSec = DEFAULT_REFRESH_EXPIRES_SEC;
let securityConfigFetchedAtMs = 0;
let securityConfigExplicitlySet = false;

export function setSecurityTokenLifetimes(
  config?: {
    jwtAccessExpiryMin?: number;
    jwtRefreshExpiryDays?: number;
  } | null
): void {
  if (!config) {
    cachedAccessExpiresSec = DEFAULT_ACCESS_EXPIRES_SEC;
    cachedRefreshExpiresSec = DEFAULT_REFRESH_EXPIRES_SEC;
    securityConfigFetchedAtMs = Date.now();
    securityConfigExplicitlySet = false;
    return;
  }
  if (typeof config.jwtAccessExpiryMin === "number" && config.jwtAccessExpiryMin > 0) {
    cachedAccessExpiresSec = Math.round(config.jwtAccessExpiryMin * 60);
  }
  if (typeof config.jwtRefreshExpiryDays === "number" && config.jwtRefreshExpiryDays > 0) {
    cachedRefreshExpiresSec = Math.round(config.jwtRefreshExpiryDays * 86400);
  }
  securityConfigFetchedAtMs = Date.now();
  securityConfigExplicitlySet = true;
}

export async function getSecurityTokenLifetimes(): Promise<{
  accessExpiresSec: number;
  refreshExpiresSec: number;
}> {
  const now = Date.now();
  if (!securityConfigExplicitlySet && now - securityConfigFetchedAtMs > 60_000) {
    securityConfigFetchedAtMs = now;
    try {
      const pool = getDbPool();
      const [rows] = await pool.query<any[]>(
        "SELECT config_value FROM system_config WHERE config_key = 'security' LIMIT 1"
      );
      if (rows.length > 0 && rows[0].config_value) {
        const parsed =
          typeof rows[0].config_value === "string"
            ? JSON.parse(rows[0].config_value)
            : rows[0].config_value;
        if (typeof parsed?.jwtAccessExpiryMin === "number" && parsed.jwtAccessExpiryMin > 0) {
          cachedAccessExpiresSec = Math.round(parsed.jwtAccessExpiryMin * 60);
        }
        if (typeof parsed?.jwtRefreshExpiryDays === "number" && parsed.jwtRefreshExpiryDays > 0) {
          cachedRefreshExpiresSec = Math.round(parsed.jwtRefreshExpiryDays * 86400);
        }
      }
    } catch {
      // Fall back to cached or env values if DB is unreachable or not initialized
    }
  }
  return {
    accessExpiresSec: cachedAccessExpiresSec,
    refreshExpiresSec: cachedRefreshExpiresSec,
  };
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
  });
}

export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plain);
  } catch {
    return false;
  }
}

export async function generateTokens(user: UserPayload, parentJti?: string): Promise<TokenPair> {
  const jti = crypto.randomUUID();
  const secret = getJwtSecret();
  const { accessExpiresSec, refreshExpiresSec } = await getSecurityTokenLifetimes();

  const accessToken = jwt.sign(
    {
      userId: user.userId,
      username: user.username,
      role: user.role,
      typ: "access",
    },
    secret,
    { algorithm: "HS256", expiresIn: accessExpiresSec }
  );

  const refreshToken = jwt.sign(
    {
      userId: user.userId,
      username: user.username,
      role: user.role,
      typ: "refresh",
      jti,
    },
    secret,
    { algorithm: "HS256", expiresIn: refreshExpiresSec }
  );

  const redis = getRedisClient();
  const redisKey = `auth:refresh:${user.userId}:${jti}`;
  const setKey = `auth:refresh:set:${user.userId}`;
  await redis.set(redisKey, "1", "EX", refreshExpiresSec);
  await redis.sadd(setKey, jti);
  await redis.expire(setKey, refreshExpiresSec);
  if (parentJti) {
    await redis.set(`auth:refresh:parent:${user.userId}:${jti}`, parentJti, "EX", refreshExpiresSec);
  }

  return {
    accessToken,
    refreshToken,
    expiresIn: accessExpiresSec,
    refreshExpiresSec,
  };
}

export function signMediaTicket(
  userId: number,
  recordingId: number,
  ttlSec: number = 60,
  role: "admin" | "viewer" = "viewer",
  username: string = "user"
): string {
  const secret = getJwtSecret();
  return jwt.sign(
    {
      userId: Number(userId),
      username,
      role,
      recId: Number(recordingId),
      typ: "media_ticket",
      purpose: "media_stream",
    },
    secret,
    { algorithm: "HS256", expiresIn: Math.max(60, Math.min(21600, Math.floor(ttlSec))) }
  );
}

export function decodeMediaTicket(ticket: string, recordingId: number): UserPayload | null {
  try {
    const decoded = jwt.verify(ticket, getJwtSecret(), { algorithms: ["HS256"] }) as any;
    if (decoded?.typ !== "media_ticket" || decoded?.purpose !== "media_stream") {
      return null;
    }
    if (Number(decoded.recId) !== Number(recordingId) || !decoded.userId) {
      return null;
    }
    return {
      userId: Number(decoded.userId),
      username: String(decoded.username || "user"),
      role: decoded.role === "admin" ? "admin" : "viewer",
    };
  } catch {
    return null;
  }
}

export function verifyMediaTicket(ticket: string, recordingId: number): boolean {
  return decodeMediaTicket(ticket, recordingId) !== null;
}

export async function verifyAccessTokenWithClaims(token: string): Promise<VerifiedAccessPayload> {
  try {
    const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] }) as any;
    if (decoded.typ !== "access" || decoded.jti) {
      throw new Error("Not an access token");
    }
    if (!decoded.userId || !decoded.username || !decoded.role) {
      throw new Error("Invalid token payload");
    }
    return {
      userId: Number(decoded.userId),
      username: String(decoded.username),
      role: decoded.role === "admin" ? "admin" : "viewer",
      exp: typeof decoded.exp === "number" ? decoded.exp : undefined,
    };
  } catch (err: any) {
    throw new Error(`Invalid access token: ${err.message}`);
  }
}

export async function verifyAccessToken(token: string): Promise<UserPayload> {
  const claims = await verifyAccessTokenWithClaims(token);
  return {
    userId: claims.userId,
    username: claims.username,
    role: claims.role,
  };
}

export async function revokeAllUserRefreshTokens(userId: number): Promise<void> {
  const redis = getRedisClient();
  const setKey = `auth:refresh:set:${userId}`;
  const jtis = await redis.smembers(setKey);
  if (jtis.length > 0) {
    const keys: string[] = [];
    for (const id of jtis) {
      keys.push(
        `auth:refresh:${userId}:${id}`,
        `auth:refresh:grace:${userId}:${id}`,
        `auth:refresh:parent:${userId}:${id}`
      );
    }
    await redis.del(...keys);
  }
  await redis.del(setKey);
}

export async function rotateRefreshToken(token: string): Promise<TokenPair> {
  let decoded: any;
  try {
    decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] });
  } catch {
    throw new Error("Invalid or expired refresh token");
  }

  const { userId, jti, typ } = decoded;
  if (typ !== "refresh" || !userId || !jti) {
    throw new Error("Invalid token format");
  }

  const inflightKey = `${userId}:${jti}`;
  const existingInflight = inflightRotations.get(inflightKey);
  if (existingInflight) {
    return existingInflight;
  }

  const rotationPromise = (async (): Promise<TokenPair> => {
    const redis = getRedisClient();
    const redisKey = `auth:refresh:${userId}:${jti}`;
    const graceKey = `auth:refresh:grace:${userId}:${jti}`;
    const parentPtrKey = `auth:refresh:parent:${userId}:${jti}`;
    const setKey = `auth:refresh:set:${userId}`;

    // If this token had a predecessor, spending this token proves the client moved forward:
    // invalidate the predecessor's multi-tab grace entry immediately.
    const parentJti = await redis.get(parentPtrKey);
    if (parentJti) {
      await redis.del(`auth:refresh:grace:${userId}:${parentJti}`, parentPtrKey);
    }

    const exists = await redis.del(redisKey);
    await redis.srem(setKey, jti);

    if (!exists) {
      // Check 5s multi-tab concurrent refresh grace window before declaring reuse breach
      const cachedGrace = await redis.get(graceKey);
      if (cachedGrace) {
        const gracePair = decryptGracePair(cachedGrace);
        if (gracePair) {
          return gracePair;
        }
      }

      await revokeAllUserRefreshTokens(Number(userId));
      throw new Error("Refresh token already used or revoked");
    }

    const pool = getDbPool();
    const [rows] = await pool.query<any[]>(
      "SELECT username, role FROM users WHERE id = ? LIMIT 1",
      [userId]
    );
    if (rows.length === 0) {
      throw new Error("User no longer exists");
    }

    const currentRole = rows[0].role as "admin" | "viewer";
    const currentUsername = String(rows[0].username);

    const pair = await generateTokens(
      { userId: Number(userId), username: currentUsername, role: currentRole },
      String(jti)
    );
    await redis.set(graceKey, encryptGracePair(pair), "PX", MULTI_TAB_GRACE_MS);
    return pair;
  })();

  inflightRotations.set(inflightKey, rotationPromise);
  try {
    return await rotationPromise;
  } finally {
    if (inflightRotations.get(inflightKey) === rotationPromise) {
      inflightRotations.delete(inflightKey);
    }
  }
}

export async function revokeRefreshToken(token: string): Promise<number | null> {
  try {
    const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] }) as any;
    if (decoded?.userId && decoded?.jti) {
      const uid = Number(decoded.userId);
      const jti = String(decoded.jti);
      const redis = getRedisClient();
      const parentJti = await redis.get(`auth:refresh:parent:${uid}:${jti}`);
      const keys = [
        `auth:refresh:${uid}:${jti}`,
        `auth:refresh:grace:${uid}:${jti}`,
        `auth:refresh:parent:${uid}:${jti}`,
      ];
      if (parentJti) {
        keys.push(`auth:refresh:grace:${uid}:${parentJti}`);
      }
      await redis.del(...keys);
      await redis.srem(`auth:refresh:set:${uid}`, jti);
      return uid;
    }
  } catch {
    // Silent on invalid token
  }
  return null;
}

import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { getDbPool } from "../db/connection.js";
import {
  hashPassword,
  verifyPassword,
  generateTokens,
  rotateRefreshToken,
  revokeRefreshToken,
  revokeAllUserRefreshTokens,
} from "./service.js";
import { bumpUserSessionGen } from "./media-ticket.js";
import { argon2Semaphore, SemaphoreFullError } from "./semaphore.js";
import {
  authenticateToken,
  requireRole,
  requireSameOriginCsrf,
  createRateLimiter,
  resolveClientIp,
} from "./middleware.js";
import { disconnectUserSockets } from "../sockets/gateway.js";
import { systemConfigStore } from "../config/store.js";

export const authRouter = Router();

const loginSchema = z
  .object({
    username: z.string().min(1).max(64),
    password: z.string().min(1).max(128),
  })
  .strict();

const updatePasswordSchema = z
  .object({
    password: z.string().min(8, "Password must be at least 8 characters").max(128).optional(),
    newPassword: z.string().min(8, "Password must be at least 8 characters").max(128).optional(),
    currentPassword: z.string().min(1, "Current password is required").max(128),
  })
  .strict()
  .superRefine((val, ctx) => {
    const candidate = val.password ?? val.newPassword;
    if (!candidate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["password"],
        message: "New password is required",
      });
    } else if (val.password && val.newPassword && val.password !== val.newPassword) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["newPassword"],
        message: "Conflicting password fields provided",
      });
    }
  });

function isSecureCookieEnabled(): boolean {
  return process.env.NODE_ENV === "production" && process.env.COOKIE_SECURE !== "false";
}

export function getRefreshCookieName(isSecure = isSecureCookieEnabled()): string {
  return isSecure ? "__Secure-refreshToken" : "refreshToken";
}

function setRefreshCookie(res: Response, refreshToken: string, refreshExpiresSec: number): void {
  const isSecure = isSecureCookieEnabled();
  res.cookie(getRefreshCookieName(isSecure), refreshToken, {
    httpOnly: true,
    sameSite: "strict",
    secure: isSecure,
    path: "/api/auth",
    maxAge: refreshExpiresSec * 1000,
  });
}

function clearRefreshCookies(res: Response): void {
  const isSecure = isSecureCookieEnabled();
  const opts = {
    httpOnly: true,
    sameSite: "strict" as const,
    secure: isSecure,
    path: "/api/auth",
  };
  res.clearCookie("__Secure-refreshToken", opts);
  res.clearCookie("refreshToken", opts);
  res.clearCookie("refreshToken", { httpOnly: true, sameSite: "strict", secure: isSecure, path: "/" });
}

function parseCookieToken(cookieHeader?: string): string | undefined {
  if (!cookieHeader) return undefined;
  const match =
    cookieHeader.match(/(?:^|;\s*)__Secure-refreshToken=([^;]+)/) ||
    cookieHeader.match(/(?:^|;\s*)refreshToken=([^;]+)/);
  if (!match || !match[1]) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

const loginIpLimiter = createRateLimiter({
  windowSec: 60,
  maxRequests: 20,
  keyPrefix: "login-ip",
  failClosed: true,
});

const loginLimiter = createRateLimiter({
  windowSec: 60,
  maxRequests: 5,
  keyPrefix: "login",
  failClosed: true,
  keyGenerator: (req) =>
    `${resolveClientIp(req)}:${String((req.body as any)?.username ?? "").slice(0, 64).toLowerCase()}`,
});

const refreshLimiter = createRateLimiter({
  windowSec: 60,
  maxRequests: 30,
  keyPrefix: "refresh-ip",
  failClosed: true,
});

const passwordUpdateLimiter = createRateLimiter({
  windowSec: 60,
  maxRequests: 5,
  keyPrefix: "pwd-update",
  failClosed: true,
  keyGenerator: (req) => `${resolveClientIp(req)}:${req.user?.userId ?? "anon"}`,
});

authRouter.post(
  "/login",
  loginIpLimiter,
  loginLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const parseResult = loginSchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({ error: "Validation failed", details: parseResult.error.issues });
      return;
    }

    const { username, password } = parseResult.data;
    const pool = getDbPool();

    const [rows] = await pool.query<any[]>(
      "SELECT id, username, password_hash, role FROM users WHERE username = ? LIMIT 1",
      [username]
    );

    if (rows.length === 0) {
      res.status(401).json({ error: "Invalid username or password" });
      return;
    }

    const user = rows[0];
    let isValid = false;
    try {
      isValid = await argon2Semaphore.run(() => verifyPassword(user.password_hash, password));
    } catch (err) {
      if (err instanceof SemaphoreFullError) {
        res.status(503).json({ error: "Authentication service busy, please retry shortly" });
        return;
      }
      throw err;
    }

    if (!isValid) {
      res.status(401).json({ error: "Invalid username or password" });
      return;
    }

    const tokens = await generateTokens({
      userId: user.id,
      username: user.username,
      role: user.role,
    });

    setRefreshCookie(res, tokens.refreshToken, tokens.refreshExpiresSec);

    res.json({
      accessToken: tokens.accessToken,
      expiresIn: tokens.expiresIn,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
      },
    });
  }
);

authRouter.post(
  "/refresh",
  refreshLimiter,
  requireSameOriginCsrf,
  async (req: Request, res: Response): Promise<void> => {
    const providedToken = parseCookieToken(req.headers.cookie);

    if (!providedToken) {
      res.status(400).json({ error: "Validation failed: missing refresh token" });
      return;
    }

    try {
      const tokens = await rotateRefreshToken(providedToken);
      setRefreshCookie(res, tokens.refreshToken, tokens.refreshExpiresSec);

      res.json({
        accessToken: tokens.accessToken,
        expiresIn: tokens.expiresIn,
      });
    } catch (err: any) {
      clearRefreshCookies(res);
      res.status(401).json({ error: err.message || "Invalid refresh token" });
    }
  }
);

authRouter.post(
  "/logout",
  requireSameOriginCsrf,
  async (req: Request, res: Response): Promise<void> => {
    const cookieToken = parseCookieToken(req.headers.cookie);
    const token =
      typeof req.body?.refreshToken === "string" ? req.body.refreshToken : cookieToken;
    if (token && typeof token === "string") {
      const revokedUserId = await revokeRefreshToken(token);
      if (revokedUserId) {
        await revokeAllUserRefreshTokens(revokedUserId);
        await bumpUserSessionGen(revokedUserId);
        disconnectUserSockets(revokedUserId);
      }
    }
    clearRefreshCookies(res);
    res.json({ ok: true });
  }
);

authRouter.get("/me", authenticateToken, (req: Request, res: Response): void => {
  const user = req.user!;
  res.json({
    user: {
      id: user.userId,
      userId: user.userId,
      username: user.username,
      role: user.role,
    },
  });
});

authRouter.post(
  "/update-password",
  authenticateToken,
  requireRole("admin"),
  passwordUpdateLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const parseResult = updatePasswordSchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({ error: "Validation failed", details: parseResult.error.issues });
      return;
    }

    const newPassword = (parseResult.data.password ?? parseResult.data.newPassword)!;
    const { currentPassword } = parseResult.data;
    const user = req.user!;
    const userId = user.userId;
    const pool = getDbPool();

    const [rows] = await pool.query<any[]>(
      "SELECT password_hash FROM users WHERE id = ? LIMIT 1",
      [userId]
    );
    if (rows.length === 0) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    let isValid = false;
    let hashed = "";
    try {
      isValid = await argon2Semaphore.run(() =>
        verifyPassword(rows[0].password_hash, currentPassword)
      );
      if (isValid) {
        hashed = await argon2Semaphore.run(() => hashPassword(newPassword));
      }
    } catch (err) {
      if (err instanceof SemaphoreFullError) {
        res.status(503).json({ error: "Authentication service busy, please retry shortly" });
        return;
      }
      throw err;
    }

    if (!isValid) {
      res.status(401).json({ error: "Current password is invalid" });
      return;
    }

    await pool.query("UPDATE users SET password_hash = ? WHERE id = ?", [hashed, userId]);

    // Revoke all other sessions, stream tickets, and sockets, then issue a fresh token pair for this tab
    await revokeAllUserRefreshTokens(userId);
    await bumpUserSessionGen(userId);
    disconnectUserSockets(userId);

    const rotated = await generateTokens(user);
    setRefreshCookie(res, rotated.refreshToken, rotated.refreshExpiresSec);

    await systemConfigStore
      .recordAuditLog({
        user: user.username,
        action: "AUTH_PASSWORD_CHANGED",
        target: "Admin password updated and active sessions rotated",
        ip: resolveClientIp(req),
        status: "SUCCESS",
      })
      .catch(() => {});

    res.json({
      ok: true,
      accessToken: rotated.accessToken,
      expiresIn: rotated.expiresIn,
      message: "Password updated successfully",
    });
  }
);

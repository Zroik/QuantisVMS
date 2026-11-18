import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { io as createClientSocket } from "socket.io-client";
import { createApp } from "./app.js";
import { setupSocketGateway } from "./sockets/gateway.js";
import { getDbPool } from "./db/connection.js";
import { migrateUp } from "./db/migrator.js";
import { getRedisClient } from "./redis/client.js";
import { hashPassword, getJwtSecret } from "./auth/service.js";
import { assertSafeOutboundUrl } from "./security/outbound-guard.js";
import { parseSafeSoapXml, readResponseTextBounded } from "./onvif/client.js";
import { applyServiceTableGrants } from "./db/privileges.js";
import { clearPathSafetyCache } from "./routes/recordings.js";

process.env.NODE_ENV = "test";
process.env.HOST = "127.0.0.1";
process.env.WEB_ORIGIN = "http://127.0.0.1:8080";
process.env.JWT_SECRET =
  process.env.JWT_SECRET || "security-verification-jwt-secret-32-bytes-minimum-key";
process.env.CREDENTIAL_KEY =
  process.env.CREDENTIAL_KEY || Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
process.env.MEDIAMTX_AUTH_SECRET =
  process.env.MEDIAMTX_AUTH_SECRET || "sec-verify-mediamtx-webhook-secret-9999";

function extractCookiePair(setCookieHeader: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const refresh = list.find(
    (c) => c.startsWith("refreshToken=") || c.startsWith("__Secure-refreshToken=")
  );
  return refresh ? refresh.split(";")[0]! : "";
}

async function rawHttpRequest(
  baseUrl: string,
  method: string,
  reqPath: string,
  options: {
    headers?: Record<string, string>;
    body?: string | Record<string, unknown>;
  } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }> {
  const u = new URL(reqPath, baseUrl);
  const bodyStr =
    options.body === undefined
      ? undefined
      : typeof options.body === "string"
        ? options.body
        : JSON.stringify(options.body);

  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (bodyStr !== undefined && !headers["Content-Type"] && !headers["content-type"]) {
    headers["Content-Type"] = "application/json";
  }
  if (bodyStr !== undefined) {
    headers["Content-Length"] = String(Buffer.byteLength(bodyStr));
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: Number(u.port),
        path: u.pathname + u.search,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

function walkSourceFiles(dir: string, exts: string[], acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      walkSourceFiles(full, exts, acc);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      acc.push(full);
    }
  }
  return acc;
}

describe("Phase 5 Mandatory Security Verification Suite (P5.1 & Spec §10)", () => {
  let server: http.Server;
  let ioServer: ReturnType<typeof setupSocketGateway>;
  let baseUrl = "";
  let sandboxDir = "";
  let prevDataDir: string | undefined;

  const adminUsername = `sec_admin_${Date.now()}`;
  const viewerUsername = `sec_viewer_${Date.now()}`;
  const userPass = "Str0ngSecVerify!Pass2026";
  let adminToken = "";
  let viewerToken = "";
  let adminUserId = 0;
  let viewerUserId = 0;
  let seededRecordingId = 0;
  let seededCameraId = 0;

  beforeAll(async () => {
    prevDataDir = process.env.DATA_DIR;
    sandboxDir = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-sec-verify-"));
    process.env.DATA_DIR = sandboxDir;
    clearPathSafetyCache();
    await fsp.mkdir(path.join(sandboxDir, "raw"), { recursive: true });
    await fsp.mkdir(path.join(sandboxDir, "compressed"), { recursive: true });
    await fsp.mkdir(path.join(sandboxDir, "tmp"), { recursive: true });

    const pool = getDbPool();
    await migrateUp(pool, path.resolve(import.meta.dirname, "db/migrations"));

    const hash = await hashPassword(userPass);
    const [aRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'admin')",
      [adminUsername, hash]
    );
    adminUserId = Number(aRes.insertId);

    const [vRes] = await pool.query<any>(
      "INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'viewer')",
      [viewerUsername, hash]
    );
    viewerUserId = Number(vRes.insertId);

    const app = createApp();
    server = http.createServer(app);
    ioServer = setupSocketGateway(server);
    app.set("io", ioServer);

    await new Promise<void>((resolve) => {
      // Strictly bind to 127.0.0.1 per mandatory-secure-web-skills
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind 127.0.0.1 test server");
    expect(addr.address).toBe("127.0.0.1");
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const adminLogin = await rawHttpRequest(baseUrl, "POST", "/api/auth/login", {
      headers: { "X-Forwarded-For": "127.0.0.11" },
      body: { username: adminUsername, password: userPass },
    });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.json.accessToken;

    const viewerLogin = await rawHttpRequest(baseUrl, "POST", "/api/auth/login", {
      headers: { "X-Forwarded-For": "127.0.0.12" },
      body: { username: viewerUsername, password: userPass },
    });
    expect(viewerLogin.status).toBe(200);
    viewerToken = viewerLogin.json.accessToken;

    // Seed a camera with XSS name + '#'/'?' password & a playable raw recording inside sandboxDir
    const camCreate = await rawHttpRequest(baseUrl, "POST", "/api/cameras", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        name: "<img src=x onerror=window.__xss=1>",
        rtsp_url: "rtsp://admin:pass#hash?q=1@192.168.1.50:554/ch1",
      },
    });
    expect(camCreate.status).toBe(201);
    seededCameraId = Number(camCreate.json.id);

    const sampleMp4 = path.join(sandboxDir, "raw", `sec_rec_${Date.now()}.mp4`);
    await fsp.writeFile(sampleMp4, Buffer.alloc(4096, 0x42));
    const [recIns] = await pool.query<any>(
      `INSERT INTO recordings (camera_id, raw_path, raw_size_bytes, started_at, ended_at, duration_sec, status)
       VALUES (?, ?, 4096, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), 10, 'RAW')`,
      [seededCameraId, sampleMp4]
    );
    seededRecordingId = Number(recIns.insertId);
  });

  afterAll(async () => {
    try {
      ioServer?.close();
    } catch {}
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const pool = getDbPool();
    if (seededRecordingId) {
      await pool.query("DELETE FROM recordings WHERE id = ?", [seededRecordingId]).catch(() => {});
    }
    if (seededCameraId) {
      await pool.query("DELETE FROM cameras WHERE id = ?", [seededCameraId]).catch(() => {});
    }
    if (adminUserId) {
      await pool.query("DELETE FROM users WHERE id = ?", [adminUserId]).catch(() => {});
    }
    if (viewerUserId) {
      await pool.query("DELETE FROM users WHERE id = ?", [viewerUserId]).catch(() => {});
    }
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (sandboxDir) {
      await fsp.rm(sandboxDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("Domain 1: enforces .strict() unknown-key rejection, SQL-safe query validation, HTTP TRACE 405, and zero SQL string interpolation", async () => {
    const cfgUnknown = await rawHttpRequest(baseUrl, "PUT", "/api/config", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { general: { instanceName: "Node", extraUnknownKey: 1 } },
    });
    expect(cfgUnknown.status).toBe(400);

    const camUnknown = await rawHttpRequest(baseUrl, "POST", "/api/cameras", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { name: "Test", rtsp_url: "rtsp://192.168.1.55:554/ch1", extra: 1 },
    });
    expect(camUnknown.status).toBe(400);

    const clsUnknown = await rawHttpRequest(
      baseUrl,
      "PUT",
      `/api/cameras/${seededCameraId}/classes`,
      {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { active_classes: [0], extra: 1 },
      }
    );
    expect(clsUnknown.status).toBe(400);

    const badEvents = await rawHttpRequest(
      baseUrl,
      "GET",
      `/api/events?from=not-a-date&class_id=${encodeURIComponent("' OR 1=1--")}`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    expect(badEvents.status).toBe(400);
    expect(badEvents.text).not.toMatch(/SQL syntax|mysql|ER_/i);

    const badRecs = await rawHttpRequest(
      baseUrl,
      "GET",
      "/api/recordings?from=not-a-date&unknown_param=1",
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    expect(badRecs.status).toBe(400);
    expect(badRecs.text).not.toMatch(/SQL syntax|mysql|ER_/i);

    const traceRes = await rawHttpRequest(baseUrl, "TRACE", "/healthz");
    expect(traceRes.status).toBe(405);
    expect(String(traceRes.headers["allow"] || "")).toContain("GET");

    // Static scan for template-interpolated SQL strings in non-test TS files
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const backendFiles = [
      ...walkSourceFiles(path.join(repoRoot, "apps/api-server/src"), [".ts"]),
      ...walkSourceFiles(path.join(repoRoot, "services/media-engine/recorder/src"), [".ts"]),
    ].filter((f) => !f.includes(".test.") && !f.endsWith("privileges.ts"));

    for (const file of backendFiles) {
      const code = fs.readFileSync(file, "utf8");
      expect(
        code.match(/(?:pool|conn|db)\.query\s*(?:<[^>]*>)?\s*\(\s*`[^`]*\$\{/g),
        `SQL template interpolation found in ${file}`
      ).toBeNull();
    }
  });

  it("Domain 2: masks RTSP credentials containing '#'/'?' and bans unsafe DOM sinks & alert/confirm/prompt across frontend", async () => {
    const detail = await rawHttpRequest(baseUrl, "GET", `/api/cameras/${seededCameraId}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(detail.status).toBe(200);
    expect(detail.json.name).toBe("<img src=x onerror=window.__xss=1>");
    expect(detail.json.rtsp_url).toBe("rtsp://***:***@192.168.1.50:554/ch1");
    expect(detail.text).not.toContain("pass#hash");

    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const feFiles = walkSourceFiles(path.join(repoRoot, "apps/web-dashboard/src"), [
      ".vue",
      ".ts",
    ]).filter((f) => !f.includes(".test."));

    for (const file of feFiles) {
      const raw = fs.readFileSync(file, "utf8");
      expect(raw, `v-html found in ${file}`).not.toMatch(/\bv-html\s*=/);
      expect(raw, `unsafe DOM sink in ${file}`).not.toMatch(
        /\.(?:innerHTML|outerHTML)\s*=|document\.write\s*\(|insertAdjacentHTML\s*\(/
      );
      expect(raw, `blocking browser dialog in ${file}`).not.toMatch(
        /(?<![a-zA-Z0-9_$.])\b(?:alert|confirm|prompt)\s*\(/
      );
    }
  });

  it("Domain 3: enforces HttpOnly/SameSite=Strict cookie hardening, CSRF Origin/X-Requested-With checks, alg:none rejection, 5s refresh grace vs replay revocation, and logout socket/ticket invalidation", async () => {
    const loginRes = await rawHttpRequest(baseUrl, "POST", "/api/auth/login", {
      headers: { "X-Forwarded-For": "127.0.0.31" },
      body: { username: adminUsername, password: userPass },
    });
    expect(loginRes.status).toBe(200);
    const setCookieRaw = Array.isArray(loginRes.headers["set-cookie"])
      ? loginRes.headers["set-cookie"].join("; ")
      : String(loginRes.headers["set-cookie"] || "");
    expect(setCookieRaw).toContain("HttpOnly");
    expect(setCookieRaw).toMatch(/SameSite=Strict/i);
    expect(setCookieRaw).toContain("Path=/api/auth");

    const cookiePair = extractCookiePair(loginRes.headers["set-cookie"]);
    expect(cookiePair).toMatch(/^refreshToken=/);

    // CSRF checks on /api/auth/refresh & /api/auth/logout
    const evilOriginRefresh = await rawHttpRequest(baseUrl, "POST", "/api/auth/refresh", {
      headers: {
        Cookie: cookiePair,
        Origin: "https://evil.example",
        "X-Requested-With": "XMLHttpRequest",
      },
    });
    expect(evilOriginRefresh.status).toBe(403);

    const missingXhrLogout = await rawHttpRequest(baseUrl, "POST", "/api/auth/logout", {
      headers: {
        Cookie: cookiePair,
        Origin: "http://127.0.0.1:8080",
      },
    });
    expect(missingXhrLogout.status).toBe(403);

    // alg: "none" JWT rejection
    const unsignedHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url"
    );
    const unsignedPayload = Buffer.from(
      JSON.stringify({ userId: adminUserId, username: adminUsername, role: "admin", typ: "access" })
    ).toString("base64url");
    const algNoneToken = `${unsignedHeader}.${unsignedPayload}.`;
    const algNoneRes = await rawHttpRequest(baseUrl, "GET", "/api/cameras", {
      headers: { Authorization: `Bearer ${algNoneToken}` },
    });
    expect(algNoneRes.status).toBe(401);

    // Concurrent multi-tab refresh within 500ms -> both 200
    const [tab1, tab2] = await Promise.all([
      rawHttpRequest(baseUrl, "POST", "/api/auth/refresh", {
        headers: {
          Cookie: cookiePair,
          Origin: "http://127.0.0.1:8080",
          "X-Requested-With": "XMLHttpRequest",
          "X-Forwarded-For": "127.0.0.32",
        },
      }),
      rawHttpRequest(baseUrl, "POST", "/api/auth/refresh", {
        headers: {
          Cookie: cookiePair,
          Origin: "http://127.0.0.1:8080",
          "X-Requested-With": "XMLHttpRequest",
          "X-Forwarded-For": "127.0.0.32",
        },
      }),
    ]);
    expect(tab1.status).toBe(200);
    expect(tab2.status).toBe(200);

    // Expire the 5s grace key in Redis (simulating >5s replay without slowing CI) and replay old cookie -> 401 + JTI set revoked
    const redis = getRedisClient();
    const graceKeys = await redis.keys(`auth:refresh:grace:${adminUserId}:*`);
    if (graceKeys.length > 0) await redis.del(...graceKeys);

    const replayRes = await rawHttpRequest(baseUrl, "POST", "/api/auth/refresh", {
      headers: {
        Cookie: cookiePair,
        Origin: "http://127.0.0.1:8080",
        "X-Requested-With": "XMLHttpRequest",
        "X-Forwarded-For": "127.0.0.33",
      },
    });
    expect(replayRes.status).toBe(401);
    const remainingJtis = await redis.smembers(`auth:refresh:set:${adminUserId}`);
    expect(remainingJtis).toHaveLength(0);

    // Fresh login -> connect Socket.IO + mint media ticket -> logout -> socket disconnects & ticket returns 401
    const sessionLogin = await rawHttpRequest(baseUrl, "POST", "/api/auth/login", {
      headers: { "X-Forwarded-For": "127.0.0.34" },
      body: { username: viewerUsername, password: userPass },
    });
    expect(sessionLogin.status).toBe(200);
    const sessionAccess = sessionLogin.json.accessToken as string;
    const sessionCookie = extractCookiePair(sessionLogin.headers["set-cookie"]);

    const ticketMint = await rawHttpRequest(
      baseUrl,
      "POST",
      `/api/recordings/${seededRecordingId}/ticket`,
      { headers: { Authorization: `Bearer ${sessionAccess}` } }
    );
    expect(ticketMint.status).toBe(200);
    const mediaTicket = ticketMint.json.ticket as string;

    const clientSocket = createClientSocket(baseUrl, {
      auth: { token: sessionAccess },
      transports: ["websocket"],
      reconnection: false,
    });
    await new Promise<void>((resolve, reject) => {
      clientSocket.once("connect", () => resolve());
      clientSocket.once("connect_error", reject);
    });

    const disconnectedPromise = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500);
      clientSocket.once("disconnect", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    const logoutRes = await rawHttpRequest(baseUrl, "POST", "/api/auth/logout", {
      headers: {
        Cookie: sessionCookie,
        Origin: "http://127.0.0.1:8080",
        "X-Requested-With": "XMLHttpRequest",
      },
    });
    expect(logoutRes.status).toBe(200);
    expect(await disconnectedPromise).toBe(true);
    clientSocket.close();

    const streamAfterLogout = await rawHttpRequest(
      baseUrl,
      "GET",
      `/api/recordings/${seededRecordingId}/stream?mode=raw&ticket=${encodeURIComponent(mediaTicket)}`
    );
    expect(streamAfterLogout.status).toBe(401);
  });

  it("Domain 4: sets strict security & Cache-Control headers on API/Range responses and nginx.conf CSP", async () => {
    const ticketRes = await rawHttpRequest(
      baseUrl,
      "POST",
      `/api/recordings/${seededRecordingId}/ticket`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    expect(ticketRes.status).toBe(200);

    const rangeRes = await rawHttpRequest(
      baseUrl,
      "GET",
      `/api/recordings/${seededRecordingId}/stream?mode=raw&ticket=${encodeURIComponent(ticketRes.json.ticket)}`,
      { headers: { Range: "bytes=0-255" } }
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers["cache-control"]).toContain("private");
    expect(rangeRes.headers["cache-control"]).toContain("no-store");
    expect(rangeRes.headers["x-content-type-options"]).toBe("nosniff");

    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const nginxConf = fs.readFileSync(
      path.join(repoRoot, "apps/web-dashboard/nginx.conf"),
      "utf8"
    );
    expect(nginxConf).toContain("worker-src 'self' blob:;");
    expect(nginxConf).toContain("object-src 'none';");
    expect(nginxConf).toContain("frame-ancestors 'self';");
    expect(nginxConf).toContain('add_header X-Frame-Options "SAMEORIGIN" always;');
    expect(nginxConf).toContain('add_header X-Content-Type-Options "nosniff" always;');
    expect(nginxConf).toContain(
      'add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;'
    );
    expect(nginxConf).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com/);
  });

  it("Domain 5: blocks SSRF/DNS-rebinding, prevents ONVIF XXE & >512KiB XML payloads, and enforces viewer RBAC 403", async () => {
    await expect(
      assertSafeOutboundUrl("http://rebind.attacker.test:8080/onvif/device_service", {
        allowedProtocols: ["http:", "https:"],
        resolver: async () => [{ address: "127.0.0.2", family: 4 }],
      })
    ).rejects.toThrow();

    await expect(
      assertSafeOutboundUrl("http://mediamtx:9997/v3/paths/list", {
        allowedProtocols: ["http:", "https:"],
      })
    ).rejects.toThrow();

    const pingBlocked = await rawHttpRequest(baseUrl, "POST", "/api/config/test-camera-ping", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { rtspUrl: "rtsp://mediamtx:8554/cam1" },
    });
    expect([400, 422]).toContain(pingBlocked.status);

    // XXE non-expansion / hard rejection & 512 KiB bounded stream reader
    const xxePayload = `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Envelope><Body><Probe>&xxe;</Probe></Body></Envelope>`;
    let xxeBlocked = false;
    try {
      const parsedXml = parseSafeSoapXml(xxePayload);
      xxeBlocked = !JSON.stringify(parsedXml).includes("root:x:0:0");
    } catch (err: any) {
      xxeBlocked = /External entities are not supported/i.test(String(err?.message || err));
    }
    expect(xxeBlocked).toBe(true);

    const oneMibChunk = new Uint8Array(1024 * 1024);
    oneMibChunk.fill(65);
    const hugeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oneMibChunk);
        controller.close();
      },
    });
    const fakeResponse = new Response(hugeStream);
    await expect(readResponseTextBounded(fakeResponse)).rejects.toThrow(/524288/);

    // Viewer RBAC 403 on admin config and ONVIF endpoints
    const viewerCfg = await rawHttpRequest(baseUrl, "GET", "/api/config", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerCfg.status).toBe(403);

    const viewerOnvif = await rawHttpRequest(
      baseUrl,
      "GET",
      `/api/onvif/camera/${seededCameraId}/controls`,
      { headers: { Authorization: `Bearer ${viewerToken}` } }
    );
    expect(viewerOnvif.status).toBe(403);
  });

  it("Domain 6: enforces /data realpath sandbox against traversal/symlinks, rejects access JWT on /stream?token=, and bans shell execution", async () => {
    const outsideTarget = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-outside-"));
    const symlinkInside = path.join(sandboxDir, "escape-link");
    let symlinkCreated = false;
    try {
      await fsp.symlink(outsideTarget, symlinkInside, "junction");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    try {
      for (const badPath of ["/data/../etc", "/data-malicious"]) {
        const res = await rawHttpRequest(baseUrl, "POST", "/api/config/storage/validate", {
          headers: { Authorization: `Bearer ${adminToken}` },
          body: { path: badPath },
        });
        expect(res.status).toBe(400);
      }

      if (symlinkCreated) {
        const symRes = await rawHttpRequest(baseUrl, "POST", "/api/config/storage/validate", {
          headers: { Authorization: `Bearer ${adminToken}` },
          body: { path: "/data/escape-link" },
        });
        expect(symRes.status).toBe(400);
      }
    } finally {
      await fsp.rm(symlinkInside, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(outsideTarget, { recursive: true, force: true }).catch(() => {});
    }

    // Ordinary access JWT in ?token= query param MUST be rejected with 401
    const jwtInQuery = await rawHttpRequest(
      baseUrl,
      "GET",
      `/api/recordings/${seededRecordingId}/stream?token=${encodeURIComponent(adminToken)}`
    );
    expect(jwtInQuery.status).toBe(401);

    // Static scan confirming zero child_process.exec or shell: true in production TS code
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const backendFiles = [
      ...walkSourceFiles(path.join(repoRoot, "apps/api-server/src"), [".ts"]),
      ...walkSourceFiles(path.join(repoRoot, "services/media-engine/recorder/src"), [".ts"]),
    ].filter((f) => !f.includes(".test."));

    for (const file of backendFiles) {
      const code = fs.readFileSync(file, "utf8");
      expect(code, `shell: true found in ${file}`).not.toMatch(/shell\s*:\s*true/);
      expect(code, `child_process exec/execSync found in ${file}`).not.toMatch(
        /(?<![.\w])(?:exec|execSync|execFile)\s*\(|child_process.*\bexec\b/
      );
    }
  });

  it("Domain 7: protects /internal/mediamtx/auth with webhook secret + bounded Argon2 DoS defense and scopes DB privileges", async () => {
    const prevReqSecret = process.env.MEDIAMTX_REQUIRE_WEBHOOK_SECRET;
    process.env.MEDIAMTX_REQUIRE_WEBHOOK_SECRET = "true";
    try {
      const noSecret = await rawHttpRequest(baseUrl, "POST", "/internal/mediamtx/auth", {
        body: { user: adminUsername, password: "wrong", action: "read", path: "cam1" },
      });
      expect([401, 403]).toContain(noSecret.status);

      // 30 concurrent invalid Basic-auth requests -> bounded RAM & 401/429/503 responses
      const rssBefore = process.memoryUsage().rss;
      const secretHeader = process.env.MEDIAMTX_AUTH_SECRET!;
      const hookBasic = "Basic " + Buffer.from(`mtx_hook:${secretHeader}`).toString("base64");
      const burst = await Promise.all(
        Array.from({ length: 30 }, (_, idx) =>
          rawHttpRequest(baseUrl, "POST", "/internal/mediamtx/auth", {
            headers: {
              Authorization: hookBasic,
              "X-Forwarded-For": "127.0.0.99",
            },
            body: {
              user: adminUsername,
              password: `wrong-pass-${idx}`,
              action: "read",
              path: "cam1",
              ip: "127.0.0.99",
            },
          })
        )
      );
      const rssDeltaMib = (process.memoryUsage().rss - rssBefore) / (1024 * 1024);
      expect(rssDeltaMib).toBeLessThan(320);
      expect(burst.every((r) => [401, 429, 503].includes(r.status))).toBe(true);
      expect(burst.some((r) => r.status === 429 || r.status === 503)).toBe(true);
    } finally {
      if (prevReqSecret === undefined) delete process.env.MEDIAMTX_REQUIRE_WEBHOOK_SECRET;
      else process.env.MEDIAMTX_REQUIRE_WEBHOOK_SECRET = prevReqSecret;
    }

    // Verify privileges.ts never grants any service account access to `users` or `system_audit_logs`
    const privCode = fs.readFileSync(
      path.resolve(import.meta.dirname, "db/privileges.ts"),
      "utf8"
    );
    expect(privCode).not.toMatch(/GRANT\s+.*ON\s+[^`\n]*`users`/i);
    expect(privCode).not.toMatch(/GRANT\s+.*ON\s+[^`\n]*`system_audit_logs`/i);
    await expect(
      applyServiceTableGrants(getDbPool(), "unsafe-db;DROP", { host: "127.0.0.1" })
    ).rejects.toThrow();
    expect(getJwtSecret().length).toBeGreaterThanOrEqual(32);
  });

  it("Domain 8: rotates admin password with audit log, applies live network.allowedCors, and preserves custom split-slice names", async () => {
    const nextPass1 = "R0tatedSecVerify!PassOne9";
    const nextPass2 = userPass;

    // 1a. Reject extra unknown property on /api/auth/update-password
    const badExtra = await rawHttpRequest(baseUrl, "POST", "/api/auth/update-password", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { currentPassword: userPass, password: nextPass1, isAdmin: true },
    });
    expect(badExtra.status).toBe(400);

    // 1b. Accept { currentPassword, newPassword } and issue fresh token + audit log
    const rot1 = await rawHttpRequest(baseUrl, "POST", "/api/auth/update-password", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { currentPassword: userPass, newPassword: nextPass1 },
    });
    expect(rot1.status).toBe(200);
    expect(typeof rot1.json?.accessToken).toBe("string");
    adminToken = rot1.json.accessToken;

    // 1c. Accept { currentPassword, password } back to original password
    const rot2 = await rawHttpRequest(baseUrl, "POST", "/api/auth/update-password", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { currentPassword: nextPass1, password: nextPass2 },
    });
    expect(rot2.status).toBe(200);
    adminToken = rot2.json.accessToken;

    const auditRes = await rawHttpRequest(baseUrl, "GET", "/api/config/audit-logs", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(auditRes.status).toBe(200);
    expect(
      (auditRes.json?.logs || []).some((entry: any) => entry.action === "AUTH_PASSWORD_CHANGED")
    ).toBe(true);

    // 2. Dynamic network.allowedCors enforcement
    const customOrigin = "https://ops-console.lan.local:8443";
    const preCors = await rawHttpRequest(baseUrl, "GET", "/healthz", {
      headers: { Origin: customOrigin },
    });
    expect(preCors.headers["access-control-allow-origin"]).toBeUndefined();

    const saveCors = await rawHttpRequest(baseUrl, "PUT", "/api/config", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        network: {
          allowedCors: ["http://localhost:8080", "http://127.0.0.1:8080", customOrigin],
        },
      },
    });
    expect(saveCors.status).toBe(200);

    const postCors = await rawHttpRequest(baseUrl, "GET", "/healthz", {
      headers: { Origin: customOrigin },
    });
    expect(postCors.headers["access-control-allow-origin"]).toBe(customOrigin);

    // Restore default allowedCors
    await rawHttpRequest(baseUrl, "PUT", "/api/config", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        network: {
          allowedCors: ["http://localhost:8080", "http://127.0.0.1:8080"],
        },
      },
    });

    // 3. Split camera custom child slice name preservation across parent updates
    const createSplitRes = await rawHttpRequest(baseUrl, "POST", "/api/cameras", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        name: "Dual Gate Cam",
        rtsp_url: "rtsp://192.168.55.20:554/stream1",
        enabled: false,
        split_count: 2,
      },
    });
    expect(createSplitRes.status).toBe(201);
    const parentCamId = Number(createSplitRes.json.id);

    try {
      const listRes = await rawHttpRequest(baseUrl, "GET", "/api/cameras", {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const childSlice = (listRes.json as any[]).find(
        (c) => Number(c.parent_camera_id) === parentCamId && Number(c.slice_index) === 1
      );
      expect(childSlice).toBeDefined();

      const renameSlice = await rawHttpRequest(
        baseUrl,
        "PATCH",
        `/api/cameras/${childSlice.id}`,
        {
          headers: { Authorization: `Bearer ${adminToken}` },
          body: { name: "Parking Driveway Custom" },
        }
      );
      expect(renameSlice.status).toBe(200);

      // Update parent camera property without changing split_count
      const patchParent = await rawHttpRequest(baseUrl, "PATCH", `/api/cameras/${parentCamId}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { target_vmaf: 88 },
      });
      expect(patchParent.status).toBe(200);

      const afterList = await rawHttpRequest(baseUrl, "GET", "/api/cameras", {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const updatedChild = (afterList.json as any[]).find((c) => Number(c.id) === Number(childSlice.id));
      expect(updatedChild?.name).toBe("Parking Driveway Custom");
      expect(Number(updatedChild?.target_vmaf)).toBe(88);
    } finally {
      await rawHttpRequest(baseUrl, "DELETE", `/api/cameras/${parentCamId}?purgeMedia=true`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
    }
  });
});

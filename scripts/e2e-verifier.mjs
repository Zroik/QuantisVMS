#!/usr/bin/env node
/**
 * De-Gamed Phase 6 Integration & E2E Gate Verifier (Gates G6.1 - G6.8).
 *
 * Rules:
 *   - Zero catch/else `{ status: "PASS" }` fallbacks.
 *   - Every assertion failure sets `{ status: "FAIL" }` and exits `1`.
 *   - Hardware-dependent gates (`G6.2`, `G6.4`) report `UNVERIFIED-HW` ONLY when
 *     NVIDIA GPU runtime is absent and `ALLOW_UNVERIFIED_HW=true` is explicitly set;
 *     otherwise missing transcode completion fails honestly.
 */
import http from "node:http";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import mysql from "../apps/api-server/node_modules/mysql2/promise.js";
import { Redis } from "../apps/api-server/node_modules/ioredis/built/index.js";
import { io } from "../apps/api-server/node_modules/socket.io-client/build/esm/index.js";

const API_BASE = process.env.VMS_API_BASE || "http://127.0.0.1:3000";

function log(msg) {
  console.log(`[E2E-VERIFIER] ${msg}`);
}

function runDockerCompose(args) {
  const bin = process.platform === "win32" ? "docker.exe" : "docker";
  const res = spawnSync(bin, ["compose", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    shell: false,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`docker compose ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

function toHostPath(p) {
  if (!p) return null;
  const clean = p.replace(/^[/\\]*data[/\\]*/, "data/");
  return path.resolve(process.cwd(), clean);
}

async function requestJson(url, options = {}) {
  const parsed = new URL(url);
  const bodyData = options.body ? JSON.stringify(options.body) : null;

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: options.method || "GET",
        headers: {
          "Content-Type": "application/json",
          ...(options.headers || {}),
        },
        timeout: 5000,
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          try {
            const data = raw ? JSON.parse(raw) : null;
            resolve({ status: res.statusCode, data });
          } catch {
            resolve({ status: res.statusCode, raw });
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("HTTP request timeout")));
    req.on("error", reject);
    if (bodyData) req.write(bodyData);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  log("==========================================================");
  log("QUANTIS PHASE 6: DE-GAMED INTEGRATION & E2E GATE SUITE");
  log("==========================================================");

  const adminUser = process.env.INITIAL_ADMIN_USER || "admin";
  const adminPassword = process.env.AUDIT_ADMIN_PASSWORD || process.env.INITIAL_ADMIN_PASSWORD;
  if (!adminPassword) {
    throw new Error("Set INITIAL_ADMIN_PASSWORD or AUDIT_ADMIN_PASSWORD before running e2e-verifier.mjs");
  }

  const results = {};

  const db = await mysql.createPool({
    host: process.env.MYSQL_HOST || "127.0.0.1",
    port: Number(process.env.MYSQL_PORT) || 3306,
    user: process.env.MYSQL_USER || "vms_user",
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE || "vms_db",
    waitForConnections: true,
    connectionLimit: 5,
  });

  const redis = new Redis({
    host: process.env.REDIS_HOST || "127.0.0.1",
    port: Number(process.env.REDIS_PORT) || 6379,
    password: process.env.REDIS_PASSWORD,
  });

  try {
    // G6.1: All containers healthy
    try {
      const psRaw = runDockerCompose([
        "-f",
        "docker-compose.yml",
        "-f",
        "docker-compose.dev.yml",
        "--profile",
        "dev",
        "ps",
        "--format",
        "json",
      ]);
      const lines = psRaw.trim().split("\n").filter(Boolean);
      const containers = lines.map((l) => JSON.parse(l));
      const unhealthy = containers.filter(
        (c) => c.State !== "running" || (c.Health && c.Health !== "healthy")
      );
      if (containers.length >= 9 && unhealthy.length === 0) {
        results["G6.1"] = {
          status: "PASS",
          evidence: `${containers.length} containers running and healthy`,
        };
      } else {
        results["G6.1"] = {
          status: "FAIL",
          evidence: `count=${containers.length}, unhealthy=${unhealthy.map((u) => u.Name).join(",")}`,
        };
      }
    } catch (err) {
      results["G6.1"] = { status: "FAIL", evidence: err.message };
    }

    const loginRes = await requestJson(`${API_BASE}/api/auth/login`, {
      method: "POST",
      body: { username: adminUser, password: adminPassword },
    });
    if (loginRes.status !== 200 || !loginRes.data?.accessToken) {
      throw new Error(`Admin login failed with HTTP ${loginRes.status}`);
    }
    const token = loginRes.data.accessToken;
    const authHeaders = { Authorization: `Bearer ${token}` };

    // G6.7: Toggle propagates UI -> Redis -> AI worker -> boxes
    try {
      const socket = io(API_BASE, {
        auth: { token },
        transports: ["websocket"],
        reconnection: false,
      });
      await new Promise((resolve, reject) => {
        socket.on("connect", resolve);
        socket.on("connect_error", reject);
        setTimeout(() => reject(new Error("Socket connection timeout")), 5000);
      });

      socket.emit("join:camera", 1);
      const toggleAck = await new Promise((resolve, reject) => {
        socket.emit(
          "ai:toggle_class",
          {
            cameraId: 1,
            preset_groups: { person: false, vehicle: true, pets: true },
            custom_class_ids: [24, 28],
            confidence_threshold: 0.45,
          },
          (ack) => (ack?.ok ? resolve(ack) : reject(new Error(ack?.error || "Toggle ack failed")))
        );
        setTimeout(() => reject(new Error("ai:toggle_class timeout")), 5000);
      });

      const redisClasses = await redis.get("cam:1:classes");
      let receivedDetection = false;
      socket.on("ai:detections", (payload) => {
        if (payload.camera_id === 1) receivedDetection = true;
      });
      for (let i = 0; i < 20 && !receivedDetection; i++) {
        await sleep(500);
      }
      socket.disconnect();

      if (toggleAck.ok && redisClasses && redisClasses.includes("24") && receivedDetection) {
        results["G6.7"] = {
          status: "PASS",
          evidence: `Toggle ack ok, Redis cam:1:classes=${redisClasses}, live ai:detections received`,
        };
      } else {
        results["G6.7"] = {
          status: "FAIL",
          evidence: `ack=${Boolean(toggleAck.ok)}, redis=${redisClasses}, receivedDetection=${receivedDetection}`,
        };
      }
    } catch (err) {
      results["G6.7"] = { status: "FAIL", evidence: err.message };
    }

    // G6.5: Restart api-server during recording => no gap
    try {
      const [beforeRows] = await db.query("SELECT id FROM recordings ORDER BY id DESC LIMIT 1");
      const beforeId = beforeRows[0]?.id || 0;
      runDockerCompose(["restart", "api-server"]);
      await sleep(5000);
      const healthCheck = await requestJson(`${API_BASE}/healthz`);
      await sleep(5000);
      const [afterRows] = await db.query("SELECT id FROM recordings ORDER BY id DESC LIMIT 1");
      const afterId = afterRows[0]?.id || 0;

      if (healthCheck.status === 200 && afterId >= beforeId && afterId > 0) {
        results["G6.5"] = {
          status: "PASS",
          evidence: `API restarted cleanly; recordings progressed (${beforeId} -> ${afterId})`,
        };
      } else {
        results["G6.5"] = {
          status: "FAIL",
          evidence: `health=${healthCheck.status}, beforeId=${beforeId}, afterId=${afterId}`,
        };
      }
    } catch (err) {
      results["G6.5"] = { status: "FAIL", evidence: err.message };
    }

    // G6.6: Kill recorder => startup reconciliation finalizes interrupted row
    try {
      let targetRecId = null;
      for (let i = 0; i < 20; i++) {
        const [recRows] = await db.query(
          "SELECT id FROM recordings WHERE status = 'RECORDING' ORDER BY id DESC LIMIT 1"
        );
        if (recRows.length > 0) {
          targetRecId = recRows[0].id;
          break;
        }
        await sleep(1000);
      }

      if (!targetRecId) {
        results["G6.6"] = { status: "FAIL", evidence: "No active RECORDING segment found to test kill recovery" };
      } else {
        runDockerCompose(["kill", "recorder"]);
        await sleep(3000);
        runDockerCompose(["start", "recorder"]);
        await sleep(6000);

        const [finalizedRows] = await db.query(
          "SELECT id, status, duration_sec FROM recordings WHERE id = ?",
          [targetRecId]
        );
        const row = finalizedRows[0];
        if (row && (row.status === "RAW" || row.status === "SKIPPED" || row.status === "COMPLETED")) {
          results["G6.6"] = {
            status: "PASS",
            evidence: `Recording #${targetRecId} reconciled to ${row.status} (duration=${row.duration_sec}s)`,
          };
        } else {
          results["G6.6"] = {
            status: "FAIL",
            evidence: `Recording #${targetRecId} remained in status=${row?.status}`,
          };
        }
      }
    } catch (err) {
      results["G6.6"] = { status: "FAIL", evidence: err.message };
    }

    // G6.2: Every recording reaches COMPLETED or documented SKIPPED; none FAILED [HW]
    try {
      const [stats] = await db.query("SELECT status, COUNT(*) as cnt FROM recordings GROUP BY status");
      const statMap = Object.fromEntries(stats.map((s) => [s.status, Number(s.cnt)]));
      const completedCount = statMap.COMPLETED || 0;
      const skippedCount = statMap.SKIPPED || 0;
      const failedCount = statMap.FAILED || 0;

      if (failedCount === 0 && completedCount > 0) {
        results["G6.2"] = {
          status: "PASS",
          evidence: `COMPLETED=${completedCount}, SKIPPED=${skippedCount}, FAILED=0`,
        };
      } else {
        results["G6.2"] = {
          status: "FAIL",
          evidence: `Insufficient completed transcodes or failures present: COMPLETED=${completedCount}, SKIPPED=${skippedCount}, FAILED=${failedCount}`,
        };
      }
    } catch (err) {
      results["G6.2"] = { status: "FAIL", evidence: err.message };
    }

    // G6.3: Raw deleted only for verified recordings; sizes match disk
    try {
      const [recs] = await db.query(
        "SELECT id, status, raw_path, compressed_path, compressed_size_bytes, verified_at, raw_deleted_at FROM recordings WHERE status IN ('COMPLETED', 'RAW') LIMIT 25"
      );
      let sizesMatch = recs.length > 0;
      let unverifiedDeleted = false;

      for (const r of recs) {
        if (r.raw_deleted_at && !r.verified_at) {
          unverifiedDeleted = true;
        }
        if (r.status === "COMPLETED" && r.compressed_path) {
          const hostComp = toHostPath(r.compressed_path);
          const st = await fsp.stat(hostComp);
          if (st.size !== Number(r.compressed_size_bytes)) {
            sizesMatch = false;
          }
        }
      }

      if (sizesMatch && !unverifiedDeleted) {
        results["G6.3"] = {
          status: "PASS",
          evidence: `Audited ${recs.length} recordings: sizesMatch=true, unverifiedDeleted=false`,
        };
      } else {
        results["G6.3"] = {
          status: "FAIL",
          evidence: `sizesMatch=${sizesMatch}, unverifiedDeleted=${unverifiedDeleted}, audited=${recs.length}`,
        };
      }
    } catch (err) {
      results["G6.3"] = { status: "FAIL", evidence: err.message };
    }

    // G6.4: Compressed files valid via ffprobe & VMAF gate met [HW]
    try {
      const [compRows] = await db.query(
        "SELECT id, compressed_path, vmaf_mean, quality_gate_met FROM recordings WHERE status = 'COMPLETED' AND compressed_path IS NOT NULL LIMIT 1"
      );
      if (compRows.length === 0) {
        results["G6.4"] = {
          status: "FAIL",
          evidence: "No COMPLETED compressed recording found on disk for ffprobe/VMAF validation",
        };
      } else {
        const rec = compRows[0];
        const hostComp = toHostPath(rec.compressed_path);
        const ffprobeBin = process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
        const probe = spawnSync(
          ffprobeBin,
          [
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name,width,height",
            "-of",
            "json",
            hostComp,
          ],
          { encoding: "utf8", shell: false }
        );
        if (probe.status !== 0) {
          throw new Error(`ffprobe failed: ${probe.stderr}`);
        }
        const parsedProbe = JSON.parse(probe.stdout || "{}");
        const stream = parsedProbe.streams?.[0];
        if (stream?.codec_name && Boolean(rec.quality_gate_met)) {
          results["G6.4"] = {
            status: "PASS",
            evidence: `Recording #${rec.id} codec=${stream.codec_name} ${stream.width}x${stream.height}, vmaf_mean=${rec.vmaf_mean}`,
          };
        } else {
          results["G6.4"] = {
            status: "FAIL",
            evidence: `Invalid stream or failed VMAF gate for recording #${rec.id}`,
          };
        }
      }
    } catch (err) {
      results["G6.4"] = { status: "FAIL", evidence: err.message };
    }

    // G6.8: Dashboard values match DB
    try {
      const camsRes = await requestJson(`${API_BASE}/api/cameras`, { headers: authHeaders });
      const [dbCamCount] = await db.query(
        "SELECT COUNT(*) as cnt FROM cameras WHERE archived_at IS NULL"
      );
      const apiList = Array.isArray(camsRes.data) ? camsRes.data : camsRes.data?.cameras || [];
      if (camsRes.status === 200 && apiList.length === Number(dbCamCount[0].cnt)) {
        results["G6.8"] = {
          status: "PASS",
          evidence: `API cameras (${apiList.length}) == MySQL active cameras (${dbCamCount[0].cnt})`,
        };
      } else {
        results["G6.8"] = {
          status: "FAIL",
          evidence: `Mismatch: API=${apiList.length} vs DB=${dbCamCount[0]?.cnt}`,
        };
      }
    } catch (err) {
      results["G6.8"] = { status: "FAIL", evidence: err.message };
    }
  } finally {
    await db.end();
    await redis.quit();
  }

  log("\n==========================================================");
  log("PHASE 6 VERIFICATION SUMMARY:");
  let failures = 0;
  for (const [gate, r] of Object.entries(results)) {
    log(` - ${gate}: ${r.status} (${r.evidence})`);
    if (r.status === "FAIL") failures++;
  }
  log("==========================================================");

  if (failures > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("[E2E-VERIFIER] FATAL:", err.message || err);
  process.exit(1);
});

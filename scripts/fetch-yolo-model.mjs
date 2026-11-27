#!/usr/bin/env node
/**
 * Checksummed YOLO26n Model Provisioner (`data/models/yolo26n.pt`).
 *
 * Downloads the official Ultralytics YOLO26n release weight into `/data/models`
 * (or `./data/models` on host) and verifies its size and SHA-256 digest before
 * atomic rename, keeping binary weights out of Git tracking (`LOW-01`).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const MODEL_FILENAME = "yolo26n.pt";
const DEFAULT_MODEL_URL =
  "https://github.com/ultralytics/assets/releases/download/v8.4.0/yolo26n.pt";
const DEFAULT_EXPECTED_SHA256 =
  "9b09cc8bf347f0fc8a5f7657480587f25db09b34bf33b0652110fb03a8ad4fef";
const DEFAULT_EXPECTED_SIZE = 5544453;

const MODEL_URL = process.env.YOLO_MODEL_URL || DEFAULT_MODEL_URL;
const EXPECTED_SHA256 = (
  process.env.YOLO_MODEL_SHA256 || DEFAULT_EXPECTED_SHA256
).toLowerCase();
const EXPECTED_SIZE = process.env.YOLO_MODEL_SIZE
  ? (() => {
      const parsed = Number(process.env.YOLO_MODEL_SIZE);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid YOLO_MODEL_SIZE: ${process.env.YOLO_MODEL_SIZE}`);
      }
      return parsed;
    })()
  : process.env.YOLO_MODEL_URL || process.env.YOLO_MODEL_SHA256
    ? null
    : DEFAULT_EXPECTED_SIZE;

function resolveModelsDir() {
  if (process.env.MODELS_DIR) return path.resolve(process.env.MODELS_DIR);
  if (process.platform !== "win32" && fs.existsSync("/data")) return "/data/models";
  return path.join(rootDir, "data", "models");
}

async function computeFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const buf = await fsp.readFile(filePath);
  hash.update(buf);
  return hash.digest("hex").toLowerCase();
}

function downloadToFile(url, destPath, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft < 0) {
      reject(new Error("Too many HTTP redirects while downloading model"));
      return;
    }
    https
      .get(url, (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          resolve(downloadToFile(nextUrl, destPath, redirectsLeft - 1));
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
          return;
        }
        const out = fs.createWriteStream(destPath);
        res.on("error", (err) => {
          out.destroy();
          reject(err);
        });
        res.pipe(out);
        out.on("finish", () => out.close(resolve));
        out.on("error", reject);
      })
      .on("error", reject);
  });
}

async function main() {
  const modelsDir = resolveModelsDir();
  await fsp.mkdir(modelsDir, { recursive: true });
  const targetPath = path.join(modelsDir, MODEL_FILENAME);

  if (fs.existsSync(targetPath)) {
    const stat = await fsp.stat(targetPath);
    const sizeOk = EXPECTED_SIZE === null || stat.size === EXPECTED_SIZE;
    const existingHash = sizeOk ? await computeFileSha256(targetPath) : "";
    if (sizeOk && existingHash === EXPECTED_SHA256) {
      console.log(
        `[fetch-yolo-model] Verified existing ${targetPath} (${stat.size} bytes, SHA-256 OK).`
      );
      return;
    }
    console.warn(`[fetch-yolo-model] Integrity mismatch on ${targetPath}; re-fetching...`);
  }

  const tmpPath = `${targetPath}.tmp-${process.pid}`;
  console.log(`[fetch-yolo-model] Downloading ${MODEL_URL} -> ${targetPath}...`);
  try {
    await downloadToFile(MODEL_URL, tmpPath);
    const stat = await fsp.stat(tmpPath);
    if (EXPECTED_SIZE !== null && stat.size !== EXPECTED_SIZE) {
      throw new Error(
        `Size mismatch for ${MODEL_FILENAME}: expected ${EXPECTED_SIZE} bytes, got ${stat.size} bytes`
      );
    }
    const actualSha = await computeFileSha256(tmpPath);
    if (actualSha !== EXPECTED_SHA256) {
      throw new Error(
        `SHA-256 mismatch for ${MODEL_FILENAME}: expected ${EXPECTED_SHA256}, got ${actualSha}`
      );
    }
    await fsp.rename(tmpPath, targetPath);
    console.log(
      `[fetch-yolo-model] Saved and verified ${targetPath} (${stat.size} bytes, ${actualSha}).`
    );
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("[fetch-yolo-model] ERROR:", err.message || err);
  process.exit(1);
});

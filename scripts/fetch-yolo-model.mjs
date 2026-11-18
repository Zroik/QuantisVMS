#!/usr/bin/env node
/**
 * Checksummed YOLOv8n Model Provisioner (`data/models/yolov8n.pt`).
 *
 * Downloads the official Ultralytics YOLOv8n release weight into `/data/models`
 * (or `./data/models` on host) and verifies its SHA-256 digest before atomic rename,
 * keeping binary weights out of Git tracking (`LOW-01`).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const MODEL_FILENAME = "yolov8n.pt";
const MODEL_URL =
  process.env.YOLO_MODEL_URL ||
  "https://github.com/ultralytics/assets/releases/download/v8.2.0/yolov8n.pt";
const EXPECTED_SHA256 =
  process.env.YOLO_MODEL_SHA256 ||
  "f59b3d833e2ff32e194b5bb8e08d211dc7c5bdf144b90d2c8412c47ccfc83b36";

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
    const existingHash = await computeFileSha256(targetPath);
    if (existingHash === EXPECTED_SHA256.toLowerCase()) {
      console.log(`[fetch-yolo-model] Verified existing ${targetPath} (SHA-256 OK).`);
      return;
    }
    console.warn(`[fetch-yolo-model] Checksum mismatch on ${targetPath}; re-fetching...`);
  }

  const tmpPath = `${targetPath}.tmp-${process.pid}`;
  console.log(`[fetch-yolo-model] Downloading ${MODEL_URL} -> ${targetPath}...`);
  try {
    await downloadToFile(MODEL_URL, tmpPath);
    const actualSha = await computeFileSha256(tmpPath);
    if (actualSha !== EXPECTED_SHA256.toLowerCase()) {
      throw new Error(
        `SHA-256 mismatch for ${MODEL_FILENAME}: expected ${EXPECTED_SHA256}, got ${actualSha}`
      );
    }
    await fsp.rename(tmpPath, targetPath);
    console.log(`[fetch-yolo-model] Saved and verified ${targetPath} (${actualSha}).`);
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("[fetch-yolo-model] ERROR:", err.message || err);
  process.exit(1);
});

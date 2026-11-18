import crypto from "node:crypto";
import Redis from "ioredis";

/**
 * Dev helper: point Redis routing keys at cameras configured through
 * SEED_CAM1_* / SEED_CAM2_* environment variables (see .env.example).
 * Encrypts RTSP URLs with AES-256-GCM using CREDENTIAL_KEY before writing to Redis.
 */
const DEFAULT_CLASSES = JSON.stringify([0, 1, 2, 3, 5, 7, 14, 15, 16]);

function encryptForRedis(url, rawKey) {
  const key = Buffer.from(String(rawKey || ""), "base64");
  if (key.length !== 32 || key.every((b) => b === 0)) {
    throw new Error("CREDENTIAL_KEY must be a non-zero 32-byte base64 string");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(url, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${Buffer.concat([iv, tag, ciphertext]).toString("base64")}`;
}

async function main() {
  if (!process.env.CREDENTIAL_KEY) {
    console.error("CREDENTIAL_KEY environment variable is required to encrypt RTSP URLs.");
    process.exit(1);
  }

  const redis = new Redis({
    host: process.env.REDIS_HOST || "127.0.0.1",
    port: Number(process.env.REDIS_HOST_PORT || process.env.REDIS_PORT) || 6379,
    password: process.env.REDIS_PASSWORD || undefined,
  });

  const cameras = [
    { id: 1, url: process.env.SEED_CAM1_RTSP_URL },
    { id: 2, url: process.env.SEED_CAM2_RTSP_URL },
  ].filter((camera) => camera.url);

  if (cameras.length === 0) {
    console.error("No cameras configured. Set SEED_CAM1_RTSP_URL / SEED_CAM2_RTSP_URL.");
    await redis.quit();
    process.exit(1);
  }

  for (const camera of cameras) {
    await redis.set(`cam:${camera.id}:rtsp_url`, encryptForRedis(camera.url, process.env.CREDENTIAL_KEY));
    await redis.set(`cam:${camera.id}:classes`, DEFAULT_CLASSES);
    await redis.set(`cam:${camera.id}:conf`, "0.35");
    await redis.set(`cam:${camera.id}:rev`, "1");
  }

  await redis.publish(
    "camera:changed",
    JSON.stringify({ action: "updated", camera_id: cameras[0].id })
  );

  console.log(`Encrypted Redis keys configured for ${cameras.map((c) => `cam:${c.id}`).join(", ")}.`);
  await redis.quit();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { Redis } from "ioredis";
import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(process.cwd(), ".env"), quiet: true });
dotenv.config({ path: path.resolve(process.cwd(), "../.env"), quiet: true });
dotenv.config({ path: path.resolve(process.cwd(), "../../.env"), quiet: true });

let redisClient: Redis | null = null;
let redisSubClient: Redis | null = null;
let redisRateLimitClient: Redis | null = null;

function attachErrorHandler(client: Redis, label: string): void {
  client.on("error", (err) => {
    console.error(`[Redis:${label}] ${err.message}`);
  });
}

function baseOptions() {
  return {
    host: process.env.REDIS_HOST || "127.0.0.1",
    port: Number(process.env.REDIS_PORT) || 6379,
    password: process.env.REDIS_PASSWORD || undefined,
  };
}

export function getRedisClient(): Redis {
  if (!redisClient) {
    redisClient = new Redis({
      ...baseOptions(),
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      retryStrategy(times) {
        return Math.min(times * 100, 3000);
      },
    });
    attachErrorHandler(redisClient, "main");
  }
  return redisClient;
}

export function getRedisSubClient(): Redis {
  if (!redisSubClient) {
    redisSubClient = new Redis({
      ...baseOptions(),
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      retryStrategy(times) {
        return Math.min(times * 100, 3000);
      },
    });
    attachErrorHandler(redisSubClient, "sub");
  }
  return redisSubClient;
}

/**
 * Dedicated low-latency client for request rate limiting.
 * Allows brief offline queueing strictly during initial cold-start TCP/AUTH
 * handshake (bounded by commandTimeout: 1000ms), while failing immediately if
 * the connection is closed or reconnecting during an outage.
 */
export function getRateLimitRedis(): Redis {
  if (!redisRateLimitClient) {
    redisRateLimitClient = new Redis({
      ...baseOptions(),
      maxRetriesPerRequest: 1,
      enableOfflineQueue: true,
      connectTimeout: 1000,
      commandTimeout: 1000,
      enableReadyCheck: true,
      retryStrategy(times) {
        return Math.min(times * 200, 2000);
      },
    });
    attachErrorHandler(redisRateLimitClient, "ratelimit");
  }
  if (
    redisRateLimitClient.status === "reconnecting" ||
    redisRateLimitClient.status === "close" ||
    redisRateLimitClient.status === "end"
  ) {
    throw new Error(`Redis rate-limit client unavailable (status=${redisRateLimitClient.status})`);
  }
  return redisRateLimitClient;
}

export function tryPublishRedisEvent(channel: string, payload: unknown): void {
  if (redisClient && redisClient.status === "ready") {
    redisClient.publish(channel, JSON.stringify(payload)).catch(() => {});
  }
}

export async function closeRedisClients(): Promise<void> {
  const clients = [redisClient, redisSubClient, redisRateLimitClient];
  redisClient = null;
  redisSubClient = null;
  redisRateLimitClient = null;
  for (const client of clients) {
    if (client) {
      try {
        await client.quit();
      } catch {}
    }
  }
}

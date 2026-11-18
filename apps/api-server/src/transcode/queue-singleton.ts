import { Queue } from "bullmq";
import { getRedisClient } from "../redis/client.js";
import { TRANSCODE_QUEUE_NAME } from "./worker.js";

let sharedTranscodeQueue: Queue | null = null;

export function getTranscodeQueue(): Queue {
  if (!sharedTranscodeQueue) {
    sharedTranscodeQueue = new Queue(TRANSCODE_QUEUE_NAME, {
      connection: getRedisClient(),
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: 5000,
        },
        removeOnComplete: true,
        removeOnFail: false,
      },
    });
  }
  return sharedTranscodeQueue;
}

export async function closeTranscodeQueue(): Promise<void> {
  if (sharedTranscodeQueue) {
    const q = sharedTranscodeQueue;
    sharedTranscodeQueue = null;
    try {
      await q.close();
    } catch {}
  }
}

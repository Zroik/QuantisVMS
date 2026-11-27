import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import * as consolidatorMod from "./consolidator.js";
import * as watermarkMod from "./watermark.js";
import * as priorityMod from "./priority.js";
import * as enqueueMod from "./enqueue.js";
import { resetSchedulerStateForTests, runSchedulerTick } from "./worker.js";

describe("Findings #1 & #11: Scheduler tick consolidation order and priority recompute throttling", () => {
  let tmpDir: string;

  beforeEach(async () => {
    resetSchedulerStateForTests();
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-worker-sched-"));
    await fsp.mkdir(path.join(tmpDir, "tmp"), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  function makeStubs() {
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("system_config")) {
          return [[], []];
        }
        if (sql.includes("max_group_bytes")) {
          return [[{ max_group_bytes: 0 }], []];
        }
        return [[], []];
      }),
    } as unknown as Pool;

    const queue = {
      isPaused: vi.fn().mockResolvedValue(false),
      pause: vi.fn().mockResolvedValue(undefined),
      resume: vi.fn().mockResolvedValue(undefined),
      getJobs: vi.fn().mockResolvedValue([]),
      getWaiting: vi.fn().mockResolvedValue([]),
    } as unknown as Queue;

    const redis = {
      set: vi.fn().mockResolvedValue("OK"),
      publish: vi.fn().mockResolvedValue(0),
    } as unknown as Redis;

    return { pool, queue, redis };
  }

  it("runs hourly consolidation BEFORE high-watermark pressure enqueue", async () => {
    const { pool, queue, redis } = makeStubs();
    const order: string[] = [];

    vi.spyOn(watermarkMod, "getDiskUsage").mockResolvedValue({
      usagePct: 88,
      freeBytes: 100 * 1024 ** 3,
      totalBytes: 1000 * 1024 ** 3,
    } as any);

    vi.spyOn(consolidatorMod, "consolidateHourlyRecordings").mockImplementation(async () => {
      order.push("consolidate");
      return { hoursConsolidated: 1, segmentsMerged: 4 };
    });

    vi.spyOn(watermarkMod, "evaluateDiskWatermark").mockImplementation(async () => {
      order.push("watermark_pressure_enqueue");
      return { level: "high", usagePct: 88, enqueuedCount: 0, alertEmitted: true };
    });

    vi.spyOn(priorityMod, "recomputeHourlyPriorities").mockResolvedValue({ recomputed: 0 });
    vi.spyOn(enqueueMod, "reconcileOrphanedQueued").mockResolvedValue(0);

    await runSchedulerTick(pool, queue, redis, tmpDir);

    expect(order).toEqual(["consolidate", "watermark_pressure_enqueue"]);
  });

  it("throttles recomputeHourlyPriorities across consecutive ticks within the interval", async () => {
    const { pool, queue, redis } = makeStubs();

    vi.spyOn(watermarkMod, "getDiskUsage").mockResolvedValue({
      usagePct: 40,
      freeBytes: 600 * 1024 ** 3,
      totalBytes: 1000 * 1024 ** 3,
    } as any);
    vi.spyOn(watermarkMod, "evaluateDiskWatermark").mockResolvedValue({
      level: "normal",
      usagePct: 40,
      enqueuedCount: 0,
      alertEmitted: false,
    });
    vi.spyOn(consolidatorMod, "consolidateHourlyRecordings").mockResolvedValue({
      hoursConsolidated: 0,
      segmentsMerged: 0,
    });
    vi.spyOn(enqueueMod, "reconcileOrphanedQueued").mockResolvedValue(0);

    const recomputeSpy = vi
      .spyOn(priorityMod, "recomputeHourlyPriorities")
      .mockResolvedValue({ recomputed: 3 });

    const tick1 = await runSchedulerTick(pool, queue, redis, tmpDir, {
      priorityRecomputeIntervalMs: 90_000,
    });
    const tick2 = await runSchedulerTick(pool, queue, redis, tmpDir, {
      priorityRecomputeIntervalMs: 90_000,
    });

    expect(tick1.reprioritized).toBe(3);
    expect(tick2.reprioritized).toBe(0);
    expect(recomputeSpy).toHaveBeenCalledTimes(1);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import type { Queue } from "bullmq";
import { reconcileOrphanedQueued } from "./enqueue.js";

describe("Finding #2: reconcileOrphanedQueued prioritizes active statuses and paginates past >50 valid QUEUED jobs", () => {
  let tmpDir: string;
  let validRawPath: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-enqueue-test-"));
    validRawPath = path.join(tmpDir, "seg.mp4");
    await fsp.writeFile(validRawPath, Buffer.alloc(2048, 0x11));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it("recovers a dead PROBING job even when 60 valid QUEUED jobs exist, and paginates beyond 50 rows", async () => {
    interface Row {
      id: number;
      camera_id: number;
      raw_path: string;
      compressed_path: string | null;
      compressed_size_bytes: number | null;
      raw_size_bytes: number;
      optimal_cq: number | null;
      vmaf_mean: number | null;
      vmaf_p25: number | null;
      quality_gate_met: number;
      status: string;
      updated_at: number;
    }

    const now = Date.now();
    const rows: Row[] = [];
    // 60 older valid QUEUED jobs (ids 1..60)
    for (let i = 1; i <= 60; i++) {
      rows.push({
        id: i,
        camera_id: 1,
        raw_path: validRawPath,
        compressed_path: null,
        compressed_size_bytes: null,
        raw_size_bytes: 2048,
        optimal_cq: null,
        vmaf_mean: null,
        vmaf_p25: null,
        quality_gate_met: 0,
        status: "QUEUED",
        updated_at: now - (1200 + (61 - i)) * 1000,
      });
    }
    // 1 newer dead PROBING job (id 61) and 1 dead QUEUED job at id 62
    rows.push({
      id: 61,
      camera_id: 1,
      raw_path: validRawPath,
      compressed_path: null,
      compressed_size_bytes: null,
      raw_size_bytes: 2048,
      optimal_cq: null,
      vmaf_mean: null,
      vmaf_p25: null,
      quality_gate_met: 0,
      status: "PROBING",
      updated_at: now - 700 * 1000,
    });
    rows.push({
      id: 62,
      camera_id: 1,
      raw_path: validRawPath,
      compressed_path: null,
      compressed_size_bytes: null,
      raw_size_bytes: 2048,
      optimal_cq: null,
      vmaf_mean: null,
      vmaf_p25: null,
      quality_gate_met: 0,
      status: "QUEUED",
      updated_at: now - 650 * 1000,
    });

    const queryLimits: Array<{ limit: number; offset: number }> = [];
    const seenOrder: number[] = [];

    const execQuery = vi.fn(async (sql: string, params: any[] = []) => {
      const norm = sql.replace(/\s+/g, " ").trim();
      if (norm.includes("WHERE status IN ('QUEUED', 'PROBING', 'ENCODING', 'VERIFYING')")) {
        const limit = Number(params[1] ?? 50);
        const offset = Number(params[2] ?? 0);
        queryLimits.push({ limit, offset });

        // Emulate SQL ORDER BY CASE WHEN status IN ('PROBING','ENCODING','VERIFYING') THEN 0 ELSE 1 END ASC, updated_at ASC, id ASC
        const activeSet = new Set(["PROBING", "ENCODING", "VERIFYING"]);
        const sorted = [...rows]
          .filter((r) => ["QUEUED", "PROBING", "ENCODING", "VERIFYING"].includes(r.status))
          .sort((a, b) => {
            const ra = activeSet.has(a.status) ? 0 : 1;
            const rb = activeSet.has(b.status) ? 0 : 1;
            if (ra !== rb) return ra - rb;
            if (a.updated_at !== b.updated_at) return a.updated_at - b.updated_at;
            return a.id - b.id;
          });
        return [sorted.slice(offset, offset + limit), []];
      }
      if (norm.includes("FOR UPDATE")) {
        const id = Number(params[0]);
        const found = rows.find((r) => r.id === id);
        return [found ? [{ id: found.id, status: found.status }] : [], []];
      }
      if (norm.includes("SELECT status FROM recordings WHERE id = ?")) {
        const id = Number(params[0]);
        const found = rows.find((r) => r.id === id);
        return [found ? [{ status: found.status }] : [], []];
      }
      if (norm.startsWith("UPDATE recordings SET")) {
        const status = String(params[0]);
        const id = Number(params[params.length - 1]);
        const found = rows.find((r) => r.id === id);
        if (found) found.status = status;
        return [{ affectedRows: 1 }, []];
      }
      return [[], []];
    });

    const pool = {
      query: execQuery,
      getConnection: vi.fn(async () => ({
        query: execQuery,
        beginTransaction: vi.fn(),
        commit: vi.fn(),
        rollback: vi.fn(),
        release: vi.fn(),
      })),
    } as unknown as Pool;

    const addedJobIds: string[] = [];
    const queue = {
      getJob: vi.fn(async (jobId: string) => {
        const id = Number(jobId.replace("rec-", ""));
        seenOrder.push(id);
        if (id >= 1 && id <= 60) {
          return {
            getState: async () => "waiting",
            remove: vi.fn(),
          };
        }
        return null; // 61 (PROBING) and 62 (QUEUED) have no BullMQ job
      }),
      add: vi.fn(async (_name: string, _data: any, opts: any) => {
        addedJobIds.push(opts.jobId);
      }),
    } as unknown as Queue;

    const recovered = await reconcileOrphanedQueued(pool, queue, 600, { dataDir: tmpDir });

    expect(recovered).toBe(2);
    // PROBING job #61 must be inspected FIRST before the 60 QUEUED jobs
    expect(seenOrder[0]).toBe(61);
    // Pagination must scan past 50 rows (offset 0 and offset 50) to reach QUEUED #62
    expect(queryLimits).toEqual([
      { limit: 50, offset: 0 },
      { limit: 50, offset: 50 },
    ]);
    expect(addedJobIds).toEqual(["rec-61", "rec-62"]);
  });
});

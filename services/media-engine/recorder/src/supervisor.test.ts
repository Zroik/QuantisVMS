import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: any[]) => {
      const proc = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter & { resume: ReturnType<typeof vi.fn> };
        stderr: EventEmitter;
        kill: ReturnType<typeof vi.fn>;
        pid: number;
      };
      proc.stdout = Object.assign(new EventEmitter(), { resume: vi.fn() });
      proc.stderr = new EventEmitter();
      proc.kill = vi.fn(() => {
        queueMicrotask(() => proc.emit("exit", 0, "SIGTERM"));
        return true;
      });
      proc.pid = 51000;
      spawnMock(...args);
      return proc;
    },
  };
});

import {
  FFmpegSupervisor,
  parseTimestampFromFilename,
  sanitizeExitDiagnostics,
} from "./supervisor.js";
import { resolveContainedRawDir } from "./main.js";

describe("Supervisor diagnostics", () => {
  it("includes exit code, signal and the stderr tail", () => {
    const text = sanitizeExitDiagnostics(1, null, "line one\nline two\n");
    expect(text).toContain("code=1");
    expect(text).toContain("signal=null");
    expect(text).toContain("line two");
  });

  it("parses filenames with the per-boot PID suffix", () => {
    const ts = parseTimestampFromFilename("20261103_120000_12345.mp4");
    expect(ts?.toISOString()).toBe("2026-11-03T12:00:00.000Z");
  });

  it("still parses legacy filenames", () => {
    const ts = parseTimestampFromFilename("20261103_120000.mp4");
    expect(ts?.toISOString()).toBe("2026-11-03T12:00:00.000Z");
  });

  it("parses merged filenames with and without underscore", () => {
    const ts1 = parseTimestampFromFilename("20261105_060000_merged.mp4");
    expect(ts1?.toISOString()).toBe("2026-11-05T06:00:00.000Z");

    const ts2 = parseTimestampFromFilename("20261105060000_merged.mp4");
    expect(ts2?.toISOString()).toBe("2026-11-05T06:00:00.000Z");
  });

  it("includes -segment_atclocktime 1 for >=60s segments and honors rtspTransport (MED-04)", () => {
    const sup = new FFmpegSupervisor({
      cameraId: 1,
      rtspUrl: "rtsp://127.0.0.1:8554/cam1",
      outputDir: "data/raw/cam1",
      segmentSec: 3600,
      rtspTransport: "udp",
    });
    const args = sup.buildFfmpegArgs("out.mp4");
    expect(args).toContain("-segment_atclocktime");
    expect(args[args.indexOf("-segment_clocktime_wrap_duration") + 1]).toBe("30");
    expect(args[args.indexOf("-rtsp_transport") + 1]).toBe("udp");
  });

  it("serializes stop() finalization behind in-flight fileEventChain tasks (HIGH-17)", async () => {
    const order: string[] = [];
    const sup = new FFmpegSupervisor({
      cameraId: 7,
      rtspUrl: "rtsp://127.0.0.1:8554/cam7",
      outputDir: "data/raw/cam7_nonexistent",
      onFinalizeSegment: async (filePath) => {
        order.push(`finalize:${filePath}`);
      },
    });

    (sup as any).enqueueFileTask(async () => {
      await new Promise((r) => setTimeout(r, 40));
      (sup as any).currentSegmentPath = "seg_active.mp4";
      order.push("promoted:seg_active.mp4");
    });

    await sup.stop();
    expect(order).toEqual(["promoted:seg_active.mp4", "finalize:seg_active.mp4"]);
  });

  it("masks RTSP credentials in FFmpeg stderr diagnostics and honors rtspTimeoutMs", () => {
    const diag = sanitizeExitDiagnostics(
      1,
      null,
      "[rtsp] Server returned 400 Bad Request: 'rtsp://internal_reader:supersecret73d3@mediamtx:8554/cam139'\n"
    );
    expect(diag).not.toContain("supersecret73d3");
    expect(diag).toContain("rtsp://***:***@mediamtx:8554/cam139");

    const sup = new FFmpegSupervisor({
      cameraId: 2,
      rtspUrl: "rtsp://127.0.0.1:8554/cam2",
      outputDir: "data/raw/cam2",
      rtspTimeoutMs: 15_000,
    });
    const args = sup.buildFfmpegArgs("out.mp4");
    expect(args[args.indexOf("-timeout") + 1]).toBe("15000000");
  });

  it("enforces /data sandbox containment for dynamic storage.rawDir updates", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-rec-sandbox-"));
    try {
      const validDir = await resolveContainedRawDir("/data/raw_tier2", tmpRoot);
      expect(validDir).toBeTruthy();
      expect(validDir?.endsWith(`${path.sep}raw_tier2`)).toBe(true);

      const traversal = await resolveContainedRawDir("/data/../escape", tmpRoot);
      expect(traversal).toBeNull();
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("BACKEND-005: FFmpegSupervisor knownFiles disk synchronization", () => {
  let tmpRoot: string;

  async function seedFiles(dir: string, names: string[]): Promise<void> {
    const batchSize = 100;
    for (let i = 0; i < names.length; i += batchSize) {
      await Promise.all(
        names.slice(i, i + batchSize).map((name) => fsp.writeFile(path.join(dir, name), ""))
      );
    }
  }

  function makeSegmentNames(count: number, startSecOffset = 0): string[] {
    const baseMs = Date.UTC(2026, 10, 21, 0, 0, 0) + startSecOffset * 1000;
    return Array.from({ length: count }, (_, idx) => {
      const d = new Date(baseMs + idx * 1000);
      const yyyy = d.getUTCFullYear();
      const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
      const dd = String(d.getUTCDate()).padStart(2, "0");
      const hh = String(d.getUTCHours()).padStart(2, "0");
      const mi = String(d.getUTCMinutes()).padStart(2, "0");
      const ss = String(d.getUTCSeconds()).padStart(2, "0");
      return `${yyyy}${mm}${dd}_${hh}${mi}${ss}_123_1.mp4`;
    });
  }

  async function runPollTick(sup: FFmpegSupervisor): Promise<void> {
    await (sup as any).enqueueFileTask(async () => {
      if ((sup as any).isStopping) return;
      await (sup as any).syncDirectoryFiles();
    });
  }

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-sup-b005-"));
    spawnMock.mockClear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("(a) seeds >512 (600) pre-existing .mp4 files on start() with zero re-detection across poll ticks", async () => {
    const existingNames = makeSegmentNames(600);
    await seedFiles(tmpRoot, [...existingNames, "20261121_000000_merged.mp4", ".partial.mp4"]);

    const newSegments: string[] = [];
    const finalizedSegments: string[] = [];
    const sup = new FFmpegSupervisor({
      cameraId: 11,
      rtspUrl: "rtsp://127.0.0.1:8554/cam11",
      outputDir: tmpRoot,
      onNewSegment: async (filePath) => {
        newSegments.push(path.basename(filePath));
      },
      onFinalizeSegment: async (filePath) => {
        finalizedSegments.push(path.basename(filePath));
      },
    });

    try {
      await sup.start();
      expect((sup as any).knownFiles.size).toBe(600);

      await runPollTick(sup);
      await runPollTick(sup);
      await runPollTick(sup);

      expect(newSegments).toEqual([]);
      expect(finalizedSegments).toEqual([]);
      expect((sup as any).knownFiles.size).toBe(600);
    } finally {
      await sup.stop();
    }
  });

  it("(b) detects only segment #601 after 600 pre-existing files and never re-emits it", async () => {
    const existingNames = makeSegmentNames(600);
    await seedFiles(tmpRoot, existingNames);

    const newSegments: string[] = [];
    const finalizedSegments: string[] = [];
    const sup = new FFmpegSupervisor({
      cameraId: 12,
      rtspUrl: "rtsp://127.0.0.1:8554/cam12",
      outputDir: tmpRoot,
      onNewSegment: async (filePath) => {
        newSegments.push(path.basename(filePath));
      },
      onFinalizeSegment: async (filePath) => {
        finalizedSegments.push(path.basename(filePath));
      },
    });

    try {
      await sup.start();
      await runPollTick(sup);

      const seg601 = makeSegmentNames(1, 600)[0]!;
      await fsp.writeFile(path.join(tmpRoot, seg601), "");

      await runPollTick(sup);
      await runPollTick(sup);

      expect(newSegments).toEqual([seg601]);
      expect(finalizedSegments).toEqual([]);
      expect((sup as any).knownFiles.size).toBe(601);
    } finally {
      await sup.stop();
    }

    expect(finalizedSegments).toEqual([makeSegmentNames(1, 600)[0]!]);
  });

  it("(c) discovers an out-of-order late segment once and sorts multi-file discoveries chronologically", async () => {
    const existingNames = makeSegmentNames(520, 100);
    await seedFiles(tmpRoot, existingNames);

    const newSegments: string[] = [];
    const finalizedSegments: string[] = [];
    const sup = new FFmpegSupervisor({
      cameraId: 13,
      rtspUrl: "rtsp://127.0.0.1:8554/cam13",
      outputDir: tmpRoot,
      onNewSegment: async (filePath) => {
        newSegments.push(path.basename(filePath));
      },
      onFinalizeSegment: async (filePath) => {
        finalizedSegments.push(path.basename(filePath));
      },
    });

    try {
      await sup.start();

      // Out-of-order filename earlier than all 520 existing files
      const lateEarlier = "20261121_000005_123_1.mp4";
      await fsp.writeFile(path.join(tmpRoot, lateEarlier), "");
      await runPollTick(sup);
      await runPollTick(sup);
      expect(newSegments).toEqual([lateEarlier]);

      // Simulate fs.watch miss/fallback so both files arrive in a single poll tick in reverse order
      (sup as any).dirWatcher?.close();
      (sup as any).dirWatcher = null;
      const laterB = "20261121_001502_123_1.mp4";
      const laterA = "20261121_001501_123_1.mp4";
      await fsp.writeFile(path.join(tmpRoot, laterB), "");
      await fsp.writeFile(path.join(tmpRoot, laterA), "");
      await runPollTick(sup);
      await runPollTick(sup);

      expect(newSegments).toEqual([lateEarlier, laterA, laterB]);
      expect(finalizedSegments).toEqual([lateEarlier, laterA]);
    } finally {
      await sup.stop();
    }
  });

  it("(d) prunes deleted files from knownFiles without re-triggering remaining files or ghost events", async () => {
    const existingNames = makeSegmentNames(550);
    await seedFiles(tmpRoot, existingNames);

    const newSegments: string[] = [];
    const sup = new FFmpegSupervisor({
      cameraId: 14,
      rtspUrl: "rtsp://127.0.0.1:8554/cam14",
      outputDir: tmpRoot,
      onNewSegment: async (filePath) => {
        newSegments.push(path.basename(filePath));
      },
    });

    try {
      await sup.start();
      expect((sup as any).knownFiles.size).toBe(550);

      const deletedNames = existingNames.slice(0, 5);
      await Promise.all(deletedNames.map((n) => fsp.unlink(path.join(tmpRoot, n))));
      await runPollTick(sup);

      expect((sup as any).knownFiles.size).toBe(545);
      for (const n of deletedNames) {
        expect((sup as any).knownFiles.has(path.join(tmpRoot, n))).toBe(false);
      }

      // Simulating a delayed fs.watch rename event for an already-deleted file does not emit
      await (sup as any).enqueueFileTask(async () => {
        const fullPath = path.join(tmpRoot, deletedNames[0]!);
        try {
          await fsp.access(fullPath);
          await (sup as any).processNewFile(deletedNames[0]!);
        } catch {
          // expected ENOENT ignore
        }
      });

      await runPollTick(sup);
      expect(newSegments).toEqual([]);
    } finally {
      await sup.stop();
    }
  });

  it("(e) preserves >512 knownFiles across supervisor stop/restart without re-triggering", async () => {
    const existingNames = makeSegmentNames(580);
    await seedFiles(tmpRoot, existingNames);

    const firstNew: string[] = [];
    const sup1 = new FFmpegSupervisor({
      cameraId: 15,
      rtspUrl: "rtsp://127.0.0.1:8554/cam15",
      outputDir: tmpRoot,
      onNewSegment: async (filePath) => {
        firstNew.push(path.basename(filePath));
      },
    });
    await sup1.start();
    const seg581 = makeSegmentNames(1, 580)[0]!;
    await fsp.writeFile(path.join(tmpRoot, seg581), "");
    await runPollTick(sup1);
    await sup1.stop();
    expect(firstNew).toEqual([seg581]);

    const secondNew: string[] = [];
    const secondFinalized: string[] = [];
    const sup2 = new FFmpegSupervisor({
      cameraId: 15,
      rtspUrl: "rtsp://127.0.0.1:8554/cam15",
      outputDir: tmpRoot,
      onNewSegment: async (filePath) => {
        secondNew.push(path.basename(filePath));
      },
      onFinalizeSegment: async (filePath) => {
        secondFinalized.push(path.basename(filePath));
      },
    });

    try {
      await sup2.start();
      expect((sup2 as any).knownFiles.size).toBe(581);

      await runPollTick(sup2);
      await runPollTick(sup2);
      expect(secondNew).toEqual([]);
      expect(secondFinalized).toEqual([]);
    } finally {
      await sup2.stop();
    }
  });

  it("drives dirPoller via fake timers without duplicating >512 segments", async () => {
    vi.useFakeTimers();
    const existingNames = makeSegmentNames(525);
    await seedFiles(tmpRoot, existingNames);

    const newSegments: string[] = [];
    const sup = new FFmpegSupervisor({
      cameraId: 16,
      rtspUrl: "rtsp://127.0.0.1:8554/cam16",
      outputDir: tmpRoot,
      onNewSegment: async (filePath) => {
        newSegments.push(path.basename(filePath));
      },
    });

    try {
      await sup.start();
      await vi.advanceTimersByTimeAsync(1050);
      await (sup as any).fileEventChain;
      await vi.advanceTimersByTimeAsync(1050);
      await (sup as any).fileEventChain;

      const seg526 = makeSegmentNames(1, 525)[0]!;
      await fsp.writeFile(path.join(tmpRoot, seg526), "");
      await vi.advanceTimersByTimeAsync(1050);
      await (sup as any).fileEventChain;
      await vi.advanceTimersByTimeAsync(1050);
      await (sup as any).fileEventChain;

      expect(newSegments).toEqual([seg526]);
    } finally {
      await sup.stop();
    }
  });

  it("short-circuits fs.watch change bursts for already-known segments without extra fsp.access calls", async () => {
    const existingNames = makeSegmentNames(5);
    await seedFiles(tmpRoot, existingNames);

    const newSegments: string[] = [];
    const sup = new FFmpegSupervisor({
      cameraId: 17,
      rtspUrl: "rtsp://127.0.0.1:8554/cam17",
      outputDir: tmpRoot,
      onNewSegment: async (filePath) => {
        newSegments.push(path.basename(filePath));
      },
    });

    const accessSpy = vi.spyOn(fsp, "access");
    try {
      await sup.start();
      const targetFile = existingNames[0]!;
      accessSpy.mockClear();

      // Append bytes to an already-known file to trigger fs.watch change events
      await fsp.appendFile(path.join(tmpRoot, targetFile), "frame-bytes");
      await new Promise((r) => setTimeout(r, 80));
      await (sup as any).fileEventChain;

      expect(accessSpy).not.toHaveBeenCalled();
      expect(newSegments).toEqual([]);
    } finally {
      await sup.stop();
    }
  });

  it("Finding #1: computes -segment_clocktime_wrap_duration = Math.min(30, Math.floor(segmentSec / 2)) when clockAligned", () => {
    const sup60 = new FFmpegSupervisor({
      cameraId: 21,
      rtspUrl: "rtsp://127.0.0.1:8554/cam21",
      outputDir: tmpRoot,
      segmentSec: 60,
      clockAligned: true,
    });
    const args60 = sup60.buildFfmpegArgs("out.mp4");
    expect(args60[args60.indexOf("-segment_clocktime_wrap_duration") + 1]).toBe("30");

    const sup30 = new FFmpegSupervisor({
      cameraId: 22,
      rtspUrl: "rtsp://127.0.0.1:8554/cam22",
      outputDir: tmpRoot,
      segmentSec: 30,
      clockAligned: true,
    });
    const args30 = sup30.buildFfmpegArgs("out.mp4");
    expect(args30[args30.indexOf("-segment_clocktime_wrap_duration") + 1]).toBe("15");

    const supUnaligned = new FFmpegSupervisor({
      cameraId: 23,
      rtspUrl: "rtsp://127.0.0.1:8554/cam23",
      outputDir: tmpRoot,
      segmentSec: 60,
      clockAligned: false,
    });
    const argsUnaligned = supUnaligned.buildFfmpegArgs("out.mp4");
    expect(argsUnaligned).not.toContain("-segment_clocktime_wrap_duration");
  });
});

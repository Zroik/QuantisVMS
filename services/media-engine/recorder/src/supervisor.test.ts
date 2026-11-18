import { describe, it, expect } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

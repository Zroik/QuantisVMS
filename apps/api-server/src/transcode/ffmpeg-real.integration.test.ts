import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import {
  defaultProcessExecutor,
  expectedVmafFrames,
  runVmafWithFallback,
} from "../vmaf/runner.js";
import { TranscodeMediaRunner, alignSeekOffsetForStreamStart } from "./media-runner.js";
import { processRecordingTranscode } from "./pipeline.js";

async function runFfmpegChecked(args: string[], timeoutMs = 60_000): Promise<void> {
  const res = await defaultProcessExecutor("ffmpeg", args, timeoutMs);
  if (res.timedOut || res.exitCode !== 0) {
    throw new Error(
      `ffmpeg failed (exitCode=${res.exitCode}, timedOut=${res.timedOut}): ${res.stderr || res.stdout}`
    );
  }
}

async function probeDetailedStreams(filePath: string): Promise<{
  streams: any[];
  format: any;
}> {
  const res = await defaultProcessExecutor(
    "ffprobe",
    [
      "-v",
      "error",
      "-count_packets",
      "-show_entries",
      "stream=codec_type,nb_frames,nb_read_packets,start_time,duration,width,height",
      "-show_entries",
      "format=duration,size,start_time",
      "-of",
      "json",
      filePath,
    ],
    30_000
  );
  if (res.timedOut || res.exitCode !== 0) {
    throw new Error(`ffprobe failed (exitCode=${res.exitCode}): ${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

function createMockedPoolForRealFfmpeg(rawPath: string, durationSec: number, rawSizeBytes: number) {
  const rec: Record<string, any> = {
    id: 9901,
    camera_id: 1,
    raw_path: rawPath,
    compressed_path: null,
    raw_size_bytes: rawSizeBytes,
    compressed_size_bytes: null,
    duration_sec: durationSec,
    status: "QUEUED",
    failure_reason: null,
    optimal_cq: null,
    vmaf_mean: null,
    vmaf_p25: null,
    quality_gate_met: null,
    verified_at: null,
    raw_deleted_at: null,
  };
  const chunks: Array<Record<string, any>> = [];
  const probeLogs: any[] = [];
  let nextChunkId = 1;

  const runQuery = async (sql: string, params: any[] = []): Promise<[any, any]> => {
    const s = sql.replace(/\s+/g, " ").trim();

    if (s.startsWith("SELECT config_key, config_value FROM system_config")) {
      return [
        [
          {
            config_key: "compression",
            config_value: JSON.stringify({
              preferredEncoder: "libx265",
              encoderPreset: "ultrafast",
              targetVmafMean: 75,
              targetVmafP25: 70,
              pixelFormat: "nv12",
              vmafBackend: "cpu",
            }),
          },
        ],
        [],
      ];
    }
    if (s.startsWith("SELECT config_value FROM system_config")) {
      return [[], []];
    }
    if (s.includes("FROM recordings r JOIN cameras c")) {
      return [
        [
          {
            ...rec,
            camera_name: "Real FFmpeg Cam",
            target_vmaf: 75,
            target_vmaf_p25: 70,
            preferred_encoder: "libx265",
            smart_ai_sampling: 0,
            static_cq_cache: null,
            static_cq_cached_at: null,
          },
        ],
        [],
      ];
    }
    if (s === "SELECT status FROM recordings WHERE id = ?") {
      return [[{ status: rec.status }], []];
    }
    if (s.startsWith("SELECT status, camera_id FROM recordings WHERE id = ?")) {
      return [[{ status: rec.status, camera_id: rec.camera_id }], []];
    }
    if (s.startsWith("UPDATE recordings SET ")) {
      const setMatch = s.match(/^UPDATE recordings SET (.+?) WHERE /);
      if (setMatch) {
        const assignments = setMatch[1]!.split(",").map((a) => a.trim());
        assignments.forEach((assign, idx) => {
          const col = assign.split("=")[0]!.trim();
          if (col in rec) {
            rec[col] = params[idx];
          }
        });
      }
      return [{ affectedRows: 1 }, []];
    }
    if (s.includes("FROM recording_activity_windows")) {
      return [[], []];
    }
    if (s.startsWith("INSERT INTO recording_chunks")) {
      const [recId, chunkIndex, startOffset, chunkDur, samplingMode, sampleStart] = params;
      let existing = chunks.find(
        (c) => c.recording_id === Number(recId) && c.chunk_index === Number(chunkIndex)
      );
      if (existing) {
        existing.start_offset_sec = Number(startOffset);
        existing.duration_sec = Number(chunkDur);
        existing.sampling_mode = String(samplingMode);
        existing.sample_start_sec = Number(sampleStart);
        existing.status = "PROBING";
      } else {
        existing = {
          id: nextChunkId++,
          recording_id: Number(recId),
          chunk_index: Number(chunkIndex),
          start_offset_sec: Number(startOffset),
          duration_sec: Number(chunkDur),
          sampling_mode: String(samplingMode),
          sample_start_sec: Number(sampleStart),
          optimal_cq: null,
          gate_met: null,
          vmaf_mean: null,
          vmaf_p25: null,
          status: "PROBING",
        };
        chunks.push(existing);
      }
      return [{ insertId: existing.id }, []];
    }
    if (s.startsWith("SELECT id FROM recording_chunks WHERE recording_id = ?")) {
      const [recId, chunkIndex] = params;
      const found = chunks.find(
        (c) => c.recording_id === Number(recId) && c.chunk_index === Number(chunkIndex)
      );
      return [found ? [{ id: found.id }] : [], []];
    }
    if (s.startsWith("UPDATE recording_chunks SET optimal_cq = ?")) {
      const [optimalCq, gateMet, vmafMean, vmafP25, recId, chunkIndex] = params;
      const found = chunks.find(
        (c) => c.recording_id === Number(recId) && c.chunk_index === Number(chunkIndex)
      );
      if (found) {
        found.optimal_cq = Number(optimalCq);
        found.gate_met = Number(gateMet);
        found.vmaf_mean = Number(vmafMean);
        found.vmaf_p25 = Number(vmafP25);
        found.status = "PENDING";
      }
      return [{ affectedRows: found ? 1 : 0 }, []];
    }
    if (s.startsWith("UPDATE recording_chunks SET status = 'ENCODED'")) {
      const recId = Number(params[params.length - 2]);
      const chunkIndex = Number(params[params.length - 1]);
      const found = chunks.find((c) => c.recording_id === recId && c.chunk_index === chunkIndex);
      if (found) found.status = "ENCODED";
      return [{ affectedRows: found ? 1 : 0 }, []];
    }
    if (s.startsWith("UPDATE recording_chunks SET status = 'VERIFIED'")) {
      for (const c of chunks) {
        if (c.recording_id === Number(params[0])) c.status = "VERIFIED";
      }
      return [{ affectedRows: chunks.length }, []];
    }
    if (s.startsWith("DELETE FROM recording_chunks WHERE recording_id = ? AND chunk_index = ?")) {
      const recId = Number(params[0]);
      const chunkIndex = Number(params[1]);
      const idx = chunks.findIndex((c) => c.recording_id === recId && c.chunk_index === chunkIndex);
      if (idx >= 0) chunks.splice(idx, 1);
      return [{ affectedRows: idx >= 0 ? 1 : 0 }, []];
    }
    if (s.startsWith("INSERT INTO vmaf_probe_logs")) {
      probeLogs.push(params);
      return [{ insertId: probeLogs.length }, []];
    }
    return [[], []];
  };

  const pool = {
    query: vi.fn((sql: string, params?: any[]) => runQuery(sql, params)),
    getConnection: vi.fn(async () => ({
      beginTransaction: vi.fn(async () => {}),
      query: vi.fn((sql: string, params?: any[]) => runQuery(sql, params)),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      release: vi.fn(() => {}),
    })),
  } as unknown as Pool;

  return { pool, rec, chunks, probeLogs };
}

describe("Real FFmpeg/FFprobe Transcode & VMAF Alignment Integration Tests", () => {
  let tmpDir: string;
  let hasFfmpeg = false;
  let hasLibvmaf = false;
  let hasLibvmafCuda = false;
  const mediaRunner = new TranscodeMediaRunner(defaultProcessExecutor);

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "quantis-ffmpeg-real-"));
    const filterProbe = await defaultProcessExecutor("ffmpeg", ["-hide_banner", "-filters"], 15_000);
    if (filterProbe.exitCode === 0 && !filterProbe.timedOut) {
      hasFfmpeg = true;
      hasLibvmaf = /\blibvmaf\b/.test(filterProbe.stdout);
      hasLibvmafCuda = /\blibvmaf_cuda\b/.test(filterProbe.stdout);
    }
  }, 30_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("scores keyframe-aligned and non-keyframe-aligned B-frame (bf=2) samples accurately with zero edit-list preroll", async () => {
    if (!hasFfmpeg) return;

    const srcPath = path.join(tmpDir, "src_bf2.mp4");
    await runFfmpegChecked([
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=25:duration=12,scroll=horizontal=0.35:vertical=0.15",
      "-c:v",
      "libx264",
      "-crf",
      "12",
      "-bf",
      "2",
      "-g",
      "50",
      srcPath,
    ]);

    for (const startOffsetSec of [2.0, 3.2]) {
      const durationSec = 4.0;
      const sliceFrames = await mediaRunner.countSliceDecodableFrames({
        filePath: srcPath,
        startOffsetSec,
        durationSec,
      });
      expect(sliceFrames).toBe(100);

      const distPath = path.join(tmpDir, `dist_bf2_${startOffsetSec}.mp4`);
      await mediaRunner.encodeProbeSample8Bit({
        encoder: "libx265",
        preset: "ultrafast",
        cqOrCrf: 24,
        inputPath: srcPath,
        outputPath: distPath,
        startOffsetSec,
        durationSec,
      });

      const distProbe = await mediaRunner.probeMedia(distPath);
      expect(distProbe.frames).toBe(100);
      expect(Math.abs(distProbe.duration - durationSec)).toBeLessThan(0.1);
      expect(distProbe.hasAudio).toBe(false);

      if (hasLibvmaf) {
        const vmaf = await mediaRunner.scoreVmaf(distPath, srcPath, {
          sampleDurationSec: durationSec,
          cudaEnabled: hasLibvmafCuda,
          referenceFrames: distProbe.frames,
          dimensions: { width: distProbe.width, height: distProbe.height },
          referenceSeek: { startOffsetSec, durationSec },
          tempDir: tmpDir,
        });
        expect(vmaf.mean).toBeGreaterThan(85);
        expect(vmaf.framesScored).toBe(expectedVmafFrames(100, vmaf.backend));
      }
    }
  }, 60_000);

  it("aligns variable GOP lengths (force_key_frames) cleanly between distorted sample and raw source", async () => {
    if (!hasFfmpeg) return;

    const srcPath = path.join(tmpDir, "src_vargop.mp4");
    await runFfmpegChecked([
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=25:duration=12,scroll=horizontal=0.3:vertical=0.1",
      "-c:v",
      "libx264",
      "-crf",
      "12",
      "-bf",
      "2",
      "-g",
      "250",
      "-sc_threshold",
      "0",
      "-force_key_frames",
      "0,1.5,5.2,9.8",
      srcPath,
    ]);

    const startOffsetSec = 2.3;
    const durationSec = 4.0;
    const sliceFrames = await mediaRunner.countSliceDecodableFrames({
      filePath: srcPath,
      startOffsetSec,
      durationSec,
    });
    expect(sliceFrames).toBe(100);

    const distPath = path.join(tmpDir, "dist_vargop.mp4");
    await mediaRunner.encodeProbeSample8Bit({
      encoder: "libx265",
      preset: "ultrafast",
      cqOrCrf: 24,
      inputPath: srcPath,
      outputPath: distPath,
      startOffsetSec,
      durationSec,
    });

    const distProbe = await mediaRunner.probeMedia(distPath);
    expect(distProbe.frames).toBe(100);

    if (hasLibvmaf) {
      const vmaf = await mediaRunner.scoreVmaf(distPath, srcPath, {
        sampleDurationSec: durationSec,
        cudaEnabled: hasLibvmafCuda,
        referenceFrames: distProbe.frames,
        dimensions: { width: distProbe.width, height: distProbe.height },
        referenceSeek: { startOffsetSec, durationSec },
        tempDir: tmpDir,
      });
      expect(vmaf.mean).toBeGreaterThan(85);
      expect(vmaf.framesScored).toBe(expectedVmafFrames(100, vmaf.backend));
    }
  }, 60_000);

  it("collapses VMAF score below 60 under a 1-frame temporal shift (negative control)", async () => {
    if (!hasFfmpeg || !hasLibvmaf) return;

    const srcPath = path.join(tmpDir, "src_negctrl.mp4");
    await runFfmpegChecked([
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=25:duration=6,scroll=horizontal=0.5:vertical=0.25",
      "-c:v",
      "libx264",
      "-crf",
      "12",
      "-bf",
      "2",
      "-g",
      "50",
      srcPath,
    ]);

    const distPath = path.join(tmpDir, "dist_negctrl.mp4");
    await mediaRunner.encodeProbeSample8Bit({
      encoder: "libx265",
      preset: "ultrafast",
      cqOrCrf: 24,
      inputPath: srcPath,
      outputPath: distPath,
      startOffsetSec: 1.0,
      durationSec: 2.0,
    });

    const distProbe = await mediaRunner.probeMedia(distPath);
    expect(distProbe.frames).toBe(50);

    const aligned = await runVmafWithFallback(distPath, srcPath, {
      sampleDurationSec: 2.0,
      cudaEnabled: hasLibvmafCuda,
      referenceFrames: 50,
      referenceSeek: { startOffsetSec: 1.0, durationSec: 2.0 },
      tempDir: tmpDir,
    });
    expect(aligned.mean).toBeGreaterThan(85);

    // 1 frame at 25fps = 0.04s shift -> temporal misalignment must collapse VMAF < 60
    const shifted = await runVmafWithFallback(distPath, srcPath, {
      sampleDurationSec: 2.0,
      cudaEnabled: hasLibvmafCuda,
      referenceFrames: 50,
      referenceSeek: { startOffsetSec: 1.04, durationSec: 2.0 },
      tempDir: tmpDir,
    });
    expect(shifted.mean).toBeLessThan(60);
  }, 60_000);

  it("preserves A/V sync, zero frame delta, and Check 5 alignment across 3 non-keyframe chunks on 25.4s GOP=125 48kHz AAC video", async () => {
    if (!hasFfmpeg) return;

    const rawPath = path.join(tmpDir, "raw_multichunk.mp4");
    await runFfmpegChecked([
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=25:duration=25.4,scroll=horizontal=0.3:vertical=0.1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=1000:sample_rate=48000:duration=25.4",
      "-c:v",
      "libx264",
      "-crf",
      "12",
      "-bf",
      "2",
      "-g",
      "125",
      "-sc_threshold",
      "0",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      rawPath,
    ]);

    const rawProbe = await mediaRunner.probeMedia(rawPath);
    expect(rawProbe.hasAudio).toBe(true);
    expect(rawProbe.frames).toBe(635);

    const chunks = [
      { index: 0, start: 0, dur: 9, verifyStart: 2.0 },
      { index: 1, start: 9, dur: 9, verifyStart: 11.2 },
      { index: 2, start: 18, dur: 7.4, verifyStart: 19.7 },
    ];
    const chunkPaths: string[] = [];

    for (const c of chunks) {
      const chunkPath = path.join(tmpDir, `mc_chunk_${c.index}.mp4`);
      chunkPaths.push(chunkPath);
      await mediaRunner.encodeFinalChunk({
        encoder: "libx265",
        preset: "ultrafast",
        cqOrCrf: 24,
        inputPath: rawPath,
        outputPath: chunkPath,
        startOffsetSec: c.start,
        durationSec: c.dur,
        pixelFormat: "nv12",
        audioMode: "aac",
      });
    }

    const finalPath = path.join(tmpDir, "mc_final.mp4");
    const concatListPath = path.join(tmpDir, "mc_concat.txt");
    await mediaRunner.concatChunks({
      chunkPaths,
      concatListPath,
      outputPath: finalPath,
      encoder: "libx265",
      totalDurationSec: 25.4,
    });

    await mediaRunner.verifyDecodeIntegrity(finalPath, 25.4);

    const detailed = await probeDetailedStreams(finalPath);
    const videoStream = detailed.streams.find((s) => s.codec_type === "video");
    const audioStream = detailed.streams.find((s) => s.codec_type === "audio");
    expect(videoStream).toBeDefined();
    expect(audioStream).toBeDefined();

    const videoFrames = parseInt(videoStream.nb_frames, 10);
    const videoDur = parseFloat(videoStream.duration);
    const audioDur = parseFloat(audioStream.duration);
    expect(videoFrames).toBe(rawProbe.frames);
    expect(Math.abs(audioDur - videoDur)).toBeLessThan(0.1);

    const finalProbe = await mediaRunner.probeMedia(finalPath);
    for (const c of chunks) {
      const rawSliceFrames = await mediaRunner.countSliceDecodableFrames({
        filePath: rawPath,
        startOffsetSec: c.verifyStart,
        durationSec: 4,
        streamStartSec: rawProbe.startTime,
      });
      const distSliceFrames = await mediaRunner.countSliceDecodableFrames({
        filePath: finalPath,
        startOffsetSec: c.verifyStart,
        durationSec: 4,
        streamStartSec: finalProbe.startTime,
      });
      expect(rawSliceFrames).toBe(100);
      expect(distSliceFrames).toBe(100);

      if (hasLibvmaf) {
        const distVerifyStart = alignSeekOffsetForStreamStart(
          c.verifyStart,
          finalProbe,
          rawProbe
        );
        const vmaf = await mediaRunner.scoreVmaf(finalPath, rawPath, {
          sampleDurationSec: 4,
          cudaEnabled: hasLibvmafCuda,
          referenceFrames: distSliceFrames,
          dimensions: { width: finalProbe.width, height: finalProbe.height },
          distortedSeek: { startOffsetSec: distVerifyStart, durationSec: 4 },
          referenceSeek: { startOffsetSec: c.verifyStart, durationSec: 4 },
          tempDir: tmpDir,
        });
        expect(vmaf.mean).toBeGreaterThan(85);
        expect(vmaf.framesScored).toBe(expectedVmafFrames(100, vmaf.backend));
      }
    }
  }, 90_000);

  it("drops 0-frame empty trailing chunk (10.0s video in 12.5s container) cleanly in full processRecordingTranscode", async () => {
    if (!hasFfmpeg || !hasLibvmaf) return;

    const pipeRoot = path.join(tmpDir, "pipeline_empty_tail");
    const rawDir = path.join(pipeRoot, "raw", "cam1");
    const compressedDir = path.join(pipeRoot, "compressed");
    const scratchDir = path.join(pipeRoot, "tmp");
    await fsp.mkdir(rawDir, { recursive: true });
    await fsp.mkdir(path.join(compressedDir, "cam1"), { recursive: true });
    await fsp.mkdir(scratchDir, { recursive: true });
    await fsp.writeFile(path.join(pipeRoot, ".quantis-storage-id"), "test-vol");

    const rawPath = path.join(rawDir, "empty_tail_10v_12_5a.mp4");
    await runFfmpegChecked([
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=25:duration=10.0,scroll=horizontal=0.25:vertical=0.1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:sample_rate=48000:duration=12.5",
      "-c:v",
      "libx264",
      "-crf",
      "8",
      "-bf",
      "2",
      "-g",
      "50",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      rawPath,
    ]);

    const rawStat = await fsp.stat(rawPath);
    const rawProbe = await mediaRunner.probeMedia(rawPath);
    expect(rawProbe.frames).toBe(250);
    expect(rawProbe.duration).toBeGreaterThanOrEqual(12.4);
    expect(rawProbe.hasAudio).toBe(true);

    const statfsSpy = vi.spyOn(fsp, "statfs").mockResolvedValue({
      type: 0,
      bsize: 4096,
      blocks: 100_000,
      bfree: 60_000,
      bavail: 60_000,
      files: 1000,
      ffree: 500,
    } as any);

    try {
      const { pool, rec, chunks } = createMockedPoolForRealFfmpeg(
        rawPath,
        rawProbe.duration,
        rawStat.size
      );

      const res = await processRecordingTranscode(9901, {
        pool,
        tmpDir: scratchDir,
        compressedDir,
        probeIntervalSec: 10,
        probeSampleSec: 4,
        cqMin: 18,
        cqMax: 30,
        executor: defaultProcessExecutor,
      });

      expect(res.status).toBe("COMPLETED");
      expect(res.compressedPath).toBe(path.join(compressedDir, "cam1", "empty_tail_10v_12_5a.mp4"));
      expect(rec.status).toBe("COMPLETED");
      expect(chunks).toHaveLength(1);
      expect(chunks[0]!.chunk_index).toBe(0);
      expect(chunks[0]!.status).toBe("VERIFIED");

      const compProbe = await mediaRunner.probeMedia(res.compressedPath!);
      expect(compProbe.frames).toBe(250);
      expect(Math.abs(compProbe.duration - 10.0)).toBeLessThan(0.2);
      await expect(fsp.access(path.join(scratchDir, "rec_9901"))).rejects.toThrow();
    } finally {
      statfsSpy.mockRestore();
    }
  }, 90_000);
});

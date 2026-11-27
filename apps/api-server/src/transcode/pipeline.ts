import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { UnrecoverableError } from "bullmq";
import type { Pool } from "mysql2/promise";
import type { Redis } from "ioredis";
import { searchCq, type VmafScore } from "../cq-search/index.js";
import { defaultProcessExecutor } from "../vmaf/runner.js";
import { normalizeLegacyPixelFormat } from "../config/schemas.js";
import { selectIndependentWindow, selectProbeWindow, type ActivityWindow } from "./window-selection.js";
import { transitionRecordingStatus } from "../db/transitions.js";
import { checkDiskAdmission, resolveWatermarkThresholds } from "./watermark.js";
import { resolveDefaultStorageRoot } from "../config/storage-dirs.js";
import {
  isStorageMountHealthy,
  MISSING_RAW_ON_HEALTHY_MOUNT_REASON,
} from "./enqueue.js";
import { NON_LOCAL_FS_TYPES, shouldStageSourceToScratch } from "./mount-health.js";
import {
  TranscodeMediaRunner,
  MAX_LEADING_NON_DISPLAYABLE_PACKETS,
  assertVideoCadence,
  sliceVideoWindow,
  videoWindow,
  type VideoTimeline,
  type VideoWindow,
  resolveEncoderPreset,
  buildEncoderArgs,
  probeMedia,
} from "./media-runner.js";

export { resolveEncoderPreset, buildEncoderArgs, probeMedia };

export const DEFAULT_MAX_RAW_STAGE_BYTES = 20 * 1024 ** 3;

export interface StageSourceToScratchOptions {
  rawPath: string;
  rawSizeBytes: number;
  jobTmpDir: string;
  scratchRootDir: string;
  criticalWatermarkPct?: number;
  maxCopyBytes?: number;
  minReserveBytes?: number;
  statfsFn?: typeof fsp.statfs;
  copyFileFn?: (src: string, dst: string) => Promise<void>;
  hashFileFn?: (filePath: string) => Promise<string>;
}

export interface StagedSourceResult {
  stagedPath: string;
  sizeBytes: number;
  sha256: string;
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Stages a read-only source recording onto local ext4 scratch after enforcing
 * disk-space reserve / watermark / max-size caps, then verifies byte size and
 * independent streaming SHA-256 parity before returning the staged path.
 */
export async function stageSourceToScratch(
  options: StageSourceToScratchOptions
): Promise<StagedSourceResult> {
  const {
    rawPath,
    rawSizeBytes,
    jobTmpDir,
    scratchRootDir,
    statfsFn = fsp.statfs,
    copyFileFn = fsp.copyFile,
    hashFileFn = computeFileSha256,
  } = options;
  const envMaxBytes = Number(process.env.TRANSCODE_RAW_STAGE_MAX_BYTES);
  const maxCopyBytes =
    options.maxCopyBytes ??
    (Number.isFinite(envMaxBytes) && envMaxBytes > 0 ? envMaxBytes : DEFAULT_MAX_RAW_STAGE_BYTES);
  if (!Number.isFinite(rawSizeBytes) || rawSizeBytes <= 0 || rawSizeBytes > maxCopyBytes) {
    throw new Error(
      `Source raw size ${rawSizeBytes} bytes exceeds ext4 staging cap ${maxCopyBytes} bytes`
    );
  }

  const minReserveBytes =
    options.minReserveBytes ?? Math.max(2 * 1024 ** 3, Math.ceil(rawSizeBytes * 0.25));
  const criticalWatermarkPct =
    options.criticalWatermarkPct ?? resolveWatermarkThresholds().criticalWatermark;

  await fsp.mkdir(scratchRootDir, { recursive: true });
  const statfs = await statfsFn(scratchRootDir);
  const blockSize = Number(statfs.bsize);
  const totalBytes = blockSize * Number(statfs.blocks);
  const freeBytes = blockSize * Number(statfs.bavail);
  if (!Number.isFinite(freeBytes) || freeBytes < rawSizeBytes + minReserveBytes) {
    throw new Error(
      `Insufficient ext4 scratch space to stage ${rawSizeBytes} bytes (free=${freeBytes}, reserve=${minReserveBytes})`
    );
  }
  if (totalBytes > 0) {
    const projectedUsagePct = ((totalBytes - freeBytes + rawSizeBytes) / totalBytes) * 100;
    if (projectedUsagePct >= criticalWatermarkPct) {
      throw new Error(
        `Staging ${rawSizeBytes} bytes would breach scratch critical watermark (${projectedUsagePct.toFixed(2)}% >= ${criticalWatermarkPct}%)`
      );
    }
  }

  await fsp.mkdir(jobTmpDir, { recursive: true });
  const stagedPath = path.join(jobTmpDir, "source_input.mp4");
  try {
    await copyFileFn(rawPath, stagedPath);
    const stagedStat = await fsp.stat(stagedPath);
    if (stagedStat.size !== rawSizeBytes) {
      throw new Error(
        `Ext4 scratch copy size mismatch for ${path.basename(rawPath)}: expected ${rawSizeBytes}, got ${stagedStat.size}`
      );
    }
    const [rawSha256, stagedSha256] = await Promise.all([
      hashFileFn(rawPath),
      hashFileFn(stagedPath),
    ]);
    if (rawSha256 !== stagedSha256) {
      throw new Error(
        `Ext4 scratch copy SHA-256 mismatch for ${path.basename(rawPath)}: source ${rawSha256} vs staged ${stagedSha256}`
      );
    }
    return { stagedPath, sizeBytes: stagedStat.size, sha256: stagedSha256 };
  } catch (err) {
    await fsp.rm(stagedPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Rejects partial or truncated source video timelines before chunk planning or
 * VMAF sampling runs, even when ffprobe exits 0.
 */
export function assertSourceTimelineCompleteness(
  timeline: VideoTimeline,
  rawProbeFrames: number,
  totalDurationSec: number,
  filePath: string,
  videoDurationSec?: number
): number {
  if (timeline.pts.length === 0) {
    throw new Error(`Raw recording contains no decodable video frames: ${path.basename(filePath)}`);
  }
  const recordingWindow = videoWindow(timeline, 0, totalDurationSec);
  const rawFrameCount = recordingWindow.last - recordingWindow.first;
  if (rawFrameCount === 0) {
    throw new Error("Raw recording contains no decodable video frames");
  }
  if (rawProbeFrames > 0) {
    if (timeline.pts.length > rawProbeFrames + 2) {
      throw new Error(
        `Incomplete or inconsistent source probe for ${path.basename(filePath)}: timeline has ${timeline.pts.length} frames vs probe ${rawProbeFrames}`
      );
    }
    if (rawProbeFrames - timeline.pts.length > MAX_LEADING_NON_DISPLAYABLE_PACKETS) {
      throw new Error(
        `Incomplete source video timeline for ${path.basename(filePath)}: decoded ${timeline.pts.length} of ${rawProbeFrames} expected frames/packets`
      );
    }
  } else {
    const expectedVideoEndSec =
      videoDurationSec !== undefined && Number.isFinite(videoDurationSec) && videoDurationSec > 0
        ? videoDurationSec
        : totalDurationSec;
    const firstPts = timeline.pts[0]!;
    const lastPts = timeline.pts[timeline.pts.length - 1]!;
    const estimatedStepSec =
      timeline.pts.length >= 2
        ? ((lastPts - firstPts) * timeline.tick) / (timeline.pts.length - 1)
        : 0;
    const coveredEndSec = lastPts * timeline.tick - timeline.origin;
    const endToleranceSec = Math.max(2.0, expectedVideoEndSec * 0.1, estimatedStepSec * 2);
    if (coveredEndSec < expectedVideoEndSec - endToleranceSec) {
      throw new Error(
        `Incomplete source video timeline for ${path.basename(filePath)}: timeline covers ${coveredEndSec.toFixed(2)}s of ${expectedVideoEndSec.toFixed(2)}s`
      );
    }
  }
  return rawFrameCount;
}

export interface EstimateScratchBudgetOptions {
  rawSizeBytes: number;
  durationSec: number;
  probeSampleSec: number;
  chunkCount: number;
  stageSource: boolean;
  concurrencySlots?: number;
}

/**
 * Estimates peak scratch disk bytes required for one or more concurrent transcode jobs:
 * optional staged source + chunk MP4s + candidate FFV1 + cached reference FFV1s.
 */
export function estimateScratchBudgetBytes(options: EstimateScratchBudgetOptions): number {
  const {
    rawSizeBytes,
    durationSec,
    probeSampleSec,
    chunkCount,
    stageSource,
  } = options;
  const envConcurrency = Number(process.env.TRANSCODE_CONCURRENCY);
  const concurrencySlots = Math.max(
    1,
    options.concurrencySlots ??
      (Number.isFinite(envConcurrency) && envConcurrency > 0 ? Math.floor(envConcurrency) : 1)
  );
  const safeDuration = Math.max(1, Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 1);
  const safeSampleSec = Math.min(safeDuration, Math.max(1, probeSampleSec));
  const estimatedSampleFfv1Bytes = Math.ceil((rawSizeBytes / safeDuration) * safeSampleSec * 4);
  const stagedSourceBytes = stageSource ? rawSizeBytes : 0;
  const estimatedChunkMp4Bytes = rawSizeBytes;
  const candidateFfv1Bytes = estimatedSampleFfv1Bytes;
  const cachedReferenceFfv1Bytes = estimatedSampleFfv1Bytes * Math.max(1, chunkCount) * 2;
  const perSlotBytes =
    stagedSourceBytes + estimatedChunkMp4Bytes + candidateFfv1Bytes + cachedReferenceFfv1Bytes;
  return perSlotBytes * concurrencySlots;
}

async function getDirectorySizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  try {
    const entries = await fsp.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await getDirectorySizeBytes(fullPath);
      } else if (entry.isFile()) {
        const st = await fsp.stat(fullPath).catch(() => null);
        if (st) total += st.size;
      }
    }
  } catch {
    // ignore transient unlink/readdir races
  }
  return total;
}

export interface TranscodeJobOptions {
  pool: Pool;
  redis?: Redis | null;
  io?: any;
  deleteRawAfterVerify?: boolean;
  rawDeleteGraceSec?: number;
  tmpDir?: string;
  compressedDir?: string;
  probeIntervalSec?: number;
  maxChunksPerRecording?: number;
  minTailChunkSec?: number;
  probeSampleSec?: number;
  activityWindowSec?: number;
  cqMin?: number;
  cqMax?: number;
  cqSafetyMargin?: number;
  managedByWorker?: boolean;
  executor?: typeof defaultProcessExecutor;
  timelineThreads?: number;
  stageRemoteRaw?: boolean | "reactive";
  mountInfoContent?: string;
  mountPlatform?: NodeJS.Platform;
  statfsFn?: typeof fsp.statfs;
  concurrencySlots?: number;
}

export interface TranscodeChunkPlanEntry {
  chunkIndex: number;
  startOffsetSec: number;
  durationSec: number;
}

export interface ComputeTranscodeChunkPlanOptions {
  probeIntervalSec?: number;
  maxChunksPerRecording?: number;
  minTailChunkSec?: number;
  enforceMaxChunks?: boolean;
}

export interface TranscodeChunkPlan {
  chunks: TranscodeChunkPlanEntry[];
  effectiveIntervalSec: number;
  probeIntervalSec: number;
  maxChunksPerRecording: number;
  enforceMaxChunks: boolean;
}

export interface TranscodeResult {
  recordingId: number;
  status: "COMPLETED" | "SKIPPED" | "FAILED";
  rawSizeBytes: number;
  compressedSizeBytes?: number;
  savingsBytes?: number;
  savingsPct?: number;
  vmafMean?: number;
  vmafP25?: number;
  qualityGateMet: boolean;
  compressedPath?: string;
  failureReason?: string;
}

/**
 * Resolves the active encoder with strict nullable per-camera override precedence:
 * - Explicit non-null per-camera `preferred_encoder` overrides global setting (including `av1_nvenc`).
 * - Null/empty per-camera `preferred_encoder` inherits `compression.preferredEncoder`.
 * - Falls back to `av1_nvenc`.
 */
export function resolveSelectedEncoder(
  cameraPreferredEncoder?: string | null,
  configuredEncoder?: string | null
): string {
  const camEnc = cameraPreferredEncoder?.trim() || "";
  const sysEnc = configuredEncoder?.trim() || "";
  return camEnc || sysEnc || "av1_nvenc";
}

export function calculateWeightedVmafMean(
  chunks: Array<{ vmafMean: number; durationSec?: number }>
): number {
  if (chunks.length === 0) return 0;
  const totalWeightedDuration = chunks.reduce((acc, c) => acc + (c.durationSec || 1), 0);
  return Number(
    (
      chunks.reduce((acc, c) => acc + c.vmafMean * (c.durationSec || 1), 0) /
      Math.max(1, totalWeightedDuration)
    ).toFixed(2)
  );
}

export function frameCountTolerance(chunkCount: number): number {
  return 2 * Math.max(1, chunkCount);
}

/**
 * Computes the absolute sample start timestamp inside a multi-chunk recording for
 * post-concat Check 5 verification without double-counting `startOffsetSec` (CRIT-04).
 */
export function computeChunkVerifyStartSec(
  chunk: { startOffsetSec: number; durationSec: number; sampleStartSec: number },
  verifySampleSec: number,
  totalDurationSec: number
): number {
  const maxOffsetInChunk = Math.max(0, chunk.durationSec - verifySampleSec);
  const relOffset = Math.max(
    0,
    Math.min(chunk.sampleStartSec - chunk.startOffsetSec, maxOffsetInChunk)
  );
  return Math.min(
    chunk.startOffsetSec + relOffset,
    Math.max(0, totalDurationSec - verifySampleSec)
  );
}

/**
 * Computes a bounded transcode chunk plan covering `[0, totalDurationSec]` with
 * sub-`minTailChunkSec` tail absorption into the preceding chunk.
 *
 * Max-chunk capping (`MAX_CHUNKS_PER_RECORDING`, default 12) is enforced whenever
 * `options.maxChunksPerRecording` is explicitly provided OR `options.probeIntervalSec`
 * is omitted (production calls relying on `PROBE_INTERVAL_SEC` env/default). Callers
 * passing an explicit `probeIntervalSec` without `maxChunksPerRecording` preserve their
 * exact interval unless `enforceMaxChunks: true` is supplied.
 */
export function computeTranscodeChunkPlan(
  totalDurationSec: number,
  options: ComputeTranscodeChunkPlanOptions = {}
): TranscodeChunkPlan {
  const envInterval = Number(process.env.PROBE_INTERVAL_SEC);
  const defaultInterval =
    Number.isFinite(envInterval) && envInterval > 0 ? envInterval : 600;
  const probeIntervalSec =
    options.probeIntervalSec !== undefined &&
    Number.isFinite(options.probeIntervalSec) &&
    options.probeIntervalSec > 0
      ? options.probeIntervalSec
      : defaultInterval;

  const envMaxChunks = Number(process.env.MAX_CHUNKS_PER_RECORDING);
  const defaultMaxChunks =
    Number.isFinite(envMaxChunks) && envMaxChunks >= 1
      ? Math.floor(envMaxChunks)
      : 12;
  const maxChunksPerRecording =
    options.maxChunksPerRecording !== undefined &&
    Number.isFinite(options.maxChunksPerRecording) &&
    options.maxChunksPerRecording >= 1
      ? Math.floor(options.maxChunksPerRecording)
      : defaultMaxChunks;

  const minTailChunkSec =
    options.minTailChunkSec !== undefined &&
    Number.isFinite(options.minTailChunkSec) &&
    options.minTailChunkSec >= 0
      ? options.minTailChunkSec
      : 2.0;

  const enforceMaxChunks =
    options.enforceMaxChunks ??
    (options.maxChunksPerRecording !== undefined ||
      options.probeIntervalSec === undefined);

  if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) {
    return {
      chunks: [],
      effectiveIntervalSec: probeIntervalSec,
      probeIntervalSec,
      maxChunksPerRecording,
      enforceMaxChunks,
    };
  }

  let effectiveIntervalSec = probeIntervalSec;
  if (
    enforceMaxChunks &&
    totalDurationSec > probeIntervalSec &&
    Math.ceil(totalDurationSec / probeIntervalSec) > maxChunksPerRecording
  ) {
    effectiveIntervalSec = Math.ceil(totalDurationSec / maxChunksPerRecording);
  }

  const rawCount = Math.max(1, Math.ceil(totalDurationSec / effectiveIntervalSec));
  const chunks: TranscodeChunkPlanEntry[] = [];
  for (let k = 0; k < rawCount; k++) {
    const startOffsetSec = k * effectiveIntervalSec;
    const durationSec = Number(
      Math.min(effectiveIntervalSec, totalDurationSec - startOffsetSec).toFixed(6)
    );
    if (durationSec <= 1e-9) continue;
    chunks.push({
      chunkIndex: chunks.length,
      startOffsetSec,
      durationSec,
    });
  }

  if (chunks.length > 1) {
    const last = chunks[chunks.length - 1]!;
    if (last.durationSec < minTailChunkSec) {
      chunks.pop();
      const prev = chunks[chunks.length - 1]!;
      prev.durationSec = Number((totalDurationSec - prev.startOffsetSec).toFixed(6));
    }
  }

  return {
    chunks,
    effectiveIntervalSec,
    probeIntervalSec,
    maxChunksPerRecording,
    enforceMaxChunks,
  };
}

/**
 * Full Transcoding & Smart Probing Pipeline Execution (Spec §8.3-§8.7).
 */
export async function processRecordingTranscode(
  recordingId: number,
  options: TranscodeJobOptions
): Promise<TranscodeResult> {
  const envScratchDir = process.env.TRANSCODE_SCRATCH_DIR?.trim() || "";
  const {
    pool,
    redis,
    io,
    deleteRawAfterVerify = process.env.DELETE_RAW_AFTER_VERIFY === "true",
    rawDeleteGraceSec = Number(process.env.RAW_DELETE_GRACE_SEC) || 3600,
    tmpDir = envScratchDir
      ? path.resolve(envScratchDir)
      : path.resolve(process.env.TEMP_DIR || process.env.TMP_DIR || "/data/tmp"),
    compressedDir = path.resolve(process.env.COMPRESSED_DIR || "/data/compressed"),
    probeSampleSec = Number(process.env.PROBE_SAMPLE_SEC) || 10,
    activityWindowSec = Number(process.env.ACTIVITY_WINDOW_SEC) || 20,
    cqMin = Number(process.env.CQ_MIN) || 18,
    cqMax = Number(process.env.CQ_MAX) || 48,
    cqSafetyMargin = Number(process.env.CQ_SAFETY_MARGIN) || 0,
    managedByWorker = false,
    executor = defaultProcessExecutor,
  } = options;

  if (probeSampleSec > activityWindowSec) {
    throw new Error("PROBE_SAMPLE_SEC cannot exceed ACTIVITY_WINDOW_SEC");
  }

  const mediaRunner = new TranscodeMediaRunner(executor);
  let effectiveTmpDir = tmpDir;
  let effectiveCompressedDir = compressedDir;
  let jobTmpDir = path.join(effectiveTmpDir, `rec_${recordingId}`);
  let partialFinalPath: string | null = null;
  let stagedSourcePath: string | null = null;
  let cameraId = 0;

  const syncActiveStageCache = async (
    phase: string,
    percent: number,
    extra: Record<string, unknown> = {}
  ): Promise<void> => {
    if (!redis) return;
    const done = phase === "COMPLETED" || phase === "SKIPPED" || phase === "FAILED";
    const rAny = redis as any;
    if (done) {
      if (typeof rAny.hdel === "function") {
        await rAny.hdel("transcode:active_stage", String(recordingId)).catch(() => {});
      }
      return;
    }
    if (typeof rAny.hset === "function") {
      await rAny
        .hset(
          "transcode:active_stage",
          String(recordingId),
          JSON.stringify({
            phase,
            percent: Math.max(0, Math.min(100, Math.round(percent))),
            chunk_index: extra.chunk_index ?? null,
            total_chunks: extra.total_chunks ?? null,
            cq: extra.cq ?? null,
            iteration: extra.iteration ?? null,
            detail: extra.detail ?? null,
            updated_at: Date.now(),
          })
        )
        .catch(() => {});
      if (typeof rAny.expire === "function") {
        await rAny.expire("transcode:active_stage", 600).catch(() => {});
      }
    }
  };

  const emitProgress = async (
    phase: string,
    percent: number,
    extra: Record<string, unknown> = {}
  ): Promise<void> => {
    const done = phase === "COMPLETED" || phase === "SKIPPED" || phase === "FAILED";
    const payload = {
      recording_id: recordingId,
      camera_id: cameraId,
      stage: phase,
      phase,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      done,
      ...extra,
    };
    const statusPayload = {
      recording_id: recordingId,
      camera_id: cameraId,
      status: phase,
    };
    if (redis) {
      await redis.publish("vmaf:progress", JSON.stringify(payload)).catch(() => { });
      await redis.publish("recording:status", JSON.stringify(statusPayload)).catch(() => { });
      await syncActiveStageCache(phase, percent, extra);
    }
    if (io) {
      io.to("system").emit("vmaf:progress", payload);
      io.to("system").emit("recording:status", statusPayload);
    }
  };

  try {
    // 1. Fetch recording and camera metadata
    const [recRows] = await pool.query<any[]>(
      `SELECT r.*, c.name as camera_name, c.target_vmaf, c.target_vmaf_p25,
              c.preferred_encoder, c.smart_ai_sampling, c.static_cq_cache, c.static_cq_cached_at
       FROM recordings r
       JOIN cameras c ON c.id = r.camera_id
       WHERE r.id = ?`,
      [recordingId]
    );

    if (recRows.length === 0) {
      throw new Error(`Recording ${recordingId} not found`);
    }

    const rec = recRows[0];
    cameraId = Number(rec.camera_id);
    const rawPathInput = typeof rec.raw_path === "string" ? rec.raw_path.trim() : "";
    if (!rawPathInput) {
      throw new Error(`Recording ${recordingId} has missing or blank raw_path`);
    }
    const rawPath = path.resolve(rawPathInput);
    const smartAiSampling = Boolean(rec.smart_ai_sampling);

    let configuredEncoder = "";
    let configuredPreset = "";
    let sysTargetVmafMean = 85.0;
    let sysTargetVmafP25 = 81.0;
    let finalPixelFormat: "nv12" | "p010le" = "p010le";
    let configuredVmafBackend: "cuda" | "cpu" = "cuda";

    try {
      const [cfgRows] = await pool.query<any[]>(
        "SELECT config_key, config_value FROM system_config WHERE config_key IN ('compression', 'storage')"
      );
      for (const cfgRow of cfgRows) {
        if (!cfgRow.config_value) continue;
        const val =
          typeof cfgRow.config_value === "string"
            ? JSON.parse(cfgRow.config_value)
            : cfgRow.config_value;
        if (cfgRow.config_key === "compression") {
          if (val?.preferredEncoder) configuredEncoder = String(val.preferredEncoder);
          if (val?.encoderPreset) configuredPreset = String(val.encoderPreset);
          if (val?.targetVmafMean != null && Number(val.targetVmafMean) > 0) {
            sysTargetVmafMean = Number(val.targetVmafMean);
          }
          if (val?.targetVmafP25 != null && Number(val.targetVmafP25) > 0) {
            sysTargetVmafP25 = Number(val.targetVmafP25);
          }
          if (val?.pixelFormat != null) {
            finalPixelFormat = normalizeLegacyPixelFormat(val.pixelFormat);
          }
          if (val?.vmafBackend === "cpu" || val?.vmafBackend === "cuda") {
            configuredVmafBackend = val.vmafBackend;
          }
        } else if (cfgRow.config_key === "storage") {
          const { resolveContainedSubdir } = await import("../config/storage-dirs.js");
          if (!options.compressedDir && val?.compressedDir) {
            const sub = await resolveContainedSubdir(String(val.compressedDir), undefined, {
              createIfMissing: true,
            }).catch(() => null);
            if (sub) effectiveCompressedDir = sub.canonicalPath;
          }
          if (!options.tmpDir && !envScratchDir && val?.tmpDir) {
            const sub = await resolveContainedSubdir(String(val.tmpDir), undefined, {
              createIfMissing: true,
            }).catch(() => null);
            if (sub) {
              effectiveTmpDir = sub.canonicalPath;
              jobTmpDir = path.join(effectiveTmpDir, `rec_${recordingId}`);
            }
          }
        }
      }
    } catch {
      // fallback
    }

    const targetVmafMean =
      rec.target_vmaf != null && Number(rec.target_vmaf) > 0
        ? Number(rec.target_vmaf)
        : sysTargetVmafMean;
    const targetVmafP25 =
      rec.target_vmaf_p25 != null && Number(rec.target_vmaf_p25) > 0
        ? Number(rec.target_vmaf_p25)
        : sysTargetVmafP25;

    const encoder = resolveSelectedEncoder(rec.preferred_encoder, configuredEncoder);
    const encoderPreset = resolveEncoderPreset(encoder, configuredPreset);

    // Verify raw file exists, distinguishing healthy-mount ENOENT from unavailable storage mount (BACKEND-004)
    const defaultStorageRoot = resolveDefaultStorageRoot();
    const tmpParentDir = options.tmpDir ? path.dirname(effectiveTmpDir) : null;
    const compressedParentDir = options.compressedDir
      ? path.dirname(effectiveCompressedDir)
      : null;
    const isInsideParent = (parentDir: string, childPath: string): boolean => {
      const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    };
    const rawStorageRoot = isInsideParent(defaultStorageRoot, rawPath)
      ? defaultStorageRoot
      : tmpParentDir && isInsideParent(tmpParentDir, rawPath)
        ? tmpParentDir
        : compressedParentDir && isInsideParent(compressedParentDir, rawPath)
          ? compressedParentDir
          : defaultStorageRoot;

    try {
      await fsp.access(rawPath);
    } catch (accessErr: any) {
      if (accessErr?.code === "ENOENT") {
        const mountHealthy = await isStorageMountHealthy(rawPathInput, rawStorageRoot);
        if (!mountHealthy) {
          throw new Error(
            `Storage mount unavailable at ${rawStorageRoot} while accessing raw file ${rawPath}`
          );
        }

        const missingRawSizeBytes = Number(rec.raw_size_bytes || 0);
        await transitionRecordingStatus(pool, recordingId, "SKIPPED", {
          failure_reason: MISSING_RAW_ON_HEALTHY_MOUNT_REASON,
        });
        await emitProgress("SKIPPED", 100);
        return {
          recordingId,
          status: "SKIPPED",
          rawSizeBytes: missingRawSizeBytes,
          qualityGateMet: false,
          failureReason: MISSING_RAW_ON_HEALTHY_MOUNT_REASON,
        };
      }
      throw accessErr;
    }

    const rawStat = await fsp.stat(rawPath);
    const rawSizeBytes = rec.raw_size_bytes ? Number(rec.raw_size_bytes) : rawStat.size;

    const [statusRows] = await pool.query<any[]>(
      "SELECT status FROM recordings WHERE id = ?",
      [recordingId]
    );
    let currentStatus = statusRows[0]?.status;

    const admissionDataDir =
      process.env.DATA_DIR ||
      (options.tmpDir ? path.dirname(effectiveTmpDir) : resolveDefaultStorageRoot());
    let admission = await checkDiskAdmission(pool, admissionDataDir);
    if (admission.allowed && path.resolve(effectiveTmpDir) !== path.resolve(admissionDataDir)) {
      await fsp.mkdir(effectiveTmpDir, { recursive: true });
      admission = await checkDiskAdmission(pool, effectiveTmpDir);
    }
    if (!admission.allowed) {
      if (currentStatus === "QUEUED") {
        await transitionRecordingStatus(pool, recordingId, "RAW");
      }
      if (redis) {
        await redis
          .publish(
            "system:alert",
            JSON.stringify({
              level: "critical",
              type: "disk_watermark",
              recording_id: recordingId,
              usage_pct: Number.isFinite(admission.usagePct) ? admission.usagePct : null,
              high_watermark: admission.highWatermark,
              critical_watermark: admission.criticalWatermark,
              timestamp: new Date().toISOString(),
            })
          )
          .catch(() => {});
      }
      return {
        recordingId,
        status: "SKIPPED",
        rawSizeBytes,
        qualityGateMet: false,
        failureReason: "DISK_CRITICAL_WATERMARK",
      };
    }

    const envStageMode = process.env.TRANSCODE_STAGE_REMOTE_RAW?.trim().toLowerCase();
    const stagePolicy =
      options.stageRemoteRaw !== undefined
        ? options.stageRemoteRaw
        : envStageMode === "false"
          ? false
          : envStageMode === "reactive"
            ? "reactive"
            : true;
    const mountStageInfo = await shouldStageSourceToScratch(rawPath, effectiveTmpDir, {
      mountInfoContent: options.mountInfoContent,
      platform: options.mountPlatform,
    });
    const scratchIsLocal = !(
      mountStageInfo.scratchFsType && NON_LOCAL_FS_TYPES.has(mountStageInfo.scratchFsType)
    );
    const willProactivelyStage =
      stagePolicy === true &&
      (options.stageRemoteRaw === true || mountStageInfo.stage);

    const estDurationSec = Number(rec.duration_sec) > 0 ? Number(rec.duration_sec) : 600;
    const estChunkPlan = computeTranscodeChunkPlan(estDurationSec, {
      probeIntervalSec: options.probeIntervalSec,
      maxChunksPerRecording: options.maxChunksPerRecording,
      minTailChunkSec: options.minTailChunkSec,
    });
    const requiredScratchBytes = estimateScratchBudgetBytes({
      rawSizeBytes,
      durationSec: estDurationSec,
      probeSampleSec,
      chunkCount: estChunkPlan.chunks.length || 1,
      stageSource: willProactivelyStage,
      concurrencySlots: options.concurrencySlots,
    });
    await fsp.mkdir(effectiveTmpDir, { recursive: true });
    const statfsFn = options.statfsFn ?? fsp.statfs;
    const scratchStatfs = await statfsFn(effectiveTmpDir).catch(() => null);
    if (scratchStatfs) {
      const scratchFreeBytes = Number(scratchStatfs.bsize) * Number(scratchStatfs.bavail);
      if (!Number.isFinite(scratchFreeBytes) || scratchFreeBytes < requiredScratchBytes) {
        if (currentStatus === "QUEUED") {
          await transitionRecordingStatus(pool, recordingId, "RAW");
        }
        if (redis) {
          await redis
            .publish(
              "system:alert",
              JSON.stringify({
                level: "critical",
                type: "scratch_budget_exceeded",
                recording_id: recordingId,
                free_bytes: Number.isFinite(scratchFreeBytes) ? scratchFreeBytes : null,
                required_bytes: requiredScratchBytes,
                timestamp: new Date().toISOString(),
              })
            )
            .catch(() => {});
        }
        return {
          recordingId,
          status: "SKIPPED",
          rawSizeBytes,
          qualityGateMet: false,
          failureReason: "SCRATCH_BUDGET_INSUFFICIENT",
        };
      }
    }

    if (currentStatus !== "PROBING") {
      if (currentStatus !== "QUEUED") {
        await transitionRecordingStatus(pool, recordingId, "QUEUED");
        currentStatus = "QUEUED";
      }
      await transitionRecordingStatus(pool, recordingId, "PROBING");
    }
    await fsp.mkdir(jobTmpDir, { recursive: true });

    // 2. Fetch activity windows for this recording
    const [winRows] = await pool.query<any[]>(
      `SELECT window_index, start_offset_sec, weighted_activity_score
       FROM recording_activity_windows
       WHERE recording_id = ?
       ORDER BY window_index ASC`,
      [recordingId]
    );

    const stageTimings: Record<string, number> = {};
    let peakScratchBytes = 0;
    const scratchMeasuredStages = new Set([
      "stage_source_ext4",
      "stage_reference",
      "encode_probe",
      "encode_final",
      "verify_pair_staging",
      "concat",
      "publish_single_chunk",
    ]);
    const measure = async <T>(stage: string, run: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      try {
        return await run();
      } finally {
        stageTimings[stage] = (stageTimings[stage] ?? 0) + performance.now() - started;
        if (scratchMeasuredStages.has(stage)) {
          peakScratchBytes = Math.max(peakScratchBytes, await getDirectorySizeBytes(jobTmpDir));
        }
      }
    };

    let effectiveSourcePath = rawPath;

    const stageIntoJobScratch = async (reason: string): Promise<void> => {
      if (stagedSourcePath !== null) return;
      await emitProgress("PROBING", 1, { detail: "stage_source_ext4" });
      const staged = await measure("stage_source_ext4", () =>
        stageSourceToScratch({
          rawPath,
          rawSizeBytes: rawStat.size,
          jobTmpDir,
          scratchRootDir: effectiveTmpDir,
          statfsFn: options.statfsFn,
        })
      );
      stagedSourcePath = staged.stagedPath;
      effectiveSourcePath = staged.stagedPath;
      console.info(
        `[Pipeline] Staged source #${recordingId} (${reason}) to ext4 ${stagedSourcePath} (sha256=${staged.sha256.slice(0, 12)}, bytes=${staged.sizeBytes})`
      );
    };

    if (willProactivelyStage) {
      await stageIntoJobScratch(
        mountStageInfo.sourceFsType ? `mount:${mountStageInfo.sourceFsType}` : "forced"
      );
    }

    const loadSourceMetadataAndTimeline = async (sourcePath: string) => {
      await emitProgress("PROBING", 2, { detail: "probe_metadata" });
      const probe = await measure("probe_metadata", () =>
        mediaRunner.probeMedia(sourcePath, { skipPacketCount: true })
      );
      const durationSec =
        Number.isFinite(probe.duration) && probe.duration > 0
          ? probe.duration
          : Number(rec.duration_sec);
      if (!Number.isFinite(durationSec) || durationSec <= 0) {
        throw new Error(`Invalid raw recording duration: ${durationSec}`);
      }
      await emitProgress("PROBING", 3, { detail: "timeline_source" });
      const timeline = await measure("timeline_packets", () =>
        mediaRunner.probeVideoTimeline(sourcePath, {
          decodeTimeoutMs: Math.max(120_000, durationSec * 1000),
          threads: options.timelineThreads ?? (stagedSourcePath ? 6 : 2),
        })
      );
      const frameCount = assertSourceTimelineCompleteness(
        timeline,
        probe.frames,
        durationSec,
        sourcePath,
        probe.videoDuration
      );
      return { rawProbe: probe, totalDurationSec: durationSec, rawTimeline: timeline, rawFrameCount: frameCount };
    };

    let rawProbe: Awaited<ReturnType<typeof mediaRunner.probeMedia>>;
    let totalDurationSec: number;
    let rawTimeline: Awaited<ReturnType<typeof mediaRunner.probeVideoTimeline>>;
    let rawFrameCount: number;
    try {
      ({ rawProbe, totalDurationSec, rawTimeline, rawFrameCount } =
        await loadSourceMetadataAndTimeline(effectiveSourcePath));
    } catch (sourceErr) {
      const canReactiveFallback =
        stagedSourcePath === null &&
        stagePolicy !== false &&
        scratchIsLocal &&
        (stagePolicy === "reactive" && (mountStageInfo.stage || options.stageRemoteRaw === "reactive"));
      if (!canReactiveFallback) {
        throw sourceErr;
      }
      console.warn(
        `[Pipeline] Source probe/timeline failed on ${mountStageInfo.sourceFsType ?? "remote"} mount for #${recordingId}; retrying via hash-verified ext4 scratch copy: ${sourceErr instanceof Error ? sourceErr.message : String(sourceErr)}`
      );
      await stageIntoJobScratch("reactive-fallback");
      ({ rawProbe, totalDurationSec, rawTimeline, rawFrameCount } =
        await loadSourceMetadataAndTimeline(effectiveSourcePath));
    }

    const chunkPlan = computeTranscodeChunkPlan(totalDurationSec, {
      probeIntervalSec: options.probeIntervalSec,
      maxChunksPerRecording: options.maxChunksPerRecording,
      minTailChunkSec: options.minTailChunkSec,
    });
    const chunkCount = chunkPlan.chunks.length;
    const chunkResults: Array<{
      chunkRowId: number | null;
      chunkIndex: number;
      startOffsetSec: number;
      durationSec: number;
      samplingMode: string;
      sampleStartSec: number;
      optimalCq: number;
      chunkVideoPath: string;
      source: VideoWindow;
      probeRef?: {
        path: string;
        sourcePath: string;
        timelineOrigin: number;
        timelineTick: number;
        first: number;
        last: number;
        start: number;
        end: number;
      };
    }> = [];
    let droppedEmptyTail = false;

    // 3. Process each chunk (Probing Phase)
    for (const plannedChunk of chunkPlan.chunks) {
      const k = plannedChunk.chunkIndex;
      const chunkStartSec = plannedChunk.startOffsetSec;
      const chunkDurationSec = plannedChunk.durationSec;
      if (chunkDurationSec <= 0) continue;

      const chunkTmpDir = path.join(jobTmpDir, `chunk_${k}`);
      await fsp.mkdir(chunkTmpDir, { recursive: true });

      const winResult = selectProbeWindow({
        chunkIndex: k,
        chunkStartSec,
        chunkDurationSec,
        sampleDurationSec: probeSampleSec,
        windowDurationSec: activityWindowSec,
        smartAiSampling,
        windows: winRows as ActivityWindow[],
        staticCqCache: rec.static_cq_cache
          ? { cq: Number(rec.static_cq_cache), cachedAt: rec.static_cq_cached_at }
          : null,
      });

      const chunkEnd = chunkStartSec + chunkDurationSec;
      const source = videoWindow(rawTimeline, chunkStartSec, chunkDurationSec);
      if (source.first === source.last && k > 0 && k === chunkPlan.chunks.length - 1) {
        droppedEmptyTail = true;
        continue;
      }
      let effectiveSampleStart = winResult.sampleStartSec;
      let sample = videoWindow(rawTimeline, effectiveSampleStart, Math.min(probeSampleSec, chunkEnd - effectiveSampleStart));
      if (sample.last - sample.first < 2) {
        effectiveSampleStart = chunkStartSec;
        sample = videoWindow(rawTimeline, chunkStartSec, Math.min(probeSampleSec, chunkDurationSec));
      }

      // Pre-create recording_chunks row BEFORE searchCq so vmaf_probe_logs.chunk_id is populated (MED-02)
      await pool.query(
        `INSERT INTO recording_chunks (
          recording_id, chunk_index, start_offset_sec, duration_sec,
          sampling_mode, sample_start_sec, status
        ) VALUES (?, ?, ?, ?, ?, ?, 'PROBING')
        ON DUPLICATE KEY UPDATE
          start_offset_sec = VALUES(start_offset_sec),
          duration_sec = VALUES(duration_sec),
          sampling_mode = VALUES(sampling_mode),
          sample_start_sec = VALUES(sample_start_sec),
          status = 'PROBING'`,
        [
          recordingId,
          k,
          Math.round(chunkStartSec),
          Math.round(chunkDurationSec),
          winResult.samplingMode,
          effectiveSampleStart,
        ]
      );
      const [chunkIdRows] = await pool.query<any[]>(
        "SELECT id FROM recording_chunks WHERE recording_id = ? AND chunk_index = ? LIMIT 1",
        [recordingId, k]
      );
      const chunkRowId: number | null = chunkIdRows[0]?.id ? Number(chunkIdRows[0].id) : null;

      let optimalCq = winResult.cachedCq || 28;
      let gateMet: boolean | null = null;
      let chunkVmafMean: number | null = null;
      let chunkVmafP25: number | null = null;
      let chunkProbeRef: {
        path: string;
        sourcePath: string;
        timelineOrigin: number;
        timelineTick: number;
        first: number;
        last: number;
        start: number;
        end: number;
      } | undefined;

      if (winResult.samplingMode === "static_cache" && winResult.cachedCq) {
        optimalCq = winResult.cachedCq;
      } else {
        const referencePath = path.join(chunkTmpDir, "reference.nut");
        const context = "recording=" + recordingId + " phase=probe chunk=" + k +
          " sourcePTS=[" + sample.start + "," + sample.end + ") tick=" + rawTimeline.tick;
        const reference = await measure("stage_reference", () =>
          mediaRunner.stageVideoWindow(effectiveSourcePath, referencePath, sample, context));
        let iteration = 0;
        const cqSearchRes = await searchCq(
          async (testedCq: number): Promise<VmafScore> => {
            iteration++;
            const distSamplePath = path.join(chunkTmpDir, `dist_cq${testedCq}.mp4`);
            const probeStartMs = Date.now();

            try {
              await measure("encode_probe", () => mediaRunner.encodeProbeSample8Bit({
                encoder, preset: encoderPreset, cqOrCrf: testedCq,
                inputPath: referencePath, outputPath: distSamplePath, stagedInput: true,
              }));
              const dist = await measure("probe_packet_timeline", () => mediaRunner.probeVideoTimeline(distSamplePath));
              assertVideoCadence(reference, sliceVideoWindow(dist, 0, dist.pts.length), context);
              const vmafRes = await measure("score_vmaf", () => mediaRunner.scoreVmaf(distSamplePath, referencePath, {
                sampleDurationSec: probeSampleSec,
                cudaEnabled: configuredVmafBackend !== "cpu",
                referenceFrames: sample.last - sample.first,
                dimensions: { width: rawProbe.width, height: rawProbe.height },
                paired: true,
                context: context + " cq=" + testedCq,
                tempDir: chunkTmpDir,
              }));

              const durationMs = Date.now() - probeStartMs;

              await pool.query(
                `INSERT INTO vmaf_probe_logs (
                  recording_id, chunk_id, iteration_num, tested_cq, sample_vmaf_mean,
                  sample_vmaf_p25, sample_vmaf_hmean, sample_vmaf_min, backend,
                  frames_scored, duration_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  recordingId,
                  chunkRowId,
                  iteration,
                  testedCq,
                  vmafRes.mean,
                  vmafRes.p25,
                  vmafRes.hmean ?? null,
                  vmafRes.min ?? null,
                  vmafRes.backend,
                  vmafRes.framesScored,
                  durationMs,
                ]
              );

              const probePercent = Math.max(
                2,
                Math.min(44, Math.round(((k + Math.min(iteration, 6) / 7) / Math.max(1, chunkCount)) * 45))
              );
              const probeStepPayload = {
                recording_id: recordingId,
                camera_id: cameraId,
                chunk_id: chunkRowId,
                chunk_index: k,
                iteration,
                cq: testedCq,
                vmaf_mean: vmafRes.mean,
                vmaf_p25: vmafRes.p25,
                backend: vmafRes.backend,
                duration_ms: durationMs,
                stage: "PROBING",
                phase: "PROBING",
                percent: probePercent,
                done: false,
              };

              if (redis) {
                await redis.publish("transcode:probe_step", JSON.stringify(probeStepPayload));
                await redis.publish("vmaf:progress", JSON.stringify(probeStepPayload));
                await syncActiveStageCache("PROBING", probePercent, {
                  chunk_index: k,
                  total_chunks: chunkCount,
                  iteration,
                  cq: testedCq,
                  detail: `probe_cq_${vmafRes.backend}`,
                });
              }
              if (io) {
                io.to("system").emit("transcode:probe_step", probeStepPayload);
                io.to("system").emit("vmaf:progress", probeStepPayload);
              }

              return {
                mean: vmafRes.mean,
                p25: vmafRes.p25,
                hmean: vmafRes.hmean,
                min: vmafRes.min,
                backend: vmafRes.backend,
                frames: vmafRes.framesScored,
              };
            } finally {
              await fsp.unlink(distSamplePath).catch(() => {});
            }
          },
          (score) => score.mean >= targetVmafMean && score.p25 >= targetVmafP25,
          {
            cqMin,
            cqMax,
            safetyMargin: cqSafetyMargin,
            initialHint: rec.static_cq_cache ? Number(rec.static_cq_cache) : undefined,
          }
        );

        optimalCq = cqSearchRes.cq;
        gateMet = cqSearchRes.gateMet;
        chunkVmafMean = cqSearchRes.score.mean;
        chunkVmafP25 = cqSearchRes.score.p25;

        // Retain reference.nut until verification completes for potential reuse in primary check (#7)
        chunkProbeRef = {
          path: referencePath,
          sourcePath: effectiveSourcePath,
          timelineOrigin: rawTimeline.origin,
          timelineTick: rawTimeline.tick,
          first: sample.first,
          last: sample.last,
          start: sample.start,
          end: sample.end,
        };

        // Persist calibrated static CQ cache on static scene (HIGH-08)
        if (winResult.isStaticScene && gateMet) {
          await pool.query(
            "UPDATE cameras SET static_cq_cache = ?, static_cq_cached_at = UTC_TIMESTAMP(3) WHERE id = ?",
            [optimalCq, cameraId]
          );
          rec.static_cq_cache = optimalCq;
          rec.static_cq_cached_at = new Date();
        }
      }

      chunkResults.push({
        chunkRowId,
        chunkIndex: k,
        startOffsetSec: chunkStartSec,
        durationSec: chunkDurationSec,
        samplingMode: winResult.samplingMode,
        sampleStartSec: effectiveSampleStart,
        optimalCq,
        chunkVideoPath: path.join(jobTmpDir, `chunk_${k}.mp4`),
        source,
        probeRef: chunkProbeRef,
      });

      await pool.query(
        `UPDATE recording_chunks
         SET optimal_cq = ?, gate_met = ?, vmaf_mean = ?, vmaf_p25 = ?, status = 'PENDING'
         WHERE recording_id = ? AND chunk_index = ?`,
        [optimalCq, gateMet === null ? null : Number(gateMet), chunkVmafMean, chunkVmafP25, recordingId, k]
      );
    }

    // 4. Encoding Phase
    await transitionRecordingStatus(pool, recordingId, "ENCODING");
    await emitProgress("ENCODING", 45, { total_chunks: chunkResults.length, chunk_index: 0 });

    const chunkAudioMode = rawProbe.hasAudio === false ? "none" :
      chunkResults.length === 1 && !droppedEmptyTail && rawTimeline.origin === 0 ? "copy" : "aac";

    const encodeChunk = async (chunk: typeof chunkResults[number]) => {
      await measure("encode_final", () => mediaRunner.encodeFinalChunk({
        encoder,
        preset: encoderPreset,
        cqOrCrf: Number(chunk.optimalCq),
        inputPath: effectiveSourcePath,
        outputPath: chunk.chunkVideoPath,
        startOffsetSec: chunk.startOffsetSec,
        durationSec: chunk.durationSec,
        pixelFormat: finalPixelFormat,
        audioMode: chunkAudioMode,
        faststart: chunkResults.length === 1,
        window: chunk.source,
      }));
    };

    for (let encIdx = 0; encIdx < chunkResults.length; encIdx++) {
      const chunk = chunkResults[encIdx]!;
      await encodeChunk(chunk);

      await pool.query(
        "UPDATE recording_chunks SET status = 'ENCODED' WHERE recording_id = ? AND chunk_index = ?",
        [recordingId, chunk.chunkIndex]
      );
      await emitProgress(
        "ENCODING",
        45 + Math.round(((encIdx + 1) / Math.max(1, chunkResults.length)) * 33),
        { chunk_index: chunk.chunkIndex, total_chunks: chunkResults.length, cq: chunk.optimalCq }
      );
    }

    // Concat chunks into final.mp4.partial inside effectiveCompressedDir/cam{id}/
    const concatListPath = path.join(jobTmpDir, "chunks.txt");
    const camOutDir = path.join(effectiveCompressedDir, `cam${cameraId}`);
    await fsp.mkdir(camOutDir, { recursive: true });

    const rawBasename = path.basename(rawPath);
    const finalFilename = rawBasename.endsWith(".mp4") ? rawBasename : `${rawBasename}.mp4`;
    const finalFinalPath = path.join(camOutDir, finalFilename);
    partialFinalPath = `${finalFinalPath}.partial`;

    const mergedDurationSec =
      chunkResults.reduce((acc, c) => acc + c.durationSec, 0) || totalDurationSec;
    const expectedDurationSec = droppedEmptyTail ? mergedDurationSec : totalDurationSec;
    const concatOptions = {
      chunkPaths: chunkResults.map((c) => c.chunkVideoPath),
      concatListPath,
      outputPath: partialFinalPath,
      encoder,
      totalDurationSec: mergedDurationSec,
    };
    const publishCandidateArtifact = async () => {
      if (chunkResults.length === 1) {
        await measure("publish_single_chunk", () =>
          fsp.copyFile(chunkResults[0]!.chunkVideoPath, partialFinalPath!)
        );
      } else {
        await measure("concat", () => mediaRunner.concatChunks(concatOptions));
      }
    };
    await emitProgress("ENCODING", 79, {
      total_chunks: chunkResults.length,
      detail: chunkResults.length === 1 ? "single_chunk_publish" : "concat",
    });
    await publishCandidateArtifact();

    // 5. Verification Phase (Spec §8.6)
    await transitionRecordingStatus(pool, recordingId, "VERIFYING", {
      compressed_path: partialFinalPath,
    });
    await emitProgress("VERIFYING", 82, { total_chunks: chunkResults.length });

    const compProbe = await mediaRunner.probeMedia(partialFinalPath);
    if (!Number.isFinite(compProbe.duration) || compProbe.duration <= 0) {
      throw new Error(`Compressed output has no readable duration: ${compProbe.duration}`);
    }
    const durationDelta = Math.abs(compProbe.duration - expectedDurationSec);
    const maxAllowedDelta = Math.max(1.0, expectedDurationSec * 0.005);

    if (durationDelta > maxAllowedDelta) {
      throw new Error(
        `Duration check failed: raw ${expectedDurationSec}s vs compressed ${compProbe.duration}s (delta ${durationDelta}s > ${maxAllowedDelta}s)`
      );
    }

    const compStat = await fsp.stat(partialFinalPath);
    let compressedSizeBytes = compStat.size;

    if (compressedSizeBytes >= rawSizeBytes) {
      await fsp.unlink(partialFinalPath);
      partialFinalPath = null;

      await transitionRecordingStatus(pool, recordingId, "SKIPPED", {
        raw_size_bytes: rawSizeBytes,
        compressed_size_bytes: null as any,
        compressed_path: null as any,
        failure_reason: `No space gain: compressed (${compressedSizeBytes}) >= raw (${rawSizeBytes})`,
      });
      await emitProgress("SKIPPED", 100);

      return {
        recordingId,
        status: "SKIPPED",
        rawSizeBytes,
        compressedSizeBytes,
        qualityGateMet: false,
        failureReason: "No space gain",
      };
    }

    const frameTolerance = frameCountTolerance(chunkResults.length);
    if (compProbe.frames > 0) {
      const frameDelta = Math.abs(compProbe.frames - rawFrameCount);
      if (frameDelta > frameTolerance) {
        throw new Error(
          `Frame-count parity failed: raw ${rawFrameCount} vs compressed ${compProbe.frames} (delta ${frameDelta} > ${frameTolerance})`
        );
      }
    }

    // Check 5: per-chunk sample re-check against the FINAL artifact (CRIT-04 relative offset math)
    const verifySampleSec = Math.max(1, Math.min(probeSampleSec, Math.floor(expectedDurationSec)));
    const MAX_VERIFY_RETRIES = 2;
    const finalArtifactPath = partialFinalPath;
    const verifyStartMs = Date.now();

    const recheckResults: Array<{ chunkIndex: number; mean: number; p25: number; gateMet: boolean; cq: number; backend: "cuda" | "cpu"; frames: number }> =
      [];
    const verifiedChunkCache = new Map<
      number,
      {
        key: string;
        result: { chunkIndex: number; mean: number; p25: number; gateMet: boolean; cq: number; backend: "cuda" | "cpu"; frames: number };
        backends: { cuda: number; cpu: number };
      }
    >();
    let failingChunks: typeof chunkResults = [];
    let verifyAttempt = 0;
    const verificationBackends = { cuda: 0, cpu: 0 };

    const independentWindows = new Map<number, VideoWindow | null>();
    const verifyDistPath = path.join(jobTmpDir, "verify-dist.nut");
    let expectedVideoFrames = 0;
    while (true) {
      recheckResults.length = 0;
      failingChunks = [];
      verificationBackends.cuda = 0;
      verificationBackends.cpu = 0;
      const finalTimeline = await mediaRunner.probeVideoTimeline(finalArtifactPath);
      let outputFirst = 0;

      for (const chunk of chunkResults) {
        const context = "recording=" + recordingId + " phase=verify chunk=" + chunk.chunkIndex + " pass=" + verifyAttempt;
        const chunkTimeline = await mediaRunner.probeVideoTimeline(chunk.chunkVideoPath);
        const outputLast = outputFirst + chunkTimeline.pts.length;
        const chunkWindow = sliceVideoWindow(chunkTimeline, 0, chunkTimeline.pts.length);
        assertVideoCadence(chunk.source, chunkWindow, context + " encoded chunk");
        if (outputLast > finalTimeline.pts.length) throw new Error(context + ": incomplete concat timeline");
        assertVideoCadence(chunkWindow, sliceVideoWindow(finalTimeline, outputFirst, outputLast), context + " concat");

        const chunkStat = await fsp.stat(chunk.chunkVideoPath).catch(() => null);
        const bitstreamKey = `${chunk.chunkIndex}:${chunk.optimalCq}:${chunkStat?.size ?? 0}:${Math.round(chunkStat?.mtimeMs ?? 0)}:${chunkTimeline.pts.length}`;
        const cachedChunk = verifyAttempt > 0 ? verifiedChunkCache.get(chunk.chunkIndex) : undefined;
        if (cachedChunk && cachedChunk.key === bitstreamKey && cachedChunk.result.gateMet) {
          outputFirst = outputLast;
          verificationBackends.cuda += cachedChunk.backends.cuda;
          verificationBackends.cpu += cachedChunk.backends.cpu;
          recheckResults.push(cachedChunk.result);
          console.info("[VMAF verification]", JSON.stringify({
            recordingId, chunkIndex: chunk.chunkIndex, pass: verifyAttempt,
            reused: true, cq: cachedChunk.result.cq, scoredFrames: cachedChunk.result.frames,
            backend: cachedChunk.result.backend, mean: cachedChunk.result.mean, p25: cachedChunk.result.p25,
            gateMet: true,
          }));
          const reuseProgressPct = Math.min(
            97,
            85 + Math.round((recheckResults.length / Math.max(1, chunkResults.length)) * 12)
          );
          await emitProgress("VERIFYING", reuseProgressPct, {
            chunk_index: chunk.chunkIndex,
            total_chunks: chunkResults.length,
            vmaf_mean: cachedChunk.result.mean,
            vmaf_p25: cachedChunk.result.p25,
            backend: cachedChunk.result.backend,
            detail: "reused_passing_chunk",
          });
          continue;
        }

        const absStart = computeChunkVerifyStartSec(chunk, verifySampleSec, expectedDurationSec);
        const duration = Math.min(verifySampleSec, chunk.startOffsetSec + chunk.durationSec - absStart);
        const primaryWindow = videoWindow(rawTimeline, absStart, duration);
        const chunkBackends = { cuda: 0, cpu: 0 };
        const scoreWindow = async (reference: VideoWindow, sampleDurationSec: number, sampleRole: "primary" | "independent") => {
          const sampleContext = context + " role=" + sampleRole;
          const started = performance.now();
          if (reference.last <= reference.first) throw new Error(sampleContext + ": empty source verification window");
          const distorted = sliceVideoWindow(finalTimeline,
            outputFirst + reference.first - chunk.source.first,
            outputFirst + reference.last - chunk.source.first);
          assertVideoCadence(reference, distorted, sampleContext + " verification sample");

          const canReuseProbeRef =
            sampleRole === "primary" &&
            chunk.probeRef !== undefined &&
            chunk.probeRef.sourcePath === effectiveSourcePath &&
            chunk.probeRef.timelineOrigin === rawTimeline.origin &&
            chunk.probeRef.timelineTick === rawTimeline.tick &&
            chunk.probeRef.first === reference.first &&
            chunk.probeRef.last === reference.last &&
            chunk.probeRef.start === reference.start &&
            chunk.probeRef.end === reference.end &&
            fs.existsSync(chunk.probeRef.path);
          const refCachePath = canReuseProbeRef
            ? chunk.probeRef!.path
            : path.join(jobTmpDir, `c${chunk.chunkIndex}_${sampleRole}_verify-raw.nut`);
          let vmaf;
          try {
            await measure("verify_pair_staging", async () => {
              if (!fs.existsSync(refCachePath)) {
                await Promise.all([
                  mediaRunner.stageVideoWindow(effectiveSourcePath, refCachePath, reference, sampleContext + " reference"),
                  mediaRunner.stageVideoWindow(finalArtifactPath, verifyDistPath, distorted, sampleContext + " distorted"),
                ]);
              } else {
                await mediaRunner.stageVideoWindow(finalArtifactPath, verifyDistPath, distorted, sampleContext + " distorted");
              }
            });
            vmaf = await measure("score_vmaf", () => mediaRunner.scoreVmaf(verifyDistPath, refCachePath, {
              sampleDurationSec,
              cudaEnabled: configuredVmafBackend !== "cpu",
              referenceFrames: reference.last - reference.first,
              dimensions: { width: rawProbe.width, height: rawProbe.height },
              paired: true,
              context: sampleContext + " rawPTS=[" + reference.start + "," + reference.end +
                ")@" + rawTimeline.tick + " outputPTS=[" + distorted.start + "," + distorted.end +
                ")@" + finalTimeline.tick,
              tempDir: jobTmpDir,
            }));
          } finally {
            await fsp.rm(verifyDistPath, { force: true });
          }

          if (!Number.isFinite(vmaf.mean) || !Number.isFinite(vmaf.p25)) {
            throw new Error(sampleContext + ": non-finite final VMAF score");
          }
          const gateMet = vmaf.mean >= targetVmafMean && vmaf.p25 >= targetVmafP25;
          verificationBackends[vmaf.backend]++;
          chunkBackends[vmaf.backend]++;
          console.info("[VMAF verification]", JSON.stringify({
            recordingId, chunkIndex: chunk.chunkIndex, pass: verifyAttempt, sampleRole,
            sourceFirst: reference.first, sourceLastExclusive: reference.last,
            sampleSec: sampleDurationSec, scoredFrames: vmaf.framesScored, backend: vmaf.backend,
            mean: vmaf.mean, p25: vmaf.p25, gateMet, reusedProbeRef: canReuseProbeRef,
            elapsedMs: Math.round(performance.now() - started),
          }));
          return { ...vmaf, gateMet };
        };

        const primary = await scoreWindow(primaryWindow, duration, "primary");
        let secondary: Awaited<ReturnType<typeof scoreWindow>> | null = null;
        if (primary.gateMet) {
          const needsIndependent = chunk.samplingMode === "static_cache" ||
            chunk.samplingMode === "blind_fallback" || chunk.durationSec >= 60 ||
            Math.abs(primary.mean - targetVmafMean) <= 2 || Math.abs(primary.p25 - targetVmafP25) <= 2;
          if (needsIndependent && !independentWindows.has(chunk.chunkIndex)) {
            const planned = selectIndependentWindow(chunk.startOffsetSec, chunk.durationSec, absStart, duration, verifySampleSec);
            const sample = planned ? videoWindow(rawTimeline, planned.start, planned.duration) : null;
            if (sample && !(sample.last <= primaryWindow.first || sample.first >= primaryWindow.last)) {
              throw new Error(context + ": independent sample overlaps primary frames");
            }
            if (sample && (sample.first < chunk.source.first || sample.last > chunk.source.last)) {
              throw new Error(context + ": independent sample outside source chunk");
            }
            const independent = sample && sample.last - sample.first >= 2 ? sample : null;
            independentWindows.set(chunk.chunkIndex, independent);
            if (!independent) console.info("[VMAF verification]", JSON.stringify({
              recordingId, chunkIndex: chunk.chunkIndex, pass: verifyAttempt, sampleRole: "independent",
              reason: "independent_sample_unavailable", sampleSec: planned?.duration ?? 0,
              sourceFrames: sample ? sample.last - sample.first : 0,
            }));
          }

          const independent = independentWindows.get(chunk.chunkIndex);
          secondary = independent ? await scoreWindow(
            independent, (independent.end - independent.start) * rawTimeline.tick, "independent"
          ) : null;
        }
        outputFirst = outputLast;
        const chunkBackend: "cuda" | "cpu" = chunkBackends.cpu > 0 ? "cpu" : "cuda";
        const chunkFramesScored = primary.framesScored + (secondary?.framesScored ?? 0);
        const gateMet = primary.gateMet && (secondary?.gateMet ?? true);
        const vmaf = {
          mean: Math.min(primary.mean, secondary?.mean ?? Infinity),
          p25: Math.min(primary.p25, secondary?.p25 ?? Infinity),
          backend: chunkBackend,
          framesScored: chunkFramesScored,
        };
        const chunkResultEntry = {
          chunkIndex: chunk.chunkIndex,
          mean: vmaf.mean,
          p25: vmaf.p25,
          gateMet,
          cq: chunk.optimalCq,
          backend: vmaf.backend,
          frames: vmaf.framesScored,
        };
        recheckResults.push(chunkResultEntry);
        if (gateMet) {
          verifiedChunkCache.set(chunk.chunkIndex, {
            key: bitstreamKey,
            result: chunkResultEntry,
            backends: chunkBackends,
          });
        }
        const verifyProgressPct =
          !gateMet && verifyAttempt < MAX_VERIFY_RETRIES
            ? verifyAttempt === 0
              ? 88
              : 93
            : Math.min(97, 85 + Math.round((recheckResults.length / Math.max(1, chunkResults.length)) * 12));
        await emitProgress(
          "VERIFYING",
          verifyProgressPct,
          {
            chunk_index: chunk.chunkIndex,
            total_chunks: chunkResults.length,
            vmaf_mean: vmaf.mean,
            vmaf_p25: vmaf.p25,
            backend: vmaf.backend,
          }
        );
        if (!gateMet) failingChunks.push(chunk);
      }

      if (outputFirst !== finalTimeline.pts.length) {
        throw new Error("Concat contains unmapped video frames for recording #" + recordingId);
      }
      expectedVideoFrames = outputFirst;
      if (failingChunks.length === 0 || verifyAttempt >= MAX_VERIFY_RETRIES) {
        break;
      }

      const retryableChunks = failingChunks.filter(chunk => chunk.optimalCq > cqMin);
      if (retryableChunks.length === 0) break;
      verifyAttempt++;
      for (const chunk of retryableChunks) {
        chunk.optimalCq = Math.max(cqMin, chunk.optimalCq - 2);
        await emitProgress("VERIFYING", verifyAttempt === 1 ? 89 : 94, {
          chunk_index: chunk.chunkIndex,
          total_chunks: chunkResults.length,
          pass: verifyAttempt,
          cq: chunk.optimalCq,
          detail: "verify_retry",
        });
        await encodeChunk(chunk);
        await pool.query(
          "UPDATE recording_chunks SET status = 'ENCODED', optimal_cq = ? WHERE recording_id = ? AND chunk_index = ?",
          [chunk.optimalCq, recordingId, chunk.chunkIndex]
        );
      }

      await emitProgress("VERIFYING", verifyAttempt === 1 ? 90 : 95, {
        total_chunks: chunkResults.length,
        pass: verifyAttempt,
        detail: "verify_retry",
      });
      await publishCandidateArtifact();
    }

    const totalFramesScored = recheckResults.reduce((total, sample) => total + sample.frames, 0);
    const sqlBackend: "cuda" | "cpu" = verificationBackends.cpu > 0 ? "cpu" : "cuda";
    const summaryBackendLabel =
      verificationBackends.cuda > 0 && verificationBackends.cpu > 0 ? "cuda+cpu" : sqlBackend;
    const reportVerificationTiming = () => console.info("[VMAF timing]", JSON.stringify({
      recordingId, retries: verifyAttempt, verificationBackends,
      framesScored: totalFramesScored,
      peak_scratch_bytes: peakScratchBytes,
      stageMs: Object.fromEntries(
        Object.entries(stageTimings).map(([stage, milliseconds]) => [stage, Math.round(milliseconds)])
      ),
    }));
    const finalProbe = verifyAttempt === 0 ? compProbe : await mediaRunner.probeMedia(finalArtifactPath);
    compressedSizeBytes = (await fsp.stat(finalArtifactPath)).size;
    if (!Number.isFinite(finalProbe.duration) || finalProbe.duration <= 0) {
      throw new Error(
        `Compressed output has no readable duration after verification: ${finalProbe.duration}`
      );
    }
    const finalDurationDelta = Math.abs(finalProbe.duration - expectedDurationSec);
    if (finalDurationDelta > maxAllowedDelta) {
      throw new Error(
        `Duration check failed after verification: raw ${expectedDurationSec}s vs compressed ${finalProbe.duration}s`
      );
    }
    if (finalProbe.frames > 0) {
      const finalFrameDelta = Math.abs(finalProbe.frames - rawFrameCount);
      if (finalFrameDelta > frameTolerance) {
        throw new Error(
        `Frame-count parity failed after verification: raw ${rawFrameCount} vs compressed ${finalProbe.frames} (delta ${finalFrameDelta} > ${frameTolerance})`
        );
      }
    }

    if (compressedSizeBytes >= rawSizeBytes) {
      await fsp.unlink(finalArtifactPath);
      partialFinalPath = null;
      await transitionRecordingStatus(pool, recordingId, "SKIPPED", {
        raw_size_bytes: rawSizeBytes,
        compressed_size_bytes: null as any,
        compressed_path: null as any,
        failure_reason: `No space gain after verification: compressed (${compressedSizeBytes}) >= raw (${rawSizeBytes})`,
      });
      await emitProgress("SKIPPED", 100);
      return {
        recordingId,
        status: "SKIPPED",
        rawSizeBytes,
        compressedSizeBytes,
        qualityGateMet: false,
        failureReason: "No space gain",
      };
    }

    if (recheckResults.length !== chunkResults.length || chunkResults.length === 0 ||
        new Set(recheckResults.map(result => result.chunkIndex)).size !== chunkResults.length) {
      throw new Error("Incomplete final VMAF verification");
    }
    const usedStaticCache = chunkResults.some((c) => c.samplingMode === "static_cache");
    const finalQualityGateMet = recheckResults.every(result => result.gateMet);
    if (!finalQualityGateMet) {
      reportVerificationTiming();
      await pool.query(
        "UPDATE recordings SET compressed_path = ?, compressed_size_bytes = ?, quality_gate_met = ? WHERE id = ? AND status = 'VERIFYING'",
        [null, null, 0, recordingId]
      );
      if (usedStaticCache) {
        await pool.query(
          "UPDATE cameras SET static_cq_cache = NULL, static_cq_cached_at = NULL WHERE id = ?",
          [cameraId]
        );
      }
      const failures = recheckResults.filter(result => !result.gateMet).map(result =>
        `chunk=${result.chunkIndex} cq=${result.cq} mean=${result.mean}/${targetVmafMean} p25=${result.p25}/${targetVmafP25}`
      );
      throw new UnrecoverableError(`FINAL_VMAF_GATE_UNMET: Post-concat VMAF gate failed after ${verifyAttempt} retries: ${failures.join("; ")}`);
    }

    // Full decode integrity check on the exact final candidate selected for publication,
    // after any quality-retry re-encode/concat replacement and before verification success.
    await emitProgress("VERIFYING", 99, {
      total_chunks: chunkResults.length,
      detail: "decode_verify",
    });
    await measure("verify_decode_full", () => mediaRunner.verifyDecodeIntegrity(
      finalArtifactPath,
      finalProbe.duration || mergedDurationSec,
      expectedVideoFrames
    ));

    if (stagedSourcePath) {
      await fsp.rm(stagedSourcePath, { force: true }).catch(() => {});
      stagedSourcePath = null;
    }

    reportVerificationTiming();
    const recheckDurationMs = Date.now() - verifyStartMs;
    const minOptimalCq = Math.min(...chunkResults.map((c) => c.optimalCq));
    const chunkDurationByIndex = new Map(
      chunkResults.map((c) => [c.chunkIndex, c.durationSec || 1])
    );
    const avgVmafMean = calculateWeightedVmafMean(
      recheckResults.map((r) => ({
        vmafMean: r.mean,
        durationSec: chunkDurationByIndex.get(r.chunkIndex),
      }))
    );
    const minVmafP25 = Number(Math.min(...recheckResults.map((r) => r.p25)).toFixed(2));

    const publishConnection = await pool.getConnection();
    try {
      await publishConnection.beginTransaction();
      for (const result of recheckResults) {
        await publishConnection.query(
          "UPDATE recording_chunks SET gate_met = ?, vmaf_mean = ?, vmaf_p25 = ?, optimal_cq = ? WHERE recording_id = ? AND chunk_index = ?",
          [Number(result.gateMet), result.mean, result.p25, result.cq, recordingId, result.chunkIndex]
        );
      }
      await publishConnection.query(
        `INSERT INTO vmaf_probe_logs (
          recording_id, chunk_id, iteration_num, tested_cq, sample_vmaf_mean,
          sample_vmaf_p25, sample_vmaf_hmean, sample_vmaf_min, backend,
          frames_scored, duration_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          recordingId,
          chunkResults.length === 1 ? chunkResults[0]!.chunkRowId : null,
          0,
          minOptimalCq,
          avgVmafMean,
          minVmafP25,
          null,
          null,
          sqlBackend,
          totalFramesScored,
          recheckDurationMs,
        ]
      );

      await publishConnection.query(
        "UPDATE recording_chunks SET status = 'VERIFIED' WHERE recording_id = ?",
        [recordingId]
      );

      // Persist final destination path & size while still in VERIFYING so a crash
      // between rename() and COMPLETED transition recovers without re-encoding (Q-04).
      await publishConnection.query(
        `UPDATE recordings
         SET compressed_path = ?,
             compressed_size_bytes = ?,
             raw_size_bytes = ?,
             optimal_cq = ?,
             vmaf_mean = ?,
             vmaf_p25 = ?,
             quality_gate_met = ?
         WHERE id = ? AND status = 'VERIFYING'`,
        [
          finalFinalPath,
          compressedSizeBytes,
          rawSizeBytes,
          minOptimalCq,
          avgVmafMean,
          minVmafP25,
          finalQualityGateMet ? 1 : 0,
          recordingId,
        ]
      );
      if (usedStaticCache && verifyAttempt > 0) {
        await publishConnection.query(
          "UPDATE cameras SET static_cq_cache = ?, static_cq_cached_at = UTC_TIMESTAMP(3) WHERE id = ?",
          [minOptimalCq, cameraId]
        );
      }
      await publishConnection.commit();
    } catch (error) {
      await publishConnection.rollback();
      throw error;
    } finally {
      publishConnection.release();
    }

    await fsp.rename(finalArtifactPath, finalFinalPath);
    partialFinalPath = null;

    const savingsBytes = rawSizeBytes - compressedSizeBytes;
    const savingsPct = Number(((savingsBytes / rawSizeBytes) * 100).toFixed(2));
    const verifiedAt = new Date();

    await transitionRecordingStatus(pool, recordingId, "COMPLETED", {
      compressed_path: finalFinalPath,
      compressed_size_bytes: compressedSizeBytes,
      raw_size_bytes: rawSizeBytes,
      optimal_cq: minOptimalCq,
      vmaf_mean: avgVmafMean,
      vmaf_p25: minVmafP25,
      quality_gate_met: finalQualityGateMet ? 1 : 0,
      verified_at: verifiedAt,
    });
    await emitProgress("COMPLETED", 100, {
      vmaf_mean: avgVmafMean,
      vmaf_p25: minVmafP25,
      cq: minOptimalCq,
      backend: summaryBackendLabel,
      verification_backends: verificationBackends,
    });

    if (deleteRawAfterVerify && rawDeleteGraceSec === 0) {
      try {
        await fsp.unlink(rawPath);
        await transitionRecordingStatus(pool, recordingId, "COMPLETED", {
          raw_deleted_at: new Date(),
        });
      } catch (e: any) {
        console.warn(`[Pipeline] Could not immediately delete raw file ${rawPath}:`, e.message);
      }
    }

    return {
      recordingId,
      status: "COMPLETED",
      rawSizeBytes,
      compressedSizeBytes,
      savingsBytes,
      savingsPct,
      vmafMean: avgVmafMean,
      vmafP25: minVmafP25,
      qualityGateMet: finalQualityGateMet,
      compressedPath: finalFinalPath,
    };
  } catch (err: any) {
    if (partialFinalPath) {
      try {
        await fsp.unlink(partialFinalPath);
      } catch { }
    }

    if (!managedByWorker) {
      try {
        const [rows] = await pool.query<any[]>("SELECT status FROM recordings WHERE id = ?", [
          recordingId,
        ]);
        const status = rows[0]?.status;
        if (status && status !== "COMPLETED" && status !== "SKIPPED") {
          await transitionRecordingStatus(pool, recordingId, "FAILED", {
            failure_reason: err?.message || "transcode failed",
          });
          await emitProgress("FAILED", 0);
        }
      } catch (transitionErr: any) {
        console.error(
          `[Pipeline] Could not record failure for #${recordingId}: ${transitionErr.message}`
        );
      }
    }

    throw err;
  } finally {
    if (stagedSourcePath) {
      await fsp.rm(stagedSourcePath, { force: true }).catch(() => {});
      stagedSourcePath = null;
    }
    try {
      await fsp.rm(jobTmpDir, { recursive: true, force: true });
    } catch { }
  }
}

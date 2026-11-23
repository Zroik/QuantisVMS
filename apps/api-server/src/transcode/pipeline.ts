import fsp from "node:fs/promises";
import path from "node:path";
import type { Pool } from "mysql2/promise";
import type { Redis } from "ioredis";
import { searchCq, type VmafScore } from "../cq-search/index.js";
import { defaultProcessExecutor } from "../vmaf/runner.js";
import { normalizeLegacyPixelFormat } from "../config/schemas.js";
import { selectProbeWindow, type ActivityWindow } from "./window-selection.js";
import { transitionRecordingStatus } from "../db/transitions.js";
import { checkDiskAdmission } from "./watermark.js";
import { resolveDefaultStorageRoot } from "../config/storage-dirs.js";
import {
  isStorageMountHealthy,
  MISSING_RAW_ON_HEALTHY_MOUNT_REASON,
} from "./enqueue.js";
import {
  TranscodeMediaRunner,
  alignSeekOffsetForStreamStart,
  resolveEncoderPreset,
  buildEncoderArgs,
  probeMedia,
} from "./media-runner.js";

export { resolveEncoderPreset, buildEncoderArgs, probeMedia };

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
  let cameraId = 0;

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
    const admission = await checkDiskAdmission(pool, admissionDataDir);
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

    const rawProbe = await mediaRunner.probeMedia(rawPath);
    const totalDurationSec =
      Number.isFinite(rawProbe.duration) && rawProbe.duration > 0
        ? rawProbe.duration
        : Number(rec.duration_sec);
    if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) {
      throw new Error(`Invalid raw recording duration: ${totalDurationSec}`);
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
      gateMet: boolean;
      vmafMean: number;
      vmafP25: number;
      chunkVideoPath: string;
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

      const sampleStart = winResult.sampleStartSec;
      const sliceInfo = await mediaRunner.resolveProbeSampleSlice({
        inputPath: rawPath,
        sampleStartSec: sampleStart,
        durationSec: probeSampleSec,
        chunkStartSec,
        chunkDurationSec,
        chunkIndex: k,
        streamStartSec: rawProbe.startTime,
      });
      const effectiveSampleStart = sliceInfo.startOffsetSec;
      const expectedSliceFrames = sliceInfo.frames;

      const isFinalTrailingChunk = k > 0 && k === chunkPlan.chunks.length - 1;
      if (isFinalTrailingChunk && expectedSliceFrames === 0) {
        let confirmedEmptyTail = true;
        if (chunkDurationSec > probeSampleSec * 3) {
          const wholeChunkFrames = await mediaRunner
            .countSliceDecodableFrames({
              filePath: rawPath,
              startOffsetSec: chunkStartSec,
              durationSec: chunkDurationSec,
              streamStartSec: rawProbe.startTime,
            })
            .catch(() => -1);
          confirmedEmptyTail = wholeChunkFrames === 0;
        }
        if (confirmedEmptyTail) {
          console.warn(
            `[Pipeline] Skipping empty trailing chunk ${k} for recording #${recordingId} (decodableFrames=0)`
          );
          droppedEmptyTail = true;
          continue;
        }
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
      let gateMet = true;
      let chunkVmafMean = targetVmafMean;
      let chunkVmafP25 = targetVmafP25;

      if (winResult.samplingMode === "static_cache" && winResult.cachedCq) {
        optimalCq = winResult.cachedCq;
      } else {
        let iteration = 0;
        const cqSearchRes = await searchCq(
          async (testedCq: number): Promise<VmafScore> => {
            iteration++;
            const distSamplePath = path.join(chunkTmpDir, `dist_cq${testedCq}.mp4`);
            const probeStartMs = Date.now();

            try {
              // Encode 8-bit probe sample directly from rawPath so PTS starts at 0 without edit-list preroll (CRIT-05)
              await mediaRunner.encodeProbeSample8Bit({
                encoder,
                preset: encoderPreset,
                cqOrCrf: testedCq,
                inputPath: rawPath,
                outputPath: distSamplePath,
                startOffsetSec: effectiveSampleStart,
                durationSec: probeSampleSec,
              });

              const distProbe = await mediaRunner.probeMedia(distSamplePath);
              if (
                expectedSliceFrames > 0 &&
                distProbe.frames > 0 &&
                Math.abs(distProbe.frames - expectedSliceFrames) > 2
              ) {
                throw new Error(
                  `Probe sample frame count mismatch for chunk ${k} (CQ ${testedCq}) at ${effectiveSampleStart}s: expected ${expectedSliceFrames}, encoded ${distProbe.frames}`
                );
              }

              const vmafRes = await mediaRunner.scoreVmaf(distSamplePath, rawPath, {
                sampleDurationSec: probeSampleSec,
                cudaEnabled: configuredVmafBackend !== "cpu",
                referenceFrames:
                  distProbe.frames > 0
                    ? distProbe.frames
                    : expectedSliceFrames > 0
                      ? expectedSliceFrames
                      : undefined,
                dimensions: {
                  width: distProbe.width || rawProbe.width,
                  height: distProbe.height || rawProbe.height,
                },
                referenceSeek: {
                  startOffsetSec: effectiveSampleStart,
                  durationSec: probeSampleSec,
                },
                tempDir: chunkTmpDir,
              });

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
        gateMet,
        vmafMean: chunkVmafMean,
        vmafP25: chunkVmafP25,
        chunkVideoPath: path.join(jobTmpDir, `chunk_${k}.mp4`),
      });

      await pool.query(
        `UPDATE recording_chunks
         SET optimal_cq = ?, gate_met = ?, vmaf_mean = ?, vmaf_p25 = ?, status = 'PENDING'
         WHERE recording_id = ? AND chunk_index = ?`,
        [optimalCq, gateMet ? 1 : 0, chunkVmafMean, chunkVmafP25, recordingId, k]
      );
    }

    // 4. Encoding Phase
    await transitionRecordingStatus(pool, recordingId, "ENCODING");
    await emitProgress("ENCODING", 45);

    const chunkAudioMode: "copy" | "aac" | "none" =
      rawProbe.hasAudio === false ? "none" : chunkResults.length > 1 ? "aac" : "copy";

    for (let encIdx = 0; encIdx < chunkResults.length; encIdx++) {
      const chunk = chunkResults[encIdx]!;
      const isFinalTrailingChunk = encIdx > 0 && encIdx === chunkResults.length - 1;

      try {
        await mediaRunner.encodeFinalChunk({
          encoder,
          preset: encoderPreset,
          cqOrCrf: Number(chunk.optimalCq),
          inputPath: rawPath,
          outputPath: chunk.chunkVideoPath,
          startOffsetSec: chunk.startOffsetSec,
          durationSec: chunk.durationSec,
          pixelFormat: finalPixelFormat,
          audioMode: chunkAudioMode,
        });
      } catch (encErr: any) {
        const errMsg = String(encErr?.message || "");
        const isEmptyFilterOrExit234 =
          /No filtered frames/i.test(errMsg) || /exit code 234\b/i.test(errMsg);
        if (!isFinalTrailingChunk || !isEmptyFilterOrExit234) {
          throw encErr;
        }

        let decodableFrames = -1;
        try {
          decodableFrames = await mediaRunner.countSliceDecodableFrames({
            filePath: rawPath,
            startOffsetSec: chunk.startOffsetSec,
            durationSec: chunk.durationSec,
            streamStartSec: rawProbe.startTime,
          });
        } catch {
          decodableFrames = -1;
        }

        if (decodableFrames !== 0) {
          throw encErr;
        }

        console.warn(
          `[Pipeline] Dropping 0-frame empty trailing chunk ${chunk.chunkIndex} for recording #${recordingId} at ${chunk.startOffsetSec}s`
        );
        await fsp.unlink(chunk.chunkVideoPath).catch(() => {});
        chunkResults.pop();
        droppedEmptyTail = true;
        await pool.query(
          "DELETE FROM recording_chunks WHERE recording_id = ? AND chunk_index = ?",
          [recordingId, chunk.chunkIndex]
        );
        break;
      }

      await pool.query(
        "UPDATE recording_chunks SET status = 'ENCODED' WHERE recording_id = ? AND chunk_index = ?",
        [recordingId, chunk.chunkIndex]
      );
      await emitProgress(
        "ENCODING",
        45 + Math.round(((encIdx + 1) / Math.max(1, chunkResults.length)) * 33),
        { chunk_index: chunk.chunkIndex, cq: chunk.optimalCq }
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
    await mediaRunner.concatChunks(concatOptions);

    // 5. Verification Phase (Spec §8.6)
    await transitionRecordingStatus(pool, recordingId, "VERIFYING", {
      compressed_path: partialFinalPath,
    });
    await emitProgress("VERIFYING", 82);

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
    if (rawProbe.frames > 0 && compProbe.frames > 0) {
      const frameDelta = Math.abs(compProbe.frames - rawProbe.frames);
      if (frameDelta > frameTolerance) {
        throw new Error(
          `Frame-count parity failed: raw ${rawProbe.frames} vs compressed ${compProbe.frames} (delta ${frameDelta} > ${frameTolerance})`
        );
      }
    }

    // Check 5: per-chunk sample re-check against the FINAL artifact (CRIT-04 relative offset math)
    const allChunksProbeGateMet = chunkResults.every((c) => c.gateMet);
    const verifySampleSec = Math.max(1, Math.min(probeSampleSec, Math.floor(expectedDurationSec)));
    const MAX_VERIFY_RETRIES = 2;
    const finalArtifactPath = partialFinalPath;
    const verifyStartMs = Date.now();

    const recheckResults: Array<{ chunkIndex: number; mean: number; p25: number; gateMet: boolean }> =
      [];
    let failingChunks: typeof chunkResults = [];
    let verifyAttempt = 0;
    let lastBackend: "cuda" | "cpu" = "cuda";
    let lastFramesScored = 0;

    let currentArtifactProbe = compProbe;
    while (true) {
      recheckResults.length = 0;
      failingChunks = [];
      if (verifyAttempt > 0) {
        currentArtifactProbe = await mediaRunner.probeMedia(finalArtifactPath);
      }

      for (const chunk of chunkResults) {
        const absStart = computeChunkVerifyStartSec(chunk, verifySampleSec, expectedDurationSec);
        const distAbsStart = alignSeekOffsetForStreamStart(
          absStart,
          currentArtifactProbe,
          rawProbe
        );
        const rawSliceFrames = await mediaRunner.countSliceDecodableFrames({
          filePath: rawPath,
          startOffsetSec: absStart,
          durationSec: verifySampleSec,
          streamStartSec: rawProbe.startTime,
        });
        const distSliceFrames = await mediaRunner.countSliceDecodableFrames({
          filePath: finalArtifactPath,
          startOffsetSec: absStart,
          durationSec: verifySampleSec,
          streamStartSec: currentArtifactProbe.startTime,
        });

        if (
          rawSliceFrames >= 0 &&
          distSliceFrames >= 0 &&
          Math.abs(distSliceFrames - rawSliceFrames) > 2
        ) {
          throw new Error(
            `Post-concat slice frame mismatch for chunk ${chunk.chunkIndex} at ${absStart}s: raw=${rawSliceFrames}, compressed=${distSliceFrames}`
          );
        }

        const vmaf = await mediaRunner.scoreVmaf(finalArtifactPath, rawPath, {
          sampleDurationSec: verifySampleSec,
          cudaEnabled: configuredVmafBackend !== "cpu",
          referenceFrames:
            distSliceFrames > 0
              ? distSliceFrames
              : rawSliceFrames > 0
                ? rawSliceFrames
                : undefined,
          dimensions: {
            width: currentArtifactProbe.width || rawProbe.width,
            height: currentArtifactProbe.height || rawProbe.height,
          },
          distortedSeek: { startOffsetSec: distAbsStart, durationSec: verifySampleSec },
          referenceSeek: { startOffsetSec: absStart, durationSec: verifySampleSec },
          tempDir: jobTmpDir,
        });

        lastBackend = vmaf.backend;
        lastFramesScored = vmaf.framesScored;
        const gateMet = vmaf.mean >= targetVmafMean && vmaf.p25 >= targetVmafP25;
        recheckResults.push({
          chunkIndex: chunk.chunkIndex,
          mean: vmaf.mean,
          p25: vmaf.p25,
          gateMet,
        });
        await emitProgress(
          "VERIFYING",
          85 + Math.round((recheckResults.length / Math.max(1, chunkResults.length)) * 13),
          { chunk_index: chunk.chunkIndex, vmaf_mean: vmaf.mean, vmaf_p25: vmaf.p25, backend: vmaf.backend }
        );
        if (!gateMet) failingChunks.push(chunk);
      }

      if (failingChunks.length === 0 || verifyAttempt >= MAX_VERIFY_RETRIES) {
        break;
      }

      verifyAttempt++;
      for (const chunk of failingChunks) {
        chunk.optimalCq = Math.max(cqMin, chunk.optimalCq - 2);
        await mediaRunner.encodeFinalChunk({
          encoder,
          preset: encoderPreset,
          cqOrCrf: Number(chunk.optimalCq),
          inputPath: rawPath,
          outputPath: chunk.chunkVideoPath,
          startOffsetSec: chunk.startOffsetSec,
          durationSec: chunk.durationSec,
          pixelFormat: finalPixelFormat,
          audioMode: chunkAudioMode,
        });
        await pool.query(
          "UPDATE recording_chunks SET status = 'ENCODED', optimal_cq = ? WHERE recording_id = ? AND chunk_index = ?",
          [chunk.optimalCq, recordingId, chunk.chunkIndex]
        );
      }

      await mediaRunner.concatChunks(concatOptions);
    }

    const finalProbe = await mediaRunner.probeMedia(finalArtifactPath);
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
    if (rawProbe.frames > 0 && finalProbe.frames > 0) {
      const finalFrameDelta = Math.abs(finalProbe.frames - rawProbe.frames);
      if (finalFrameDelta > frameTolerance) {
        throw new Error(
          `Frame-count parity failed after verification: raw ${rawProbe.frames} vs compressed ${finalProbe.frames} (delta ${finalFrameDelta} > ${frameTolerance})`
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

    if (failingChunks.length > 0 && allChunksProbeGateMet) {
      throw new Error(
        `Post-concat VMAF gate failed for chunk(s) ${failingChunks.map((c) => c.chunkIndex).join(", ")} after ${MAX_VERIFY_RETRIES} retries`
      );
    }

    // Full decode integrity check on the exact final candidate selected for publication,
    // after any quality-retry re-encode/concat replacement and before verification success.
    await mediaRunner.verifyDecodeIntegrity(
      finalArtifactPath,
      finalProbe.duration || mergedDurationSec
    );

    const recheckDurationMs = Date.now() - verifyStartMs;
    const minOptimalCq = Math.min(...chunkResults.map((c) => c.optimalCq));
    const chunkDurationByIndex = new Map(
      chunkResults.map((c) => [c.chunkIndex, c.durationSec || 1])
    );
    const totalWeightedDuration = chunkResults.reduce((acc, c) => acc + (c.durationSec || 1), 0);
    const avgVmafMean = Number(
      (
        recheckResults.reduce(
          (acc, r) => acc + r.mean * (chunkDurationByIndex.get(r.chunkIndex) || 1),
          0
        ) / Math.max(1, totalWeightedDuration)
      ).toFixed(2)
    );
    const minVmafP25 = Number(Math.min(...recheckResults.map((r) => r.p25)).toFixed(2));

    await pool.query(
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
        lastBackend,
        lastFramesScored,
        recheckDurationMs,
      ]
    );

    await pool.query(
      "UPDATE recording_chunks SET status = 'VERIFIED' WHERE recording_id = ?",
      [recordingId]
    );

    const finalQualityGateMet = allChunksProbeGateMet;

    // Persist final destination path & size while still in VERIFYING so a crash
    // between rename() and COMPLETED transition recovers without re-encoding (Q-04).
    await pool.query(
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
      backend: lastBackend,
    });

    if (!finalQualityGateMet) {
      if (redis) {
        await redis.publish(
          "system:alert",
          JSON.stringify({
            level: "warning",
            type: "quality_gate_unmet",
            recording_id: recordingId,
            vmaf_mean: avgVmafMean,
            target_mean: targetVmafMean,
            timestamp: new Date().toISOString(),
          })
        );
      }
    } else if (deleteRawAfterVerify && rawDeleteGraceSec === 0) {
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
    try {
      await fsp.rm(jobTmpDir, { recursive: true, force: true });
    } catch { }
  }
}

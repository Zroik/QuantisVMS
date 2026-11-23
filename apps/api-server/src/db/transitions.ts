import type { Pool, PoolConnection } from "mysql2/promise";
import { tryPublishRedisEvent } from "../redis/client.js";

export type RecordingStatus =
  | "RECORDING"
  | "RAW"
  | "QUEUED"
  | "PROBING"
  | "ENCODING"
  | "VERIFYING"
  | "COMPLETED"
  | "SKIPPED"
  | "FAILED";

/**
 * Valid state transitions per Spec §7 and BACKEND-004 (aligned with D-006):
 * RECORDING → RAW → QUEUED → PROBING → ENCODING → VERIFYING → COMPLETED;
 * any non-terminal step → FAILED (after retries);
 * PROBING/ENCODING/VERIFYING → QUEUED on transient worker retry or crash recovery;
 * RAW/QUEUED/PROBING/ENCODING → SKIPPED for unrecoverable missing source files on a healthy storage mount;
 * VERIFYING → SKIPPED if no space gain;
 * FAILED/SKIPPED/QUEUED → QUEUED on requeue.
 */
const ALLOWED_TRANSITIONS: Record<RecordingStatus, RecordingStatus[]> = {
  RECORDING: ["RAW", "SKIPPED", "FAILED"],
  RAW: ["QUEUED", "SKIPPED", "FAILED"],
  QUEUED: ["PROBING", "QUEUED", "SKIPPED", "FAILED", "RAW"],
  PROBING: ["ENCODING", "QUEUED", "SKIPPED", "FAILED"],
  ENCODING: ["VERIFYING", "QUEUED", "SKIPPED", "FAILED"],
  VERIFYING: ["COMPLETED", "SKIPPED", "QUEUED", "FAILED"],
  COMPLETED: ["COMPLETED"],
  SKIPPED: ["QUEUED"],
  FAILED: ["QUEUED"],
};

export class IllegalStatusTransitionError extends Error {
  constructor(public readonly currentStatus: string, public readonly targetStatus: string, public readonly recordingId: number) {
    super(`Illegal status transition for recording ${recordingId}: cannot move from ${currentStatus} to ${targetStatus}`);
    this.name = "IllegalStatusTransitionError";
  }
}

export interface TransitionMetadata {
  ended_at?: Date;
  duration_sec?: number;
  width?: number;
  height?: number;
  fps?: number;
  codec_raw?: string;
  raw_size_bytes?: number;
  compressed_path?: string;
  compressed_size_bytes?: number;
  optimal_cq?: number;
  vmaf_mean?: number;
  vmaf_p25?: number;
  quality_gate_met?: boolean | number;
  failure_reason?: string;
  attempts?: number;
  verified_at?: Date;
  raw_deleted_at?: Date;
}

/**
 * Enforces atomic state transitions in one function inside a DB transaction (Spec §7, Gate G4.3).
 * Rejects illegal moves by throwing IllegalStatusTransitionError.
 */
export async function transitionRecordingStatus(
  pool: Pool,
  recordingId: number,
  targetStatus: RecordingStatus,
  metadata: TransitionMetadata = {},
  existingConn?: PoolConnection
): Promise<{ previousStatus: RecordingStatus; currentStatus: RecordingStatus }> {
  const conn = existingConn || (await pool.getConnection());
  const shouldManageTransaction = !existingConn;

  try {
    if (shouldManageTransaction) {
      await conn.beginTransaction();
    }

    // Lock the row for update
    const [rows] = await conn.query<any[]>(
      "SELECT status, camera_id FROM recordings WHERE id = ? FOR UPDATE",
      [recordingId]
    );

    if (rows.length === 0) {
      throw new Error(`Recording with id ${recordingId} not found`);
    }

    const currentStatus = rows[0].status as RecordingStatus;
    const cameraId = Number(rows[0].camera_id || 0);

    // Check legality of transition
    const allowed = ALLOWED_TRANSITIONS[currentStatus] || [];
    if (!allowed.includes(targetStatus)) {
      throw new IllegalStatusTransitionError(currentStatus, targetStatus, recordingId);
    }

    // Prepare update fields
    const updates: string[] = ["status = ?"];
    const params: any[] = [targetStatus];

    if (metadata.ended_at !== undefined) {
      updates.push("ended_at = ?");
      params.push(metadata.ended_at);
    }
    if (metadata.duration_sec !== undefined) {
      updates.push("duration_sec = ?");
      params.push(metadata.duration_sec);
    }
    if (metadata.width !== undefined) {
      updates.push("width = ?");
      params.push(metadata.width);
    }
    if (metadata.height !== undefined) {
      updates.push("height = ?");
      params.push(metadata.height);
    }
    if (metadata.fps !== undefined) {
      updates.push("fps = ?");
      params.push(metadata.fps);
    }
    if (metadata.codec_raw !== undefined) {
      updates.push("codec_raw = ?");
      params.push(metadata.codec_raw);
    }
    if (metadata.raw_size_bytes !== undefined) {
      updates.push("raw_size_bytes = ?");
      params.push(metadata.raw_size_bytes);
    }
    if (metadata.compressed_path !== undefined) {
      updates.push("compressed_path = ?");
      params.push(metadata.compressed_path);
    }
    if (metadata.compressed_size_bytes !== undefined) {
      updates.push("compressed_size_bytes = ?");
      params.push(metadata.compressed_size_bytes);
    }
    if (metadata.optimal_cq !== undefined) {
      updates.push("optimal_cq = ?");
      params.push(metadata.optimal_cq);
    }
    if (metadata.vmaf_mean !== undefined) {
      updates.push("vmaf_mean = ?");
      params.push(metadata.vmaf_mean);
    }
    if (metadata.vmaf_p25 !== undefined) {
      updates.push("vmaf_p25 = ?");
      params.push(metadata.vmaf_p25);
    }
    if (metadata.quality_gate_met !== undefined) {
      updates.push("quality_gate_met = ?");
      params.push(metadata.quality_gate_met ? 1 : 0);
    }
    if (metadata.failure_reason !== undefined) {
      updates.push("failure_reason = ?");
      params.push(metadata.failure_reason);
    }
    if (metadata.attempts !== undefined) {
      updates.push("attempts = ?");
      params.push(metadata.attempts);
    }
    if (metadata.verified_at !== undefined) {
      updates.push("verified_at = ?");
      params.push(metadata.verified_at);
    }
    if (metadata.raw_deleted_at !== undefined) {
      updates.push("raw_deleted_at = ?");
      params.push(metadata.raw_deleted_at);
    }

    params.push(recordingId);
    const updateSql = "UPDATE recordings SET " + updates.join(", ") + " WHERE id = ?";
    await conn.query(updateSql, params);

    if (shouldManageTransaction) {
      await conn.commit();
      if (currentStatus !== targetStatus) {
        tryPublishRedisEvent("recording:status", {
          recording_id: recordingId,
          camera_id: cameraId,
          previous_status: currentStatus,
          status: targetStatus,
          timestamp: new Date().toISOString(),
        });
      }
    }

    return { previousStatus: currentStatus, currentStatus: targetStatus };
  } catch (err) {
    if (shouldManageTransaction) {
      await conn.rollback();
    }
    throw err;
  } finally {
    if (shouldManageTransaction) {
      conn.release();
    }
  }
}


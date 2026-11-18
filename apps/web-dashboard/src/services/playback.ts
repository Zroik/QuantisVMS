/**
 * Playback selectability rules shared by the Playback view and its tests.
 *
 * A recording is playable once it is no longer actively RECORDING and at least
 * one verified media artifact (raw or compressed) exists on disk. Explicit
 * `playable` flags returned by `/api/recordings` take precedence.
 */
export const PLAYABLE_STATUSES = new Set(["RAW", "COMPLETED", "SKIPPED", "FAILED"]);

export interface PlayableRecording {
  id: number;
  status?: string;
  playable?: boolean;
  raw_size_bytes?: number | null;
  compressed_size_bytes?: number | null;
  has_raw?: boolean;
  has_compressed?: boolean;
}

export function isRecordingPlayable(rec: PlayableRecording | null | undefined): boolean {
  if (!rec) return false;
  if (typeof rec.playable === "boolean") return rec.playable;
  if (rec.status === "RECORDING") return false;
  if (typeof rec.has_raw === "boolean" || typeof rec.has_compressed === "boolean") {
    return Boolean(rec.has_raw) || Boolean(rec.has_compressed);
  }
  if (!PLAYABLE_STATUSES.has(rec.status || "")) return false;
  return (rec.compressed_size_bytes || 0) > 0 || (rec.raw_size_bytes || 0) > 0;
}

/**
 * Finds the next newer playable segment while walking toward index 0
 * (the list is ordered newest first). Returns -1 when no newer playable
 * segment exists.
 */
export function findNextPlayableIndex(
  recordings: Array<PlayableRecording | null | undefined>,
  fromIndex: number
): number {
  for (let index = fromIndex - 1; index >= 0; index--) {
    if (isRecordingPlayable(recordings[index])) return index;
  }
  return -1;
}

/**
 * Finds the next older playable segment while walking toward `recordings.length - 1`
 * (the list is ordered newest first). Skips RECORDING or missing-file segments.
 */
export function findOlderPlayableIndex(
  recordings: Array<PlayableRecording | null | undefined>,
  fromIndex: number
): number {
  if (fromIndex < 0) return -1;
  for (let index = fromIndex + 1; index < recordings.length; index++) {
    if (isRecordingPlayable(recordings[index])) return index;
  }
  return -1;
}

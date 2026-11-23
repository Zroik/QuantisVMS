# Quantis VMS — Post-Implementation Independent Verification Report

**Audit Date:** 2026-11-21
**Baseline Commit (`HEAD`):** `8498c1458573a4fb03537a4a802b41b48e1d6986` (`feat(phase-6): clean restructure, security hardening, and 9/9 green verification`)
**Documents Reviewed:** `deepseek_finding_plan.md`, `quantis_implementation_report.md`
**Verification Mode:** Strict Read-Only / Non-Destructive Empirical Audit (zero source, configuration, database, or container mutations performed during verification)

---

## Executive Summary & Verification Matrix

Independent inspection of the working tree diff (`118` tracked files changed, `11,284` insertions, `3,338` deletions, plus `10` new untracked module/test files) combined with **isolated real-FFmpeg, real-PyAV, and fault-injection probes** revealed that while several findings were cleanly resolved, **mocked unit tests masked critical real-runtime defects** in the transcode VMAF sample extractor, audio chunking, storage mount health detection, and WSL scratch configuration.

| Priority / ID | Area | Status | Severity of Remaining Gap | Summary of Independent Finding |
| :--- | :--- | :--- | :--- | :--- |
| **1. `BACKEND-005`** | Recorder `knownFiles` Eviction & Polling | **`PASS`** | None | `MAX_KNOWN_FILES = 512` and `pruneKnownFiles()` were completely removed (`supervisor.ts:93,122-138,222-239,288`). Empirically verified with **650 segments + 10 polling passes + 3 new segments + 100 deletions**: zero false rediscoveries. |
| **2. `BACKEND-001`** | Consolidator FS/DB Commit Ordering & Crash Recovery | **`PARTIAL`** | **Medium (P2)** | `consolidator.ts:517,672-683` stages onto target FS before DB tx, renames inside tx right before `conn.commit()`, and unlinks on `conn.commit()` exception. **Remaining defects:** (1) Hard `SIGKILL` after `conn.commit()` (L675) and before raw unlink loop (L694–715) permanently orphans superseded raw segment files on disk with no DB reference; (2) `consolidator.ts:395` hardcodes `path.join(dataDir, "tmp")` (`/data/tmp`), ignoring `TRANSCODE_SCRATCH_DIR`. |
| **3. `BACKEND-004`** | Mount Health Detection & `SKIPPED` Transitions | **`FAIL`** | **High (P1)** | `isStorageMountHealthy` (`enqueue.ts:65-125`) contains a boolean tautology bug at L100–107 (`if (!(await isReadableDir(parentDir)) && !(await isNonEmptyReadableDir(roleDir)))` is dead code because L100 already returned `false` when `roleDir` is empty) and **cannot distinguish a mounted volume from a non-empty local stub** (if `/data/raw` has even 1 empty directory like `/data/raw/cam2` or `.gitkeep`, `isStorageMountHealthy` returns `true` for all cameras). The `#1261` deferred raw deletion warning loop (`worker.ts:212-232`) and `ALLOWED_TRANSITIONS` (`transitions.ts:25-30`) are fixed. |
| **4. `BACKEND-002/003`** | Chunk Boundaries, Real FFmpeg Seek/Concat, VMAF & Zero-Frame Tail | **`FAIL`** | **Critical (P0)** | Real FFmpeg testing in `vms-transcode-worker` exposed **two defects masked by mocked tests**: (1) **Non-keyframe VMAF sample extraction failure:** `extractSample` (`media-runner.ts:316-340`) uses `-ss <offset> -t <dur> -i <in> -c copy`. When `<offset>` is not on an IDR keyframe, MP4 stream copy writes pre-roll packets from the preceding keyframe (`nb_frames = 152`) with an edit list (`duration = 4.08s`, `102` visible frames). `encodeProbeSample8Bit` and `libvmaf` decode only the `102` visible frames (`51` subsampled on CPU), but `runVmafWithFallback` (`vmaf/runner.ts:275-281`) compares `framesScored` (`51`) against `expectedVmafFrames(refProbe.frames = 152)` (`76`) and **throws `VMAF calculation failed completely on both CUDA and CPU fallback`**. Furthermore, in Phase 5 Check 5 (`pipeline.ts:925-951`), `extractSample -c copy` on `rawPath` vs `finalArtifactPath` snaps to **different GOP keyframes**, desynchronizing reference and distorted frames during VMAF verification; (2) **Multi-chunk audio duplication:** `buildEncoderArgs` (`media-runner.ts:151`) uses `-c:a copy` with input `-ss` before `-i`, duplicating `+2.0s` (`+94` AAC frames) of audio across 3 non-keyframe chunks. |
| **5. `FRONTEND-001`** | Shared WHEP Session Pool & VideoPlayer Lifecycle | **`PARTIAL`** | **Medium (P2)** | `sharedWhepPool.ts` ref-counts `RTCPeerConnection` and `MediaStream` per `streamPath`. **Remaining defects:** (1) `sharedWhepPool.ts` does not register an `onAuthCleared` listener (`stores/auth.ts:13`), leaving teardown dependent on component unmount timing; (2) once a tile falls back to HLS, it never probes WHEP recovery while HLS remains alive, and when HLS also fails, every 4th retry (`retryAttempt % 4 === 0` at `VideoPlayer.vue:246`) invokes `startWhep` which on failure immediately calls `startHls` with zero backoff delay; (3) HLS fallback is not pooled across split slices. |
| **6. `BACKEND-007`** | AI Vision Worker Inactive Stream CPU Workload | **`PARTIAL`** | **Medium (P2)** | `stream_reader.py:222-223,240-255` caps `thread_count = 1` (`thread_type = "FRAME"`) and skips `frame.to_ndarray(format="bgr24")` when `is_active_fn()` is `False`, **but `for frame in container.decode(video_stream):` still software-decodes every H.264/HEVC packet on CPU**. Empirical PyAV benchmark (5s 1080p25 clip): `active=True` = `500.00 ms` CPU (`125` decoded, `42` BGR); `active=False` = `343.75 ms` CPU (`125` decoded, `0` BGR, `-31.3%` vs 1-thread active); `container.demux()` without decode = `15.62 ms` CPU (`-95.5%`). |
| **7. `WSL-001/002`** | Scratch Filesystem Selection, Cross-FS Publication & Dockerfiles | **`PARTIAL`** | **High (P1)** | `pipeline.ts:239,246-248` supports `TRANSCODE_SCRATCH_DIR`, and `concatChunks` writes `.partial` directly to `effectiveCompressedDir/cam{id}/` before same-FS `fsp.rename` (`pipeline.ts:830-848,1116`), avoiding `EXDEV`. **Remaining defects:** (1) `docker-compose.yml:221-224` and `.env.example` **never set `TRANSCODE_SCRATCH_DIR`**, leaving `TEMP_DIR: /data/tmp` on the 9P `/mnt/d` mount in production compose deployments; (2) `consolidator.ts:395` hardcodes `path.join(dataDir, "tmp")`; (3) `Dockerfile.worker:46,101` still clones floating branch `release/8.1` (not a commit SHA) and unpinned apt packages; (4) `services/ai-vision-worker/Dockerfile:1` uses `python:3.12-slim` with default PyPI `torch` wheel assumptions. |
| **8. `VMAF-001`** | `/vmaf` Page & Route Removal vs Core Pipeline Preservation | **`PASS`** | **Low (P3)** | `VmafTelemetryView.vue`, `routes/vmaf.ts`, `/vmaf` router entry, sidebar link, and `vmaf.*` locale keys are completely removed while core VMAF transcode, config, and playback badges remain intact. Minor cleanup note: `pipeline.ts:291,295,691-697`, `worker.ts:64`, and `gateway.ts:288-289,309-315` still publish/bridge `vmaf:progress` and `transcode:probe_step` over Redis/Socket.IO with zero frontend subscribers. |
| **9. `CLEANUP-001`** | Unused Dependencies, Assets & Skipped Candidates | **`PARTIAL`** | **Low (P3)** | `chart.js`, `vue-chartjs`, `@types/jsonwebtoken`, `autoprefixer`, and 9 unused PNGs were removed (`-804,768` bytes). **Skipped without removal:** `tests/fixtures/hikvision_vmaf.json` still exists on disk; untracked `/data/snapshots` and `/data/testing` directories remain on `/mnt/d/anothervms/data`; untracked audit markdown files exist in repo root. |
| **10. `DEPLOYMENT/ROLLBACK`** | Live Container State & Reversible Rollout Plan | **`PASS`** | None | All 9 live containers (`vms-*`) were created at `2026-11-21T09:30:33Z` (`Up 6 hours (healthy)`) on pre-change images (`vms-transcode-worker` still runs with `Config.User = ""` root). None of the working tree changes have been deployed yet. Complete reversible deployment & rollback runbook provided in Section 11. |

---

## Detailed Findings (10 Prioritized Areas)

### 1. `BACKEND-005`: Recorder `MAX_KNOWN_FILES = 512` Eviction & Directory Polling

- **Verdict:** **`PASS`**
- **Exact Source File & Line Numbers:**
  - [supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L71-L78) (`isTrackableSegmentFilename`)
  - [supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L93) (`private knownFiles = new Set<string>()`)
  - [supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L122-L138) (`start()` initial directory seeding and stale pruning)
  - [supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L222-L239) (`syncDirectoryFiles()` chronological sort and disk-set reconciliation)
  - [supervisor.ts](file:///d:/anothervms/services/media-engine/recorder/src/supervisor.ts#L283-L297) (`startDirectoryWatch()` `knownFiles.has(fullPath)` short-circuit before `fsp.access`)
- **Evidence from Current Code:**
  ```ts
  // services/media-engine/recorder/src/supervisor.ts:222-239
  private async syncDirectoryFiles(): Promise<void> {
    try {
      const files = await fsp.readdir(this.config.outputDir);
      files.sort();
      const liveMp4Paths = new Set<string>();
      for (const file of files) {
        if (isTrackableSegmentFilename(file)) {
          liveMp4Paths.add(path.join(this.config.outputDir, file));
        }
        await this.processNewFile(file);
      }
      for (const tracked of this.knownFiles) {
        if (tracked !== this.currentSegmentPath && !liveMp4Paths.has(tracked)) {
          this.knownFiles.delete(tracked);
        }
      }
    } catch { }
  }
  ```
- **Original Issue:**
  At baseline commit `8498c145`, `supervisor.ts` defined `const MAX_KNOWN_FILES = 512` and called `this.pruneKnownFiles()` inside `start()` and `processNewFile()`. Once a camera directory accumulated `> 512` unmerged `.mp4` segment files, `pruneKnownFiles()` evicted the oldest path from `this.knownFiles` in FIFO order; on the very next 1,000 ms `dirPoller` tick, `fsp.readdir()` rediscovered the evicted file as a brand-new segment, re-invoking `onFinalizeSegment` and `onNewSegment` in an infinite loop every second.
- **Actual Implementation:**
  `git diff HEAD -- services/media-engine/recorder/src/supervisor.ts` confirms `MAX_KNOWN_FILES = 512` and `pruneKnownFiles()` were completely deleted. `this.knownFiles` now mirrors the exact set of trackable `.mp4` files present in `this.config.outputDir` (plus `this.currentSegmentPath`), pruning entries only when files are actually unlinked from disk by consolidation or retention. Additionally, `startDirectoryWatch()` (`supervisor.ts:288`) checks `if (this.knownFiles.has(fullPath)) return;` before `await fsp.access(fullPath)`, eliminating redundant 9P `stat`/`access` syscalls on every `fs.watch` write event to the active segment.
- **Remaining Defect:** None. (Memory footprint of `knownFiles` is ~100 bytes per file path, or ~1 MB for 10,000 segments on disk.)
- **Reproduction / Verification Steps:**
  1. Seed 650 segment files (`20261121_000000_100_1.mp4` .. `20261121_001049_100_650.mp4`) in an isolated temp directory.
  2. Call `await sup.start()` with `spawnFfmpeg` stubbed out, then execute `await sup.syncDirectoryFiles()` 10 times consecutively.
  3. Create 3 new segment files (`#651`..`#653`), poll 5 times, then unlink 100 old segment files and poll 3 times.
- **Test Evidence:**
  - *Unit / Isolated Integration (`services/media-engine/recorder/src/supervisor.test.ts:136-455`):* 7 dedicated tests covering 600 pre-existing files, segment `#601` arrival, out-of-order discovery, deletion pruning, restart persistence, fake-timer `dirPoller`, and `fs.watch` `fsp.access` short-circuiting.
  - *Independent Empirical Probe (650 segments in `os.tmpdir()`):*
    ```json
    {
      "afterStartKnown": 650,
      "afterStartNew": 0,
      "after10PollsKnown": 650,
      "after10PollsNew": 0,
      "afterAdd3Known": 653,
      "afterAdd3New": 3,
      "afterAdd3Finalize": 2,
      "afterDel100Known": 553,
      "afterDel100New": 3
    }
    ```
- **Severity:** None (Resolved).
- **Best-Practice Corrective Implementation:** None required.
- **Regression Risks:** Low. If an external process creates hundreds of thousands of non-recording `.mp4` files in a camera's raw directory, `knownFiles` grows linearly with live directory entries (`O(N)` strings).

---

### 2. `BACKEND-001`: Hourly Consolidator Filesystem/Database Commit Ordering & Crash Consistency

- **Verdict:** **`PARTIAL`**
- **Exact Source File & Line Numbers:**
  - [consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L257-L317) (`cleanupOrphanedConsolidatorFiles`)
  - [consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L395-L405) (`tmpDir`, `mergedFilePath`, `stagingPath`)
  - [consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L494-L518) (pre-staging validation in `tmpDir` and `moveFileAcrossFs(tempOutputFile, stagingPath)`)
  - [consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L530-L687) (DB transaction, `SELECT ... FOR UPDATE`, batched `CASE id` activity window rebase, `fsp.rename(stagingPath, mergedFilePath)` at L672, `conn.commit()` at L675, rollback compensation at L678–684)
  - [consolidator.ts](file:///d:/anothervms/apps/api-server/src/transcode/consolidator.ts#L694-L715) (post-commit raw segment file deletion loop)
- **Evidence from Current Code:**
  ```ts
  // apps/api-server/src/transcode/consolidator.ts:671-685
            // Atomically publish staged artifact on same filesystem right before commit
            await fsp.rename(stagingPath, mergedFilePath);
            publishedMerged = true;

            await conn.commit();
            committed = true;
          }
        } catch (txErr) {
          await conn.rollback().catch(() => {});
          if (publishedMerged) {
            await fsp.unlink(mergedFilePath).catch(() => {});
            publishedMerged = false;
          }
          throw txErr;
        } finally {
          conn.release();
        }
  ```
- **Original Issue:**
  Previously, `consolidator.ts` renamed the merged file onto `mergedFilePath` before starting the MySQL transaction, performed $N+1$ sequential `UPDATE recording_activity_windows` queries inside the transaction, did not compensate `mergedFilePath` if the DB transaction rolled back, and had no per-group failure cooldown.
- **Actual Implementation:**
  1. Concat output is written to `tempOutputFile` in `path.join(dataDir, "tmp")`, validated for byte size (`> 1000`), duration (`execProbeDuration`), and 10s tail decode (`execVerifyTail`) before touching the raw directory or opening a DB transaction (`consolidator.ts:467-512`).
  2. `moveFileAcrossFs(tempOutputFile, stagingPath)` stages `${mergedFilePath}.staging_${stamp}` onto the destination filesystem (`consolidator.ts:517`).
  3. Inside the DB transaction, candidate rows are locked with `SELECT id, status FROM recordings WHERE id IN (?) FOR UPDATE` (`consolidator.ts:534-540`), activity windows are rebased in chunks of 200 via a single `CASE id WHEN ? THEN ?` statement (`consolidator.ts:622-658`), superseded rows (`otherIds`) are deleted from `recordings` (`consolidator.ts:665-668`), `await fsp.rename(stagingPath, mergedFilePath)` runs at L672 right before `await conn.commit()` at L675, and `catch (txErr)` unlinks `mergedFilePath` if `conn.commit()` throws (`consolidator.ts:680-683`).
  4. Superseded raw segment files (`otherSegments` and `primary.raw_path`) are unlinked only after `conn.commit()` succeeds (`consolidator.ts:694-715`).
- **Remaining Defects:**
  1. **Hard Process Crash (`SIGKILL` / OOM / Power Loss) After `conn.commit()` (L675) and Before Raw Segment Unlink Loop (L694–715) Orphans Superseded Raw Files Forever:**
     Because `DELETE FROM recordings WHERE id IN (?)` (`otherIds`) and `UPDATE recordings SET raw_path = mergedFilePath WHERE id = primary.id` are committed at L675 **before** the old raw files (`primary.raw_path` and `otherSegments[i].raw_path`) are unlinked at L694–715, a `SIGKILL` or power loss in that window leaves the old raw segment `.mp4` files on disk with **zero database references**. Neither `cleanupOrphanedConsolidatorFiles()` (which only matches `.tmp_`, `_merged.mp4.tmp`, `.staging_`, `staging_`) nor `runDeferredRawDeletion()` (which queries `recordings`) will ever reclaim those unreferenced raw segment files.
  2. **Hard Process Crash (`SIGKILL`) Between `fsp.rename(stagingPath, mergedFilePath)` (L672) and `conn.commit()` (L675) Leaves an Unreferenced `*_merged.mp4` Until Next Consolidation Pass:**
     If the worker process is killed by `SIGKILL` after L672 and before L675, the `catch (txErr)` block does not run; MySQL rolls back the transaction, leaving `20261121_100000_merged.mp4` on disk without a DB row. Our empirical probe (`sim3_sigkillBetweenRenameAndCommit`) confirmed that while `cleanupOrphanedConsolidatorFiles` does not delete `20261121_100000_merged.mp4`, the next consolidation run for that hour passes the `existingMerged` DB check (L443) and atomically overwrites `20261121_100000_merged.mp4` via `fsp.rename`. However, if one of the raw segments was deleted or transitioned to `QUEUED` in the interim so `validSegments.length <= 1`, the orphaned `*_merged.mp4` file is never cleaned up.
  3. **Hardcoded `/data/tmp` Scratch Path Ignores `TRANSCODE_SCRATCH_DIR`:**
     At `consolidator.ts:262,395`, `const tmpDir = path.join(dataDir, "tmp")` is hardcoded, so hourly consolidation still writes multi-gigabyte concat temp files onto the 9P `/data/tmp` mount even when `TRANSCODE_SCRATCH_DIR` is configured.
- **Reproduction Steps:**
  1. **Before-commit failure:** Throw inside `conn.query("DELETE FROM recordings ...")` (L665). Verify DB rolls back, `stagingPath` is unlinked by `finally` (L737), and original raw segments remain intact.
  2. **Commit exception after rename:** Throw inside `conn.commit()` (L675) after `fsp.rename(stagingPath, mergedFilePath)` (L672). Verify `catch (txErr)` rolls back DB and unlinks `mergedFilePath` (L681).
  3. **`SIGKILL` between rename and commit:** Pre-create an uncommitted `20261121_100000_merged.mp4` on disk while DB rows `101, 102` remain `RAW`. Run `cleanupOrphanedConsolidatorFiles` (observe `20261121_100000_merged.mp4` is not removed by cleanup) and then `consolidateHourlyRecordings` (observe `fsp.rename` overwrites it cleanly when `validSegments.length > 1`).
  4. **`SIGKILL` after commit before L694 unlink:** Commit the transaction and terminate before L694. Observe `20261121_100000_1_1.mp4` and `20261121_103000_1_2.mp4` remain on disk permanently with no DB rows referencing them.
- **Test Evidence:**
  - *Mocked / Temp-FS Unit Tests (`apps/api-server/src/transcode/consolidator.test.ts`):* 11 passed.
  - *Independent Empirical Fault-Injection Probe (`probeBackend001` in `os.tmpdir()`):*
    ```json
    {
      "sim1_beforeRename": {
        "rolledBack": true,
        "camFiles": ["20261121_100000_1_1.mp4", "20261121_103000_1_2.mp4"],
        "tmpFiles": []
      },
      "sim2_commitThrowsAfterRename": {
        "rolledBack": true,
        "camFiles": ["20261121_100000_1_1.mp4", "20261121_103000_1_2.mp4"],
        "tmpFiles": []
      },
      "sim3_sigkillBetweenRenameAndCommit": {
        "cleanedCount": 1,
        "afterCleanupFiles": ["20261121_100000_1_1.mp4", "20261121_100000_merged.mp4", "20261121_103000_1_2.mp4"],
        "committed": true,
        "res": { "hoursConsolidated": 1, "segmentsMerged": 2 },
        "afterRecoveryFiles": ["20261121_100000_merged.mp4"],
        "mergedSize": 4096
      }
    }
    ```
- **Severity:** **Medium (P2)**
- **Best-Practice Corrective Implementation:**
  1. Write a pre-commit manifest file `${mergedFilePath}.unlink_pending.json` containing `[primary.raw_path, ...otherSegments.map(s => s.raw_path)]` before `conn.commit()`, and delete `.unlink_pending.json` after the L694–715 unlink loop finishes. In `cleanupOrphanedConsolidatorFiles()`, replay any stale `.unlink_pending.json` whose target `mergedFilePath` is committed in `recordings` (or unlink `mergedFilePath` if no DB row references it).
  2. Resolve `tmpDir` in `consolidator.ts` using `process.env.TRANSCODE_SCRATCH_DIR || process.env.TEMP_DIR || path.join(dataDir, "tmp")`.
- **Regression Risks:** Low; manifest-driven post-commit cleanup is idempotent and touches only paths explicitly listed in a committed consolidation group.

---

### 3. `BACKEND-004`: Storage Mount Health Detection, `SKIPPED` Transitions & Deferred Raw Deletion Loop

- **Verdict:** **`FAIL`**
- **Exact Source File & Line Numbers:**
  - [enqueue.ts](file:///d:/anothervms/apps/api-server/src/transcode/enqueue.ts#L28-L50) (`isReadableDir`, `isNonEmptyReadableDir`)
  - [enqueue.ts](file:///d:/anothervms/apps/api-server/src/transcode/enqueue.ts#L65-L125) (`isStorageMountHealthy` — **contains dead-code boolean tautology at L100–107**)
  - [enqueue.ts](file:///d:/anothervms/apps/api-server/src/transcode/enqueue.ts#L466-L487) (`reconcileOrphanedQueued` missing-raw `SKIPPED` transition)
  - [worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L178-L244) (`runDeferredRawDeletion` mount-gated `#1261` loop fix)
  - [worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L498-L522) (`runSchedulerTick` missing-raw `SKIPPED` transition)
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L409-L434) (`processRecordingTranscode` immediate `ENOENT` -> `SKIPPED` without 3x BullMQ retry)
  - [transitions.ts](file:///d:/anothervms/apps/api-server/src/db/transitions.ts#L24-L34) (`ALLOWED_TRANSITIONS` permitting `RAW/QUEUED/PROBING/ENCODING -> SKIPPED`)
- **Evidence from Current Code:**
  ```ts
  // apps/api-server/src/transcode/enqueue.ts:95-111
  const { inside, rel } = isStrictlyInsideDir(resolvedDataDir, resolvedFile);
  if (inside) {
    const parts = rel.split(path.sep).filter(Boolean);
    if (parts.length >= 2) {
      const roleDir = path.join(resolvedDataDir, parts[0]!);
      if (!(await isNonEmptyReadableDir(roleDir))) {
        return false;
      }
      if (parts.length >= 3) {
        const parentDir = path.dirname(resolvedFile);
        if (!(await isReadableDir(parentDir)) && !(await isNonEmptyReadableDir(roleDir))) {
          return false;
        }
      }
    }
    return true;
  }
  ```
- **Original Issue:**
  1. When a raw file was missing (`ENOENT`), `pipeline.ts` threw an error from `PROBING` (or failed before transitioning), causing BullMQ to retry 3 times and mark the recording `FAILED`, or `reconcileOrphanedQueued` re-enqueued orphaned `QUEUED`/`PROBING`/`ENCODING` rows indefinitely every 10 minutes.
  2. `runDeferredRawDeletion` (`worker.ts`) logged `[Worker] Deferred raw deletion skipped for #1261: raw file not found` on every 15s scheduler tick forever without setting `raw_deleted_at`.
  3. The verification requirement specifically requires distinguishing a **real mounted data volume** from a **non-empty local stub**.
- **Actual Implementation:**
  - `transitions.ts:25-30` now allows `RAW`, `QUEUED`, `PROBING`, `ENCODING`, and `VERIFYING` to transition to `SKIPPED`.
  - `pipeline.ts:409-434`, `worker.ts:498-522`, and `enqueue.ts:466-487` check `isStorageMountHealthy()` on `ENOENT` and transition the recording to `SKIPPED` (`failure_reason: "Source raw file missing on healthy storage mount (ENOENT)"`) without retrying in BullMQ.
  - `runDeferredRawDeletion` (`worker.ts:212-232`) checks `isStorageMountHealthy(rec.raw_path, dataDir)` when `rec.raw_path` is absent and updates `raw_deleted_at = UTC_TIMESTAMP(3)`, closing the `#1261` warning loop.
- **Remaining Defects:**
  1. **Dead-Code Tautology at `enqueue.ts:100-107` & Failure to Distinguish a Mounted Volume from a Non-Empty Local Stub:**
     - In `Dockerfile.worker:116`, the container image layer pre-creates `/data/raw`, `/data/compressed`, `/data/tmp`, and `/data/models`. Thus `/data` always has 4 entries (`isNonEmptyReadableDir("/data") === true`), even when the `/data` volume is completely unmounted.
     - At `enqueue.ts:100`, `if (!(await isNonEmptyReadableDir(roleDir))) return false;` checks whether `/data/raw` has at least 1 entry.
     - Immediately below, at `enqueue.ts:104-107`:
       ```ts
       const parentDir = path.dirname(resolvedFile);
       if (!(await isReadableDir(parentDir)) && !(await isNonEmptyReadableDir(roleDir))) {
         return false;
       }
       ```
       Because line 100 **already returned `false`** if `!(await isNonEmptyReadableDir(roleDir))`, the second operand `!(await isNonEmptyReadableDir(roleDir))` at line 105 is **always `false`**! Therefore lines 103–108 are **100% dead code**!
     - As proven by our empirical probe (`probeBackend004`), if an unmounted local stub `/data/raw` has **even a single empty subdirectory** (e.g., `/data/raw/cam2` created by another process or a `.gitkeep` file), `isStorageMountHealthy("/data/raw/cam1/20261121_100000.mp4", "/data")` returns **`true`** even when `/data/raw/cam1` does not exist (`nonEmptyRawStubOtherCamHealthy: true`) and even when `/data/raw/cam1` is a completely empty directory (`nonEmptyRawStubSameCamEmptyHealthy: true`)!
     - Consequently, if `/data` is unmounted or points to a local stub containing any empty `cam*` directory, `runSchedulerTick`, `reconcileOrphanedQueued`, `processRecordingTranscode`, and `runDeferredRawDeletion` will falsely classify the mount as healthy and **mass-transition all active recordings to `SKIPPED` or `raw_deleted_at = NOW()`**!
- **Reproduction Steps:**
  1. Create a temporary directory structure `tmpRoot/raw/cam2` (an empty directory) and `tmpRoot/compressed`, `tmpRoot/tmp`. Do not create `tmpRoot/raw/cam1`.
  2. Call `await isStorageMountHealthy(path.join(tmpRoot, "raw/cam1/20261121_100000.mp4"), tmpRoot)`.
  3. Observe that it returns `true` instead of `false`.
  4. Create an empty `tmpRoot/raw/cam1` directory with zero files inside `tmpRoot/raw` and call `await isStorageMountHealthy(path.join(tmpRoot, "raw/cam1/20261121_100000.mp4"), tmpRoot)`. Observe that it also returns `true`.
- **Test Evidence:**
  - *Unit Tests (`apps/api-server/src/transcode/watermark.test.ts` & `db/transitions.test.ts`):* Tested only completely empty `/data/raw` stub (`entries.length === 0`), missing the non-empty stub and dead-code condition at `enqueue.ts:105`.
  - *Independent Empirical Probe (`probeBackend004` in `os.tmpdir()`):*
    ```json
    {
      "emptyRawStubHealthy": false,
      "nonEmptyRawStubOtherCamHealthy": true,
      "nonEmptyRawStubSameCamEmptyHealthy": true,
      "healthyMountWithOtherSegment": true,
      "deferredRawDeletion": {
        "pass1Count": 1,
        "pass2Count": 0,
        "rawDeletedAtMarked": true
      }
    }
    ```
- **Severity:** **High (P1)**
- **Best-Practice Corrective Implementation:**
  1. Check device mount boundary or sentinel file first: on Linux (`process.platform !== "win32"`), when `resolvedDataDir === "/data"`, compare `(await fsp.stat("/data")).dev !== (await fsp.stat("/")).dev` (a real bind mount or volume on `/data` always has a distinct filesystem `st_dev` from the container rootfs `/`), OR require a `.quantis-mount-ok` sentinel / at least one regular `.mp4` file in `parentDir` (`cam{id}`) or `roleDir`.
  2. Fix the dead condition at `enqueue.ts:104-107`: require `await isNonEmptyReadableDir(parentDir)` (or verify that `roleDir` contains at least one `.mp4` file across camera directories) before declaring a missing file's mount healthy.
- **Regression Risks:** Low if `(await fsp.stat(resolvedDataDir)).dev !== (await fsp.stat(path.dirname(resolvedDataDir))).dev` is combined with a fallback check for at least one `.mp4` file inside `roleDir` (for unit tests running inside `os.tmpdir()` on a single filesystem).

---

### 4. `BACKEND-002/003`: Chunk Boundaries, Real FFmpeg Seek/Concat, Audio/Video Sync, Zero-Frame Tail & VMAF Quality

- **Verdict:** **`FAIL`**
- **Exact Source File & Line Numbers:**
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L108-L230) (`frameCountTolerance`, `computeChunkVerifyStartSec`, `computeTranscodeChunkPlan`)
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L553-L584) (`extractProbeReferenceSample` & pre-probe empty tail skip)
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L630-L645) (`encodeProbeSample8Bit` & `scoreVmaf` with `referenceFrames: refProbe.frames`)
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L766-L815) (`encodeFinalChunk` & post-encode exit-234 empty tail drop)
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L925-L952) (Check 5 post-concat VMAF verification using `extractSample` on `rawPath` and `finalArtifactPath`)
  - [media-runner.ts](file:///d:/anothervms/apps/api-server/src/transcode/media-runner.ts#L137-L239) (`buildEncoderArgs` with `-ss` before `-i` and `-c:a copy`)
  - [media-runner.ts](file:///d:/anothervms/apps/api-server/src/transcode/media-runner.ts#L316-L340) (`extractSample` using `-ss <start> -t <dur> -i <in> -map 0:v:0 -c copy -an`)
  - [runner.ts](file:///d:/anothervms/apps/api-server/src/vmaf/runner.ts#L275-L281) (`runVmafWithFallback` strict `Math.abs(parsed.framesScored - expected) > tolerance` check)
- **Evidence from Current Code:**
  ```ts
  // apps/api-server/src/transcode/media-runner.ts:316-339
  async extractSample(options: ExtractSampleOptions): Promise<void> {
    const { inputPath, outputPath, startOffsetSec, durationSec, timeoutMs = 60_000 } = options;
    await this.runCommand(
      this.ffmpegBin,
      [
        "-hide_banner", "-y", "-loglevel", "warning",
        "-ss", String(startOffsetSec),
        "-t", String(durationSec),
        "-i", inputPath,
        "-map", "0:v:0",
        "-c", "copy",
        "-an",
        outputPath,
      ],
      timeoutMs
    );
  }
  ```
  ```ts
  // apps/api-server/src/vmaf/runner.ts:275-281
  if (referenceFrames !== undefined && referenceFrames > 0) {
    const expected = expectedVmafFrames(referenceFrames, backend);
    const tolerance = backend === "cuda" ? 0 : 1;
    if (Math.abs(parsed.framesScored - expected) > tolerance) {
      return null;
    }
  }
  ```
- **Original Issue:**
  - `BACKEND-002`: Recordings with a sub-2s or 0-frame trailing slice at the end of the container failed FFmpeg encoding with `"No filtered frames"` / exit code `234`.
  - `BACKEND-003`: A 1-hour recording consolidated from 30s segments had `probeIntervalSec` producing excessive chunks or unbounded probe overhead, and `extractProbeReferenceSample` fell back to `0s` (chunk 0) even when probing chunk $k > 0$.
- **Actual Implementation:**
  - `computeTranscodeChunkPlan` (`pipeline.ts:142-230`) caps chunks at `MAX_CHUNKS_PER_RECORDING = 12` (scaling `effectiveIntervalSec = Math.ceil(totalDurationSec / 12)`) and absorbs trailing chunks `< minTailChunkSec` (`2.0s`) into the preceding chunk.
  - `extractProbeReferenceSample` (`media-runner.ts:342-405`) restricts fallback offsets to `[chunkStartSec, chunkStartSec + chunkDurationSec - durationSec]` for `chunkIndex > 0`.
  - `countSliceDecodableFrames` (`media-runner.ts:412-470`) uses `ffprobe -read_intervals` to count frames with `pts_time >= startOffsetSec - 0.001`, allowing `pipeline.ts:564-584,781-815` to drop 0-frame trailing chunks while rethrowing real encoder errors.
- **Remaining Defects (Discovered via Real FFmpeg Testing):**
  1. **CRITICAL (P0): Non-Keyframe `extractSample` (`-ss ... -i ... -c copy`) Causes `runVmafWithFallback` Frame-Count Parity Rejection (`VMAF calculation failed completely`) and Check 5 Temporal Desynchronization:**
     - When `extractSample` runs `ffmpeg -ss 2 -t 4 -i src.mp4 -map 0:v:0 -c copy -an ref_sample.mp4` on a video whose keyframes are at `0.0s` and `2.4s` (not at `2.0s`), FFmpeg's stream-copy muxer copies all **152 packets** from the preceding keyframe at `0.0s` through `6.08s` into `ref_sample.mp4` and writes an MP4 edit list (`elst`) marking the first 50 frames (`0.0s..2.0s`) as hidden pre-roll (`duration = 4.08s`, `102` visible frames).
     - `probeMedia(ref_sample.mp4)` (`media-runner.ts:271-314`) reads `stream.nb_frames` / `stream.nb_read_packets`, which returns **`152`** (total packets in the MP4 track, including the 50 hidden edit-list pre-roll packets).
     - Next, `encodeProbeSample8Bit` decodes `ref_sample.mp4` (honoring the MP4 edit list) and encodes only the **`102` visible frames** into `dist_sample.mp4`.
     - When `libvmaf` scores `dist_sample.mp4` (`102` frames) against `ref_sample.mp4` (`102` visible frames), `libvmaf` scores **`102` frames on CUDA** or **`51` frames on CPU (`n_subsample=2`)**.
     - Then `runVmafWithFallback` (`vmaf/runner.ts:275-281`) computes `expected = expectedVmafFrames(refProbe.frames = 152, backend)` = **`152` (CUDA) or `76` (CPU)**, sees `|51 - 76| = 25 > 1` (or `|102 - 152| = 50 > 0`), **discards the valid VMAF score as `null`, and throws `Error: VMAF calculation failed completely on both CUDA and CPU fallback (timeout: 60000ms, frames: 152)`!**
     - Furthermore, in **Phase 5 Check 5 (`pipeline.ts:925-951`)**, `pipeline.ts` runs `extractSample` (`-c copy`) at `absStart` on both `rawPath` (camera GOP, e.g. 1–2s keyframes) and `finalArtifactPath` (encoded with `-g 120` = 4.8s keyframes at 25fps). Because `-c copy` snaps each file to its own preceding keyframe, `verify_ref_k.mp4` and `verify_dist_k.mp4` have different pre-roll packet counts and `verifyRefProbe.frames` again includes hidden edit-list packets, causing Check 5 to fail on any non-keyframe `absStart`!
  2. **MEDIUM (P2): Multi-Chunk Audio Duplication at Non-Keyframe Chunk Boundaries (`-c:a copy` with `-ss` before `-i`):**
     - In `buildEncoderArgs` (`media-runner.ts:151`), final chunk encoding passes `-ss <startOffsetSec> -t <durationSec> -i <inputPath> ... -c:a copy`.
     - Our empirical FFmpeg test (`probeBackend002_003.syntheticNonAlignedGop`) on a `25.4s` clip (`635` video frames @ 25fps, GOP=125 = 5.0s keyframes, 48 kHz AAC audio) split into 3 chunks (`0..8s`, `8..16s`, `16..25.4s`) proved that while **video frame count is exact** (`200 + 200 + 235 = 635` video frames, `frameDelta = 0`, `concatVideoDuration = 25.4s`), `-c:a copy` copies audio packets starting from the preceding video keyframe (`5.0s` for chunk 1; `15.0s` for chunk 2), resulting in `375 + 516 + 488 = 1,285` concatenated AAC frames (`27.4s` of audio packets vs `25.4s` video = **+2.0s of duplicated audio**).
     - Note: Live Quantis camera recordings created by `FFmpegSupervisor` (`supervisor.ts:339`) pass `-an` (no audio stream), so native VMS recordings are video-only and unaffected, but any imported recording with an audio track will experience audio duplication at chunk boundaries.
- **Reproduction Steps:**
  1. Run inside `vms-transcode-worker`:
     ```bash
     ffmpeg -f lavfi -i testsrc2=duration=16.0:size=640x360:rate=25 -c:v libx264 -preset veryfast -crf 18 -g 60 -keyint_min 60 -sc_threshold 0 -pix_fmt yuv420p /tmp/src.mp4
     ffmpeg -ss 2 -t 4 -i /tmp/src.mp4 -map 0:v:0 -c copy -an /tmp/ref_nkf.mp4
     ffprobe -v error -count_packets -select_streams v:0 -show_entries stream=nb_frames,nb_read_packets,duration -of json /tmp/ref_nkf.mp4
     ```
  2. Observe `ref_nkf.mp4` reports `nb_frames: "152", nb_read_packets: "152", duration: "4.080000"`.
  3. Encode `dist_nkf.mp4` via `encodeProbeSample8Bit` (`nb_frames: "102"`) and invoke `runner.scoreVmaf(dist_nkf, ref_nkf, { referenceFrames: 152, cudaEnabled: false })`.
  4. Observe `libvmaf` scores `51` frames (`vmafMean: 94.33`), which `runVmafWithFallback` rejects because `expectedVmafFrames(152, "cpu") === 76`.
- **Test Evidence:**
  - *Mocked Unit Tests (`apps/api-server/src/transcode/encoder_commands.test.ts` & `pipeline.test.ts`):* Passed because mocked `ffprobe` returned synthetic `nb_frames` matching `vmaf.json`.
  - *Real Container FFmpeg + `libvmaf` Empirical Probe (`vms-transcode-worker` `/usr/local/bin/ffmpeg`):*
    ```json
    {
      "KEYFRAME_ALIGNED_OFFSET_0S": {
        "ref": { "start_time": "0.000000", "duration": "4.080000", "nb_frames": "102", "nb_read_packets": "102" },
        "dist": { "start_time": "0.000000", "duration": "4.080000", "nb_frames": "102", "nb_read_packets": "102" },
        "vmafFramesScored": 51,
        "vmafMean": 93.785037
      },
      "NON_KEYFRAME_OFFSET_2S": {
        "ref": { "start_time": "0.000000", "duration": "4.080000", "nb_frames": "152", "nb_read_packets": "152" },
        "dist": { "start_time": "0.000000", "duration": "4.080000", "nb_frames": "102", "nb_read_packets": "102" },
        "vmafFramesScored": 51,
        "vmafMean": 94.326582,
        "pipelineScoreVmafResult": "Error: VMAF calculation failed completely on both CUDA and CPU fallback (timeout: 60000ms, frames: 152)"
      }
    }
    ```
  - *Real FFmpeg Multi-Chunk Non-Aligned GOP & Zero-Frame Tail Probe (`probeBackend002_003`):*
    - Video frame parity across 3 non-keyframe chunks (`0..8s`, `8..16s`, `16..25.4s`, GOP=5s): `200 + 200 + 235 = 635` frames (`rawFrames = 635`, `frameDelta = 0`, `concatVideoDuration = 25.4s`).
    - Zero-frame tail probe (`10.0s` video inside `12.5s` container): `countSliceDecodableFrames` at `10.2s..12.5s` returned `0` (and `50` at `0s..5.0s`), confirming 0-frame tail detection works on real FFmpeg output.
- **Severity:** **Critical (P0)**
- **Best-Practice Corrective Implementation:**
  1. **Fix `referenceFrames` passed to `scoreVmaf` (`pipeline.ts:638-644,944-951`):**
     Instead of passing `refProbe.frames` (which counts raw MP4 packets before edit-list trimming on `-c copy` samples), probe `distSamplePath` (`const distProbe = await mediaRunner.probeMedia(distSamplePath)`) or compute visible frames from `Math.round(refProbe.duration * refProbe.fps)` so `referenceFrames` reflects the actual post-edit-list decoded frame count (`102`, matching `vmafFramesScored = 51` at `n_subsample=2`).
  2. **Fix Check 5 (`pipeline.ts:930-951`) sample alignment:**
     In Check 5, either pass `-noaccurate_seek` only when keyframe-aligned or score VMAF directly via `-ss <absStart> -t <verifySampleSec> -i finalArtifactPath -ss <absStart> -t <verifySampleSec> -i rawPath -filter_complex ...` (decoding from `absStart` without intermediate `-c copy` container extraction) so both reference and distorted streams are frame-accurately seeked to `absStart` despite having different GOP sizes.
  3. **Fix multi-chunk audio (`media-runner.ts:151`):**
     When `chunks.length > 1` and an audio stream is present, use `-c:a aac` (or trim audio packets to `PTS >= 0` with `-af asetpts=PTS-STARTPTS`) instead of `-c:a copy` with input `-ss`.
- **Regression Risks:** Low; decoding the 10–20s Check 5 window directly in the VMAF filtergraph eliminates 2 intermediate disk writes (`verify_ref_k.mp4`, `verify_dist_k.mp4`) and guarantees exact frame alignment.

---

### 5. `FRONTEND-001`: Shared WHEP Session Pool, Simultaneous Rendering & Fallback Behavior

- **Verdict:** **`PARTIAL`**
- **Exact Source File & Line Numbers:**
  - [sharedWhepPool.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/whep/sharedWhepPool.ts#L1-L384) (`subscribeSharedWhepStream`, `negotiateEntry`, `failEntry`, `teardownEntry`, `resetSharedWhepPool`)
  - [VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue#L177-L210) (`stopAll` releasing `activeWhepSubscription`)
  - [VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue#L238-L252) (`scheduleStreamReconnect`)
  - [VideoPlayer.vue](file:///d:/anothervms/apps/web-dashboard/src/components/VideoPlayer.vue#L380-L449) (`startWhep` subscribing to `subscribeSharedWhepStream`)
- **Evidence from Current Code:**
  ```ts
  // apps/web-dashboard/src/modules/whep/sharedWhepPool.ts:346-366
  } else {
    entry.subscribers.add(sub);
    if (entry.stream) {
      const existingStream = entry.stream;
      queueMicrotask(() => {
        if (!sub.released && !entry!.disposed && entry!.stream === existingStream) {
          sub.onStream(existingStream);
        }
      });
    }
  }

  return {
    release: () => {
      if (sub.released) return;
      sub.released = true;
      if (!entry) return;
      entry.subscribers.delete(sub);
      if (entry.subscribers.size === 0) {
        teardownEntry(entry);
      }
    },
  };
  ```
- **Original Issue:**
  When a physical camera was configured with `split_count = 4` (or rendered simultaneously in the matrix grid and focus modal), each `VideoPlayer.vue` instance opened its own independent `POST /api/cameras/:id/stream-ticket`, `RTCPeerConnection`, and WHEP session against MediaMTX for the same `cam{rootId}` stream path, multiplying WebRTC connections and hardware H.264/HEVC decoders by $4\times$.
- **Actual Implementation:**
  - `sharedWhepPool.ts` pools WHEP negotiations and `RTCPeerConnection` instances by `streamPath`.
  - Concurrent `VideoPlayer.vue` tiles for the same `streamPath` share 1 ticket acquisition, 1 `RTCPeerConnection`, 1 proactive 90s ticket refresh timer (`startProactiveTicketRenewal` at `sharedWhepPool.ts:155-173`), and 1 `MediaStream` (`v.srcObject = stream`).
  - In Chromium/Firefox/WebKit, attaching the same `MediaStream` object to $N$ `<video>` elements decodes the WebRTC video track **once** in the browser's WebRTC media pipeline and fans out decoded `VideoFrame` buffers to each `<video>` compositor sink (while CSS `height: ${count * 100}%; top: -${idx * 100}%` in `VideoPlayer.vue:122-134` crops each sensor slice).
  - Teardown (`DELETE /stream/webrtc/...` + `pc.close()` + `track.stop()`) executes only when the last subscriber calls `release()` (`entry.subscribers.size === 0`).
- **Remaining Defects:**
  1. **Missing `onAuthCleared` Hook in `sharedWhepPool.ts`:**
     Unlike `stores/socket.ts:88` and `useSystemConfig.ts:268`, `sharedWhepPool.ts` does **not** subscribe to `onAuthCleared(...)` (`stores/auth.ts:13`) to invoke `resetSharedWhepPool()`. While router navigation to `/login` unmounts `LiveMatrixView` and its child `VideoPlayer.vue` components, any subscriber not yet unmounted at the instant `clearAuth()` runs keeps its `RTCPeerConnection` and `sessionUrl` alive until unmount.
  2. **Zero-Delay WHEP->HLS Double-Retry on Every 4th Reconnect & No Automatic Return from Healthy HLS to WHEP:**
     - When WHEP fails (`onFallback`), `VideoPlayer.vue:444-447` transitions to `startHls(path)`. If HLS connects and plays, the tile stays on HLS indefinitely (`isHlsMode = true`) and never re-attempts WebRTC WHEP unless manually retried or remounted.
     - Furthermore, when a camera is completely offline (both WHEP and HLS fail), `scheduleStreamReconnect` (`VideoPlayer.vue:238-252`) schedules a backoff timer (`1s, 2s, 4s, 8s, 15s`) and on `retryAttempt % 4 === 0` calls `void startWhep(path)`. When `startWhep(path)` fails, its `onFallback` callback **immediately invokes `void startHls(path)` with 0 ms delay**, causing a back-to-back WHEP+HLS request burst on every 4th retry cycle.
  3. **HLS Fallback Is Not Pooled Across Split Slices:**
     If WHEP fails on a 4-slice split camera, `failEntry` (`sharedWhepPool.ts:144-153`) triggers `onFallback` on all 4 `VideoPlayer.vue` subscribers, and each slice creates its own `new Hls(...)` instance and `MediaSource` decoder (`4x` HLS segment polling and MSE decoding).
- **Reproduction Steps:**
  1. Mount 4 `VideoPlayer` instances with `streamPath="cam1"` (`splitCount=4`, `sliceIndex=0..3`). Verify `getSharedWhepPoolActiveStreamCount() === 1` and `getSharedWhepPoolSubscriberCount("cam1") === 4`.
  2. Call `useAuthStore().clearAuth()` without unmounting the component tree; observe `getSharedWhepPoolActiveStreamCount()` remains `1` because `onAuthCleared` is not wired to `resetSharedWhepPool()`.
  3. Simulate an offline stream where both WHEP (`POST /stream/webrtc/cam1/whep` -> 502) and HLS (`GET /stream/hls/cam1/index.m3u8` -> 404) fail; advance timers through 4 reconnect attempts and observe attempt 4 fires `startWhep` followed immediately (`0 ms` gap) by `startHls`.
- **Test Evidence:**
  - *Mocked Unit Tests (`apps/web-dashboard/src/stores.test.ts` & `e2e/vms.spec.ts`):* 4-slice WHEP pooling, mid-flight join/leave, and ICE disconnect fallback verified in Vitest (`76 passed`) and Playwright E2E (`11 passed`).
- **Severity:** **Medium (P2)**
- **Best-Practice Corrective Implementation:**
  1. In `sharedWhepPool.ts`, register `onAuthCleared(() => resetSharedWhepPool())`.
  2. In `VideoPlayer.vue`, when `retryAttempt > 0` inside `startWhep`'s `onFallback`, call `scheduleStreamReconnect(path, gen)` instead of immediately calling `startHls(path)` without delay.
- **Regression Risks:** None.

---

### 6. `BACKEND-007`: AI Vision Worker Inactive Stream Decoding vs BGR Conversion

- **Verdict:** **`PARTIAL`**
- **Exact Source File & Line Numbers:**
  - [stream_reader.py](file:///d:/anothervms/services/ai-vision-worker/src/stream_reader.py#L125-L133) (`is_active_fn` constructor parameter)
  - [stream_reader.py](file:///d:/anothervms/services/ai-vision-worker/src/stream_reader.py#L221-L224) (`thread_count = 1`, `thread_type = "FRAME"`)
  - [stream_reader.py](file:///d:/anothervms/services/ai-vision-worker/src/stream_reader.py#L240-L264) (`for frame in container.decode(video_stream):` loop with `if self.is_active_fn is not None and not self.is_active_fn(): continue` at L253–254)
  - [worker.py](file:///d:/anothervms/services/ai-vision-worker/src/worker.py#L150-L157) (`_has_active_classes()`)
- **Evidence from Current Code:**
  ```python
  # services/ai-vision-worker/src/stream_reader.py:240-262
  for frame in container.decode(video_stream):
      activity["last"] = time.monotonic()
      if stop_event.is_set():
          break

      now = time.time()
      mono_now = time.monotonic()
      self.last_frame_ts = now

      # Reset reconnect backoff if connection has survived over 60 seconds
      if (mono_now - conn_start_time) > 60.0:
          reconnect_attempt = 0

      if self.is_active_fn is not None and not self.is_active_fn():
          continue

      if self.should_sample_frame(now):
          if queue.full():
              self.dropped_frames += 1
              continue
          # Convert frame to numpy BGR array for YOLO
          img = frame.to_ndarray(format="bgr24")
  ```
- **Original Issue:**
  `CameraStreamReader` left PyAV `codec_context.thread_count` at default (`0` = auto multi-thread per camera) and decoded every frame + converted 10 FPS to `bgr24` NumPy arrays + pushed to `FrameQueue` even when all detection classes were toggled off (`active_classes = []`) for a camera.
- **Actual Implementation:**
  1. `video_stream.codec_context.thread_count = 1` and `video_stream.codec_context.thread_type = "FRAME"` cap libavcodec to 1 thread per camera (`stream_reader.py:222-223`).
  2. When `self.is_active_fn()` (`CameraWorkerPipeline._has_active_classes`) returns `False`, lines 253–254 execute `continue` **inside** `for frame in container.decode(video_stream):`.
  3. On active-to-inactive transition, `worker.py:451-468` (`_flush_inactive_overlay_if_needed`) publishes a single empty `boxes: []` event per camera/slice and then stops publishing Redis messages while idle.
- **Remaining Defect & Precise Remaining CPU Workload:**
  - **Inactive video streams DO NOT stop H.264/HEVC decoding.** Because the loop iterates over `for frame in container.decode(video_stream):`, PyAV/FFmpeg (`avcodec_send_packet` + `avcodec_receive_frame`) still **fully software-decodes every single H.264/HEVC video frame on the CPU** (e.g., all 25–30 FPS) when a camera's AI classes are all disabled; line 253 only skips `should_sample_frame()`, `frame.to_ndarray(format="bgr24")` (libswscale YUV420P->BGR24 conversion at 10 FPS), and `queue.put()`.
  - **Empirical CPU Workload Measurement (`backend007PyAvProbe` on a 5.0s 1920x1080 25fps H.264 clip, 125 frames, single thread):**
    | Mode | Frames Decoded in C/FFmpeg | BGR24 Conversions (`10 FPS`) | Measured CPU Time (`process_time`) | CPU Core Utilization per 1080p25 Stream |
    | :--- | :---: | :---: | :---: | :---: |
    | **`active = True` (1 thread, current code)** | `125 / 125` | `42` | **`500.00 ms`** | `~10.0%` of 1 CPU core |
    | **`active = False` (1 thread, current code)** | **`125 / 125`** | `0` | **`343.75 ms`** (`-31.3%` vs 1-thread active) | **`~6.9%` of 1 CPU core** (continuous H.264 decode) |
    | **`container.demux(video_stream)` without `decode()`** | **`0 / 125`** (`125` packets demuxed) | `0` | **`15.62 ms`** (`-95.5%` vs `active=False`) | **`~0.3%` of 1 CPU core** |
- **Reproduction Steps:**
  1. Run the PyAV benchmark in `services/ai-vision-worker` with `CameraStreamReader(..., is_active_fn=lambda: False)` against a 5s 1080p25 H.264 stream.
  2. Count iterations of `for frame in container.decode(video_stream):` and measure `time.process_time()`. Observe all `125` frames are decoded (`343.75 ms` CPU) even though `sampled_bgr_frames == 0`.
- **Test Evidence:**
  - *Unit Tests (`services/ai-vision-worker/tests/test_stream_reader.py` & `test_worker.py`):* 57 passed (mocked `container.decode` yielding fake frames).
  - *Real PyAV + FFmpeg Empirical Benchmark (`backend007PyAvProbe`):* Confirmed `decoded_frames: 125`, `cpu_ms: 343.75` for `active=False` vs `cpu_ms: 15.62` for packet demuxing without decode.
- **Severity:** **Medium (P2)**
- **Best-Practice Corrective Implementation:**
  Iterate over `for packet in container.demux(video_stream):` instead of `container.decode(video_stream)`. When `self.is_active_fn()` is `False`, set `needs_keyframe = True` and discard packets without calling `packet.decode()` (updating `activity["last"] = time.monotonic()` and `self.last_frame_ts = time.time()` so the watchdog stays healthy). When `self.is_active_fn()` becomes `True`, wait until `not needs_keyframe or packet.is_keyframe`, call `video_stream.codec_context.flush_buffers()` once on resume, and decode packets normally. This reduces inactive stream CPU usage by an additional **95%** (`343.75 ms -> 15.62 ms`) with sub-GOP (1–2s) resume latency when a class is toggled back on.
- **Regression Risks:** Low if `codec_context.flush_buffers()` is called before decoding the first `packet.is_keyframe` after an inactive period to prevent reference-frame corruption artifacts.

---

### 7. `WSL-001/002`: Scratch Filesystem Selection, Cross-Filesystem Publication, Build Reproducibility & Non-Root Permissions

- **Verdict:** **`PARTIAL`**
- **Exact Source File & Line Numbers:**
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L239-L250) (`TRANSCODE_SCRATCH_DIR` precedence in `processRecordingTranscode`)
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L828-L849) (`concatChunks` writing `partialFinalPath` directly into `effectiveCompressedDir/cam{id}/`)
  - [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L1116) (same-filesystem `await fsp.rename(finalArtifactPath, finalFinalPath)`)
  - [worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L250-L314) (`cleanupOrphanedScratchDirs`)
  - [worker.ts](file:///d:/anothervms/apps/api-server/src/transcode/worker.ts#L345-L347) (`effectiveTmpDir` in `runSchedulerTick`)
  - [enqueue.ts](file:///d:/anothervms/apps/api-server/src/transcode/enqueue.ts#L179-L226) (`resolveRecoveryStorageDirs`)
  - [docker-compose.yml](file:///d:/anothervms/docker-compose.yml#L202-L262) (`transcode-worker` service definition)
  - [Dockerfile.worker](file:///d:/anothervms/apps/api-server/Dockerfile.worker#L1-L122)
  - [Dockerfile](file:///d:/anothervms/services/ai-vision-worker/Dockerfile#L1-L34)
- **Evidence from Current Code:**
  ```yaml
  # docker-compose.yml:221-224
        RAW_DIR: /data/raw
        COMPRESSED_DIR: /data/compressed
        TEMP_DIR: /data/tmp
        DATA_DIR: /data
  ```
  ```dockerfile
  # apps/api-server/Dockerfile.worker:46,116-120
  RUN git clone --depth 1 -b release/8.1 https://github.com/FFmpeg/FFmpeg.git && \
  ...
  RUN mkdir -p /data/raw /data/compressed /data/tmp /data/models \
      && chown -R 10001:10001 /app /data
  USER 10001:10001
  ```
- **Original Issue:**
  - `WSL-001`: All transcode scratch I/O (`ref_sample.mp4`, `dist_cq*.mp4`, `vmaf_*.json`, `chunk_*.mp4`) was written to `/data/tmp`, which is bind-mounted from `D:\anothervms\data\tmp` via the WSL2 9P (`drvfs`) bridge (`~134–166 MB/s`), instead of native Linux ext4/tmpfs (`/tmp`, `~1.7 GB/s`). Additionally, crashed jobs left orphaned `rec_<id>` directories in `tmpDir`.
  - `WSL-002`: `Dockerfile.worker` and `services/ai-vision-worker/Dockerfile` ran as `root` (`UID 0`) and had unpinned dependencies.
- **Actual Implementation:**
  1. **Scratch Directory & Orphan Cleanup:** `pipeline.ts:239,364`, `worker.ts:345,392`, and `enqueue.ts:179,214` honor `TRANSCODE_SCRATCH_DIR` ahead of `system_config.storage.tmpDir` and `TEMP_DIR`. `cleanupOrphanedScratchDirs()` (`worker.ts:250-314`) removes `rec_<id>` directories older than 30 minutes whose recording is not in `PROBING`, `ENCODING`, or `VERIFYING`.
  2. **Cross-Filesystem Publication (`EXDEV` Avoidance):** Even when `jobTmpDir` is on native Linux `/tmp` (`ext4` `/dev/sdd`) and `effectiveCompressedDir` is on `/data/compressed` (9P `drvfs`), `pipeline.ts:830-848` passes `outputPath: partialFinalPath` (`/data/compressed/cam{id}/{file}.mp4.partial`) to `mediaRunner.concatChunks()`. FFmpeg reads the encoded chunks from `/tmp` and streams the muxed `.partial` output directly to `/data/compressed`, so `await fsp.rename(finalArtifactPath, finalFinalPath)` at `pipeline.ts:1116` is always an atomic **same-filesystem rename** inside `/data/compressed/cam{id}/` and cannot fail with `EXDEV`.
  3. **Disk Capacity Verification (`df -Th` in WSL2):**
     - `/mnt/d` (`9p` Windows `D:\` drive): `477 GB` total, `362 GB` used, **`116 GB` available** (`76%` used).
     - `/tmp` (`/dev/sdd` native WSL2 `ext4` rootfs): `1007 GB` total, `66 GB` used, **`890 GB` available** (`7%` used). Native `/tmp` has `7.6x` more free space and `>10x` higher I/O throughput than `/mnt/d`.
  4. **Non-Root Worker File Permissions (`10001:10001` vs `/mnt/d/anothervms/data`):**
     - `ls -ldn /mnt/d/anothervms/data /mnt/d/anothervms/data/*` shows all directories and files on the Windows 9P DrvFs bind mount have mode **`drwxrwxrwx` (`0777`, owner `1000:1000`)**. Because world-read/write/execute (`rwx` for `other`) is set across `/mnt/d/anothervms/data*`, UID `10001:10001` inside `vms-transcode-worker` and `vms-ai-vision-worker` can read, write, rename, and unlink files in `/data` without `EACCES` on this WSL2 DrvFs mount (just as `vms-api-server` and `vms-recorder`, which already run as `10001:10001`, do today).
- **Remaining Defects:**
  1. **`TRANSCODE_SCRATCH_DIR` Is Not Configured in `docker-compose.yml` or `.env.example`:**
     In `docker-compose.yml:223`, `transcode-worker` still sets `TEMP_DIR: /data/tmp` and **omits `TRANSCODE_SCRATCH_DIR`**. Without `TRANSCODE_SCRATCH_DIR: ${TRANSCODE_SCRATCH_DIR:-/tmp/quantis-transcode}` in `docker-compose.yml`, deploying the updated container will **still use `/data/tmp` over the slow 9P mount by default**!
  2. **`consolidator.ts:395` Hardcodes `path.join(dataDir, "tmp")`:**
     Hourly raw segment consolidation ignores `TRANSCODE_SCRATCH_DIR` and `TEMP_DIR`, always writing intermediate concat files to `/data/tmp` over 9P.
  3. **Container Build Reproducibility Gaps (`WSL-002`):**
     - `apps/api-server/Dockerfile.worker:46` clones `git clone --depth 1 -b release/8.1 https://github.com/FFmpeg/FFmpeg.git` (a moving git branch rather than an immutable commit SHA or tag) and installs unpinned `apt-get` packages (`nodejs` from `node_22.x` repo, `libx264-163`, `libx265-199`, `libsvtav1enc0`).
     - `services/ai-vision-worker/Dockerfile:1` uses `FROM python:3.12-slim` (no CUDA runtime libraries in the base image layer; relies on host driver injection and `uv.lock` wheels).
     - On native Linux ext4 bind mounts (non-DrvFs where host directories are `0755` owned by `1000:1000` instead of DrvFs `0777`), switching `vms-transcode-worker` and `vms-ai-vision-worker` from `root` to `10001:10001` will fail with `EACCES` unless `chown -R 10001:10001 ./data` is run on the host prior to container startup.
- **Reproduction Steps:**
  1. Inspect `docker-compose.yml:208-239`; observe `TRANSCODE_SCRATCH_DIR` is absent and `TEMP_DIR: /data/tmp` is active.
  2. Inspect `apps/api-server/src/transcode/consolidator.ts:395`; observe `const tmpDir = path.join(dataDir, "tmp");`.
- **Test Evidence:**
  - *Unit Tests (`apps/api-server/src/transcode/watermark.test.ts`):* Verified `cleanupOrphanedScratchDirs` and `TRANSCODE_SCRATCH_DIR` when explicitly set in `process.env`.
  - *WSL2 Runtime Inspection (`df -Th`, `ls -ldn /mnt/d/anothervms/data*`):* Verified `/dev/sdd` (`ext4`, `890G` free) vs `/mnt/d` (`9p`, `116G` free) and `drwxrwxrwx` permissions on `/mnt/d/anothervms/data`.
- **Severity:** **High (P1)**
- **Best-Practice Corrective Implementation:**
  1. Add `TRANSCODE_SCRATCH_DIR: ${TRANSCODE_SCRATCH_DIR:-/tmp/quantis-transcode}` to `transcode-worker.environment` in `docker-compose.yml` and `.env.example`.
  2. Update `consolidator.ts:262,395` to use `process.env.TRANSCODE_SCRATCH_DIR || process.env.TEMP_DIR || path.join(dataDir, "tmp")`.
  3. Pin `FFmpeg` in `Dockerfile.worker:46` to a specific release tag or commit SHA.
- **Regression Risks:** Low.

---

### 8. `VMAF-001`: Removal of `/vmaf` Page & Route vs Preservation of Core VMAF Functionality

- **Verdict:** **`PASS`**
- **Exact Source File & Line Numbers:**
  - Deleted: `apps/web-dashboard/src/views/vmaf/VmafTelemetryView.vue`, `apps/api-server/src/routes/vmaf.ts`, `docs/screenshots/vmaf-dark.png`, `docs/screenshots/vmaf-light.png`
  - Modified: [app.ts](file:///d:/anothervms/apps/api-server/src/app.ts#L60-L76), [router/index.ts](file:///d:/anothervms/apps/web-dashboard/src/router/index.ts#L13-L75), [AppLayout.vue](file:///d:/anothervms/apps/web-dashboard/src/components/AppLayout.vue#L25-L67), [socket.ts](file:///d:/anothervms/apps/web-dashboard/src/stores/socket.ts#L45-L217), [en.json](file:///d:/anothervms/apps/web-dashboard/src/locales/en.json), [id.json](file:///d:/anothervms/apps/web-dashboard/src/locales/id.json)
  - Preserved Core VMAF: [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts), [runner.ts](file:///d:/anothervms/apps/api-server/src/vmaf/runner.ts), [TimelineView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/TimelineView.vue#L166-L168), [AiCompressionSection.vue](file:///d:/anothervms/apps/web-dashboard/src/views/configuration/sections/AiCompressionSection.vue), [CameraFormModal.vue](file:///d:/anothervms/apps/web-dashboard/src/views/configuration/modals/CameraFormModal.vue)
- **Evidence from Current Code:**
  - `apps/api-server/src/app.ts:60-76`: `/api/vmaf` router import and mount removed; `GET /api/vmaf/stats` returns `404` (`Endpoint not found`).
  - `apps/web-dashboard/src/router/index.ts:71-74`: `/vmaf` route removed; navigating to `/vmaf` hits `/:pathMatch(.*)*` and redirects to `/live`.
  - `apps/web-dashboard/src/components/AppLayout.vue:25-67`: Sidebar contains only 4 navigation items (`live`, `playback`, `monitor`, `configuration`).
  - `apps/web-dashboard/src/stores/socket.ts`: `vmafProgress` state and `vmaf:progress` / `transcode:probe_step` listeners removed.
- **Original Issue:**
  Remove the standalone `/vmaf` page, navigation link, route, `/api/vmaf/stats` endpoint, and page-only localization/listeners while preserving all core VMAF transcode, configuration, and playback badge functionality.
- **Actual Implementation:**
  All page-only components, routes, nav links, `/api/vmaf` endpoints, and `vmaf.*` / `nav.vmafMonitor` i18n keys were removed (`scripts/check-i18n.mjs` passes with 629 symmetric keys). Core VMAF CQ search, `vmaf_probe_logs` DB persistence, playback VMAF quality indicator (`TimelineView.vue:166-168,710-725`), and global/per-camera target VMAF configuration remain intact.
- **Remaining Defect (Minor / Cosmetic):**
  Backend `pipeline.ts:291,295,691-697`, `worker.ts:64`, and `sockets/gateway.ts:288-289,309-315` still publish and forward `vmaf:progress` and `transcode:probe_step` events to the Socket.IO `system` room even though the frontend `socket.ts` no longer listens to them. This is harmless (`recording:status` is still used by the frontend) and preserves backward compatibility for backend socket tests (`gateway.test.ts`).
- **Reproduction Steps:**
  1. Run `node scripts/check-i18n.mjs` -> `629` symmetric keys, `0` unused/missing keys.
  2. Run `pnpm --filter @vms/web-dashboard test:unit` -> `router.test.ts` verifies `/vmaf` redirects to `/live`.
  3. Run `pnpm --filter @vms/api-server test` -> `rbac.test.ts` verifies `GET /api/vmaf/stats` returns `404`.
- **Test Evidence:**
  - Static check (`check-i18n.mjs`), unit tests (`router.test.ts`, `rbac.test.ts`), and Playwright E2E (`e2e/vms.spec.ts`, 11 passed) all confirm clean removal.
- **Severity:** **Low (P3)**
- **Best-Practice Corrective Implementation:** None required (optional: stop forwarding `vmaf:progress` and `transcode:probe_step` in `gateway.ts` if no external CLI consumer subscribes to them).
- **Regression Risks:** None.

---

### 9. `CLEANUP-001`: Removed Dependencies, Deleted Assets & Unexplained Skipped Cleanup Candidates

- **Verdict:** **`PARTIAL`**
- **Exact Source File & Line Numbers:**
  - [apps/web-dashboard/package.json](file:///d:/anothervms/apps/web-dashboard/package.json#L12-L35) (`chart.js`, `vue-chartjs`, `autoprefixer` removed)
  - [apps/api-server/package.json](file:///d:/anothervms/apps/api-server/package.json#L25-L45) (`@types/jsonwebtoken` removed)
  - Deleted tracked files (`9` PNGs = `804,768` bytes):
    - `apps/web-dashboard/public/favicon.png` (`98,974` B)
    - `apps/web-dashboard/public/quantis.png` (`26,769` B)
    - `apps/web-dashboard/public/quantis-dark.png` (`19,957` B)
    - `apps/web-dashboard/public/quantis-original.png` (`13,773` B)
    - `docs/assets/quantis.png` (`26,769` B)
    - `docs/assets/quantis_symbol.png` (`98,974` B)
    - `docs/screenshots/vmaf-dark.png` (`99,244` B)
    - `docs/screenshots/vmaf-light.png` (`109,580` B)
    - `docs/screenshots/restructure-live.png` (`420,501` B)
- **Evidence from Current Code:**
  - `cleanupChecks` from `run_probes_part2.mjs` confirmed all 9 targeted PNG files and both `/vmaf` source files are deleted (`false` on `fs.existsSync`).
  - `pnpm install --frozen-lockfile --offline`, `pnpm typecheck`, `pnpm lint`, and `pnpm build` succeed with exit code `0`.
- **Original Issue:**
  Remove dead dependencies and unreferenced static assets identified in `deepseek_finding_plan.md` Section 7 (`CLEANUP-001`), while documenting any candidates intentionally retained or skipped.
- **Actual Implementation:**
  4 unused npm packages (`chart.js`, `vue-chartjs`, `@types/jsonwebtoken`, `autoprefixer`) and 9 unreferenced PNG assets were removed.
- **Remaining Defects / Skipped Candidates Identified:**
  1. **`tests/fixtures/hikvision_vmaf.json` (`111 KB`, tracked file):**
     Listed in `deepseek_finding_plan.md` §7.2 as unreferenced by any test suite (`apps/api-server/src/vmaf/vmaf.test.ts` constructs inline JSON strings). `quantis_implementation_report.md` §3 (`Wave 3 / Agent G`) noted that `tests/fixtures/hikvision_vmaf.json` was *"retained (sample VMAF JSON fixture kept for offline parser reference)"*, leaving `111 KB` in the repository.
  2. **Orphaned `/data` Subdirectories on Disk (`/mnt/d/anothervms/data/snapshots` and `/mnt/d/anothervms/data/testing`):**
     While `deepseek_finding_plan.md` §7.2 noted `/data/custom_raw`, `/data/raw2`, and `/data/archive_2026` (which are no longer present), our WSL inspection (`ls -ldn /mnt/d/anothervms/data/*`) found two untracked directories inside `./data` that are not part of the active storage roles (`raw`, `compressed`, `tmp`, `models`):
     - `/mnt/d/anothervms/data/snapshots` (`Oct 29 20:10`)
     - `/mnt/d/anothervms/data/testing` (`Nov 3 00:44`)
     Because the orchestrator rules prohibited deleting files inside live `/data`, these were left untouched on disk.
  3. **Untracked Markdown Reports in Repository Root:**
     `git status --short` shows `deepseek_finding_plan.md` and `quantis_implementation_report.md` (and this verification report `quantis_post_implementation_verification.md`) as untracked files in `d:\anothervms\`.
- **Reproduction Steps:**
  1. Check `fs.existsSync("tests/fixtures/hikvision_vmaf.json")` -> `true`.
  2. Run `wsl -e bash -lc "ls -la /mnt/d/anothervms/data"` -> shows `snapshots` and `testing` alongside `raw`, `compressed`, `tmp`, `models`.
- **Test Evidence:**
  - Verified via `cleanupChecks` empirical probe and `pnpm build`.
- **Severity:** **Low (P3)**
- **Best-Practice Corrective Implementation:**
   Either wire `tests/fixtures/hikvision_vmaf.json` into `apps/api-server/src/vmaf/vmaf.test.ts` as a real parser fixture test or `git rm tests/fixtures/hikvision_vmaf.json`.
- **Regression Risks:** None.

---

### 10. `DEPLOYMENT/ROLLBACK`: Live Container Verification & Reversible Rollout Plan

- **Verdict:** **`PASS`**
- **Exact Source File & Line Numbers:**
  - [docker-compose.yml](file:///d:/anothervms/docker-compose.yml#L1-L351)
  - [start-vms.bat](file:///d:/anothervms/start-vms.bat#L1-L54)
  - [stop-vms.bat](file:///d:/anothervms/stop-vms.bat#L1-L40)
- **Evidence from Current Runtime (`docker ps` & `docker inspect` via WSL2):**
  All 9 production containers were created at **`2026-11-21T09:30:33Z` (`16:30:33 +0700 WIB`, `Up 6 hours (healthy)`)** prior to the implementation changes and have **not** been rebuilt or restarted:

  | Container Name | Image Tag | Current Running Image SHA256 ID | Created Timestamp (UTC) | Running User (`Config.User`) | Status |
  | :--- | :--- | :--- | :--- | :--- | :--- |
  | `vms-transcode-worker` | `vms-transcode-worker:latest` | `sha256:ebdfc115501864c2940cb8a1e5d2cea6acde70b61d24c4cc3785f929c47b2861` | `2026-11-21T09:30:33.764Z` | `""` (`root`) | `Up 6 hours (healthy)` |
  | `vms-web-dashboard` | `smart-vms-web-dashboard` | `sha256:dfbe702fdd9040814424cf432b131fded7250bd374bf21a8f1ca4db303cd16c2` | `2026-11-21T09:30:33.757Z` | `101` (`nginx`) | `Up 6 hours (healthy)` |
  | `vms-ai-vision-worker` | `smart-vms-ai-vision-worker` | `sha256:3bdf96e7a65a93ea413779fce7ecdb8a17e9ad5ba6d9ddb1976147a4511e3192` | `2026-11-21T09:30:33.757Z` | `10001:10001` | `Up 6 hours (healthy)` |
  | `vms-recorder` | `smart-vms-recorder` | `sha256:cda164dc49faa7ad8d4f778e0bc1d3c67eab42f683cc6d5ce148b8dc3735aa4c` | `2026-11-21T09:30:33.756Z` | `10001:10001` | `Up 6 hours (healthy)` |
  | `vms-api-server` | `smart-vms-api-server` | `sha256:e2b2586875eab2efb32de78d3c4c42b79e8e653f1d7b0faa8301666cf59ebd0e` | `2026-11-21T09:30:33.686Z` | `10001:10001` | `Up 6 hours (healthy)` |
  | `vms-mediamtx` | `bluenviron/mediamtx:1.21.3` | `sha256:59e43552f3be43695b70c19424dc2a42fcec18075f88d91561a24ac5d70a586c` | `2026-11-21T09:30:33.627Z` | `""` | `Up 6 hours (healthy)` |
  | `vms-rtsp-proxy` | `smart-vms-rtsp-proxy` | `sha256:914e7c5d3db9b661e7be986ff54b9e06709ea2f4bd0cf35b89863c342b48aa22` | `2026-11-21T09:30:33.566Z` | `10001:10001` | `Up 6 hours (healthy)` |
  | `vms-redis` | `redis:7.4-alpine` | `sha256:6ba19c50b56777f5c11c58eff8ddb69d0d5f27ba131cffb63f180ccfd43c66af` | `2026-11-21T09:30:33.473Z` | `""` | `Up 6 hours (healthy)` |
  | `vms-mysql` | `mysql:8.4` | `sha256:a0225d1ea6631c8bc2385dc4c2faba17bbf1834ecf369e1659a9a382bd8d5dd7` | `2026-11-21T09:30:33.468Z` | `""` | `Up 6 hours (healthy)` |

- **Complete Reversible Deployment & Rollback Plan:** See **Section 11** below.

---

## Verification of Remaining Audit Findings (`BACKEND-006`, `BACKEND-008`, `BACKEND-009`, `FRONTEND-002`, `SEC-001`)

| Finding ID | Status | Exact File & Lines | Verification Evidence & Notes |
| :--- | :--- | :--- | :--- |
| **`BACKEND-006`** | **`PASS`** | [store.ts](file:///d:/anothervms/apps/api-server/src/config/store.ts#L391-L486), [storage-dirs.ts](file:///d:/anothervms/apps/api-server/src/config/storage-dirs.ts#L169-L375), [stats.ts](file:///d:/anothervms/apps/api-server/src/routes/stats.ts#L367-L422) | `SystemConfigStore` caches `getFullConfig()` for `15,000 ms` with in-flight promise deduplication and invalidates on `system:config_changed` Redis pub/sub (`store.ts:712-746`). `getStorageBreakdown()` caches for `60,000 ms` with bounded stat concurrency (`MAX_STAT_CONCURRENCY = 16`). `startHardwareTelemetryBroadcaster` (`stats.ts:388-413`) broadcasts `hw:stats` every `2,000 ms` to the `system` Socket.IO room. |
| **`BACKEND-008`** | **`PASS`** | [pipeline.ts](file:///d:/anothervms/apps/api-server/src/transcode/pipeline.ts#L86-L93), [cameras.ts](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts#L31,L70,L110) | `resolveSelectedEncoder(cameraPreferredEncoder, configuredEncoder)` strictly gives any non-null camera `preferred_encoder` (including `"av1_nvenc"`) precedence over global `compression.preferredEncoder`, inheriting global only when `cameraPreferredEncoder` is `null` or `""`. |
| **`BACKEND-009`** | **`PASS`** | [toggle_sync.py](file:///d:/anothervms/services/ai-vision-worker/src/toggle_sync.py#L231-L261) | `ToggleSynchronizer.reconcile_all()` batches all monitored camera keys (`cam:{id}:classes`, `cam:{id}:conf`, `cam:{id}:rev`) into a single `redis_client.mget(all_keys)` call every 5s (`1` Redis round-trip instead of $3N$). |
| **`FRONTEND-002`** | **`PASS`** | [useDateTimeFormat.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/datetime/useDateTimeFormat.ts#L14-L92), [HardwareMonitorView.vue](file:///d:/anothervms/apps/web-dashboard/src/views/HardwareMonitorView.vue#L1060-L1089), [useSystemConfig.ts](file:///d:/anothervms/apps/web-dashboard/src/modules/config/useSystemConfig.ts#L298-L334) | `useDateTimeFormat.ts` caches `Intl.DateTimeFormat` instances (`MAX_FORMATTER_CACHE_SIZE = 200`) and shares 1 module-scoped ref-counted 1,000 ms clock timer across all mounted components. `HardwareMonitorView.vue` drives live telemetry from Socket.IO `hw:stats` with a 15s fallback HTTP poll when connected. `useSystemConfig.ts` uses structural `deepEqual` instead of `JSON.stringify`. |
| **`SEC-001`** | **`PASS`** | [cameras.ts](file:///d:/anothervms/apps/api-server/src/routes/cameras.ts#L374-L429), [gateway.ts](file:///d:/anothervms/apps/api-server/src/sockets/gateway.ts#L99-L137) | `PUT /api/cameras/:id/classes` has `requireRole("admin")` middleware (`cameras.ts:374`). `join:camera` in `gateway.ts:100-137` verifies user role (`admin` or `viewer`) and checks `SELECT id, enabled, archived_at FROM cameras WHERE id = ?` before joining `camera:${cameraId}`. |

---

## Test Evidence Summary by Verification Level

| Verification Level | Scope Executed | Observed Result | What It Proved / What It Missed |
| :--- | :--- | :--- | :--- |
| **1. Static Analysis & Hygiene Gates** | `pnpm typecheck`, `pnpm lint`, `pnpm build`, `ruff check .`, `scripts/scan-secrets.mjs`, `scripts/check-i18n.mjs`, `scripts/check-design-tokens.mjs` | **100% Pass (`0` errors)** | Type safety, AST SQL-parameterization rules, i18n key symmetry (`629` keys), and bundle compilation (`1.28 MB`). |
| **2. Mocked Unit Tests** | `@vms/web-dashboard` (`76 passed`), `ai-vision-worker` (`57 passed`), `rtsp-proxy` (`52 passed`) | **100% Pass (`185 passed`)** | Component logic, WHEP pool ref-counting, MGET batching, and digest auth. **Missed:** Real PyAV C-level decode CPU cost when `active=False` and missing `onAuthCleared` hook in `sharedWhepPool.ts`. |
| **3. Isolated Integration Tests (Temp FS + Ephemeral MySQL/Redis)** | `@vms/recorder` (`32 passed, 3 skipped`), `@vms/api-server` (`238 passed, 5 skipped`) | **100% Pass (`270 passed`)** | 600-file `supervisor.ts` polling, DB state transitions, consolidator rollback on `conn.commit()` error, RBAC enforcement. **Missed:** Non-empty `/data/raw/cam2` local stub bug + dead code in `isStorageMountHealthy` (`enqueue.ts:105`), and real FFmpeg `-c copy` edit-list packet count mismatch. |
| **4. Real FFmpeg / Real PyAV Empirical Probes** | Node & Python probes executing real `ffmpeg`, `ffprobe`, `libvmaf`, and `PyAV` in `os.tmpdir()` and container `/tmp` | **Exposed P0 & P2 Defects** | Proved **P0 VMAF frame-count rejection** (`152` container packets vs `102` visible frames / `51` subsampled frames on non-keyframe `extractSample -c copy`), **P2 multi-chunk audio duplication** (`+2.0s` audio with `-c:a copy`), and **P2 continuous H.264 CPU decoding** (`343.75 ms` vs `15.62 ms` demux-only) on inactive AI streams. |
| **5. Deployed Runtime Validation** | Playwright E2E against live stack (`11 passed, 1 skipped`); `docker ps` / `docker inspect` | **Not Yet Deployed** | Live containers are still running pre-change images created at `2026-11-21T09:30:33Z`. Modified worker, API, recorder, AI worker, and dashboard code has not yet been deployed to live containers. |

---

## 11. Reversible Deployment & Rollback Plan

> **DO NOT DEPLOY** until the 3 blocking conditions in Section 12 are patched and re-verified. Once patched, execute the following reversible procedure that preserves both pre-existing working tree edits and live container images.

### Step 1 — Tag Current Running Images & Snapshot Working Tree Diff (Pre-Deploy Backup)
```bash
wsl -e bash -lc "
  cd /mnt/d/anothervms
  # 1. Tag every currently running container image with :pre-deploy-20261121 for instant <30s rollback
  docker tag sha256:ebdfc115501864c2940cb8a1e5d2cea6acde70b61d24c4cc3785f929c47b2861 vms-transcode-worker:pre-deploy-20261121
  docker tag sha256:dfbe702fdd9040814424cf432b131fded7250bd374bf21a8f1ca4db303cd16c2 smart-vms-web-dashboard:pre-deploy-20261121
  docker tag sha256:3bdf96e7a65a93ea413779fce7ecdb8a17e9ad5ba6d9ddb1976147a4511e3192 smart-vms-ai-vision-worker:pre-deploy-20261121
  docker tag sha256:cda164dc49faa7ad8d4f778e0bc1d3c67eab42f683cc6d5ce148b8dc3735aa4c smart-vms-recorder:pre-deploy-20261121
  docker tag sha256:e2b2586875eab2efb32de78d3c4c42b79e8e653f1d7b0faa8301666cf59ebd0e smart-vms-api-server:pre-deploy-20261121
  docker tag sha256:914e7c5d3db9b661e7be986ff54b9e06709ea2f4bd0cf35b89863c342b48aa22 smart-vms-rtsp-proxy:pre-deploy-20261121

  # 2. Save complete working tree patch outside the repo without altering git state
  git diff HEAD --binary > /tmp/quantis-working-tree-20261121.patch
"
```

### Step 2 — Controlled Service Build & Rolling Recreate
```bash
wsl -e bash -lc "
  cd /mnt/d/anothervms
  # Ensure host/WSL /data directories remain writable by UID 10001:10001
  chmod -R a+rwX /mnt/d/anothervms/data

  # Build updated application images without stopping live recording
  docker compose build api-server recorder transcode-worker ai-vision-worker rtsp-proxy web-dashboard

  # Recreate stateless/worker services in dependency order (mysql, redis, mediamtx stay untouched)
  docker compose up -d --no-deps rtsp-proxy api-server recorder transcode-worker ai-vision-worker web-dashboard
  docker compose ps
"
```

### Step 3 — Post-Deploy Smoke Verification
1. Verify all 9 containers reach `(healthy)` within 30s (`wsl docker compose ps`).
2. Verify `vms-transcode-worker` runs as `10001:10001` (`wsl docker exec vms-transcode-worker id`) and writes scratch directories to `/tmp/quantis-transcode` (`wsl docker exec vms-transcode-worker ls -la /tmp`).
3. Verify `GET http://localhost:3000/readyz` returns `200 {"status":"ready","db":"ok","redis":"ok","mediamtx":"ok"}` and `GET http://localhost:3000/api/vmaf/stats` returns `404`.

### Step 4 — Instant Rollback Procedure (If Any Runtime Regression Occurs)
```bash
wsl -e bash -lc "
  cd /mnt/d/anothervms
  # Re-point image tags back to the exact pre-deploy SHA256 images and recreate containers without rebuilding
  docker tag vms-transcode-worker:pre-deploy-20261121 vms-transcode-worker:latest
  docker tag smart-vms-web-dashboard:pre-deploy-20261121 smart-vms-web-dashboard:latest
  docker tag smart-vms-ai-vision-worker:pre-deploy-20261121 smart-vms-ai-vision-worker:latest
  docker tag smart-vms-recorder:pre-deploy-20261121 smart-vms-recorder:latest
  docker tag smart-vms-api-server:pre-deploy-20261121 smart-vms-api-server:latest
  docker tag smart-vms-rtsp-proxy:pre-deploy-20261121 smart-vms-rtsp-proxy:latest
  docker compose up -d --no-build rtsp-proxy api-server recorder transcode-worker ai-vision-worker web-dashboard
"
```

---

## 12. Final Release Decision

### Release Status: **`BLOCKED`** (Pending 3 Mandatory Pre-Deploy Fixes)

Production deployment of the current working tree is **BLOCKED** until the following 3 defects confirmed during independent empirical testing are resolved:

1. **Blocker 1 (`BACKEND-002/003` — P0 Critical):** Fix non-keyframe VMAF sample frame-count rejection (`apps/api-server/src/transcode/pipeline.ts:638-644,925-951` and `apps/api-server/src/vmaf/runner.ts:275-281`) where `extractSample` (`-ss <offset> -t <dur> -i <in> -c copy`) writes pre-roll packets (`nb_frames = 152`) hidden by an MP4 edit list (`102` visible frames), causing `runVmafWithFallback` to reject valid VMAF scores (`51` subsampled frames vs `76` expected) and causing Check 5 `-c copy` extraction to snap `rawPath` and `finalArtifactPath` to different GOP keyframes.
2. **Blocker 2 (`BACKEND-004` — P1 High):** Fix `isStorageMountHealthy` (`apps/api-server/src/transcode/enqueue.ts:98-110`) to eliminate the dead boolean tautology at line 105 (`!(await isReadableDir(parentDir)) && !(await isNonEmptyReadableDir(roleDir))`) and verify actual mount health (`st_dev` mount boundary check on Linux `/data` or presence of readable camera directory with media files) so a non-empty local stub (e.g. `/data/raw/cam2`) cannot trigger false mass-`SKIPPED` or `raw_deleted_at` transitions when storage is unmounted.
3. **Blocker 3 (`WSL-001` — P1 High):** Wire `TRANSCODE_SCRATCH_DIR: ${TRANSCODE_SCRATCH_DIR:-/tmp/quantis-transcode}` into `docker-compose.yml` (`transcode-worker.environment`), `.env.example`, and `apps/api-server/src/transcode/consolidator.ts:262,395` so container deployments actually route transcode and consolidation scratch I/O onto native Linux `/tmp` (`ext4`) instead of `/data/tmp` (`9p`).

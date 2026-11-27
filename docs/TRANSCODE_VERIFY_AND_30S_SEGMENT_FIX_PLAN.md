# Concrete Fix Plan: Slow 30s VMAF Verification Bottleneck & Simultaneous 30s Segment Cuts

**Date:** 2026-11-27  
**Audit Scope:** Read-only root-cause investigation of (A) simultaneous ~30s/45s video segment cuts on wired LAN cameras instead of 1-hour (`3600s`) segments, and (B) ~2–4 minute `Verifying VMAF & decode integrity (98%)` stalls on ~30-second recordings (e.g., `#4120`).  
**Deployment Rule:** Strictly an audit & fix plan. No application code, config, database rows, or production containers were modified during this audit.

---

## 1. Proven Root Causes & Live Evidence Summary

### Issue A — Simultaneous 30s / 45s Segment Cuts (Wired Cameras Disconnecting Myth)
**Root Cause:** **Not** camera/LAN disconnects and **not** FFmpeg crashing or misconfigured `SEGMENT_SEC`.  
Both `cam73` (`IP-Camera (Sensor 1 - Atas)`, `spawnSeq=1`) and `cam74` (`HIKVISION DS-2CD2020F-I`, `spawnSeq=2`) ran the **exact same FFmpeg 5.1.9 child processes** (`-segment_time 3600 -segment_atclocktime 1`) continuously for 35 minutes (`16:02:01Z`–`16:37:13Z`) with `RestartCount=0` and `OOMKilled=false`.

Every simultaneous 30s/45s cut was triggered by a **WSL2 clock war**:
- Inside WSL2, `systemd-timesyncd.service` polls `ntp.ubuntu.com` every ~32 seconds with **`Offset: -2.497240s`**.
- Hyper-V host sync keeps pulling `CLOCK_REALTIME` back to Windows host time (~2.5s ahead of NTP), and `systemd-timesyncd` steps WSL2 `CLOCK_REALTIME` **backwards** every ~30–32 seconds (`dmesg`: `systemd-journald: Time jumped backwards, rotating.`).
- FFmpeg 5.1.9 `libavformat/segment.c` with `-segment_atclocktime 1` and default `-segment_clocktime_wrap_duration` (`INT64_MAX`) checks `wrapped_val = (clock_usecs % 3600s) < seg->last_val`. **Any backward clock jump makes that condition true across all running cameras simultaneously**, forcing immediate segment cuts on the next keyframe.

| WSL2 Clock Event (WIB / UTC) | MySQL Cut (`cam74` & `cam73`) | Resulting Duration |
|---|---|---:|
| `23:34:15 WIB` (`16:34:15Z`) `systemd-resolved: Clock change detected` | `#5535` (`cam74` `16:34:15`) · `#5536` (`cam73` `16:34:17`) | 30s / 30s |
| `23:34:45 WIB` (`16:34:45Z`) `Clock change detected` | `#5537` (`cam74` `16:34:46`) · `#5538` (`cam73` `16:34:47`) | 30s / 30s |
| `23:35:15 WIB` (`16:35:15Z`) `Clock change detected` | `#5539` (`cam74` `16:35:16`) · `#5540` (`cam73` `16:35:17`) | 30s / 30s |
| `23:35:45 WIB` (`16:35:45Z`) `Clock change detected` | `#5541` (`cam74` `16:35:46`) · `#5542` (`cam73` `16:35:47`) | 30s / 30s |
| `23:36:15 WIB` (`16:36:15Z`) `Clock change detected` | `#5543` (`cam74` `16:36:16`) · `#5544` (`cam73` `16:36:17`) | **44s / 45s** |
| `23:37:00 WIB` (`16:37:00Z`, 45s gap) `Clock change detected` + `Time jumped backwards` | `#5545` (`cam74` `16:37:01`) · `#5546` (`cam73` `16:37:02`, paused at `16:37:13.917Z`) | 12s / 11s |

- **Impact:** Degraded on `2026-11-25T22:00Z` on the same `spawnSeq=9` process (`#2422` 3558s → `#2423` 1234s → `#2426` 774s → `#2429` 129s → `#2432` 66s → `#2436` 33s), generating **3,412** unwanted 20–40s segments and feeding a **1,661-job** transcode backlog.

---

### Issue B — Slow `Verifying VMAF & decode integrity` Stuck at `98%` on ~30s Videos
**Root Cause:** **Not** GPU VMAF or decode integrity (`verify_decode_full` on `#4120` took only **1,799 ms** / 1.8s; RTX 4060 Laptop GPU was at **17% util**, **2,031 / 8,188 MiB** VRAM, `verificationBackends: {"cuda":2,"cpu":0}`, zero CPU fallback). Instead, three compounded issues inside `pipeline.ts` turn a ~15–25s verify step into a **~112s (~2 min) CPU burn** on a loaded 8-vCPU host (load avg `7.64, 6.42, 6.08`):

1. **Poisoned `cameras.static_cq_cache` triggers 2 full retry loops on 83% of `cam74` jobs (`pipeline.ts:903-905, 1024-1031`):**
   - `cam74` has `static_cq_cache = 47` (`static_cq_cached_at = 2026-11-25 18:09:53.147`, 7-day TTL in `window-selection.ts:65`).
   - Last 2h `cam74` chunks: **55 / 66 (83%)** hit `static_cache` (`avg final CQ = 43.65`). On `#4120` (`31s`, `29.5 MB -> 3.2 MB`):
     - Pass 0 (CQ `47`): `primary` `82.6068` (`17,899 ms`, fail) + `independent` `82.5179` (`17,543 ms`, fail)
     - Pass 1 (CQ `45`): `primary` `84.4954` (`18,302 ms`, fail) + `independent` `84.4277` (`18,694 ms`, fail)
     - Pass 2 (CQ `43`): `primary` `85.8457` (`21,547 ms`, pass) + `independent` `85.8639` (`19,164 ms`, pass)
     - `[VMAF timing]`: `retries: 2, framesScored: 500, timeline_source: 2915ms, encode_final: 9801ms, concat: 208ms, verify_pair_staging: 79952ms, score_vmaf: 33126ms, verify_decode_full: 1799ms` (**~128s total; `111.7s` in verification**).
   - Because `static_cq_cache` is **only written** in the non-cached probe `else` branch (`pipeline.ts:1024-1031`), succeeding at CQ `43` on Pass 2 **never updates** `cameras.static_cq_cache`, locking every `cam74` clip into 3 encodes + 6 VMAF runs for 7 days (or failing with `FINAL_VMAF_GATE_UNMET` like `#4019` at `84.9921/85`).
   - Across `n=66` `vmaf_probe_logs` (`iteration_num=0`) in the last 2h: avg **`85,875 ms` (86s)**, max **`122,912 ms`** vs non-cached `#3796` at **`36.5s` total** (`retries: 0`, `verify_pair_staging: 10,068ms`, `score_vmaf: 9,711ms`).
2. **Wasted sequential CPU FFV1 staging (`79,952 ms`) + wasted `independent` scoring (`pipeline.ts:1217-1279`):**
   - `stageVideoWindow` (`media-runner.ts:625-631`) encodes CPU lossless `-c:v ffv1 -threads:v 2 -f nut` (~`6.5s` per 10s clip at 99% CPU) + `probeVideoTimeline` sequentially for `raw` and `dist`, then `pipeline.ts:1233` deletes **both** in `finally` — re-encoding unchanged reference `raw` windows 3× across retries (~`27s` pure waste).
   - Even after `primary.gateMet === false`, `pipeline.ts:1250-1275` still stages and scores the `independent` window even though `primary.gateMet && secondary.gateMet` (`line 1279`) is already guaranteed `false` (~`36s` pure waste on 2-retry jobs).
3. **Progress freezes at `98%` after Pass 0 (`pipeline.ts:1295-1329`, `stats.ts:773-780`):**
   - On 1-chunk recordings (`~30s`), `85 + Math.round((1 / 1) * 13)` emits **`98%`** at the end of Pass 0 *even when `gateMet === false`*, and retry re-encodes emit nothing — making the UI look frozen at `98% Verifying VMAF & decode integrity` for ~80–90s.
4. **Container vs Host Drift:** `vms-transcode-worker` still runs the `Nov 25 16:26` build (`stageSourceToScratch = 0` in container `dist/transcode/pipeline.js`), missing the `Nov 26` P1+P2 ext4/VFR fixes on host.

---

## 2. Phased Fix Plan

### Phase 1 (P0) — Stop 30s Segment Cuts Immediately

#### 1.1 Disable WSL2 `systemd-timesyncd` & Resync Windows Clock
Eliminates the Hyper-V vs NTP `-2.497s` backward clock steps inside WSL2.

```powershell
# Run in Windows Terminal / PowerShell (Administrator for w32tm):
wsl -d Ubuntu-24.04 -u root -- systemctl disable --now systemd-timesyncd
w32tm /resync
```

**Verify:**
```bash
wsl -d Ubuntu-24.04 -- bash -c "timedatectl status && journalctl --since '2 minutes ago' -u systemd-timesyncd -u systemd-resolved -u systemd-journald --no-pager"
```
Confirm `NTP service: inactive` inside WSL2 (time tracked via Hyper-V host) and zero `Clock change detected` / `Time jumped backwards` lines over 2+ minutes.

#### 1.2 Add `-segment_clocktime_wrap_duration` Guard in Recorder (`services/media-engine/recorder/src/supervisor.ts:347-349`)
Prevent FFmpeg's `segment` muxer from mistaking small mid-hour NTP/VM clock adjustments for an hour rollover.

- **Edit `services/media-engine/recorder/src/supervisor.ts:347-349`:**
  ```ts
  if (clockAligned) {
    const wrapGuardSec = Math.min(30, Math.floor(segmentSec / 2));
    args.push("-segment_atclocktime", "1", "-segment_clocktime_wrap_duration", String(wrapGuardSec));
  }
  ```
- **Test:** Add assertion in `services/media-engine/recorder` unit tests verifying `-segment_clocktime_wrap_duration 30` is emitted when `clockAligned` is enabled (`segmentSec = 3600`).

---

### Phase 2 (P0) — Fix Slow Verification & Poisoned `static_cq_cache`

#### 2.1 Self-Heal `cameras.static_cq_cache` on Retries & Failures (`apps/api-server/src/transcode/pipeline.ts`)
- **Lines `903-905` & `1432-1510`:** Track `const usedStaticCache = winResult.samplingMode === "static_cache"` (or `chunkResults.some(c => c.samplingMode === "static_cache")`). Inside `publishConnection`'s transaction (`1432-1510`), if `verifyAttempt > 0` and any chunk used `static_cache`, execute:
  ```sql
  UPDATE cameras SET static_cq_cache = ?, static_cq_cached_at = UTC_TIMESTAMP(3) WHERE id = ?
  ```
  with `[minOptimalCq, cameraId]` so CQ `43` heals the stale `47` cache immediately.
- **Lines `1386-1396`:** If `FINAL_VMAF_GATE_UNMET` throws when `chunkResults.some(c => c.samplingMode === "static_cache")`, invalidate the stale cache before throwing:
  ```sql
  UPDATE cameras SET static_cq_cache = NULL, static_cq_cached_at = NULL WHERE id = ?
  ```
- **Test:** Extend [final-artifact-integrity.test.ts](file:///d:/anothervms/apps/api-server/src/transcode/final-artifact-integrity.test.ts) to cover (a) `static_cache` + `verifyAttempt > 0` updating `cameras.static_cq_cache`, and (b) `static_cache` + `FINAL_VMAF_GATE_UNMET` clearing `cameras.static_cq_cache`.

#### 2.2 Eliminate Wasted Work in `VERIFYING` Loop (`apps/api-server/src/transcode/pipeline.ts:1182-1279`)
1. **Short-circuit `independent` when `!primary.gateMet` (`pipeline.ts:1250-1275`):**
   - Wrap the `independent` window selection + `scoreWindow(..., "independent")` call in `if (primary.gateMet)`. Because `gateMet = primary.gateMet && (secondary?.gateMet ?? true)`, a failing `primary` already triggers retry cleanly without wasting ~18s per pass on `independent`.
2. **Reuse Staged Reference Windows Across Retry Passes (`pipeline.ts:1183, 1217-1234`):**
   - Instead of fixed `verifyRawPath` unlinked in `finally` on every pass, cache reference staging by key inside `jobTmpDir`:
     `const refCachePath = path.join(jobTmpDir, \`verify-raw-c\${chunk.chunkIndex}-\${sampleRole}.nut\`);`
   - Only run `stageVideoWindow(effectiveSourcePath, refCachePath, reference, ...)` if `!fs.existsSync(refCachePath)`.
   - Unlink only `verifyDistPath` in `scoreWindow`'s `finally` (`line 1233`), letting outer `finally` (`fsp.rm(jobTmpDir, { recursive: true, force: true })`) clean up `refCachePath` at job end.
3. **Parallelize Initial Raw + Dist Window Staging & Apply Verified O2–O4 Thread Tuning:**
   - When `refCachePath` does not yet exist, stage `refCachePath` and `verifyDistPath` concurrently via `Promise.all` (cutting first-pass `verify_pair_staging` ~in half).
   - Deploy with verified O2–O4 settings from [transcode-2399-p1-p2-verification-report.md](file:///d:/anothervms/docs/checkpoints/transcode-2399-p1-p2-verification-report.md) (`-threads 6` timeline scan over ext4, `-threads:v 4` on `stageVideoWindow`, `-threads 2` on `verifyDecodeIntegrity`).

---

### Phase 3 (P1) — Accurate `VERIFYING` Progress & Worker Rollout

#### 3.1 Prevent False `98%` Freeze During Verification Retries (`apps/api-server/src/transcode/pipeline.ts:1295-1329`, `apps/api-server/src/routes/stats.ts:773-780`)
- **In `pipeline.ts:1295-1305`:** Compute progress using pass index (`MAX_VERIFY_RETRIES = 2`), reserving `98%` strictly for chunks that passed or the final retry pass:
  - Pass `0` failing chunk → emit `88%`; Pass `1` failing chunk → emit `93%`; passing chunk on chunk completion → `85 + Math.round((recheckResults.length / Math.max(1, chunkResults.length)) * 13)` (reaches `98%` only when ready for `decode_verify`).
- **In `pipeline.ts:1320-1327`:** Emit `VERIFYING` progress inside the retry re-encode loop (`detail: "verify_retry"`, `pass: verifyAttempt`, `cq: chunk.optimalCq`, `chunk_index: chunk.chunkIndex`).
- **In `stats.ts:773-780`:** Handle `liveStage?.detail === "verify_retry"` so UI displays e.g. `"Re-encoding chunk 1/1 for quality retry (CQ 45)"` instead of sitting motionless on `Verifying VMAF & decode integrity (98%)`.

#### 3.2 Deploy Updated Containers (Requires User Approval Before Rollout)
Once Phases 1.2, 2, 3.1, and 4 are edited and unit-tested:
```bash
wsl -d Ubuntu-24.04 -- bash -c "cd /mnt/d/anothervms && docker compose up -d --build --wait recorder api-server transcode-worker"
```
*(Remember to also inspect and decide on the 1,661 `QUEUED` 30s recordings created during the clock war; once Phase 2 deploys, the worker will drain valid clips cleanly in ~15–25s/clip rather than ~2+ min/clip.)*

---

### Phase 4 (P2 / P3) — Eliminate Secondary Churn & Lean Cleanup

1. **Skip No-Op MediaMTX `PATCH` Calls (`apps/api-server/src/mediamtx/client.ts:90-98`):**
   - Parse `const current = await checkRes.json()` when `checkRes.ok`, compare `source`, `sourceOnDemand`, and `rtspTransport`, and return `true` immediately when unchanged. Eliminates 3×/min `INF reloading configuration (API request)` restarts in `vms-mediamtx`.
2. **Respawn Active Supervisors When Recorder FFmpeg Config Changes (`services/media-engine/recorder/src/recorder.ts:76-103`, `main.ts:134-151`):**
   - When `setSegmentSec`, `setClockAligned`, `setRtspTransport`, or `setRtspTimeoutMs` changes a live value, restart affected active supervisors (matching `setRawDir`'s pattern) so dashboard Settings changes take effect immediately without restarting the container.
3. **Raise Offline Camera Respawn Backoff Cap to 300s (`services/media-engine/recorder/src/supervisor.ts:399`):**
   - Change `Math.min(30, this.backoffSec * 2)` to `Math.min(300, this.backoffSec * 2)` so offline hotspot/LAN cameras stop hammering `vms-mediamtx` / `vms-rtsp-proxy` every 15–30s.
4. **Lean Cleanup in `apps/api-server/src/transcode/pipeline.ts`:**
   - Remove redundant `mediaRunner.probeMedia(finalArtifactPath)` at line `1339` when `verifyAttempt === 0` (reuse `compProbe` from line `1120`).
   - Delete unreachable dead branch `if (!finalQualityGateMet) { ... }` at lines `1522-1535` (-14 lines; `1386-1396` already threw).

---

## 3. Verification Checklist (After Implementing Phases 1–4)

1. **WSL2 Clock Stability:** `journalctl --since '5 minutes ago' | grep -E "Time jumped|Clock change"` returns empty; `timedatectl status` shows `systemd-timesyncd` disabled.
2. **Host Tests & Builds:**
   - `pnpm --filter @vms/api-server run typecheck && pnpm --filter @vms/api-server run lint`
   - `pnpm --filter @vms/api-server test` (including updated `final-artifact-integrity.test.ts`)
   - Recorder tests (`services/media-engine/recorder` test suite) & build.
3. **Live Recorder Check:** Re-enable recording for >5 minutes and verify in `vms-recorder` logs + MySQL `recordings` that `cam73` & `cam74` stay in single continuous files rolling cleanly on the 1-hour boundary (`3600s`), not at 30s/45s intervals.
4. **Live Transcode Check:** Watch `[VMAF timing]` on `cam74` ~30s queued jobs:
   - First clip heals `cameras.static_cq_cache` from `47` to `43`.
   - Subsequent clips hit `retries: 0` with `verify_pair_staging` ~`10s` (down from ~`80s`) and `score_vmaf` ~`9s` (down from ~`33s`), draining the queue ~3–4× faster.
5. **MediaMTX Log Check:** `docker logs --since 2m vms-mediamtx` shows zero periodic `reloading configuration (API request)` entries.

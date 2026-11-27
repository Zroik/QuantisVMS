<template>
  <div class="proc-view app">

    <div class="hd">
      <div>
        <h1>{{ t('proc.title') }}</h1>
        <p class="proc-sub">{{ t('proc.subtitle') }}</p>
      </div>
      <div class="chip" role="status" aria-live="polite">
        <i class="dot" :class="summary.workerOnline ? 'ok' : 'off'"></i>
        <b class="mono">{{ summary.activeCount }}</b>
        <hr />
        <div>
          <b>{{ summary.workerOnline ? t('proc.workerOnline') : t('proc.workerOffline') }}</b>
          <small>{{ t('proc.chipSub', { hours: summary.compressionDelayHours }) }}</small>
        </div>
      </div>
    </div>

    <section class="g proc-k" :aria-label="t('proc.title')">
      <article class="card st rv" style="--i:0">
        <span class="lab">{{ t('proc.cardActive') }}</span>
        <div class="big mono">{{ summary.activeCount }}</div>
      </article>
      <article class="card st rv" style="--i:1">
        <span class="lab">{{ t('proc.cardQueued') }}</span>
        <div class="big mono">{{ summary.queuedCount }}</div>
      </article>
      <article class="card st rv" style="--i:2">
        <span class="lab">{{ t('proc.cardWaiting') }}</span>
        <div class="big mono">{{ summary.waitingRawCount }}</div>
      </article>
    </section>

    <section class="card rv" style="--i:3">
      <div class="ch w">
        <span class="ico">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 6h16M4 12h10M4 18h7M17 15l2 2 4-4" />
          </svg>
        </span>
        <div style="flex:1">
          <h2>{{ t('proc.title') }}</h2>
        </div>
        <div class="seg" role="group" :aria-label="t('proc.filterAria')">
          <button
            v-for="tab in filterTabs"
            :key="tab.id"
            type="button"
            :aria-pressed="activeFilter === tab.id"
            @click="activeFilter = tab.id"
          >
            {{ tab.label }}
          </button>
        </div>
      </div>

      <p v-if="errorMessage" class="proc-error" role="alert">
        {{ errorMessage }}
      </p>

      <div
        class="proc-table-wrap"
        tabindex="0"
        role="region"
        aria-labelledby="proc-table-caption"
      >
        <table :style="tableLabelVars">
          <caption id="proc-table-caption" class="visually-hidden">
            {{ t('proc.tableCaption') }}
          </caption>
          <thead>
            <tr>
              <th scope="col">{{ t('proc.thVideo') }}</th>
              <th scope="col">{{ t('proc.thStatus') }}</th>
              <th scope="col">{{ t('proc.thStage') }}</th>
              <th scope="col">{{ t('proc.thMetrics') }}</th>
              <th scope="col">{{ t('proc.thUpdated') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isLoading && items.length === 0">
              <td colspan="5" class="proc-empty">{{ t('proc.loading') }}</td>
            </tr>
            <tr v-else-if="filteredItems.length === 0">
              <td colspan="5" class="proc-empty">{{ t('proc.empty') }}</td>
            </tr>
            <tr v-for="job in filteredItems" :key="job.recordingId">
              <th scope="row" class="proc-file-cell">
                <span class="proc-filename mono">{{ job.fileName }}</span>
                <small class="proc-meta">
                  #{{ job.recordingId }} · {{ job.cameraName }} · {{ formatDuration(job.durationSec) }}
                </small>
              </th>
              <td class="proc-status-cell">
                <span class="pill" :class="statusPillClass(job.status)">
                  {{ job.status }}
                </span>
              </td>
              <td class="proc-stage-cell">
                <div class="proc-stage-head">
                  <span class="proc-stage-text">{{ formatStageDetail(job) }}</span>
                  <span v-if="job.progressPct !== null" class="mono proc-pct">
                    {{ job.progressPct }}%
                  </span>
                </div>
                <progress
                  class="stage-progress"
                  max="100"
                  :value="job.progressPct ?? undefined"
                  :aria-label="t('proc.progressAria', { file: job.fileName, stage: formatStageDetail(job) })"
                ></progress>
              </td>
              <td class="proc-metrics-cell mono">
                <span>{{ formatSizePair(job.rawSizeBytes, job.compressedSizeBytes) }}</span>
                <small v-if="job.optimalCq != null || job.vmafMean != null" class="proc-meta">
                  <template v-if="job.optimalCq != null">CQ {{ job.optimalCq }}</template>
                  <template v-if="job.optimalCq != null && job.vmafMean != null"> · </template>
                  <template v-if="job.vmafMean != null">VMAF {{ job.vmafMean }}</template>
                </small>
              </td>
              <td class="proc-updated-cell mono">
                <span>{{ formatTimestamp(job.updatedAt) }}</span>
                <small v-if="resolveTimingHint(job)" class="proc-meta">
                  {{ resolveTimingHint(job) }}
                </small>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { apiClient } from "../services/apiClient.js";
import { useI18n } from "../i18n/index.js";
import { useDateTimeFormat } from "../modules/datetime/useDateTimeFormat.js";

export interface ProcessJobItem {
  recordingId: number;
  cameraId: number;
  cameraName: string;
  fileName: string;
  status: string;
  stageDetail: string;
  progressPct: number | null;
  chunkCurrent: number | null;
  chunkTotal: number | null;
  durationSec: number | null;
  rawSizeBytes: number | null;
  compressedSizeBytes: number | null;
  optimalCq: number | null;
  vmafMean: number | null;
  vmafP25: number | null;
  attempts: number;
  updatedAt: string | null;
  queued_at?: string | null;
  queuedAt?: string | null;
  processing_started_at?: string | null;
  processingStartedAt?: string | null;
  stage_started_at?: string | null;
  stageStartedAt?: string | null;
}

interface ProcessSummary {
  activeCount: number;
  queuedCount: number;
  waitingRawCount: number;
  workerOnline: boolean;
  compressionDelayHours: number;
}

type FilterId = "all" | "active" | "waiting" | "finished";

const ACTIVE_STATUSES = new Set(["RECORDING", "QUEUED", "PROBING", "ENCODING", "VERIFYING"]);
const FINISHED_STATUSES = new Set(["COMPLETED", "FAILED", "SKIPPED"]);

const { t } = useI18n();
const { formatTime } = useDateTimeFormat();

const items = ref<ProcessJobItem[]>([]);
const summary = ref<ProcessSummary>({
  activeCount: 0,
  queuedCount: 0,
  waitingRawCount: 0,
  workerOnline: false,
  compressionDelayHours: 1,
});
const activeFilter = ref<FilterId>("all");
const isLoading = ref(true);
const errorMessage = ref<string | null>(null);

let pollTimer: ReturnType<typeof setInterval> | null = null;
let inFlight = false;
let isUnmounted = false;

const filterTabs = computed(() => [
  { id: "all" as const, label: t("proc.filterAll") },
  { id: "active" as const, label: t("proc.filterActive") },
  { id: "waiting" as const, label: t("proc.filterWaiting") },
  { id: "finished" as const, label: t("proc.filterFinished") },
]);

const tableLabelVars = computed(() => ({
  "--lbl-status": `"${t("proc.thStatus")}"`,
  "--lbl-stage": `"${t("proc.thStage")}"`,
  "--lbl-metrics": `"${t("proc.thMetrics")}"`,
  "--lbl-updated": `"${t("proc.thUpdated")}"`,
}));

const filteredItems = computed(() => {
  if (activeFilter.value === "active") {
    return items.value.filter((j) => ACTIVE_STATUSES.has(j.status));
  }
  if (activeFilter.value === "waiting") {
    return items.value.filter((j) => j.status === "RAW");
  }
  if (activeFilter.value === "finished") {
    return items.value.filter((j) => FINISHED_STATUSES.has(j.status));
  }
  return items.value;
});

const statusPillClass = (status: string): string => {
  if (status === "PROBING" || status === "ENCODING" || status === "VERIFYING" || status === "RECORDING") {
    return "iris";
  }
  if (status === "QUEUED" || status === "RAW") {
    return "warn";
  }
  if (status === "FAILED") {
    return "crit";
  }
  if (status === "SKIPPED") {
    return "off";
  }
  return "";
};

const formatBytes = (bytes: number | null): string => {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
};

const formatSizePair = (rawBytes: number | null, compBytes: number | null): string => {
  const rawStr = formatBytes(rawBytes);
  if (compBytes != null && compBytes > 0) {
    return `${rawStr} -> ${formatBytes(compBytes)}`;
  }
  return rawStr;
};

const formatDuration = (sec: number | null): string => {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return "—";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
};

const STAGE_DETAIL_LABELS: Record<string, string> = {
  stage_source_ext4: "Staging source to scratch",
  probe_metadata: "Probing media metadata",
  timeline_source: "Scanning source timeline",
  verify_retry: "Re-encoding chunk for VMAF retry",
};

const formatStageDetail = (job: ProcessJobItem): string => {
  const raw = job.stageDetail?.trim() || "";
  if (raw in STAGE_DETAIL_LABELS) {
    if (raw === "verify_retry" && job.chunkCurrent != null && job.chunkTotal != null) {
      return `Re-encoding chunk ${job.chunkCurrent}/${job.chunkTotal} for VMAF retry`;
    }
    return STAGE_DETAIL_LABELS[raw]!;
  }
  return raw;
};

const formatTimestamp = (iso: string | null): string => {
  if (!iso) return "—";
  return formatTime(iso);
};

const resolveTimingHint = (job: ProcessJobItem): string | null => {
  const stageAt = job.stage_started_at ?? job.stageStartedAt ?? null;
  if (stageAt) return `Stage ${formatTime(stageAt)}`;
  const startedAt = job.processing_started_at ?? job.processingStartedAt ?? null;
  if (startedAt) return `Started ${formatTime(startedAt)}`;
  const queuedAt = job.queued_at ?? job.queuedAt ?? null;
  if (queuedAt) return `Queued ${formatTime(queuedAt)}`;
  return null;
};

const fetchProcesses = async () => {
  if (isUnmounted || inFlight) return;
  if (typeof document !== "undefined" && document.hidden) return;
  inFlight = true;
  try {
    const data = await apiClient.request<{ summary?: ProcessSummary; items?: ProcessJobItem[] }>(
      "/api/stats/processes"
    );
    if (isUnmounted) return;
    if (data?.summary) summary.value = data.summary;
    if (Array.isArray(data?.items)) items.value = data.items;
    errorMessage.value = null;
  } catch (err: any) {
    if (!isUnmounted) {
      errorMessage.value = err?.message || t("proc.loadError");
    }
  } finally {
    inFlight = false;
    if (!isUnmounted) isLoading.value = false;
  }
};

const startPolling = () => {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(fetchProcesses, 2500);
};

const stopPolling = () => {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
};

const handleVisibilityChange = () => {
  if (typeof document === "undefined") return;
  if (document.hidden) {
    stopPolling();
  } else {
    void fetchProcesses();
    startPolling();
  }
};

onMounted(() => {
  isUnmounted = false;
  void fetchProcesses();
  startPolling();
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
});

onUnmounted(() => {
  isUnmounted = true;
  stopPolling();
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  }
});
</script>

<style scoped>
.proc-view {
  min-width: 0;
  width: 100%;
  padding: 16px 12px 48px;
}

.proc-sub {
  color: var(--mu);
  margin-top: 4px;
  font-size: var(--fs-sm);
}

.proc-k {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
  margin-bottom: 16px;
}

.dot.ok {
  background: var(--good);
}

.dot.off {
  background: var(--mu);
  box-shadow: none;
}

.pill.crit {
  background: #d941361f;
  color: var(--crit);
}

.pill.off {
  background: var(--well);
  color: var(--mu);
}

.proc-error {
  margin-bottom: 12px;
  padding: 10px 14px;
  border-radius: 12px;
  background: #d941361f;
  color: var(--crit);
  font-size: var(--fs-sm);
  font-weight: 600;
}

/* Visually hidden utility for accessible table caption */
.visually-hidden:where(:not(:focus-within, :active)) {
  position: absolute !important;
  clip-path: inset(50%) !important;
  overflow: hidden !important;
  width: 1px !important;
  height: 1px !important;
  margin: -1px !important;
  padding: 0 !important;
  border: 0 !important;
  white-space: nowrap !important;
}

/* Responsive table container (modern-web-guidance: responsive-table) */
.proc-table-wrap {
  overflow: auto;
  max-inline-size: 100%;
  max-block-size: min(620px, 72vh);
  container-type: inline-size;
  border-radius: 14px;
}

table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  text-align: left;
  font-size: var(--fs-sm);
}

thead {
  position: sticky;
  inset-block-start: 0;
  z-index: 2;
  background: var(--glass);
}

th,
td {
  padding: 12px 14px;
  border-bottom: 1px solid var(--line);
  vertical-align: middle;
}

thead th {
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--mu);
  white-space: nowrap;
}

tbody th.proc-file-cell {
  position: sticky;
  inset-inline-start: 0;
  z-index: 1;
  background: var(--glass);
  font-weight: 600;
  min-width: 220px;
}

.proc-filename {
  display: block;
  color: var(--tx);
  font-size: var(--fs-sm);
  word-break: break-all;
}

.proc-meta {
  display: block;
  margin-top: 2px;
  color: var(--mu);
  font-size: 12px;
  font-weight: 500;
}

.proc-stage-cell {
  min-width: 220px;
}

.proc-stage-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.proc-stage-text {
  color: var(--tx);
  font-weight: 600;
}

.proc-pct {
  color: var(--mu);
  font-size: 12px;
  flex-shrink: 0;
}

.proc-empty {
  text-align: center;
  padding: 28px 14px;
  color: var(--mu);
}

/* Native <progress> custom styling (modern-web-guidance: progress) */
progress.stage-progress {
  appearance: none;
  border: 0 solid;
  overflow: clip;
  container-type: inline-size;
  display: block;
  inline-size: 100%;
  block-size: 8px;
  --progress-bar-radius: 1e5px;
  --progress-bar-indeterminate-size: 32%;
  --progress-bar-indeterminate-animation-duration: 1.5s;
  border-radius: var(--progress-bar-radius);
  background: var(--well);
  box-shadow: inset 0 1px 2px rgb(0 0 0 / 0.12);
}

@media (prefers-reduced-motion: reduce) {
  progress.stage-progress {
    --progress-bar-indeterminate-animation-duration: 10s;
  }
}

progress.stage-progress:dir(rtl) {
  --progress-bar-indeterminate-animation: progress-bar-indeterminate
    var(--progress-bar-indeterminate-animation-duration) infinite linear reverse;
}

progress.stage-progress:indeterminate {
  --progress-bar-animation: var(
    --progress-bar-indeterminate-animation,
    progress-bar-indeterminate var(--progress-bar-indeterminate-animation-duration) infinite linear
  );
}

progress.stage-progress::-webkit-progress-bar {
  background: transparent;
}

progress.stage-progress::-webkit-progress-value {
  background: var(--iris);
  border-radius: var(--progress-bar-radius);
  transition: inline-size 0.3s var(--ease);
  animation: var(--progress-bar-animation, revert-rule);
}

progress.stage-progress::-moz-progress-bar {
  background: var(--iris);
  border-radius: var(--progress-bar-radius);
  transition: inline-size 0.3s var(--ease);
  animation: var(--progress-bar-animation, revert-rule);
}

@keyframes progress-bar-indeterminate {
  from,
  to {
    inline-size: var(--progress-bar-indeterminate-size);
    margin-right: auto;
  }
  from {
    translate: -100%;
  }
  to {
    translate: 100cqi;
  }
}

/* Stacked card layout on narrow containers */
@container (width < 720px) {
  table,
  thead,
  tbody,
  tr,
  th,
  td {
    display: block;
  }

  thead {
    display: none;
  }

  tr {
    margin-block-end: 12px;
    border: 1px solid var(--line);
    border-radius: 16px;
    background: var(--raised);
    overflow: hidden;
  }

  tbody th.proc-file-cell {
    position: sticky;
    inset-block-start: 0;
    z-index: 2;
    background: var(--raised);
    border-bottom: 1px solid var(--line);
  }

  td {
    border-bottom: 1px solid var(--line);
  }

  tr td:last-child {
    border-bottom: 0;
  }

  td.proc-status-cell::before {
    content: var(--lbl-status) ": ";
    font-weight: 700;
    color: var(--mu);
    margin-inline-end: 6px;
  }

  td.proc-stage-cell::before {
    content: var(--lbl-stage) ": ";
    display: block;
    font-weight: 700;
    color: var(--mu);
    margin-bottom: 4px;
  }

  td.proc-metrics-cell::before {
    content: var(--lbl-metrics) ": ";
    font-weight: 700;
    color: var(--mu);
    margin-inline-end: 6px;
  }

  td.proc-updated-cell::before {
    content: var(--lbl-updated) ": ";
    font-weight: 700;
    color: var(--mu);
    margin-inline-end: 6px;
  }
}

@media (max-width: 720px) {
  .proc-k {
    grid-template-columns: 1fr;
  }
}
</style>

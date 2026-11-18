<template>
  <div class="vmaf-view app">
    <p class="crumb">
      <span>Quantis</span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
      <b>{{ t('vmaf.crumb') }}</b>
    </p>

    <div class="hd">
      <div>
        <h1>{{ t('vmaf.title') }}</h1>
        <p class="sub">{{ t('vmaf.subtitle') }}</p>
      </div>
      <div class="hd-actions">
        <Badge :variant="activeBackend === 'cuda' ? 'success' : 'secondary'">
          {{ activeBackend === 'cuda' ? t('vmaf.backendCuda') : t('vmaf.backendCpu') }}
        </Badge>
        <select
          v-model="selectedCameraId"
          class="sel mono"
          :aria-label="t('vmaf.filterCamera')"
          @change="refreshData"
        >
          <option :value="0">{{ t('vmaf.allCameras') }}</option>
          <option v-for="cam in camerasStore.cameras" :key="cam.id" :value="cam.id">
            {{ cam.name }}
          </option>
        </select>
        <Button
          v-if="authStore.isAdmin"
          variant="default"
          size="md"
          :loading="telemetryStore.isTriggeringProbe"
          @click="handleTriggerProbe"
        >
          {{ t('vmaf.triggerProbe') }}
        </Button>
      </div>
    </div>

    <div v-if="feedbackMessage" class="feedback-bar" :class="{ err: feedbackError }" role="status">
      {{ feedbackMessage }}
    </div>

    <!-- Queue & Active Worker Strip -->
    <section class="g k" :aria-label="t('vmaf.queueAria')">
      <article v-for="item in queueCards" :key="item.key" class="card st">
        <span class="eb">{{ item.label }}</span>
        <div class="big mono">{{ item.count }}</div>
      </article>
    </section>

    <article v-if="activeWorkerJob" class="card worker-strip">
      <div class="worker-row">
        <div>
          <span class="eb">{{ t('vmaf.activeWorker') }}</span>
          <strong class="mono">#{{ activeWorkerJob.recordingId }} · {{ activeWorkerJob.phase }}</strong>
        </div>
        <span class="mono pct">{{ activeWorkerJob.percent }}%</span>
      </div>
      <div class="m i"><b :style="{ width: `${activeWorkerJob.percent}%` }"></b></div>
    </article>

    <!-- CQ-vs-VMAF Bisection Chart & Savings Ledger -->
    <section class="g c">
      <article class="card">
        <div class="ch">
          <div>
            <h2>{{ t('vmaf.chartTitle') }}</h2>
            <p>{{ t('vmaf.chartSubtitle', { mean: targetMean.toFixed(1), p25: targetP25.toFixed(1) }) }}</p>
          </div>
          <div class="legend-inline">
            <span><i class="swatch mean"></i>{{ t('vmaf.seriesMean') }}</span>
            <span><i class="swatch p25"></i>{{ t('vmaf.seriesP25') }}</span>
          </div>
        </div>

        <div v-if="plottedCurve.length === 0" class="empty-box">
          {{ t('vmaf.noProbesYet') }}
        </div>
        <svg
          v-else
          viewBox="0 0 600 220"
          class="vmaf-svg"
          role="img"
          :aria-label="t('vmaf.chartTitle')"
        >
          <line x1="46" x2="584" :y1="yForVmaf(targetMean)" :y2="yForVmaf(targetMean)" stroke="var(--good)" stroke-dasharray="4 4" />
          <line x1="46" x2="584" :y1="yForVmaf(targetP25)" :y2="yForVmaf(targetP25)" stroke="var(--warn)" stroke-dasharray="4 4" />
          <text x="6" :y="yForVmaf(targetMean) + 4" class="axis-txt">{{ targetMean.toFixed(0) }}</text>
          <text x="6" :y="yForVmaf(targetP25) + 4" class="axis-txt">{{ targetP25.toFixed(0) }}</text>
          <polyline v-if="meanPolyline" :points="meanPolyline" fill="none" stroke="var(--iris)" stroke-width="2.4" />
          <polyline v-if="p25Polyline" :points="p25Polyline" fill="none" stroke="var(--teal)" stroke-width="2" />
          <g v-for="pt in plottedCurve" :key="pt.cq">
            <circle :cx="xForCq(pt.cq)" :cy="yForVmaf(pt.vmaf)" r="4" fill="var(--iris)" />
            <circle :cx="xForCq(pt.cq)" :cy="yForVmaf(pt.vmaf_p25)" r="3.5" fill="var(--teal)" />
          </g>
          <text x="46" y="212" class="axis-txt">CQ 18</text>
          <text x="305" y="212" class="axis-txt">CQ 33</text>
          <text x="552" y="212" class="axis-txt">CQ 48</text>
        </svg>
      </article>

      <article class="card ledger-card">
        <div class="ch">
          <div>
            <h2>{{ t('vmaf.savingsTitle') }}</h2>
            <p>{{ t('vmaf.savingsSubtitle') }}</p>
          </div>
        </div>
        <div class="savings-grid mono">
          <div>
            <span class="eb">{{ t('vmaf.rawTotal') }}</span>
            <b>{{ formatBytes(telemetryStore.savingsSummary.totalRawBytes) }}</b>
          </div>
          <div>
            <span class="eb">{{ t('vmaf.compressedTotal') }}</span>
            <b>{{ formatBytes(telemetryStore.savingsSummary.totalCompressedBytes) }}</b>
          </div>
          <div>
            <span class="eb">{{ t('vmaf.savedPercent') }}</span>
            <b class="saved-val">{{ telemetryStore.savingsSummary.savingsPct.toFixed(1) }}%</b>
          </div>
        </div>
      </article>
    </section>

    <!-- Historical Probe Iterations Table -->
    <section class="card">
      <div class="ch">
        <div>
          <h2>{{ t('vmaf.logTitle') }}</h2>
          <p>{{ t('vmaf.logSubtitle') }}</p>
        </div>
      </div>
      <div v-if="telemetryStore.historicalProbes.length === 0" class="empty-box">
        {{ t('vmaf.noProbesYet') }}
      </div>
      <div v-else class="tw" tabindex="0" role="region" :aria-label="t('vmaf.logTitle')">
        <table>
          <thead>
            <tr>
              <th>{{ t('vmaf.colRecording') }}</th>
              <th>{{ t('vmaf.colCamera') }}</th>
              <th>{{ t('vmaf.colIter') }}</th>
              <th>{{ t('vmaf.colCq') }}</th>
              <th>{{ t('vmaf.colMean') }}</th>
              <th>{{ t('vmaf.colP25') }}</th>
              <th>{{ t('vmaf.colBackend') }}</th>
              <th>{{ t('vmaf.colDuration') }}</th>
              <th>{{ t('vmaf.colTime') }}</th>
            </tr>
          </thead>
          <tbody class="mono">
            <tr v-for="row in telemetryStore.historicalProbes.slice(0, 25)" :key="row.id">
              <td>#{{ row.recording_id }}</td>
              <td>{{ row.camera_name }}</td>
              <td>#{{ row.iteration_num }}</td>
              <td>{{ Number(row.tested_cq).toFixed(0) }}</td>
              <td>{{ Number(row.sample_vmaf_mean).toFixed(2) }}</td>
              <td>{{ Number(row.sample_vmaf_p25).toFixed(2) }}</td>
              <td>{{ String(row.backend || 'cpu').toUpperCase() }}</td>
              <td>{{ row.duration_ms }} ms</td>
              <td>{{ formatDateTime(row.created_at) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import Badge from "../../components/ui/Badge.vue";
import Button from "../../components/ui/Button.vue";
import { useI18n } from "../../i18n/index.js";
import { useDateTimeFormat } from "../../modules/datetime/useDateTimeFormat.js";
import { useAuthStore } from "../../stores/auth.js";
import { useCamerasStore } from "../../stores/cameras.js";
import { useConfigStore } from "../../stores/config.js";
import { useSocketStore } from "../../stores/socket.js";
import { useTelemetryStore } from "../../stores/telemetry.js";

const { t } = useI18n();
const { formatDateTime } = useDateTimeFormat();
const authStore = useAuthStore();
const camerasStore = useCamerasStore();
const configStore = useConfigStore();
const socketStore = useSocketStore();
const telemetryStore = useTelemetryStore();

const selectedCameraId = ref<number>(0);
const feedbackMessage = ref<string>("");
const feedbackError = ref<boolean>(false);

const targetMean = computed(() => Number(configStore.config?.compression?.targetVmafMean ?? 85));
const targetP25 = computed(() => Number(configStore.config?.compression?.targetVmafP25 ?? 81));

const activeBackend = computed(() => {
  const latest = telemetryStore.historicalProbes[0]?.backend;
  if (latest) return String(latest).toLowerCase().includes("cuda") ? "cuda" : "cpu";
  return configStore.config?.compression?.vmafBackend ?? "cuda";
});

const queueCards = computed(() => [
  { key: "queued", label: t("vmaf.statusQueued"), count: telemetryStore.queueStatus.queued },
  { key: "probing", label: t("vmaf.statusProbing"), count: telemetryStore.queueStatus.probing },
  { key: "encoding", label: t("vmaf.statusEncoding"), count: telemetryStore.queueStatus.encoding },
  { key: "verifying", label: t("vmaf.statusVerifying"), count: telemetryStore.queueStatus.verifying },
]);

const activeWorkerJob = computed(() => {
  const entries = Object.entries(socketStore.vmafProgress);
  if (entries.length === 0) return null;
  const [id, payload] = entries[entries.length - 1]!;
  const pct = Math.max(0, Math.min(100, Number(payload?.percent ?? payload?.progress ?? 0)));
  const phase = String(socketStore.recordingStatusUpdates[Number(id)] || payload?.stage || "PROBING");
  return { recordingId: Number(id), phase, percent: Math.round(pct) };
});

const plottedCurve = computed(() =>
  [...telemetryStore.curvePoints].sort((a, b) => a.cq - b.cq)
);

const xForCq = (cq: number) => 46 + ((Math.max(18, Math.min(48, cq)) - 18) / 30) * 538;
const yForVmaf = (val: number) => 190 - ((Math.max(55, Math.min(100, val)) - 55) / 45) * 172;
const meanPolyline = computed(() => plottedCurve.value.map((p) => `${xForCq(p.cq).toFixed(1)},${yForVmaf(p.vmaf).toFixed(1)}`).join(" "));
const p25Polyline = computed(() => plottedCurve.value.map((p) => `${xForCq(p.cq).toFixed(1)},${yForVmaf(p.vmaf_p25).toFixed(1)}`).join(" "));

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** idx).toFixed(idx > 1 ? 2 : 0)} ${units[idx]}`;
}

async function refreshData() {
  const camId = selectedCameraId.value > 0 ? selectedCameraId.value : undefined;
  await Promise.all([telemetryStore.fetchVmafProbes(camId), telemetryStore.fetchStats()]);
}

async function handleTriggerProbe() {
  const camId = selectedCameraId.value > 0 ? selectedCameraId.value : undefined;
  const res = await telemetryStore.triggerManualProbe(camId);
  feedbackError.value = !res.ok;
  feedbackMessage.value = res.message;
}

onMounted(async () => {
  await Promise.all([
    camerasStore.fetchCameras(),
    authStore.isAdmin ? configStore.fetchConfig().catch(() => {}) : Promise.resolve(),
    refreshData(),
  ]);
});
</script>

<style scoped>
.vmaf-view { min-width: 0; width: 100%; padding: 24px clamp(16px, 2vw, 32px) 48px; }
.sub { color: var(--mu); font-size: var(--fs-sm); margin-top: 4px; }
.hd-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sel { height: 40px; padding: 0 12px; border-radius: 10px; border: 1px solid var(--line); background: var(--raised); color: var(--tx); font-size: var(--fs-sm); }
.feedback-bar { margin-bottom: 16px; padding: 10px 14px; border-radius: 12px; border: 1px solid var(--line); background: var(--raised); font-size: var(--fs-sm); font-weight: 600; }
.feedback-bar.err { color: var(--crit); border-color: var(--crit); }
.worker-strip { margin-bottom: 16px; display: grid; gap: 8px; }
.worker-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.worker-row strong { display: block; font-size: var(--fs-md); margin-top: 2px; }
.pct { font-weight: 700; color: var(--iris); }
.legend-inline { display: flex; gap: 12px; font-size: var(--fs-xs); color: var(--mu); font-weight: 600; }
.legend-inline span { display: inline-flex; align-items: center; gap: 6px; }
.swatch { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
.swatch.mean { background: var(--iris); }
.swatch.p25 { background: var(--teal); }
.vmaf-svg { width: 100%; height: 220px; display: block; }
.axis-txt { fill: var(--mu); font-size: 11px; font-family: var(--mono); }
.savings-grid { display: grid; gap: 14px; }
.savings-grid b { display: block; font-size: var(--fs-xl); margin-top: 2px; }
.saved-val { color: var(--good); }
.empty-box { padding: 28px 16px; text-align: center; color: var(--mu); font-size: var(--fs-sm); }
.tw { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; min-width: 680px; font-size: var(--fs-sm); }
th { text-align: left; color: var(--mu); font-size: var(--fs-xs); padding: 8px 10px; font-weight: 600; }
td { padding: 10px; border-top: 1px solid var(--line); }
</style>

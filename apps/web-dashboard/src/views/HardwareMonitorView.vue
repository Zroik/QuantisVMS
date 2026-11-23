<template>
  <div class="hw-view app">
    <p class="crumb">
      <span>Quantis</span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
      <b>{{ t('hw.crumb') }}</b>
    </p>
    <div class="hd">
      <h1>{{ t('hw.headerTitle') }}</h1>
      <div class="chip" aria-live="polite">
        <i class="dot" :class="healthState"></i>
        <b id="tm" class="mono">{{ liveServerClock }}</b>
        <hr />
        <div>
          <b>{{ healthLabel }}</b>
          <small>{{ t('hw.chipSub') }}</small>
        </div>
      </div>
    </div>

    <section class="g a">
      <article class="card hero rv" style="--i:0">
        <p class="eb" id="dt">{{ dateStr }}</p>
        <h2 id="gr">{{ greetingStr }}</h2>
        <p>{{ heroSummary }}</p>
        <div class="acts">
          <router-link
            v-if="authStore.isAdmin"
            :to="{ name: 'configuration', query: { tab: 'storage' } }"
            class="btn p"
          >
            {{ t('hw.btnRetention') }}
          </router-link>
          <button class="btn o" type="button" @click="exportTelemetryReport">
            {{ t('hw.btnExport') }}
          </button>
        </div>
        <div class="ch" style="margin-bottom:12px">
          <span class="ico">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zM4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/></svg>
          </span>
          <div style="flex:1">
            <h2>{{ t('hw.diskTitle') }}</h2>
            <p class="mono">{{ t('hw.diskPath', { mountPath: mountPathLabel }) }} · {{ watermarkSummary }}</p>
          </div>
          <div style="text-align:right">
            <b :style="{ fontSize: '20px', color: diskPercentNum >= highWatermarkPct ? 'var(--warn)' : 'var(--tx)', letterSpacing: '-.02em' }">
              {{ diskPercentStr }}%
            </b>
            <p class="mono">{{ diskUsedStr }} / {{ diskTotalStr }} GB</p>
          </div>
        </div>
        <div class="stack" role="img" :aria-label="t('hw.diskTitle')">
          <span :style="{ flex: diskRawFlex, background: 'var(--iris)' }"></span>
          <span :style="{ flex: diskCompFlex, background: 'var(--ink)' }"></span>
          <span :style="{ flex: diskOtherFlex, background: 'var(--orange)' }"></span>
          <span :style="{ flex: diskFreeFlex, background: 'var(--well)' }"></span>
        </div>
        <div class="leg">
          <div><span><i style="background:var(--iris)"></i>{{ t('hw.diskRaw') }}</span><b>{{ diskRawStr }} GB</b></div>
          <div><span><i style="background:var(--ink)"></i>{{ t('hw.diskComp') }}</span><b>{{ diskCompStr }} GB</b></div>
          <div><span><i style="background:var(--orange)"></i>{{ t('hw.diskOther') }}</span><b>{{ diskOtherStr }} GB</b></div>
          <div>
            <span><i style="background:var(--well);box-shadow:inset 0 0 0 1px var(--line)"></i>{{ t('hw.diskFree') }}</span>
            <b :style="{ color: diskPercentNum >= highWatermarkPct ? 'var(--warn)' : 'var(--tx)' }">{{ diskFreeStr }} GB</b>
          </div>
        </div>
      </article>

      <article class="card rv" id="bwc" style="--i:1">
        <div class="ch">
          <span class="ico">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M12 19.5h.01"/></svg>
          </span>
          <h2>{{ t('hw.bandwidthIn') }}</h2>
          <a href="#kamera" class="btn o s">
            {{ t('hw.btnCameras') }}
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
          </a>
        </div>
        <div class="big">
          {{ totalIngestStr }} <small>Mbps</small>
          <span class="pill">● {{ t('hw.badgeActive', { count: activeCameraCount }) }}</span>
        </div>
        <div class="bars" id="bars" aria-hidden="true">
          <i v-for="(b, i) in bwBars" :key="i" :style="{ height: b.height, animationDelay: b.delay }"></i>
        </div>
        <div class="cam">
          <template v-for="cam in camMeters" :key="cam.id">
            <span>{{ cam.name }}</span>
            <div><b :style="{ width: cam.pct }"></b></div>
            <b>{{ cam.mbps }}</b>
          </template>
        </div>
      </article>
    </section>

    <section class="g k" :aria-label="t('hw.primaryMetricsAria')">
      <article class="card st ink rv" style="--i:2">
        <div class="ch" style="margin:0">
          <span class="ico">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6h12v12H6zM9 9h6v6H9zM9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/></svg>
          </span>
          <span class="lab">{{ t('hw.cardGpu', { gpuModel: gpuModelLabel }) }}</span>
        </div>
        <div class="row">
          <div class="val-box"><div class="big">{{ gpuUtilStr }}<small>%</small></div></div>
          <svg class="ring-svg" viewBox="0 0 76 76" role="img" :aria-label="`${gpuUtilStr}%`">
            <circle cx="38" cy="38" r="29" class="ring-track ink" />
            <circle
              cx="38"
              cy="38"
              r="29"
              class="ring-arc ink"
              :stroke-dasharray="ringCircumference"
              :stroke-dashoffset="ringOffset(gpuUtilNum)"
            />
          </svg>
        </div>
      </article>

      <article class="card st acc rv" style="--i:3">
        <div class="ch" style="margin:0">
          <span class="ico">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h16v8H4zM8 8v8M12 8v8M16 8v8"/></svg>
          </span>
          <span class="lab">{{ t('hw.cardVram') }}</span>
        </div>
        <div class="row">
          <div class="val-box"><div class="big u">{{ vramUsedGbStr }}<small>/ {{ vramTotalGbStr }} GB</small></div></div>
          <svg class="ring-svg" viewBox="0 0 76 76" role="img" :aria-label="`${vramPercentStr}%`">
            <circle cx="38" cy="38" r="29" class="ring-track acc" />
            <circle
              cx="38"
              cy="38"
              r="29"
              class="ring-arc acc"
              :stroke-dasharray="ringCircumference"
              :stroke-dashoffset="ringOffset(vramPercentNum)"
            />
          </svg>
        </div>
      </article>

      <article class="card st rv" style="--i:4">
        <div class="ch" style="margin:0">
          <span class="ico">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 14.8V4a2 2 0 0 0-4 0v10.8a4 4 0 1 0 4 0z"/></svg>
          </span>
          <span class="lab">{{ t('hw.cardTemp') }}</span>
        </div>
        <div class="row">
          <div class="val-box"><div class="big">{{ gpuTempStr }}<small>&deg;C</small></div></div>
        </div>
      </article>

      <article class="card st rv" style="--i:5">
        <div class="ch" style="margin:0">
          <span class="ico">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v16H4zM8 4v16M16 4v16M4 12h16"/></svg>
          </span>
          <span class="lab">{{ t('hw.cardEncDec') }}</span>
        </div>
        <div class="eng">
          <div><span>NVENC</span><span>{{ nvencUtilStr }}%</span></div>
          <div class="m" style="margin-top:-3px"><b :style="{ width: `${nvencUtilStr}%` }"></b></div>
          <div><span>NVDEC</span><span>{{ nvdecUtilStr }}%</span></div>
          <div class="m" style="margin-top:-3px"><b :style="{ width: `${nvdecUtilStr}%` }"></b></div>
        </div>
      </article>
    </section>

    <section class="g c">
      <article class="card rv" style="--i:6">
        <div class="ch w">
          <span class="ico">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17l6-6 4 4 8-8M15 7h6v6"/></svg>
          </span>
          <div style="flex:1">
            <h2>{{ t('hw.trendTitle') }}</h2>
            <p>{{ t('hw.trendSub') }}</p>
          </div>
          <div class="seg" role="group" :aria-label="t('hw.selectMetricAria')">
            <button
              v-for="m in metricTabs"
              :key="m.id"
              type="button"
              :aria-pressed="cur === m.id"
              @click="setCur(m.id)"
            >
              {{ m.label }}
            </button>
          </div>
        </div>
        <div class="big" id="cv">{{ chartBigVal }} <small>{{ chartBigSub }}</small></div>
        <div class="cw">
          <div class="scale-y" aria-hidden="true">
            <span
              v-for="(lbl, idx) in currentScaleLabels"
              :key="idx"
              :style="{ top: `${getScaleLineY(idx)}px` }"
            >
              {{ lbl }}
            </span>
          </div>
          <div id="ch" ref="chartContainerRef">
            <svg
              v-if="chartPathD"
              :viewBox="`0 0 ${chartWidth} ${chartHeight}`"
              :style="{ width: '100%', height: '240px', overflow: 'visible', color: chartColor }"
            >
              <line
                v-for="(lineY, idx) in chartGridLines"
                :key="idx"
                :x1="chartPadLeft"
                :x2="chartWidth"
                :y1="lineY"
                :y2="lineY"
                stroke="var(--line)"
                stroke-dasharray="3 5"
              />
              <path
                :d="chartAreaD"
                fill="currentColor"
                fill-opacity="0.12"
                stroke="none"
              />
              <path
                :d="chartPathD"
                fill="none"
                stroke="currentColor"
                stroke-width="2.6"
                stroke-linecap="round"
              />
              <circle
                :cx="chartEndPoint[0]"
                :cy="chartEndPoint[1]"
                r="10"
                fill="currentColor"
                opacity="0.16"
                stroke="none"
              />
              <circle
                :cx="chartEndPoint[0]"
                :cy="chartEndPoint[1]"
                r="4.5"
                fill="currentColor"
                stroke="var(--raised)"
                stroke-width="2"
              />
            </svg>
          </div>
        </div>
        <div class="ax"><span>{{ t('hw.axis60s') }}</span><span>{{ t('hw.axis30s') }}</span><span>{{ t('hw.axisNow') }}</span></div>
      </article>

      <div class="col">
        <article class="card rv cpu" style="--i:7">
          <div class="ch" style="margin:0">
            <span class="ico">
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9 9h6v6H9z"/></svg>
            </span>
            <span class="lab">{{ t('hw.cpuTitle') }}</span>
            <div class="cpu-meta">
              <span class="mt">{{ t('hw.cpuCores', { cores: cpuCoresStr }) }}</span>
              <span class="mt th">{{ t('hw.cpuThreads', { threads: cpuThreadsStr }) }}</span>
            </div>
          </div>
          <div class="cpu-body">
            <div class="big">{{ cpuPercentStr }}<small>%</small></div>
            <div class="m i"><b :style="{ width: `${cpuPercentStr}%` }"></b></div>
            <p class="nt mt" style="margin:0">{{ cpuModelStr }}</p>
          </div>
        </article>

        <article class="card rv ram-card" style="--i:8">
          <div class="ch" style="margin:0">
            <span class="ico">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h16v8H4zM8 8v8M12 8v8M16 8v8"/></svg>
            </span>
            <span class="lab">{{ t('hw.ramTitle') }}</span>
          </div>

          <div class="ram-body">
            <div class="ram-item">
              <div class="ram-hd">
                <span class="ram-name">
                  <svg viewBox="0 0 24 24" class="os-ico win" fill="currentColor" aria-hidden="true">
                    <path d="M3 5.5 10.5 4.5v6.5H3V5.5zm8.5-1.1L21 3v8h-9.5V4.4zM3 12.5h7.5V19l-7.5-1v-5.5zm8.5 0H21v7.6l-9.5-1.4v-6.2z"/>
                  </svg>
                  {{ t('hw.ramHost', { osPlatform: osPlatformLabel }) }}
                </span>
                <span class="ram-meta">
                  <b class="ram-pct">{{ ramPercentStr }}%</b>
                  <small class="ram-dim">{{ ramUsedGbStr }} / {{ ramTotalGbStr }} GB</small>
                </span>
              </div>
              <div class="m win"><b :style="{ width: `${ramPercentStr}%` }"></b></div>
            </div>

            <div class="ram-item">
              <div class="ram-hd">
                <span class="ram-name">
                  <svg viewBox="0 0 24 24" class="os-ico wsl" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="3" y="4" width="18" height="16" rx="2"/><path d="m8 10 3 2-3 2M13 14h3"/>
                  </svg>
                  {{ t('hw.ramWsl', { runtimePlatform: runtimePlatformLabel }) }}
                </span>
                <span class="ram-meta">
                  <b class="ram-pct">{{ wslRamPercentStr }}%</b>
                  <small class="ram-dim">{{ wslRamUsedGbStr }} / {{ wslRamTotalGbStr }} GB</small>
                </span>
              </div>
              <div class="m wsl"><b :style="{ width: `${wslRamPercentStr}%` }"></b></div>
            </div>
          </div>
        </article>
      </div>
    </section>

    <section class="card rv" id="kamera" style="--i:9">
      <div class="ch">
        <span class="ico">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M23 7l-7 5 7 5zM1 5h15v14H1z"/></svg>
        </span>
        <div style="flex:1">
          <h2>{{ t('hw.tableTitle') }}</h2>
          <p>{{ t('hw.tableSub') }}</p>
        </div>
        <div style="text-align:right">
          <p>{{ t('hw.totalInbound') }}</p>
          <b style="font-size:var(--fs-lg);letter-spacing:-.02em">{{ totalIngestStr }} Mbps</b>
        </div>
      </div>
      <div class="tw" tabindex="0" role="region" :aria-label="t('hw.tableTitle')">
        <table>
          <thead>
            <tr>
              <th>{{ t('hw.thCamera') }}</th>
              <th>{{ t('hw.thBitrate') }}</th>
              <th>{{ t('hw.thResolution') }}</th>
              <th>{{ t('hw.thCodec') }}</th>
              <th>{{ t('hw.thReceived') }}</th>
              <th>{{ t('hw.thStatus') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="cam in cameraTableRows" :key="cam.id">
              <td>{{ cam.name }}<em>{{ cam.id }}</em></td>
              <td class="n"><b>{{ cam.bitrateMbps }} Mbps</b><em>{{ cam.bitrateKbps }} Kbps</em></td>
              <td>{{ cam.resolution }}</td>
              <td>{{ cam.codec }}</td>
              <td>{{ cam.receivedGb }} GB</td>
              <td>
                <span class="pill" :class="{ off: !cam.isLive }">
                  ● {{ cam.isLive ? t('hw.statusLive') : t('hw.statusOffline') }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <div class="toast" :class="{ on: isToastOn }" role="status">{{ toastMessage }}</div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick, watch } from "vue";
import { useTelemetryStore } from "../stores/telemetry.js";
import { useCamerasStore } from "../stores/cameras.js";
import { useAuthStore } from "../stores/auth.js";
import { useI18n } from "../i18n/index.js";
import { useDateTimeFormat, formatWithZone } from "../modules/datetime/useDateTimeFormat.js";
import { useSystemConfig } from "../modules/config/useSystemConfig.js";

const telemetryStore = useTelemetryStore();
const camerasStore = useCamerasStore();
const authStore = useAuthStore();
const { t, locale } = useI18n();
const { liveServerClock, activeTimezone } = useDateTimeFormat();
const { uiPublic } = useSystemConfig();

const ringCircumference = Number((2 * Math.PI * 29).toFixed(2));
const ringOffset = (pct: number) => {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  return Number((ringCircumference * (1 - clamped / 100)).toFixed(2));
};

const dateStr = ref<string>("");
const greetingStr = ref<string>("");
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollInFlight = false;
let isUnmounted = false;
let lastObservedChartWidth = -1;

const toastMessage = ref<string>("");
const isToastOn = ref<boolean>(false);
let toastTimer: ReturnType<typeof setTimeout> | null = null;

const showToast = (m: string) => {
  toastMessage.value = m;
  isToastOn.value = true;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    isToastOn.value = false;
  }, 2400);
};

const updateClock = () => {
  const now = new Date();
  const tz = activeTimezone.value || "UTC";
  const hourStr = formatWithZone(now, tz, "en", { hour: "2-digit", hour12: false });
  const hour = Number.parseInt(hourStr, 10) || 0;
  const who = authStore.user?.username || "Operator";

  dateStr.value = formatWithZone(now, tz, locale.value, {
    weekday: "long",
    day: "numeric",
    month: "long",
  });

  if (hour >= 4 && hour < 12) greetingStr.value = t("hw.greetMorning", { name: who });
  else if (hour >= 12 && hour < 18) greetingStr.value = t("hw.greetAfternoon", { name: who });
  else greetingStr.value = t("hw.greetEvening", { name: who });
};

const highWatermarkPct = computed(() => Number(uiPublic.value.highWatermarkPct ?? 80));
const criticalWatermarkPct = computed(() => Number(uiPublic.value.criticalWatermarkPct ?? 90));
const watermarkSummary = computed(
  () => `${highWatermarkPct.value}% / ${criticalWatermarkPct.value}%`
);

const mountPathLabel = computed(() => telemetryStore.hwStats?.mountPath || "/data");
const gpuModelLabel = computed(() => {
  const raw = telemetryStore.hwStats?.gpuName;
  return raw && raw !== "—" && raw !== "unknown" ? raw : "GPU";
});
const osPlatformLabel = computed(() => telemetryStore.hwStats?.osPlatform || "Host OS");
const runtimePlatformLabel = computed(
  () => telemetryStore.hwStats?.runtimePlatform || "Container Runtime"
);

const activeCameraCount = computed(() => {
  const streams = telemetryStore.hwStats?.network?.streams;
  if (streams && streams.length > 0) {
    return streams.filter((s) => s.ready && s.bitrateMbps > 0).length;
  }
  return 0;
});

const totalIngestStr = computed(() => {
  const net = telemetryStore.hwStats?.network?.totalIngestMbps;
  return (net != null && !isNaN(net) ? net : 0).toFixed(1);
});

const gpuUtilNum = computed(() => {
  const val = telemetryStore.hwStats?.gpuUtil;
  return val != null && !isNaN(val) ? val : 0;
});
const gpuUtilStr = computed(() => String(gpuUtilNum.value));

const gpuTempStr = computed(() => {
  const val = telemetryStore.hwStats?.gpuTemp;
  return String(val != null && !isNaN(val) ? val : 0);
});

const diskPercentNum = computed(() => {
  const val = telemetryStore.hwStats?.diskPercent;
  return val != null && !isNaN(val) ? val : 0;
});
const diskPercentStr = computed(() => diskPercentNum.value.toFixed(1));

const diskFreeNum = computed(() => {
  const freeBytes = telemetryStore.hwStats?.diskFreeBytes;
  return freeBytes != null && !isNaN(freeBytes) ? freeBytes / 1024 ** 3 : 0;
});
const diskFreeStr = computed(() => diskFreeNum.value.toFixed(1));

const diskUsedStr = computed(() => {
  const used = telemetryStore.hwStats?.diskUsedBytes;
  return used ? (used / 1024 ** 3).toFixed(1) : "0.0";
});

const diskTotalStr = computed(() => {
  const total = telemetryStore.hwStats?.diskTotalBytes;
  return total ? (total / 1024 ** 3).toFixed(1) : "0.0";
});

const heroSummary = computed(() =>
  t("hw.heroSummary", {
    count: activeCameraCount.value,
    mbps: totalIngestStr.value,
    gpu: gpuUtilStr.value,
    temp: gpuTempStr.value,
    mountPath: mountPathLabel.value,
    diskPct: diskPercentStr.value,
    diskFree: diskFreeStr.value,
  })
);

const healthState = computed<"ok" | "warn" | "crit" | "off">(() => {
  const hw = telemetryStore.hwStats;
  const disk = Number(hw?.diskPercent) || 0;
  const temp = Number(hw?.gpuTemp) || 0;
  const hasTelemetry =
    Number(hw?.vramTotalMb) > 0 ||
    Number(hw?.cpuThreads) > 0 ||
    Number(hw?.cpuCores) > 0 ||
    (typeof hw?.gpuName === "string" && hw.gpuName !== "—" && hw.gpuName !== "");
  if (!hasTelemetry) return "off";
  if (disk >= criticalWatermarkPct.value) return "crit";
  if (disk >= highWatermarkPct.value || temp >= 85) return "warn";
  return "ok";
});

const healthLabel = computed(() => {
  if (healthState.value === "off") return t("hw.healthUnknown");
  if (healthState.value === "crit") return t("hw.healthCritical");
  if (healthState.value === "warn") return t("hw.healthWarning");
  return t("hw.healthHealthy");
});

const exportTelemetryReport = () => {
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  const snapshot = {
    node: uiPublic.value.instanceName || "Quantis VMS",
    exportedAt: new Date().toISOString(),
    timezone: activeTimezone.value,
    health: healthState.value,
    watermarks: {
      highPct: highWatermarkPct.value,
      criticalPct: criticalWatermarkPct.value,
    },
    hardware: telemetryStore.hwStats,
    queue: telemetryStore.queueStatus,
    savings: telemetryStore.savingsSummary,
    history60s: {
      cpu: telemetryStore.historyCpu,
      gpu: telemetryStore.historyGpu,
      vramGb: telemetryStore.historyVram,
      netMbps: telemetryStore.historyNet,
    },
  };
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `quantis-telemetry-${iso}.json`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(t("hw.exportToast"));
};

const diskRawStr = computed(() => {
  const b = telemetryStore.hwStats?.diskBreakdown?.rawBytes;
  return b ? (b / 1024 ** 3).toFixed(1) : "0.0";
});
const diskRawFlex = computed(() => Math.max(0.2, Number(diskRawStr.value)));

const diskCompStr = computed(() => {
  const b = telemetryStore.hwStats?.diskBreakdown?.compressedBytes;
  return b ? (b / 1024 ** 3).toFixed(1) : "0.0";
});
const diskCompFlex = computed(() => Math.max(0.1, Number(diskCompStr.value)));

const diskOtherStr = computed(() => {
  const b = telemetryStore.hwStats?.diskBreakdown?.otherBytes;
  return b ? (b / 1024 ** 3).toFixed(1) : "0.0";
});
const diskOtherFlex = computed(() => Math.max(1, Number(diskOtherStr.value)));
const diskFreeFlex = computed(() => Math.max(1, diskFreeNum.value));

const vramUsedGbStr = computed(() => {
  const mb = telemetryStore.hwStats?.vramUsedMb;
  return mb != null && !isNaN(mb) ? (mb / 1024).toFixed(2) : "—";
});
const vramTotalGbStr = computed(() => {
  const mb = telemetryStore.hwStats?.vramTotalMb;
  return mb != null && !isNaN(mb) && mb > 0 ? (mb / 1024).toFixed(2) : "—";
});
const vramPercentNum = computed(() => {
  const used = Number(telemetryStore.hwStats?.vramUsedMb) || 0;
  const total = Number(telemetryStore.hwStats?.vramTotalMb) || 0;
  if (total <= 0) return 0;
  return Number(((used / total) * 100).toFixed(1));
});
const vramPercentStr = computed(() => vramPercentNum.value.toFixed(1));

const nvencUtilStr = computed(() => {
  const val = telemetryStore.hwStats?.encUtil;
  return String(val != null && !isNaN(val) ? Math.round(val) : 0);
});
const nvdecUtilStr = computed(() => {
  const val = telemetryStore.hwStats?.decUtil;
  return String(val != null && !isNaN(val) ? Math.round(val) : 0);
});

const cpuCoresStr = computed(() => {
  const value = telemetryStore.hwStats?.cpuCores;
  return value ? String(value) : "—";
});
const cpuThreadsStr = computed(() => {
  const value = telemetryStore.hwStats?.cpuThreads;
  return value ? String(value) : "—";
});
const cpuPercentStr = computed(() => {
  const val = telemetryStore.hwStats?.cpuPercent;
  return (val != null && !isNaN(val) ? val : 0.0).toFixed(1);
});
const cpuModelStr = computed(() => telemetryStore.hwStats?.cpuModel || "Host CPU");

const ramUsedGbStr = computed(() => {
  const b = telemetryStore.hwStats?.ramUsedBytes;
  return b ? (b / 1024 ** 3).toFixed(1) : "0.0";
});
const ramTotalGbStr = computed(() => {
  const b = telemetryStore.hwStats?.ramTotalBytes;
  return b ? (b / 1024 ** 3).toFixed(1) : "-";
});
const ramPercentStr = computed(() => {
  const val = telemetryStore.hwStats?.ramPercent;
  return (val != null && !isNaN(val) ? val : 0.0).toFixed(1);
});

const wslRamUsedGbStr = computed(() => {
  const b = telemetryStore.hwStats?.wslRamUsedBytes;
  return b ? (b / 1024 ** 3).toFixed(1) : "0.0";
});
const wslRamTotalGbStr = computed(() => {
  const b = telemetryStore.hwStats?.wslRamTotalBytes;
  return b ? (b / 1024 ** 3).toFixed(1) : "-";
});
const wslRamPercentStr = computed(() => {
  const val = telemetryStore.hwStats?.wslRamPercent;
  return (val != null && !isNaN(val) ? val : 0.0).toFixed(1);
});

function getOriginalCameraName(rawName?: string): string {
  if (!rawName) return t("hw.thCamera");
  return rawName.replace(/\s*\((?:Sensor|potongan).*?\)$/i, "").trim();
}

const camMeters = computed(() => {
  const streams = telemetryStore.hwStats?.network?.streams;
  if (streams && streams.length > 0) {
    const validStreams = streams.filter((s) => {
      const matchedCam = camerasStore.cameras.find((c) => `cam${c.id}` === s.name);
      return !matchedCam || !matchedCam.parent_camera_id;
    });

    const seenIds = new Set<string>();
    const uniqueStreams = validStreams.filter((s) => {
      if (seenIds.has(s.name)) return false;
      seenIds.add(s.name);
      return true;
    });

    const bitrates = uniqueStreams.map((s) =>
      typeof s.bitrateMbps === "number" && !isNaN(s.bitrateMbps) ? s.bitrateMbps : 0
    );
    const maxBw = Math.max(...bitrates, 1.0);
    return uniqueStreams.map((s) => {
      const mbps = typeof s.bitrateMbps === "number" && !isNaN(s.bitrateMbps) ? s.bitrateMbps : 0;
      const pct = maxBw > 0 ? Math.min(100, Math.max(mbps > 0 ? 4 : 0, Math.round((mbps / maxBw) * 100))) : 0;
      const camObj =
        camerasStore.cameras.find(
          (c) => !c.parent_camera_id && (`cam${c.id}` === s.name || c.stream_path === s.name)
        ) || camerasStore.cameras.find((c) => `cam${c.id}` === s.name || c.stream_path === s.name);
      return {
        id: s.name,
        name: getOriginalCameraName(camObj?.name || s.name),
        pct: `${pct}%`,
        mbps: mbps.toFixed(2),
      };
    });
  }
  return [];
});

function normalizeCodec(raw?: string): string {
  if (!raw) return "H.264";
  const c = raw.trim().toUpperCase();
  if (c === "H264" || c === "H.264" || c === "AVC" || c === "AVC1") return "H.264";
  if (c === "H265" || c === "H.265" || c === "HEVC" || c === "HVC1") return "H.265";
  if (c.includes("AV1") || c.includes("SVTAV1")) return "AV1";
  if (c === "MJPEG") return "MJPEG";
  return raw;
}

const cameraTableRows = computed(() => {
  const streams = telemetryStore.hwStats?.network?.streams || [];
  const physicalCameras = camerasStore.cameras.filter((cam) => !cam.parent_camera_id);
  if (physicalCameras.length > 0) {
    return physicalCameras.map((cam) => {
      const streamName = cam.stream_path || `cam${cam.id}`;
      const s = streams.find((it) => it.name === streamName);
      const res = s?.ready && s?.resolution && s.resolution !== "N/A" ? s.resolution : "—";
      const isLive = Boolean(s?.ready && s?.bitrateMbps != null && s.bitrateMbps > 0);
      const rawBitrateMbps = isLive ? (s?.bitrateMbps ?? 0) : 0;
      const originalName = getOriginalCameraName(cam.name);

      return {
        id: `cam${cam.id}`,
        name: originalName,
        isLive,
        bitrateMbps: isLive ? rawBitrateMbps.toFixed(2) : "0.00",
        bitrateKbps: isLive ? String(Math.round(rawBitrateMbps * 1024)) : "0",
        resolution: res,
        codec: normalizeCodec(s?.codec || "unknown"),
        receivedGb: s?.inboundBytes ? (s.inboundBytes / 1024 ** 3).toFixed(1) : "0.0",
      };
    });
  }
  return [];
});

const cur = ref<string>("gpu");

const metricTabs = computed(() => [
  { id: "cpu", label: t("hw.tabCpu"), defaultVal: "0.0", unit: "%", color: "var(--c-or)" },
  { id: "gpu", label: t("hw.tabGpu"), defaultVal: "0", unit: "%", color: "var(--c-nv)" },
  { id: "vram", label: t("hw.tabVram"), defaultVal: "0.00", unit: " GB", color: "var(--sky)" },
  { id: "bw", label: t("hw.tabBw"), defaultVal: "0.0", unit: " Mbps", color: "var(--iris)" },
]);

const chartContainerRef = ref<HTMLElement | null>(null);
const chartBigVal = ref<string>("");
const chartBigSub = ref<string>("");
const chartWidth = ref<number>(600);
const chartHeight = ref<number>(240);
const chartPadLeft = ref<number>(60);
const chartColor = ref<string>("var(--c-nv)");
const chartGridLines = ref<number[]>([]);
const chartPathD = ref<string>("");
const chartAreaD = ref<string>("");
const chartEndPoint = ref<[number, number]>([0, 0]);

// Catmull-Rom smooth curve generator with strict Y clamping to [minY, maxY]
const sm = (p: number[][], minY: number, maxY: number) => {
  const clampY = (val: number) => Math.max(minY, Math.min(maxY, val));
  if (p.length === 1) {
    const pt = p[0]!;
    return `M${pt[0]} ${clampY(pt[1]!)} L${pt[0]} ${clampY(pt[1]!)}`;
  }
  let d = `M${p[0]![0]} ${clampY(p[0]![1]!)}`;
  for (let i = 0; i < p.length - 1; i++) {
    const a = p[i - 1] || p[i]!;
    const b = p[i]!;
    const c = p[i + 1]!;
    const e = p[i + 2] || c;
    const tt = 0.13;
    const cp1x = (b[0]! + (c[0]! - a[0]!) * tt).toFixed(1);
    const cp1y = clampY(b[1]! + (c[1]! - a[1]!) * tt).toFixed(1);
    const cp2x = (c[0]! - (e[0]! - b[0]!) * tt).toFixed(1);
    const cp2y = clampY(c[1]! - (e[1]! - b[1]!) * tt).toFixed(1);
    d += `C${cp1x} ${cp1y} ${cp2x} ${cp2y} ${c[0]!.toFixed(1)} ${clampY(c[1]!).toFixed(1)}`;
  }
  return d;
};

const bwBars = computed(() => {
  const vals = telemetryStore.historyNet.length > 0 ? telemetryStore.historyNet : [0];
  const minV = Math.min(...vals, 0);
  const maxV = Math.max(...vals, 1);
  const range = maxV - minV || 1;
  return vals.map((val, i) => {
    const norm = Math.max(0, Math.min(1, (val - minV) / range));
    return {
      height: `${(18 + norm * 82).toFixed(1)}%`,
      delay: `${i * 18}ms`,
    };
  });
});

const currentScaleLabels = computed<string[]>(() => {
  if (cur.value === "cpu" || cur.value === "gpu") {
    return ["100%", "75%", "50%", "25%", "0%"];
  }
  if (cur.value === "vram") {
    const totalMb = Number(telemetryStore.hwStats?.vramTotalMb) || 0;
    if (totalMb <= 0) return ["—", "—", "—", "—", "—"];
    const gb = totalMb / 1024;
    return [gb, gb * 0.75, gb * 0.5, gb * 0.25, 0].map((value) =>
      value === 0 ? "0 GB" : `${value.toFixed(1)} GB`
    );
  }
  if (cur.value === "bw") {
    const rawMax = Math.max(...telemetryStore.historyNet, Number(totalIngestStr.value) || 0, 4);
    let maxScale = 5;
    if (rawMax <= 5) maxScale = 5;
    else if (rawMax <= 10) maxScale = 10;
    else if (rawMax <= 16) maxScale = 16;
    else if (rawMax <= 24) maxScale = 24;
    else if (rawMax <= 50) maxScale = 50;
    else maxScale = Math.ceil(rawMax / 10) * 10;

    return [
      `${maxScale} Mbps`,
      `${(maxScale * 0.75).toFixed(1)} Mbps`,
      `${(maxScale * 0.5).toFixed(1)} Mbps`,
      `${(maxScale * 0.25).toFixed(1)} Mbps`,
      "0 Mbps",
    ];
  }
  return ["100%", "75%", "50%", "25%", "0%"];
});

const getScaleLineY = (idx: number): number => {
  const padTop = 18;
  const plotH = 200;
  return Number((padTop + idx * (plotH / 4)).toFixed(1));
};

const renderChart = () => {
  const el = chartContainerRef.value;
  const w = el?.clientWidth || 600;
  const h = 240;
  const m = metricTabs.value.find((x) => x.id === cur.value) || metricTabs.value[1]!;

  let liveVal = m.defaultVal;
  if (cur.value === "cpu") liveVal = cpuPercentStr.value;
  if (cur.value === "gpu") liveVal = gpuUtilStr.value;
  if (cur.value === "vram") liveVal = vramUsedGbStr.value;
  if (cur.value === "bw") liveVal = totalIngestStr.value;

  chartBigVal.value = liveVal;
  if (cur.value === "vram") {
    chartBigSub.value = `/ ${vramTotalGbStr.value} GB · ${m.label}`;
  } else {
    chartBigSub.value = `${m.unit.trim()} · ${m.label}`;
  }

  const padLeft = 60;
  const padRight = 8;
  const padTop = 18;
  const padBottom = 22;
  const plotW = Math.max(10, w - padLeft - padRight);
  const plotH = h - padTop - padBottom;

  const minScale = 0;
  let maxScale = 100;
  if (cur.value === "vram") {
    const totalMb = Number(telemetryStore.hwStats?.vramTotalMb) || 0;
    maxScale = totalMb > 0 ? totalMb / 1024 : 1;
  } else if (cur.value === "bw") {
    const rawMax = Math.max(...telemetryStore.historyNet, Number(totalIngestStr.value) || 0, 4);
    if (rawMax <= 5) maxScale = 5;
    else if (rawMax <= 10) maxScale = 10;
    else if (rawMax <= 16) maxScale = 16;
    else if (rawMax <= 24) maxScale = 24;
    else if (rawMax <= 50) maxScale = 50;
    else maxScale = Math.ceil(rawMax / 10) * 10;
  }

  const lines: number[] = [];
  for (let i = 0; i < 5; i++) {
    lines.push(Number((padTop + i * (plotH / 4)).toFixed(1)));
  }
  chartWidth.value = w;
  chartHeight.value = h;
  chartPadLeft.value = padLeft;
  chartColor.value = m.color;
  chartGridLines.value = lines;

  const data =
    cur.value === "cpu"
      ? telemetryStore.historyCpu
      : cur.value === "gpu"
        ? telemetryStore.historyGpu
        : cur.value === "vram"
          ? telemetryStore.historyVram
          : telemetryStore.historyNet;

  if (!data || data.length === 0) {
    chartPathD.value = "";
    chartAreaD.value = "";
    return;
  }

  const baselineY = padTop + plotH;
  const p: number[][] =
    data.length === 1
      ? [
          [padLeft, Number((padTop + (1 - Math.max(0, Math.min(1, (data[0]! - minScale) / (maxScale - minScale)))) * plotH).toFixed(1))],
          [padLeft + plotW, Number((padTop + (1 - Math.max(0, Math.min(1, (data[0]! - minScale) / (maxScale - minScale)))) * plotH).toFixed(1))],
        ]
      : data.map((val, idx) => {
          const normVal = Math.max(0, Math.min(1, (val - minScale) / (maxScale - minScale)));
          const x = Number((padLeft + (idx / Math.max(1, data.length - 1)) * plotW).toFixed(1));
          const y = Number((padTop + (1 - normVal) * plotH).toFixed(1));
          return [x, y];
        });

  const l = sm(p, padTop, baselineY);
  const e = p[p.length - 1]!;

  chartPathD.value = l;
  chartAreaD.value = `${l} L${e[0]} ${baselineY} L${p[0]![0]} ${baselineY} Z`;
  chartEndPoint.value = [e[0]!, e[1]!];
};

const setCur = (k: string) => {
  cur.value = k;
  renderChart();
};

const updateTelemetryAndChart = async () => {
  if (isUnmounted || pollInFlight) return;
  if (typeof document !== "undefined" && document.hidden) return;
  pollInFlight = true;
  try {
    await telemetryStore.fetchStats();
  } catch {
    // Poll errors are handled without interrupting future telemetry ticks
  } finally {
    pollInFlight = false;
  }
  if (!isUnmounted) {
    renderChart();
  }
};

let resizeObs: ResizeObserver | null = null;

const startPolling = () => {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(updateTelemetryAndChart, 2000);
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
    void updateTelemetryAndChart();
    startPolling();
  }
};

onMounted(() => {
  isUnmounted = false;
  updateClock();

  nextTick(() => {
    if (isUnmounted) return;
    lastObservedChartWidth = chartContainerRef.value?.clientWidth ?? 0;
    renderChart();
    if (chartContainerRef.value && typeof ResizeObserver !== "undefined") {
      resizeObs = new ResizeObserver((entries) => {
        if (isUnmounted) return;
        const observed = entries[0]?.contentRect?.width;
        const nextWidth =
          typeof observed === "number" && observed > 0
            ? Math.round(observed)
            : chartContainerRef.value?.clientWidth ?? 0;
        if (nextWidth === lastObservedChartWidth) return;
        lastObservedChartWidth = nextWidth;
        renderChart();
      });
      resizeObs.observe(chartContainerRef.value);
    }
  });

  void camerasStore.fetchCameras();
  void updateTelemetryAndChart();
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
  if (resizeObs) {
    resizeObs.disconnect();
    resizeObs = null;
  }
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
});

watch(
  () => [liveServerClock.value, activeTimezone.value, authStore.user?.username],
  () => {
    updateClock();
  }
);

watch(
  () => locale.value,
  () => {
    updateClock();
    renderChart();
  }
);
</script>

<style scoped>
.hw-view {
  min-width: 0;
  width: 100%;
  padding: 24px clamp(16px, 2vw, 32px) 48px;
}

.dot.ok {
  background: var(--good);
}

.dot.warn {
  background: var(--warn);
}

.dot.crit {
  background: var(--crit);
}

.dot.off {
  background: var(--mu);
  box-shadow: none;
}

.hero h2 {
  font-size: var(--fs-2xl);
  letter-spacing: -.02em;
  line-height: 1.2;
  font-weight: 600;
  margin: 6px 0 8px;
}

.hero p {
  color: var(--mu);
  max-width: 60ch;
}

.acts {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin: 16px 0 24px;
}

.pill.off {
  background: var(--well);
  color: var(--mu);
}

.cam {
  display: grid;
  grid-template-columns: auto 1fr auto;
  gap: 4px 10px;
  align-items: center;
  font-size: var(--fs-sm);
  margin-top: 8px;
}

.cam > div {
  height: 6px;
  border-radius: 99px;
  background: var(--well);
  overflow: hidden;
}

.cam > div b {
  display: block;
  height: 100%;
  background: var(--iris);
  border-radius: 99px;
}

.ring-svg {
  width: 76px;
  height: 76px;
  transform: rotate(-90deg);
  flex-shrink: 0;
}

.ring-track {
  fill: none;
  stroke-width: 9;
}

.ring-track.ink {
  stroke: rgba(0, 0, 0, 0.16);
}

.ring-track.acc {
  stroke: rgba(255, 255, 255, 0.18);
}

.ring-arc {
  fill: none;
  stroke-width: 9;
  stroke-linecap: round;
  transition: stroke-dashoffset 0.35s var(--ease);
}

.ring-arc.ink {
  stroke: #111111;
}

.ring-arc.acc {
  stroke: #6ba5ed;
}

.st .val-box {
  min-height: 62px;
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
}

.st .big:not(.u) {
  font-size: 56px;
  line-height: 1;
  letter-spacing: -0.04em;
  display: inline-flex;
  align-items: baseline;
}

.st .big:not(.u) small {
  font-size: 22px;
  margin-left: 4px;
}

.st .big.u {
  font-size: var(--fs-3xl);
  line-height: 1.05;
  display: flex;
  flex-direction: column;
}

.st .big.u small {
  display: block;
  margin: 4px 0 0;
  color: inherit;
  opacity: 0.78;
}

#ch {
  height: 240px;
  margin-top: 8px;
}

.cw {
  position: relative;
  width: 100%;
  height: 240px;
}

.scale-y {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 52px;
  pointer-events: none;
  z-index: 2;
}

.scale-y span {
  position: absolute;
  left: 0;
  transform: translateY(-50%);
  color: var(--fa);
  font-size: 12px;
  font-weight: 500;
}

.ax {
  display: flex;
  justify-content: space-between;
  color: var(--fa);
  font-size: 12px;
  font-weight: 500;
  margin-top: 10px;
  padding-left: 52px;
  padding-right: 8px;
}

.col {
  display: grid;
  grid-template-rows: 1fr 1fr;
  gap: 16px;
}

.col .card {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
}

.ram-body,
.cpu-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  flex: 1;
  justify-content: center;
}

.ram-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ram-hd {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.ram-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--tx);
}

.os-ico {
  width: 15px;
  height: 15px;
  flex-shrink: 0;
}

.os-ico.win {
  color: var(--iris);
}

.os-ico.wsl {
  color: var(--teal);
}

.ram-meta {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
}

.ram-pct {
  font-size: 14px;
  font-weight: 700;
}

.ram-dim,
.mt {
  font-size: 12px;
  color: var(--mu);
}

.m.win b {
  background: var(--iris);
}

.m.wsl b {
  background: var(--teal);
}

.cpu-meta {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
}

.cpu-meta .th {
  font-size: 11px;
  color: #111111;
  opacity: 1;
}

.card.cpu {
  background: var(--orange);
  color: var(--on-fill);
}

.cpu .ico {
  background: rgba(0, 0, 0, 0.12);
  box-shadow: none;
}

.cpu .m {
  background: rgba(0, 0, 0, 0.16);
}

.cpu .m b {
  background: #111111;
}

.cpu .mt,
.cpu .nt,
.cpu .big small {
  color: #111111;
  opacity: 1;
}

.tw {
  overflow-x: auto;
  margin: 0 -8px;
}

table {
  width: 100%;
  border-collapse: collapse;
  min-width: 620px;
}

th {
  text-align: left;
  font-size: 12px;
  color: var(--mu);
  font-weight: 600;
  padding: 8px 12px;
}

td {
  padding: 14px 12px;
  border-top: 1px solid var(--line);
  font-weight: 600;
}

tbody tr:hover {
  background: var(--well);
}

td em {
  font-style: normal;
  color: var(--mu);
  font-weight: 500;
  font-size: 12px;
  margin-left: 6px;
}

td.n b {
  display: block;
  font-weight: 700;
}

td.n em {
  margin: 0;
}

@media (max-width: 1100px) {
  .col {
    grid-template-rows: auto auto;
  }
}

@media (max-width: 560px) {
  .ch.w {
    flex-wrap: wrap;
  }
  .ch.w .seg {
    order: 3;
    width: 100%;
  }
  .leg {
    grid-template-columns: repeat(2, 1fr);
  }
}
</style>

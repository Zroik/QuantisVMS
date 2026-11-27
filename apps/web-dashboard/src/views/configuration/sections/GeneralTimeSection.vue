<template>
  <section class="cfg-sec cfg-paired">
    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.general.cardTitle") }}</h2>
          <p>{{ i18n.t("cfg.general.cardDesc") }}</p>
        </div>
        <Badge variant="success">{{ i18n.t("cfg.ownership.liveRuntime") }}</Badge>
      </div>

      <div class="q-two-col">
        <div class="q-field">
          <label for="cfg-instance-name">{{ i18n.t("cfg.general.instanceName") }}</label>
          <input id="cfg-instance-name" v-model="draft.general.instanceName" type="text" class="q-input" maxlength="100" />
        </div>

        <div class="q-field">
          <label for="cfg-location">{{ i18n.t("cfg.general.location") }}</label>
          <input id="cfg-location" v-model="draft.general.location" type="text" class="q-input" maxlength="200" />
        </div>

        <div class="q-field">
          <label for="cfg-timezone">{{ i18n.t("cfg.general.timezone") }}</label>
          <select id="cfg-timezone" v-model="draft.general.timezone" class="q-select">
            <option value="Asia/Jakarta">Asia/Jakarta (WIB, UTC+7)</option>
            <option value="Asia/Makassar">Asia/Makassar (WITA, UTC+8)</option>
            <option value="Asia/Jayapura">Asia/Jayapura (WIT, UTC+9)</option>
            <option value="UTC">{{ i18n.t("cfg.general.tzUtc") }}</option>
            <option value="Asia/Singapore">Asia/Singapore (UTC+8)</option>
            <option value="Europe/London">Europe/London</option>
            <option value="America/New_York">America/New_York</option>
          </select>
        </div>

        <div class="q-field">
          <label for="cfg-language">{{ i18n.t("cfg.general.language") }}</label>
          <select id="cfg-language" v-model="draft.general.language" class="q-select" @change="onLocaleChange">
            <option value="id">{{ i18n.t("cfg.general.langId") }}</option>
            <option value="en">{{ i18n.t("cfg.general.langEn") }}</option>
          </select>
        </div>

        <div class="q-field">
          <label for="cfg-theme">{{ i18n.t("cfg.general.theme") }}</label>
          <select id="cfg-theme" v-model="draft.general.theme" class="q-select" @change="onThemeChange">
            <option value="dark">{{ i18n.t("cfg.general.themeDark") }}</option>
            <option value="light">{{ i18n.t("cfg.general.themeLight") }}</option>
            <option value="system">{{ i18n.t("cfg.general.themeSystem") }}</option>
          </select>
        </div>

        <div class="q-field">
          <label for="cfg-ntp">{{ i18n.t("cfg.general.ntpServer") }}</label>
          <input id="cfg-ntp" v-model="draft.general.ntpServer" type="text" class="q-input mono" maxlength="100" />
        </div>
      </div>
    </article>

    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.general.ntpProbeTitle") }}</h2>
          <p>{{ i18n.t("cfg.general.ntpProbeDesc") }}</p>
        </div>
        <span class="pill iris mono">{{ liveServerClock }}</span>
      </div>

      <div class="q-action-bar">
        <div class="q-action-meta">
          <span class="mono">{{ draft.general.ntpServer }}</span>
          <small>{{ i18n.t("cfg.general.immediateActionNote") }}</small>
        </div>
        <button type="button" class="btn o" :disabled="probing" @click="runNtpProbe">
          {{ probing ? i18n.t("cfg.general.probingNtp") : i18n.t("cfg.general.testNtpBtn") }}
        </button>
      </div>

      <div v-if="ntpResult" class="q-probe-wrap">
        <p class="q-probe-banner" role="status">{{ i18n.t("cfg.general.ntpProbeReadOnlyBanner") }}</p>
        <div class="q-probe-res ok">
          <div class="q-stat">
            <small>{{ i18n.t("cfg.general.stratum") }}</small>
            <b class="mono">{{ ntpResult.stratum }}</b>
          </div>
          <div class="q-stat">
            <small>{{ i18n.t("cfg.general.clockOffset") }}</small>
            <b class="mono">{{ ntpResult.offsetMs >= 0 ? `+${ntpResult.offsetMs}` : ntpResult.offsetMs }} ms</b>
          </div>
          <div class="q-stat">
            <small>{{ i18n.t("cfg.general.rtt") }}</small>
            <b class="mono">{{ ntpResult.rttMs }} ms</b>
          </div>
          <div class="q-stat">
            <small>{{ i18n.t("cfg.general.ntpUtc") }}</small>
            <b class="mono">{{ formatDateTime(ntpResult.serverUtcIso) }}</b>
          </div>
        </div>
      </div>
      <p v-if="ntpError" class="q-probe-err" role="alert">{{ ntpError }}</p>
    </article>
  </section>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import Badge from "../../../components/ui/Badge.vue";
import { useI18n, type SupportedLocale } from "../../../i18n/index.js";
import { useSystemConfig } from "../../../modules/config/useSystemConfig.js";
import { useDateTimeFormat } from "../../../modules/datetime/useDateTimeFormat.js";
import { apiClient } from "../../../services/apiClient.js";
import { useThemeStore } from "../../../stores/theme.js";

const i18n = useI18n();
const themeStore = useThemeStore();
const { draft } = useSystemConfig();
const { liveServerClock, formatDateTime } = useDateTimeFormat();

const probing = ref(false);
const ntpError = ref("");
const ntpResult = ref<{
  mode?: string;
  clockAdjusted?: boolean;
  stratum: number;
  offsetMs: number;
  rttMs: number;
  serverUtcIso: string;
} | null>(null);

watch(
  () => draft.value.general.ntpServer,
  () => {
    ntpResult.value = null;
    ntpError.value = "";
  }
);

function onLocaleChange(): void {
  const loc = draft.value.general.language as SupportedLocale;
  if (loc === "id" || loc === "en") {
    i18n.setLocale(loc);
  }
}

function onThemeChange(): void {
  const t = draft.value.general.theme;
  if (t === "dark" || t === "light") {
    themeStore.applyTheme(t);
  }
}

async function runNtpProbe(): Promise<void> {
  probing.value = true;
  ntpError.value = "";
  ntpResult.value = null;
  try {
    const res = await apiClient.request<{
      mode?: string;
      clockAdjusted?: boolean;
      stratum: number;
      offsetMs: number;
      rttMs: number;
      serverUtcIso: string;
    }>("/api/config/test-ntp", {
      method: "POST",
      body: { server: draft.value.general.ntpServer },
    });
    ntpResult.value = {
      ...res,
      mode: res.mode ?? "diagnostic_probe",
      clockAdjusted: res.clockAdjusted ?? false,
    };
  } catch (err: any) {
    ntpError.value = err?.message || i18n.t("cfg.general.ntpFailed");
  } finally {
    probing.value = false;
  }
}
</script>

<style scoped>
.cfg-sec { display: grid; gap: 16px; }
.q-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr)); gap: 14px; }
.q-field { display: grid; gap: 5px; }
.q-field label { font-size: var(--fs-xs); font-weight: 600; color: var(--mu); }
.q-input { width: 100%; min-height: 44px; padding: 0 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--raised); color: var(--tx); font: inherit; }
.q-action-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 14px; border-radius: 14px; border: 1px solid var(--line); background: var(--raised); }
.q-action-meta { display: grid; gap: 2px; }
.q-action-meta small { font-size: var(--fs-xs); color: var(--mu); }
.q-probe-wrap { margin-top: 12px; display: grid; gap: 8px; }
.q-probe-banner { font-size: var(--fs-xs); font-weight: 600; color: var(--mu); padding: 8px 12px; border-radius: 10px; border: 1px solid var(--line); background: var(--well); }
.q-probe-res { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; padding: 12px 14px; border-radius: 14px; border: 1px solid var(--line); background: var(--raised); }
.q-stat { display: grid; gap: 2px; }
.q-stat small { font-size: var(--fs-xs); color: var(--mu); }
.q-probe-err { margin-top: 10px; color: var(--crit); font-size: var(--fs-sm); font-weight: 600; }
.btn { min-height: 44px; }
</style>

<template>
  <section class="cfg-sec cfg-paired">
    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="3" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.recording.cardTitle") }}</h2>
          <p>{{ i18n.t("cfg.recording.cardDesc") }}</p>
        </div>
        <div class="q-own-group">
          <Badge variant="default">{{ i18n.t("cfg.ownership.nextJob") }}</Badge>
          <Badge variant="success">{{ i18n.t("cfg.ownership.liveRuntime") }}</Badge>
        </div>
      </div>

      <div class="q-two-col">
        <div class="q-field">
          <label for="rec-preset">{{ i18n.t("cfg.recording.segmentPreset") }}</label>
          <select id="rec-preset" v-model="draft.recording.durationPreset" class="q-select" @change="onPresetChange">
            <option value="10">10 {{ i18n.t("cfg.recording.minutes") }}</option>
            <option value="30">30 {{ i18n.t("cfg.recording.minutes") }}</option>
            <option value="60">60 {{ i18n.t("cfg.recording.minutes") }}</option>
            <option value="120">120 {{ i18n.t("cfg.recording.minutes") }}</option>
            <option value="custom">{{ i18n.t("cfg.recording.customPreset") }}</option>
          </select>
        </div>

        <div class="q-field">
          <label for="rec-minutes">{{ i18n.t("cfg.recording.segmentDurationMin") }}</label>
          <input
            id="rec-minutes"
            v-model.number="draft.recording.segmentDurationMin"
            type="number"
            min="1"
            max="1440"
            class="q-input mono"
          />
        </div>

        <div class="q-field">
          <label for="snap-fmt">{{ i18n.t("cfg.recording.snapshotFormat") }}</label>
          <select id="snap-fmt" v-model="draft.recording.snapshotFormat" class="q-select">
            <option value="jpeg">JPEG</option>
            <option value="png">PNG</option>
            <option value="webp">WebP</option>
          </select>
        </div>

        <div class="q-field">
          <label for="snap-qual">{{ i18n.t("cfg.recording.snapshotQuality") }} ({{ draft.recording.snapshotQuality }}%)</label>
          <Slider
            id="snap-qual"
            v-model="draft.recording.snapshotQuality"
            :min="10"
            :max="100"
            :step="5"
            :aria-label="i18n.t('cfg.recording.snapshotQuality')"
          />
        </div>
      </div>

      <div class="q-switches">
        <div class="q-switch-row">
          <div>
            <b>{{ i18n.t("cfg.recording.clockAligned") }}</b>
            <small>{{ i18n.t("cfg.recording.clockAlignedDesc") }}</small>
          </div>
          <Switch v-model="draft.recording.clockAligned" :aria-label="i18n.t('cfg.recording.clockAligned')" />
        </div>

        <div class="q-switch-row">
          <div>
            <b>{{ i18n.t("cfg.recording.autoConsolidate") }}</b>
            <small>{{ i18n.t("cfg.recording.autoConsolidateDesc") }}</small>
          </div>
          <Switch v-model="draft.recording.autoConsolidateHourly" :aria-label="i18n.t('cfg.recording.autoConsolidate')" />
        </div>

        <div class="q-switch-row">
          <div>
            <b>{{ i18n.t("cfg.recording.snapshotOverlay") }}</b>
            <small>{{ i18n.t("cfg.recording.snapshotOverlayDesc") }}</small>
          </div>
          <Switch v-model="draft.recording.snapshotOverlay" :aria-label="i18n.t('cfg.recording.snapshotOverlay')" />
        </div>
      </div>
    </article>

    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M5 12.55a11 11 0 0 1 14.08 0M1.42 9a16 16 0 0 1 21.16 0M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.streaming.cardTitle") }}</h2>
          <p>{{ i18n.t("cfg.streaming.cardDesc") }}</p>
        </div>
        <Badge variant="success">{{ i18n.t("cfg.ownership.liveRuntime") }}</Badge>
      </div>

      <div class="q-two-col">
        <div class="q-field">
          <label for="stream-transport">{{ i18n.t("cfg.streaming.defaultTransport") }}</label>
          <select
            id="stream-transport"
            v-model="draft.camera_streaming.defaultTransport"
            class="q-select"
            aria-describedby="stream-transport-hint"
          >
            <option value="tcp">{{ i18n.t("cfg.streaming.transportTcp") }}</option>
          </select>
          <small id="stream-transport-hint" class="q-hint">
            {{ i18n.t("cfg.streaming.transportTcpHint") }}
          </small>
          <small v-if="coercedFromUdp" class="q-warn-note" role="status">
            {{ i18n.t("cfg.streaming.transportUdpCoerced") }}
          </small>
        </div>

        <div class="q-field">
          <label for="stream-stun">{{ i18n.t("cfg.streaming.stunServer") }}</label>
          <input id="stream-stun" v-model="draft.camera_streaming.stunServer" type="text" class="q-input mono" />
        </div>

        <div class="q-field">
          <label for="net-conn-timeout">{{ i18n.t("cfg.streaming.connectTimeoutMs") }}</label>
          <input id="net-conn-timeout" v-model.number="draft.network.rtspConnectTimeoutMs" type="number" min="500" max="60000" class="q-input mono" />
        </div>

        <div class="q-field">
          <label for="net-read-timeout">{{ i18n.t("cfg.streaming.readTimeoutMs") }}</label>
          <input id="net-read-timeout" v-model.number="draft.network.rtspReadTimeoutMs" type="number" min="1000" max="120000" class="q-input mono" />
        </div>
      </div>

      <div class="q-field q-mt">
        <label for="net-cors">{{ i18n.t("cfg.streaming.allowedCors") }}</label>
        <input
          id="net-cors"
          :value="draft.network.allowedCors.join(', ')"
          type="text"
          class="q-input mono"
          @change="onCorsChange(($event.target as HTMLInputElement).value)"
        />
      </div>

      <div class="q-deploy-strip">
        <div class="q-deploy-head">
          <b>{{ i18n.t("cfg.ownership.portsTitle") }}</b>
          <Badge variant="secondary">{{ i18n.t("cfg.ownership.deploymentManaged") }}</Badge>
        </div>
        <small>{{ i18n.t("cfg.ownership.portsDesc") }}</small>
        <div class="q-port-grid mono tabular-nums">
          <span>HTTP: {{ draft.network.httpPort }}</span>
          <span>API: {{ draft.network.apiPort }}</span>
          <span>RTSP: {{ draft.network.rtspPort }}</span>
          <span>WHEP: {{ draft.network.whepPort }}</span>
          <span>HLS: {{ draft.network.hlsPort }}</span>
        </div>
      </div>
    </article>
  </section>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import Badge from "../../../components/ui/Badge.vue";
import Slider from "../../../components/ui/Slider.vue";
import Switch from "../../../components/ui/Switch.vue";
import { useI18n } from "../../../i18n/index.js";
import { useSystemConfig } from "../../../modules/config/useSystemConfig.js";

const i18n = useI18n();
const { draft } = useSystemConfig();
const coercedFromUdp = ref(false);

watch(
  () => draft.value.camera_streaming.defaultTransport,
  (transport) => {
    if (transport !== "tcp") {
      if (transport === "udp") {
        coercedFromUdp.value = true;
      }
      draft.value.camera_streaming.defaultTransport = "tcp";
    }
  },
  { immediate: true }
);

function onPresetChange(): void {
  const n = Number(draft.value.recording.durationPreset);
  if (Number.isFinite(n) && n > 0) {
    draft.value.recording.segmentDurationMin = n;
  }
}

function onCorsChange(raw: string): void {
  draft.value.network.allowedCors = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
</script>

<style scoped>
.cfg-sec { display: grid; gap: 16px; }
.q-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 14px; }
.q-field { display: grid; gap: 6px; align-content: start; min-width: 0; }
.q-field label { font-size: var(--fs-xs); font-weight: 600; color: var(--mu); }
.q-input { width: 100%; min-height: 44px; padding: 0 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--raised); color: var(--tx); font: inherit; }
.q-hint { font-size: var(--fs-xs); color: var(--mu); }
.q-warn-note { font-size: var(--fs-xs); color: var(--warn); font-weight: 600; }
.q-switches { margin-top: 14px; display: grid; gap: 10px; }
.q-switch-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 12px 14px; border-radius: 14px; border: 1px solid var(--line); background: var(--raised); }
.q-switch-row b { display: block; font-size: var(--fs-md); font-weight: 600; }
.q-switch-row small { display: block; font-size: var(--fs-xs); color: var(--mu); }
.q-mt { margin-top: 14px; }
.q-own-group { display: flex; flex-wrap: wrap; gap: 6px; }
.q-deploy-strip { margin-top: 14px; padding: 12px 14px; border-radius: 14px; border: 1px solid var(--line); background: var(--raised); display: grid; gap: 6px; }
.q-deploy-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: var(--fs-sm); }
.q-deploy-strip small { font-size: var(--fs-xs); color: var(--mu); }
.q-port-grid { display: flex; flex-wrap: wrap; gap: 12px; font-size: var(--fs-xs); color: var(--tx); }
</style>

<template>
  <section class="cfg-sec">
    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="2" /><path d="M9 9h6v6H9zM9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 15h3M1 9h3M1 15h3" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.compression.cardTitle") }}</h2>
          <p>{{ i18n.t("cfg.compression.cardDesc") }}</p>
        </div>
        <div class="q-own-group">
          <Badge variant="default">{{ i18n.t("cfg.ownership.nextJob") }}</Badge>
          <span :class="['pill', gpuEncoderSelected ? '' : 'warn']">
            {{ gpuEncoderSelected ? i18n.t("cfg.compression.nvencActiveBadge") : i18n.t("cfg.compression.cpuModeBadge") }}
          </span>
        </div>
      </div>

      <div class="q-two-col">
        <div class="q-field">
          <label for="comp-encoder">{{ i18n.t("cfg.compression.preferredEncoder") }}</label>
          <select
            id="comp-encoder"
            :value="draft.compression.preferredEncoder"
            class="q-select"
            @change="setPreferredEncoder(($event.target as HTMLSelectElement).value as EncoderId)"
          >
            <option value="av1_nvenc">{{ i18n.t("cfg.compression.encAv1Nvenc") }}</option>
            <option value="hevc_nvenc">{{ i18n.t("cfg.compression.encHevcNvenc") }}</option>
            <option value="libx265">{{ i18n.t("cfg.compression.encX265") }}</option>
            <option value="libsvtav1">{{ i18n.t("cfg.compression.encSvtAv1") }}</option>
          </select>
        </div>

        <div class="q-field">
          <label for="comp-preset">{{ i18n.t("cfg.compression.encoderPreset") }}</label>
          <select id="comp-preset" v-model="draft.compression.encoderPreset" class="q-select mono">
            <option v-for="opt in presetOptions" :key="opt.value" :value="opt.value">
              {{ opt.value }} · {{ i18n.t(opt.labelKey) }}
            </option>
          </select>
        </div>

        <div class="q-field">
          <label for="comp-pixfmt">{{ i18n.t("cfg.compression.pixelFormat") }}</label>
          <select id="comp-pixfmt" v-model="draft.compression.pixelFormat" class="q-select">
            <option value="nv12">{{ i18n.t("cfg.compression.pixNv12") }}</option>
            <option value="p010le">{{ i18n.t("cfg.compression.pixP010") }}</option>
          </select>
          <small class="q-hint">{{ i18n.t("cfg.compression.probe8BitNote") }}</small>
        </div>

        <div class="q-field">
          <label for="comp-vmaf-backend">{{ i18n.t("cfg.compression.vmafBackend") }}</label>
          <select id="comp-vmaf-backend" v-model="draft.compression.vmafBackend" class="q-select">
            <option value="cuda">{{ i18n.t("cfg.compression.backendCuda") }}</option>
            <option value="cpu">{{ i18n.t("cfg.compression.backendCpu") }}</option>
          </select>
        </div>

        <div class="q-field">
          <div class="q-label-row">
            <label for="comp-vmaf-mean">{{ i18n.t("cfg.compression.targetVmafMean") }}</label>
            <input
              id="comp-vmaf-mean"
              v-model.number="draft.compression.targetVmafMean"
              type="number"
              min="50"
              max="99"
              step="0.5"
              class="q-num-box mono"
            />
          </div>
          <Slider
            v-model="draft.compression.targetVmafMean"
            :min="50"
            :max="99"
            :step="0.5"
            :aria-label="i18n.t('cfg.compression.targetVmafMean')"
          />
        </div>

        <div class="q-field">
          <div class="q-label-row">
            <label for="comp-vmaf-p25">{{ i18n.t("cfg.compression.targetVmafP25") }}</label>
            <input
              id="comp-vmaf-p25"
              v-model.number="draft.compression.targetVmafP25"
              type="number"
              min="40"
              max="99"
              step="0.5"
              class="q-num-box mono"
              :aria-invalid="Boolean(validationErrors['compression.targetVmafP25'])"
              :aria-describedby="validationErrors['compression.targetVmafP25'] ? 'comp-vmaf-err' : undefined"
            />
          </div>
          <Slider
            v-model="draft.compression.targetVmafP25"
            :min="40"
            :max="99"
            :step="0.5"
            :aria-label="i18n.t('cfg.compression.targetVmafP25')"
          />
        </div>

        <div class="q-field">
          <label for="comp-delay">{{ i18n.t("cfg.compression.delayHours") }}</label>
          <input
            id="comp-delay"
            v-model.number="draft.compression.compressionDelayHours"
            type="number"
            min="0"
            max="720"
            step="1"
            class="q-input mono"
          />
          <small class="q-hint">{{ i18n.t("cfg.compression.delayHint") }}</small>
        </div>

        <div class="q-field">
          <label for="perf-workers">{{ i18n.t("cfg.compression.transcodeWorkers") }}</label>
          <input
            id="perf-workers"
            v-model.number="draft.performance.transcodeWorkers"
            type="number"
            min="1"
            max="16"
            class="q-input mono"
          />
        </div>
      </div>

      <p v-if="validationErrors['compression.targetVmafP25']" id="comp-vmaf-err" class="q-err" role="alert">
        {{ i18n.t(validationErrors["compression.targetVmafP25"]) }}
      </p>

      <div class="q-policy-banner">
        <b>{{ i18n.t("cfg.compression.queuePolicyTitle") }}</b>
        <span>{{ i18n.t("cfg.compression.queuePolicyDesc") }}</span>
      </div>

      <div class="q-deploy-strip">
        <div class="q-deploy-head">
          <span>{{ i18n.t("cfg.ownership.gpuCapLabel") }}: <b class="mono tabular-nums">{{ draft.performance.gpuVramCapMb }} MB</b></span>
          <Badge variant="secondary">{{ i18n.t("cfg.ownership.deploymentManaged") }}</Badge>
        </div>
        <small>{{ i18n.t("cfg.ownership.gpuCapHint") }}</small>
      </div>
    </article>

    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M12 2a4 4 0 0 1 4 4v2a4 4 0 0 1-8 0V6a4 4 0 0 1 4-4zM6 14h12a4 4 0 0 1 4 4v2H2v-2a4 4 0 0 1 4-4z" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.ai.cardTitle") }}</h2>
          <p>{{ i18n.t("cfg.ai.cardDesc") }}</p>
        </div>
        <Badge variant="success">{{ i18n.t("cfg.ownership.liveRuntime") }}</Badge>
      </div>

      <div class="q-two-col">
        <div class="q-field">
          <div class="q-label-row">
            <label for="ai-fps">{{ i18n.t("cfg.ai.inferenceFps") }}</label>
            <input id="ai-fps" v-model.number="draft.ai_engine.inferenceFps" type="number" min="1" max="60" class="q-num-box mono" />
          </div>
          <Slider v-model="draft.ai_engine.inferenceFps" :min="1" :max="30" :step="1" :aria-label="i18n.t('cfg.ai.inferenceFps')" />
        </div>

        <div class="q-field">
          <div class="q-label-row">
            <label for="ai-conf">{{ i18n.t("cfg.ai.confidenceThreshold") }}</label>
            <input
              id="ai-conf"
              v-model.number="draft.ai_engine.confidenceThreshold"
              type="number"
              min="0.05"
              max="0.95"
              step="0.05"
              class="q-num-box mono"
              :aria-invalid="Boolean(validationErrors['ai_engine.confidenceThreshold'])"
              :aria-describedby="validationErrors['ai_engine.confidenceThreshold'] ? 'ai-conf-err' : undefined"
            />
          </div>
          <Slider
            v-model="draft.ai_engine.confidenceThreshold"
            :min="0.05"
            :max="0.95"
            :step="0.05"
            :aria-label="i18n.t('cfg.ai.confidenceThreshold')"
          />
          <p
            v-if="validationErrors['ai_engine.confidenceThreshold']"
            id="ai-conf-err"
            class="q-err"
            role="alert"
          >
            {{ i18n.t(validationErrors['ai_engine.confidenceThreshold']) }}
          </p>
        </div>
      </div>

      <div class="q-weights-grid">
        <div v-for="wKey in weightKeys" :key="wKey" class="q-field">
          <label :for="`ai-weight-${wKey}`">{{ i18n.t(`cfg.ai.weight_${wKey}`) }}</label>
          <input
            :id="`ai-weight-${wKey}`"
            v-model.number="draft.ai_engine.weights[wKey]"
            type="number"
            min="0"
            max="10"
            step="0.5"
            class="q-input mono"
          />
        </div>
      </div>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";
import Badge from "../../../components/ui/Badge.vue";
import Slider from "../../../components/ui/Slider.vue";
import { useI18n } from "../../../i18n/index.js";
import {
  ENCODER_PRESET_OPTIONS,
  isGpuEncoder,
  type EncoderId,
} from "../../../modules/config/encoderPresets.js";
import { useSystemConfig } from "../../../modules/config/useSystemConfig.js";

const i18n = useI18n();
const { draft, validationErrors, setPreferredEncoder } = useSystemConfig();

const weightKeys = ["person", "vehicle", "pet", "other"] as const;
const gpuEncoderSelected = computed(() => isGpuEncoder(draft.value.compression.preferredEncoder));
const presetOptions = computed(() => {
  return ENCODER_PRESET_OPTIONS[draft.value.compression.preferredEncoder] || ENCODER_PRESET_OPTIONS.av1_nvenc;
});
</script>

<style scoped>
.cfg-sec { display: grid; gap: 16px; }
.q-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 14px; }
.q-weights-grid { margin-top: 14px; display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px; padding-top: 14px; border-top: 1px solid var(--line); }
.q-field { display: grid; gap: 6px; }
.q-field label { font-size: var(--fs-xs); font-weight: 600; color: var(--mu); }
.q-label-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.q-num-box { width: 78px; min-height: 36px; padding: 0 8px; border-radius: 8px; border: 1px solid var(--line); background: var(--raised); color: var(--tx); text-align: right; }
.q-input, .q-select { width: 100%; min-height: 44px; padding: 0 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--raised); color: var(--tx); font: inherit; }
.q-hint { font-size: var(--fs-xs); color: var(--mu); }
.q-policy-banner { margin-top: 14px; padding: 12px 14px; border-radius: 14px; border: 1px solid var(--line); background: var(--raised); display: grid; gap: 3px; font-size: var(--fs-sm); }
.q-policy-banner span { color: var(--mu); }
.q-own-group { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.q-deploy-strip { margin-top: 10px; padding: 12px 14px; border-radius: 14px; border: 1px solid var(--line); background: var(--raised); display: grid; gap: 4px; font-size: var(--fs-sm); }
.q-deploy-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.q-deploy-strip small { font-size: var(--fs-xs); color: var(--mu); }
.q-err { margin-top: 10px; color: var(--crit); font-size: var(--fs-sm); font-weight: 600; }
</style>

<template>
  <div class="camera-control-panel">
    <!-- Loading State -->
    <div v-if="loading" class="p-6 text-center text-sm text-zinc-600 dark:text-zinc-300">
      <div class="inline-block animate-spin rounded-full h-6 w-6 border-2 border-[#1d5bbf] border-t-transparent mb-2"></div>
      <p>{{ t('onvifCtrl.loading') }}</p>
    </div>

    <!-- Unsupported / No ONVIF State -->
    <div v-else-if="!supported" class="p-6 text-center">
      <div class="w-12 h-12 mx-auto mb-3 rounded-full bg-zinc-200 dark:bg-zinc-800 flex items-center justify-center text-zinc-600 dark:text-zinc-300">
        <svg class="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
        </svg>
      </div>
      <h3 class="text-sm font-semibold text-zinc-900 dark:text-zinc-100 mb-1">{{ t('onvifCtrl.unsupportedTitle') }}</h3>
      <p class="text-xs text-zinc-600 dark:text-zinc-300 mb-2">
        {{ t('onvifCtrl.unsupportedDesc') }}
      </p>
    </div>

    <!-- Active ONVIF Controls -->
    <div v-else class="space-y-4">
      <div
        v-if="statusBanner"
        :role="statusBanner.error ? 'alert' : 'status'"
        class="px-3 py-2 rounded-lg text-xs font-semibold border"
        :class="
          statusBanner.error
            ? 'bg-[#fdecea] dark:bg-[#451513] text-[#a61d17] dark:text-[#fecaca] border-[#f5c2c0] dark:border-[#732320]'
            : 'bg-[#e6f6ec] dark:bg-[#123822] text-[#165e32] dark:text-[#bbf7d0] border-[#b7e4c7] dark:border-[#1e5c38]'
        "
      >
        {{ statusBanner.text }}
      </div>

      <!-- Capability Badges Banner -->
      <div class="flex items-center justify-between p-3 rounded-xl bg-zinc-100 dark:bg-zinc-900/70 border border-zinc-200 dark:border-zinc-800 text-xs">
        <div class="flex items-center gap-2">
          <span class="inline-block w-2 h-2 rounded-full bg-[#1c743e] dark:bg-[#4cc380]"></span>
          <span class="font-semibold text-zinc-900 dark:text-zinc-100">{{ t('onvifCtrl.activeBadge') }}</span>
        </div>
        <div class="flex items-center gap-1.5">
          <Badge v-if="hasPtz" variant="default">PTZ</Badge>
          <Badge v-if="hasImaging" variant="warning">{{ t('onvifCtrl.imagingBadge') }}</Badge>
          <Badge variant="secondary">Profile S</Badge>
        </div>
      </div>

      <!-- SECTION 1: PTZ CONTROLLER -->
      <div v-if="hasPtz" class="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800">
        <div class="flex items-center justify-between mb-3">
          <div class="flex items-center gap-2">
            <svg class="w-4 h-4 text-[#1d5bbf] dark:text-[#6aa6ee]" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 2v20m10-10H2" />
            </svg>
            <h4 class="text-xs font-semibold uppercase tracking-wider text-zinc-800 dark:text-zinc-200">
              {{ t('onvifCtrl.ptzHeading') }}
            </h4>
          </div>
          <span class="text-[11px] text-zinc-600 dark:text-zinc-300 font-mono">{{ t('onvifCtrl.ptzHoldHint') }}</span>
        </div>

        <div class="flex flex-col items-center gap-4 py-2">
          <div class="ptz-grid">
            <button
              v-for="dir in dpadButtons"
              :key="dir.key"
              type="button"
              class="ptz-btn"
              :class="{ center: dir.isCenter }"
              :title="t(dir.labelKey)"
              :aria-label="t(dir.labelKey)"
              @pointerdown="dir.isCenter ? undefined : startPtz(dir.x, dir.y)"
              @pointerup="dir.isCenter ? undefined : handlePointerStop()"
              @pointerleave="dir.isCenter ? undefined : handlePointerLeave()"
              @pointercancel="dir.isCenter ? undefined : handlePointerStop()"
              @click="dir.isCenter ? stopPtz() : undefined"
              @blur="handlePointerStop"
              @keydown.enter.prevent="dir.isCenter ? stopPtz() : startPtz(dir.x, dir.y)"
              @keyup.enter="dir.isCenter ? undefined : handlePointerStop()"
              @keydown.space.prevent="dir.isCenter ? stopPtz() : startPtz(dir.x, dir.y)"
              @keyup.space="dir.isCenter ? undefined : handlePointerStop()"
            >
              <div v-if="dir.isCenter" class="w-2.5 h-2.5 rounded-full bg-[#1d5bbf] dark:bg-[#6aa6ee]"></div>
              <svg
                v-else
                class="w-4 h-4"
                :style="{ transform: `rotate(${dir.rotateDeg}deg)` }"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                aria-hidden="true"
              >
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 10l7-7m0 0l7 7m-7-7v18" />
              </svg>
            </button>
          </div>

          <!-- Zoom In / Zoom Out Controls -->
          <div class="flex items-center gap-3 w-full max-w-[240px]">
            <button
              type="button"
              class="flex-1 min-h-[44px] flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-xs font-semibold text-zinc-900 dark:text-zinc-100 border border-zinc-300 dark:border-zinc-700 transition"
              @pointerdown="startZoom(-0.5)"
              @pointerup="handlePointerStop"
              @pointerleave="handlePointerLeave"
              @pointercancel="handlePointerStop"
              @blur="handlePointerStop"
              @keydown.enter.prevent="startZoom(-0.5)"
              @keyup.enter="handlePointerStop"
              @keydown.space.prevent="startZoom(-0.5)"
              @keyup.space="handlePointerStop"
            >
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20 12H4" /></svg>
              {{ t('onvifCtrl.zoomOut') }}
            </button>
            <button
              type="button"
              class="flex-1 min-h-[44px] flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-xs font-semibold text-zinc-900 dark:text-zinc-100 border border-zinc-300 dark:border-zinc-700 transition"
              @pointerdown="startZoom(0.5)"
              @pointerup="handlePointerStop"
              @pointerleave="handlePointerLeave"
              @pointercancel="handlePointerStop"
              @blur="handlePointerStop"
              @keydown.enter.prevent="startZoom(0.5)"
              @keyup.enter="handlePointerStop"
              @keydown.space.prevent="startZoom(0.5)"
              @keyup.space="handlePointerStop"
            >
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4" /></svg>
              {{ t('onvifCtrl.zoomIn') }}
            </button>
          </div>
        </div>
      </div>

      <!-- SECTION 2: DAY / NIGHT IR CUT FILTER -->
      <div v-if="hasImaging" class="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800 space-y-3">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-2">
            <Moon class="w-4 h-4 text-[#8a3c00] dark:text-[#fed7aa]" aria-hidden="true" />
            <h4 class="text-xs font-semibold uppercase tracking-wider text-zinc-800 dark:text-zinc-200">
              {{ t('onvifCtrl.irCutHeading') }}
            </h4>
          </div>
          <span class="text-[11px] text-zinc-600 dark:text-zinc-300 font-mono">{{ imagingForm.irCutFilter }}</span>
        </div>

        <div
          class="grid grid-cols-3 gap-1.5 p-1 rounded-lg bg-zinc-200/70 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-800"
          role="radiogroup"
          :aria-label="t('onvifCtrl.irCutHeading')"
        >
          <button
            type="button"
            role="radio"
            :aria-checked="imagingForm.irCutFilter === 'AUTO'"
            :tabindex="imagingForm.irCutFilter === 'AUTO' ? 0 : -1"
            class="min-h-[38px] py-1.5 px-2 rounded text-xs font-semibold transition"
            :class="imagingForm.irCutFilter === 'AUTO' ? 'bg-[#1d5bbf] text-white' : 'text-zinc-700 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100'"
            @click="setIrCut('AUTO')"
          >
            {{ t('onvifCtrl.irAuto') }}
          </button>
          <button
            type="button"
            role="radio"
            :aria-checked="imagingForm.irCutFilter === 'ON'"
            :tabindex="imagingForm.irCutFilter === 'ON' ? 0 : -1"
            class="min-h-[38px] py-1.5 px-2 rounded text-xs font-semibold transition flex items-center justify-center gap-1.5"
            :class="imagingForm.irCutFilter === 'ON' ? 'bg-[#9e4800] text-white' : 'text-zinc-700 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100'"
            @click="setIrCut('ON')"
          >
            <Sun class="w-3.5 h-3.5" aria-hidden="true" />
            <span>{{ t('onvifCtrl.irDay') }}</span>
          </button>
          <button
            type="button"
            role="radio"
            :aria-checked="imagingForm.irCutFilter === 'OFF'"
            :tabindex="imagingForm.irCutFilter === 'OFF' ? 0 : -1"
            class="min-h-[38px] py-1.5 px-2 rounded text-xs font-semibold transition flex items-center justify-center gap-1.5"
            :class="imagingForm.irCutFilter === 'OFF' ? 'bg-[#1d5bbf] text-white' : 'text-zinc-700 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100'"
            @click="setIrCut('OFF')"
          >
            <Moon class="w-3.5 h-3.5" aria-hidden="true" />
            <span>{{ t('onvifCtrl.irNight') }}</span>
          </button>
        </div>
      </div>

      <!-- SECTION 3: IMAGE TUNING -->
      <div v-if="hasImaging" class="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800 space-y-3.5">
        <div class="flex items-center justify-between">
          <h4 class="text-xs font-semibold uppercase tracking-wider text-zinc-800 dark:text-zinc-200">
            {{ t('onvifCtrl.imagingHeading') }}
          </h4>
          <Button variant="default" size="sm" :loading="savingImaging" @click="saveImaging">
            {{ savingImaging ? t('onvifCtrl.applying') : t('onvifCtrl.apply') }}
          </Button>
        </div>

        <div class="space-y-1">
          <div class="flex items-center justify-between text-xs">
            <span class="text-zinc-700 dark:text-zinc-300">{{ t('onvifCtrl.brightness') }}</span>
            <span class="font-mono text-zinc-900 dark:text-zinc-100">{{ imagingForm.brightness }}</span>
          </div>
          <Slider v-model="imagingForm.brightness" :min="0" :max="100" :step="1" :aria-label="t('onvifCtrl.brightness')" />
        </div>

        <div class="space-y-1">
          <div class="flex items-center justify-between text-xs">
            <span class="text-zinc-700 dark:text-zinc-300">{{ t('onvifCtrl.contrast') }}</span>
            <span class="font-mono text-zinc-900 dark:text-zinc-100">{{ imagingForm.contrast }}</span>
          </div>
          <Slider v-model="imagingForm.contrast" :min="0" :max="100" :step="1" :aria-label="t('onvifCtrl.contrast')" />
        </div>

        <div class="space-y-1">
          <div class="flex items-center justify-between text-xs">
            <span class="text-zinc-700 dark:text-zinc-300">{{ t('onvifCtrl.saturation') }}</span>
            <span class="font-mono text-zinc-900 dark:text-zinc-100">{{ imagingForm.colorSaturation }}</span>
          </div>
          <Slider v-model="imagingForm.colorSaturation" :min="0" :max="100" :step="1" :aria-label="t('onvifCtrl.saturation')" />
        </div>

        <div class="space-y-1">
          <div class="flex items-center justify-between text-xs">
            <span class="text-zinc-700 dark:text-zinc-300">{{ t('onvifCtrl.sharpness') }}</span>
            <span class="font-mono text-zinc-900 dark:text-zinc-100">{{ imagingForm.sharpness }}</span>
          </div>
          <Slider v-model="imagingForm.sharpness" :min="0" :max="100" :step="1" :aria-label="t('onvifCtrl.sharpness')" />
        </div>

        <div class="flex items-center justify-between pt-1">
          <span class="text-xs text-zinc-700 dark:text-zinc-300">{{ t('onvifCtrl.wdr') }}</span>
          <Switch v-model="imagingForm.wdr" :aria-label="t('onvifCtrl.wdr')" />
        </div>
      </div>

      <!-- SECTION 4: HARDWARE REBOOT -->
      <div class="pt-1">
        <Button
          variant="destructive"
          class="w-full"
          :loading="isRebooting"
          @click="showRebootDialog = true"
        >
          {{ isRebooting ? t('onvifCtrl.rebooting') : t('onvifCtrl.rebootBtn') }}
        </Button>
      </div>
    </div>

    <ConfirmDialog
      :open="showRebootDialog"
      :title="t('onvifCtrl.rebootConfirmTitle')"
      :description="t('onvifCtrl.rebootConfirmDesc')"
      :confirm-label="t('onvifCtrl.rebootBtn')"
      :cancel-label="t('common.cancel')"
      destructive
      @confirm="executeReboot"
      @cancel="showRebootDialog = false"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, watch, onMounted, onUnmounted } from "vue";
import { Sun, Moon } from "lucide-vue-next";
import Badge from "./ui/Badge.vue";
import Button from "./ui/Button.vue";
import Slider from "./ui/Slider.vue";
import Switch from "./ui/Switch.vue";
import ConfirmDialog from "./ui/ConfirmDialog.vue";
import { apiClient } from "../services/apiClient.js";
import { useI18n } from "../i18n/index.js";

const apiFetch = (input: RequestInfo | URL, init?: RequestInit) => apiClient.rawFetch(input, init);

const props = defineProps<{
  cameraId: number;
}>();

const { t } = useI18n();

const loading = ref<boolean>(true);
const supported = ref<boolean>(false);
const hasPtz = ref<boolean>(false);
const hasImaging = ref<boolean>(false);
const savingImaging = ref<boolean>(false);
const isRebooting = ref<boolean>(false);
const isPtzActive = ref<boolean>(false);
const showRebootDialog = ref<boolean>(false);
const statusBanner = ref<{ text: string; error: boolean } | null>(null);

const dpadButtons = [
  { key: "upLeft", x: -0.6, y: 0.6, rotateDeg: -45, isCenter: false, labelKey: "onvifCtrl.dirUpLeft" },
  { key: "up", x: 0, y: 0.8, rotateDeg: 0, isCenter: false, labelKey: "onvifCtrl.dirUp" },
  { key: "upRight", x: 0.6, y: 0.6, rotateDeg: 45, isCenter: false, labelKey: "onvifCtrl.dirUpRight" },
  { key: "left", x: -0.8, y: 0, rotateDeg: -90, isCenter: false, labelKey: "onvifCtrl.dirLeft" },
  { key: "center", x: 0, y: 0, rotateDeg: 0, isCenter: true, labelKey: "onvifCtrl.dirStop" },
  { key: "right", x: 0.8, y: 0, rotateDeg: 90, isCenter: false, labelKey: "onvifCtrl.dirRight" },
  { key: "downLeft", x: -0.6, y: -0.6, rotateDeg: -135, isCenter: false, labelKey: "onvifCtrl.dirDownLeft" },
  { key: "down", x: 0, y: -0.8, rotateDeg: 180, isCenter: false, labelKey: "onvifCtrl.dirDown" },
  { key: "downRight", x: 0.6, y: -0.6, rotateDeg: 135, isCenter: false, labelKey: "onvifCtrl.dirDownRight" },
];

const imagingForm = reactive({
  irCutFilter: "AUTO" as "AUTO" | "ON" | "OFF",
  brightness: 50,
  contrast: 50,
  colorSaturation: 50,
  sharpness: 50,
  wdr: false,
});

const loadControls = async () => {
  if (!props.cameraId) return;
  loading.value = true;
  statusBanner.value = null;
  try {
    const res = await apiFetch(`/api/onvif/camera/${props.cameraId}/controls`);
    if (!res.ok) {
      supported.value = false;
      return;
    }
    const data = await res.json();
    supported.value = Boolean(data.supported);
    hasPtz.value = Boolean(data.hasPtz);
    hasImaging.value = Boolean(data.hasImaging);

    if (data.imagingSettings) {
      imagingForm.irCutFilter = data.imagingSettings.irCutFilter || "AUTO";
      imagingForm.brightness = data.imagingSettings.brightness ?? 50;
      imagingForm.contrast = data.imagingSettings.contrast ?? 50;
      imagingForm.colorSaturation = data.imagingSettings.colorSaturation ?? 50;
      imagingForm.sharpness = data.imagingSettings.sharpness ?? 50;
      imagingForm.wdr = Boolean(data.imagingSettings.wdr);
    }
  } catch {
    supported.value = false;
  } finally {
    loading.value = false;
  }
};

const startPtz = async (x: number, y: number) => {
  isPtzActive.value = true;
  try {
    await apiFetch(`/api/onvif/camera/${props.cameraId}/ptz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "move", x, y }),
    });
  } catch {}
};

const startZoom = async (zoom: number) => {
  isPtzActive.value = true;
  try {
    await apiFetch(`/api/onvif/camera/${props.cameraId}/ptz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "move", zoom }),
    });
  } catch {}
};

const stopPtz = async () => {
  isPtzActive.value = false;
  try {
    await apiFetch(`/api/onvif/camera/${props.cameraId}/ptz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "stop" }),
    });
  } catch {}
};

const handlePointerStop = () => {
  if (isPtzActive.value) {
    void stopPtz();
  }
};

const handlePointerLeave = () => {
  if (isPtzActive.value) {
    void stopPtz();
  }
};

// Only sends irCutFilter so unapplied slider drafts are never inadvertently pushed
const setIrCut = async (mode: "AUTO" | "ON" | "OFF") => {
  const prev = imagingForm.irCutFilter;
  imagingForm.irCutFilter = mode;
  statusBanner.value = null;
  try {
    const res = await apiFetch(`/api/onvif/camera/${props.cameraId}/imaging`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ irCutFilter: mode }),
    });
    if (!res.ok) throw new Error(t("onvifCtrl.imagingFailed"));
  } catch (err: any) {
    imagingForm.irCutFilter = prev;
    statusBanner.value = { text: err?.message || t("onvifCtrl.imagingFailed"), error: true };
  }
};

const saveImaging = async () => {
  savingImaging.value = true;
  statusBanner.value = null;
  try {
    const res = await apiFetch(`/api/onvif/camera/${props.cameraId}/imaging`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        irCutFilter: imagingForm.irCutFilter,
        brightness: imagingForm.brightness,
        contrast: imagingForm.contrast,
        colorSaturation: imagingForm.colorSaturation,
        sharpness: imagingForm.sharpness,
        wdr: imagingForm.wdr,
      }),
    });
    if (!res.ok) throw new Error(t("onvifCtrl.imagingFailed"));
    statusBanner.value = { text: t("onvifCtrl.imagingSaved"), error: false };
  } catch (err: any) {
    statusBanner.value = { text: err?.message || t("onvifCtrl.imagingFailed"), error: true };
  } finally {
    savingImaging.value = false;
  }
};

const executeReboot = async () => {
  showRebootDialog.value = false;
  isRebooting.value = true;
  statusBanner.value = null;
  try {
    const res = await apiFetch(`/api/onvif/camera/${props.cameraId}/reboot`, {
      method: "POST",
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(d.error || t("onvifCtrl.rebootFailed"));
    }
    statusBanner.value = { text: d.message || t("onvifCtrl.rebootSent"), error: false };
  } catch (err: any) {
    statusBanner.value = { text: err?.message || t("onvifCtrl.rebootFailed"), error: true };
  } finally {
    isRebooting.value = false;
  }
};

watch(
  () => props.cameraId,
  () => {
    if (isPtzActive.value) void stopPtz();
    void loadControls();
  }
);

onMounted(() => {
  void loadControls();
});

onUnmounted(() => {
  if (isPtzActive.value) {
    void stopPtz();
  }
});
</script>

<style scoped>
.ptz-grid {
  display: grid;
  grid-template-columns: repeat(3, 44px);
  grid-template-rows: repeat(3, 44px);
  gap: 6px;
  justify-content: center;
}

.ptz-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 10px;
  background: var(--surface-2);
  color: var(--tx);
  border: 1px solid var(--line);
  transition: background-color 0.15s ease, color 0.15s ease, transform 0.12s ease;
  user-select: none;
  touch-action: none;
  cursor: pointer;
}

.ptz-btn:hover {
  background: var(--well);
}

.ptz-btn:active {
  background: #1d5bbf;
  color: #ffffff;
  transform: scale(0.95);
}

.ptz-btn.center {
  background: var(--raised);
  border-color: var(--iris);
}
</style>

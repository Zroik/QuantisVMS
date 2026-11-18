<template>
  <Teleport to="body">
    <div v-if="open" class="q-modal-backdrop" @mousedown.self="$emit('close')">
      <form
        ref="dialogRef"
        class="q-modal-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="camera-form-title"
        @keydown="onKeyDown"
        @submit.prevent="submitForm"
      >
        <div class="q-modal-head">
          <h2 id="camera-form-title">
            {{ isEdit ? i18n.t("cfg.cameras.editTitle") : i18n.t("cfg.cameras.addTitle") }}
          </h2>
          <button
            type="button"
            class="q-icon-close"
            :aria-label="i18n.t('cfg.actions.close')"
            @click="$emit('close')"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>

        <div class="q-grid">
          <div class="q-field">
            <label for="cam-name">{{ i18n.t("cfg.cameras.nameLabel") }}</label>
            <input id="cam-name" v-model="form.name" type="text" class="q-input" required maxlength="100" />
          </div>

          <div v-if="!isChildSlice" class="q-field">
            <label for="cam-rtsp">{{ i18n.t("cfg.cameras.rtspLabel") }}</label>
            <input
              id="cam-rtsp"
              v-model="form.rtsp_url"
              type="text"
              class="q-input mono"
              :required="!isEdit"
              :placeholder="isEdit ? i18n.t('cfg.cameras.rtspUnchangedPlaceholder') : 'rtsp://user:pass@192.168.1.50:554/stream1'"
            />
          </div>

          <div v-if="!isChildSlice" class="q-row-inline">
            <div>
              <span class="q-inline-title">{{ i18n.t("cfg.cameras.enabledLabel") }}</span>
              <small class="q-inline-sub">{{ i18n.t("cfg.cameras.enabledDesc") }}</small>
            </div>
            <Switch v-model="form.enabled" :aria-label="i18n.t('cfg.cameras.enabledLabel')" />
          </div>

          <div class="q-two-col">
            <div v-if="!isChildSlice" class="q-field">
              <label for="cam-split">{{ i18n.t("cfg.cameras.splitLabel") }}</label>
              <select id="cam-split" v-model.number="form.split_count" class="q-select">
                <option :value="1">{{ i18n.t("cfg.cameras.split1") }}</option>
                <option :value="2">{{ i18n.t("cfg.cameras.split2") }}</option>
                <option :value="3">{{ i18n.t("cfg.cameras.split3") }}</option>
                <option :value="4">{{ i18n.t("cfg.cameras.split4") }}</option>
              </select>
            </div>

            <div class="q-field">
              <label for="cam-encoder">{{ i18n.t("cfg.cameras.encoderOverrideLabel") }}</label>
              <select id="cam-encoder" v-model="form.preferred_encoder" class="q-select">
                <option value="">{{ i18n.t("cfg.cameras.followGlobal") }}</option>
                <option value="av1_nvenc">{{ i18n.t("cfg.compression.encAv1Nvenc") }}</option>
                <option value="hevc_nvenc">{{ i18n.t("cfg.compression.encHevcNvenc") }}</option>
                <option value="libx265">{{ i18n.t("cfg.compression.encX265") }}</option>
                <option value="libsvtav1">{{ i18n.t("cfg.compression.encSvtAv1") }}</option>
              </select>
            </div>
          </div>

          <div class="q-two-col">
            <div class="q-field">
              <label for="cam-vmaf">{{ i18n.t("cfg.cameras.vmafMeanOverride") }}</label>
              <input
                id="cam-vmaf"
                v-model="form.target_vmaf"
                type="number"
                min="50"
                max="99"
                step="0.5"
                class="q-input mono"
                :placeholder="i18n.t('cfg.cameras.followGlobal')"
              />
            </div>
            <div class="q-field">
              <label for="cam-vmaf-p25">{{ i18n.t("cfg.cameras.vmafP25Override") }}</label>
              <input
                id="cam-vmaf-p25"
                v-model="form.target_vmaf_p25"
                type="number"
                min="40"
                max="99"
                step="0.5"
                class="q-input mono"
                :placeholder="i18n.t('cfg.cameras.followGlobal')"
              />
            </div>
          </div>

          <details v-if="!isChildSlice" class="q-details" :open="Boolean(form.onvif_xaddr)">
            <summary>{{ i18n.t("cfg.cameras.onvifLinkSummary") }}</summary>
            <div class="q-details-body">
              <div class="q-field">
                <label for="cam-onvif-xaddr">{{ i18n.t("cfg.cameras.onvifXaddr") }}</label>
                <input
                  id="cam-onvif-xaddr"
                  v-model="form.onvif_xaddr"
                  type="url"
                  class="q-input mono"
                  placeholder="http://192.168.1.50:80/onvif/device_service"
                />
              </div>
              <div class="q-two-col">
                <div class="q-field">
                  <label for="cam-onvif-user">{{ i18n.t("cfg.cameras.onvifUser") }}</label>
                  <input id="cam-onvif-user" v-model="form.onvif_user" type="text" class="q-input" />
                </div>
                <div class="q-field">
                  <label for="cam-onvif-pass">{{ i18n.t("cfg.cameras.onvifPass") }}</label>
                  <input
                    id="cam-onvif-pass"
                    v-model="form.onvif_pass"
                    type="password"
                    class="q-input"
                    :placeholder="isEdit && camera?.has_onvif_credentials ? i18n.t('cfg.cameras.onvifPassSaved') : ''"
                  />
                </div>
              </div>
            </div>
          </details>
        </div>

        <p v-if="errorMsg" class="q-err" role="alert">{{ errorMsg }}</p>

        <div class="q-modal-actions">
          <button type="button" class="btn o" @click="$emit('close')">
            {{ i18n.t("cfg.actions.cancel") }}
          </button>
          <button type="submit" class="btn p" :disabled="saving">
            {{ saving ? i18n.t("cfg.actions.saving") : i18n.t("cfg.actions.save") }}
          </button>
        </div>
      </form>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from "vue";
import Switch from "../../../components/ui/Switch.vue";
import { useI18n } from "../../../i18n/index.js";
import { apiClient } from "../../../services/apiClient.js";

const props = defineProps<{
  open: boolean;
  camera: any | null;
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "saved"): void;
}>();

const i18n = useI18n();
const dialogRef = ref<HTMLElement | null>(null);
const saving = ref(false);
const errorMsg = ref("");

const isEdit = computed(() => Boolean(props.camera?.id));
const isChildSlice = computed(() => Boolean(props.camera?.parent_camera_id));

const form = reactive({
  name: "",
  rtsp_url: "",
  enabled: true,
  split_count: 1,
  preferred_encoder: "",
  target_vmaf: "" as string | number,
  target_vmaf_p25: "" as string | number,
  onvif_xaddr: "",
  onvif_user: "",
  onvif_pass: "",
});

watch(
  () => props.open,
  async (isOpen) => {
    errorMsg.value = "";
    const c = props.camera;
    form.name = c?.name || "";
    form.rtsp_url = "";
    form.enabled = c ? Boolean(c.enabled) : true;
    form.split_count = Number(c?.split_count || 1);
    form.preferred_encoder = c?.preferred_encoder || "";
    form.target_vmaf = c?.target_vmaf ?? "";
    form.target_vmaf_p25 = c?.target_vmaf_p25 ?? "";
    form.onvif_xaddr = c?.onvif_xaddr || "";
    form.onvif_user = c?.onvif_user || "";
    form.onvif_pass = "";

    if (isOpen) {
      await nextTick();
      dialogRef.value?.querySelector<HTMLElement>("input")?.focus();
    }
  }
);

async function submitForm(): Promise<void> {
  errorMsg.value = "";
  const vMean = form.target_vmaf === "" || form.target_vmaf === null ? null : Number(form.target_vmaf);
  const vP25 = form.target_vmaf_p25 === "" || form.target_vmaf_p25 === null ? null : Number(form.target_vmaf_p25);
  if (vMean !== null && vP25 !== null && vP25 > vMean) {
    errorMsg.value = i18n.t("cfg.errors.vmafOrder");
    return;
  }

  const payload: Record<string, unknown> = {
    name: form.name.trim(),
    preferred_encoder: form.preferred_encoder || null,
    target_vmaf: vMean,
    target_vmaf_p25: vP25,
  };

  if (!isChildSlice.value) {
    payload.enabled = form.enabled;
    payload.split_count = form.split_count;
    if (form.rtsp_url.trim()) {
      payload.rtsp_url = form.rtsp_url.trim();
    } else if (!isEdit.value) {
      errorMsg.value = i18n.t("cfg.cameras.rtspRequired");
      return;
    }
    payload.onvif_xaddr = form.onvif_xaddr.trim() || null;
    payload.onvif_user = form.onvif_user.trim() || null;
    if (form.onvif_pass) {
      payload.onvif_pass = form.onvif_pass;
    }
  }

  saving.value = true;
  try {
    if (isEdit.value) {
      await apiClient.request(`/api/cameras/${props.camera.id}`, {
        method: "PATCH",
        body: payload,
      });
    } else {
      await apiClient.request("/api/cameras", {
        method: "POST",
        body: payload,
      });
    }
    emit("saved");
    emit("close");
  } catch (err: any) {
    errorMsg.value = err?.message || i18n.t("cfg.cameras.saveFailed");
  } finally {
    saving.value = false;
  }
}

function onKeyDown(e: KeyboardEvent): void {
  if (e.key === "Escape") {
    e.stopPropagation();
    emit("close");
    return;
  }
  if (e.key === "Tab" && dialogRef.value) {
    const nodes = Array.from(
      dialogRef.value.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), summary'
      )
    );
    if (!nodes.length) return;
    const first = nodes[0]!;
    const last = nodes[nodes.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
}
</script>

<style scoped>
.q-modal-backdrop { position: fixed; inset: 0; z-index: 80; background: rgba(10, 10, 10, 0.62); display: grid; place-items: center; padding: 16px; }
.q-modal-panel { width: min(580px, 100%); max-height: calc(100dvh - 32px); overflow-y: auto; background: var(--raised); color: var(--tx); border: 1px solid var(--line); border-radius: 20px; padding: 22px; box-shadow: var(--sh); display: grid; gap: 14px; }
.q-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.q-modal-head h2 { font-size: var(--fs-lg); font-weight: 700; }
.q-icon-close { width: 44px; height: 44px; border-radius: 999px; display: grid; place-items: center; color: var(--mu); }
.q-icon-close svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2; }
.q-grid { display: grid; gap: 12px; }
.q-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
.q-field { display: grid; gap: 5px; }
.q-field label { font-size: var(--fs-xs); font-weight: 600; color: var(--mu); }
.q-input, .q-select { width: 100%; min-height: 44px; padding: 0 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--glass); color: var(--tx); font: inherit; }
.q-row-inline { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--glass); }
.q-inline-title { display: block; font-weight: 600; font-size: var(--fs-md); }
.q-inline-sub { display: block; font-size: var(--fs-xs); color: var(--mu); }
.q-details { border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px; background: var(--glass); }
.q-details summary { cursor: pointer; font-weight: 600; font-size: var(--fs-sm); min-height: 32px; display: flex; align-items: center; }
.q-details-body { margin-top: 10px; display: grid; gap: 10px; }
.q-err { color: var(--crit); font-size: var(--fs-sm); font-weight: 600; }
.q-modal-actions { display: flex; justify-content: flex-end; gap: 10px; }
.btn { min-height: 44px; }
</style>

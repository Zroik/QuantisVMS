<template>
  <ModalDialog
    :open="open"
    title-id="onvif-disc-title"
    :close-on-backdrop="true"
    initial-focus-selector="#onvif-shared-user"
    @close="$emit('close')"
  >
    <div
      ref="dialogRef"
      class="q-modal-panel"
      role="document"
    >
      <div class="q-modal-head">
        <div>
          <p class="eb">{{ i18n.t("cfg.onvif.eyebrow") }}</p>
          <h2 id="onvif-disc-title">{{ i18n.t("cfg.onvif.title") }}</h2>
        </div>
        <button
          type="button"
          class="q-icon-close"
          :aria-label="i18n.t('cfg.actions.close')"
          @click="$emit('close')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
        </button>
      </div>

        <div class="q-creds-bar">
          <div class="q-field">
            <label for="onvif-shared-user">{{ i18n.t("cfg.cameras.onvifUser") }}</label>
            <input id="onvif-shared-user" v-model="sharedUser" type="text" class="q-input" />
          </div>
          <div class="q-field">
            <label for="onvif-shared-pass">{{ i18n.t("cfg.cameras.onvifPass") }}</label>
            <input id="onvif-shared-pass" v-model="sharedPass" type="password" class="q-input" />
          </div>
          <button type="button" class="btn o" :disabled="scanning" @click="scanLan()">
            {{ scanning ? i18n.t("cfg.onvif.scanning") : i18n.t("cfg.onvif.rescanBtn") }}
          </button>
        </div>

        <div v-if="scanning" class="q-state">{{ i18n.t("cfg.onvif.scanningDesc") }}</div>
        <div v-else-if="devices.length === 0" class="q-state">{{ i18n.t("cfg.onvif.emptyDesc") }}</div>
        <div v-else class="q-dev-list">
          <div v-for="dev in devices" :key="dev.xaddr" class="q-dev-row">
            <Switch
              v-model="dev.selected"
              :disabled="dev.isAlreadyAdded"
              :aria-label="dev.name || dev.ip"
            />
            <div class="q-dev-info">
              <div class="q-dev-top">
                <input
                  v-model="dev.name"
                  type="text"
                  class="q-name-input"
                  :disabled="dev.isAlreadyAdded"
                  :aria-label="i18n.t('cfg.cameras.nameLabel')"
                />
                <span v-if="dev.isAlreadyAdded" class="pill iris">
                  {{ i18n.t("cfg.onvif.alreadyAdded", { name: dev.existingCameraName || dev.ip }) }}
                </span>
                <span v-else-if="dev.verified" class="pill">
                  {{ i18n.t("cfg.onvif.verifiedBadge") }}
                </span>
              </div>
              <span class="mono q-dev-sub">{{ dev.xaddr }}</span>
            </div>
            <button
              v-if="!dev.isAlreadyAdded"
              type="button"
              class="btn o s"
              :disabled="dev.verifying"
              @click="verifyDevice(dev)"
            >
              {{ dev.verifying ? i18n.t("cfg.onvif.verifying") : i18n.t("cfg.onvif.verifyBtn") }}
            </button>
          </div>
        </div>

        <p v-if="errorMsg" class="q-err" role="alert">{{ errorMsg }}</p>
        <p v-if="warningMsg" class="q-warn" role="status">{{ warningMsg }}</p>

        <div class="q-modal-actions">
          <template v-if="warningMsg">
            <button type="button" class="btn p" @click="$emit('close')">
              {{ i18n.t("cfg.actions.close") }}
            </button>
          </template>
          <template v-else>
            <button type="button" class="btn o" @click="$emit('close')">
              {{ i18n.t("cfg.actions.cancel") }}
            </button>
            <button
              type="button"
              class="btn p"
              :disabled="adding || selectedDevices.length === 0"
              @click="provisionSelected"
            >
              {{
                adding
                  ? i18n.t("cfg.actions.saving")
                  : i18n.t("cfg.onvif.addSelectedBtn", { count: selectedDevices.length })
              }}
            </button>
          </template>
        </div>
      </div>
  </ModalDialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import ModalDialog from "../../../components/ui/ModalDialog.vue";
import Switch from "../../../components/ui/Switch.vue";
import { useI18n } from "../../../i18n/index.js";
import { apiClient } from "../../../services/apiClient.js";

interface DiscoveredItem {
  ip: string;
  xaddr: string;
  name: string;
  selected: boolean;
  verified: boolean;
  verifying: boolean;
  profileToken?: string;
  isAlreadyAdded: boolean;
  existingCameraName: string | null;
}

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  (e: "close"): void;
  (e: "added"): void;
}>();

const i18n = useI18n();
const dialogRef = ref<HTMLElement | null>(null);
const scanning = ref(false);
const adding = ref(false);
const sharedUser = ref("admin");
const sharedPass = ref("");
const devices = ref<DiscoveredItem[]>([]);
const errorMsg = ref("");
const warningMsg = ref("");
let discoverySessionId = 0;

const selectedDevices = computed(() =>
  devices.value.filter((d) => d.selected && !d.isAlreadyAdded)
);

watch(
  () => props.open,
  async (isOpen) => {
    errorMsg.value = "";
    warningMsg.value = "";
    if (isOpen) {
      const currentSession = ++discoverySessionId;
      await scanLan(currentSession);
    } else {
      discoverySessionId++;
      sharedPass.value = "";
      devices.value = [];
      errorMsg.value = "";
      warningMsg.value = "";
    }
  }
);

async function scanLan(sessionId?: number): Promise<void> {
  const currentSession = sessionId ?? ++discoverySessionId;
  scanning.value = true;
  errorMsg.value = "";
  warningMsg.value = "";
  try {
    const res = await apiClient.request<{ devices: any[] }>("/api/onvif/discover");
    if (currentSession !== discoverySessionId) return;
    devices.value = (res.devices || []).map((d) => ({
      ip: String(d.ip || ""),
      xaddr: String(d.xaddr || ""),
      name: String(d.name || d.manufacturer || `ONVIF ${d.ip}`),
      isAlreadyAdded: Boolean(d.isAlreadyAdded),
      existingCameraName: d.existingCameraName || null,
      selected: !d.isAlreadyAdded,
      verified: false,
      verifying: false,
    }));
  } catch (err: any) {
    if (currentSession !== discoverySessionId) return;
    errorMsg.value = err?.message || i18n.t("cfg.onvif.scanFailed");
  } finally {
    if (currentSession === discoverySessionId) {
      scanning.value = false;
    }
  }
}

async function verifyDevice(dev: DiscoveredItem): Promise<void> {
  const currentSession = discoverySessionId;
  dev.verifying = true;
  errorMsg.value = "";
  warningMsg.value = "";
  try {
    const res = await apiClient.request<{ profiles?: Array<{ token: string }> }>("/api/onvif/verify", {
      method: "POST",
      body: {
        xaddr: dev.xaddr,
        username: sharedUser.value.trim() || undefined,
        password: sharedPass.value || undefined,
      },
    });
    if (currentSession !== discoverySessionId) return;
    dev.verified = true;
    dev.profileToken = res.profiles?.[0]?.token;
  } catch (err: any) {
    if (currentSession !== discoverySessionId) return;
    errorMsg.value = err?.message || i18n.t("cfg.onvif.verifyFailed");
  } finally {
    if (currentSession === discoverySessionId) {
      dev.verifying = false;
    }
  }
}

async function provisionSelected(): Promise<void> {
  if (selectedDevices.value.length === 0) return;
  const currentSession = discoverySessionId;
  adding.value = true;
  errorMsg.value = "";
  warningMsg.value = "";
  try {
    const res = await apiClient.request<{
      warning?: string;
      projection_synced?: boolean;
      errors?: Array<{ name: string; error: string }>;
    }>("/api/onvif/add-bulk", {
      method: "POST",
      body: {
        cameras: selectedDevices.value.map((d) => ({
          name: d.name.trim() || `ONVIF ${d.ip}`,
          xaddr: d.xaddr,
          username: sharedUser.value.trim() || undefined,
          password: sharedPass.value || undefined,
          ...(d.profileToken ? { profileToken: d.profileToken } : {}),
        })),
      },
    });
    if (currentSession !== discoverySessionId) return;
    sharedPass.value = "";
    emit("added");
    const partialErrs =
      Array.isArray(res?.errors) && res.errors.length > 0
        ? res.errors.map((e) => `${e.name}: ${e.error}`).join("; ")
        : "";
    if (res?.warning || res?.projection_synced === false || partialErrs) {
      warningMsg.value = [
        res?.warning || (res?.projection_synced === false ? i18n.t("cfg.cameras.projectionPendingWarning") : ""),
        partialErrs,
      ]
        .filter(Boolean)
        .join(" ");
      return;
    }
    emit("close");
  } catch (err: any) {
    if (currentSession !== discoverySessionId) return;
    errorMsg.value = err?.message || i18n.t("cfg.onvif.addFailed");
  } finally {
    if (currentSession === discoverySessionId) {
      adding.value = false;
    }
  }
}
</script>

<style scoped>
.q-modal-backdrop { position: fixed; inset: 0; z-index: 80; background: rgba(10, 10, 10, 0.62); display: grid; place-items: center; padding: 16px; }
.q-modal-panel { width: min(640px, 100%); max-height: calc(100dvh - 32px); overflow-y: auto; background: var(--raised); color: var(--tx); border: 1px solid var(--line); border-radius: 20px; padding: 22px; box-shadow: var(--sh); display: grid; gap: 14px; }
.q-modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.q-modal-head h2 { font-size: var(--fs-lg); font-weight: 700; }
.q-icon-close { width: 44px; height: 44px; border-radius: 999px; display: grid; place-items: center; color: var(--mu); }
.q-icon-close svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2; }
.q-creds-bar { display: grid; grid-template-columns: 1fr 1fr auto; gap: 10px; align-items: end; }
.q-field { display: grid; gap: 4px; }
.q-field label { font-size: var(--fs-xs); font-weight: 600; color: var(--mu); }
.q-input { width: 100%; min-height: 44px; padding: 0 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--glass); color: var(--tx); }
.q-state { padding: 22px; text-align: center; color: var(--mu); border: 1px solid var(--line); border-radius: 14px; }
.q-dev-list { display: grid; gap: 8px; max-height: 280px; overflow-y: auto; }
.q-dev-row { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 14px; border: 1px solid var(--line); background: var(--glass); }
.q-dev-info { flex: 1; min-width: 0; display: grid; gap: 3px; }
.q-dev-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.q-name-input { min-height: 36px; padding: 0 8px; border-radius: 8px; border: 1px solid var(--line); background: var(--raised); color: var(--tx); font-weight: 600; }
.q-dev-sub { font-size: var(--fs-xs); color: var(--mu); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.q-err { color: var(--crit); font-size: var(--fs-sm); font-weight: 600; }
.q-warn { color: var(--warn); font-size: var(--fs-sm); font-weight: 600; }
.q-modal-actions { display: flex; justify-content: flex-end; gap: 10px; }
.btn { min-height: 44px; }
.btn.s { min-height: 44px; padding: 0 12px; }
@media (max-width: 640px) { .q-creds-bar { grid-template-columns: 1fr; } }
</style>

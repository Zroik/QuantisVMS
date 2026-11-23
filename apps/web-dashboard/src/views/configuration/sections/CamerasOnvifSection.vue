<template>
  <section class="cfg-sec">
    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M15 10l4.5-2.2a1 1 0 011.5.9v6.6a1 1 0 01-1.5.9L15 14v-4z" /><rect x="3" y="6" width="12" height="12" rx="2" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.cameras.sectionTitle") }}</h2>
          <p>{{ i18n.t("cfg.cameras.sectionDesc") }}</p>
        </div>
        <div class="q-head-btns">
          <Badge variant="success">{{ i18n.t("cfg.ownership.liveRuntime") }}</Badge>
          <Badge variant="default">{{ i18n.t("cfg.ownership.nextJob") }}</Badge>
          <button type="button" class="btn o" @click="$emit('open-discovery')">
            {{ i18n.t("cfg.onvif.discoverBtn") }}
          </button>
          <button type="button" class="btn p" @click="$emit('open-camera-modal', null)">
            {{ i18n.t("cfg.cameras.addBtn") }}
          </button>
        </div>
      </div>

      <div class="q-filter-bar">
        <label class="q-arch-toggle">
          <Switch v-model="showArchived" :aria-label="i18n.t('cfg.cameras.showArchived')" @update:model-value="loadCameras" />
          <span>{{ i18n.t("cfg.cameras.showArchived") }}</span>
        </label>
        <span class="mono q-count">{{ i18n.t("cfg.cameras.totalCount", { count: cameras.length }) }}</span>
      </div>

      <div v-if="loading" class="q-empty">{{ i18n.t("cfg.cameras.loading") }}</div>
      <div v-else-if="cameras.length === 0" class="q-empty">{{ i18n.t("cfg.cameras.empty") }}</div>
      <div v-else class="q-table-wrap">
        <table class="q-table">
          <thead>
            <tr>
              <th scope="col">{{ i18n.t("cfg.cameras.colName") }}</th>
              <th scope="col">{{ i18n.t("cfg.cameras.colHost") }}</th>
              <th scope="col">{{ i18n.t("cfg.cameras.colPolicy") }}</th>
              <th scope="col">{{ i18n.t("cfg.cameras.colEnabled") }}</th>
              <th scope="col">{{ i18n.t("cfg.cameras.colActions") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="cam in cameras" :key="cam.id" :class="{ muted: Boolean(cam.archived_at) }">
              <td>
                <div class="q-cam-cell">
                  <span v-if="cam.parent_camera_id" class="pill iris">{{ i18n.t("cfg.cameras.sliceBadge", { index: Number(cam.slice_index || 0) + 1 }) }}</span>
                  <b>{{ cam.name }}</b>
                  <span v-if="cam.archived_at" class="pill warn">{{ i18n.t("cfg.cameras.archivedBadge") }}</span>
                  <span v-else-if="cam.onvif_xaddr" class="pill">ONVIF</span>
                </div>
              </td>
              <td class="mono">{{ cam.rtsp_host || "-" }}</td>
              <td class="mono">
                {{ cam.preferred_encoder || i18n.t("cfg.cameras.followGlobalShort") }}
                <template v-if="cam.target_vmaf != null"> · VMAF {{ cam.target_vmaf }}</template>
              </td>
              <td>
                <Switch
                  v-if="!cam.parent_camera_id && !cam.archived_at"
                  :model-value="Boolean(cam.enabled)"
                  :aria-label="cam.name"
                  @update:model-value="toggleEnabled(cam, $event)"
                />
                <span v-else class="q-sub">{{ cam.enabled ? i18n.t("cfg.cameras.active") : i18n.t("cfg.cameras.inactive") }}</span>
              </td>
              <td>
                <div class="q-row-btns">
                  <button type="button" class="btn o s" @click="$emit('open-camera-modal', cam)">
                    {{ i18n.t("cfg.actions.edit") }}
                  </button>
                  <template v-if="!cam.parent_camera_id">
                    <button v-if="cam.archived_at" type="button" class="btn o s" @click="restoreCam(cam)">
                      {{ i18n.t("cfg.cameras.restoreBtn") }}
                    </button>
                    <button v-else type="button" class="btn o s" @click="archiveTarget = cam">
                      {{ i18n.t("cfg.cameras.archiveBtn") }}
                    </button>
                    <button type="button" class="btn danger s" @click="purgeTarget = cam">
                      {{ i18n.t("cfg.cameras.purgeBtn") }}
                    </button>
                  </template>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="actionError" class="q-err" role="alert">{{ actionError }}</p>
      <p v-if="actionWarning" class="q-warn" role="status">{{ actionWarning }}</p>
    </article>

    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M22 12h-4l-3 9L9 3l-3 9H2" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.cameras.pingTitle") }}</h2>
          <p>{{ i18n.t("cfg.cameras.pingDesc") }}</p>
        </div>
      </div>

      <form class="q-ping-row" @submit.prevent="runPing">
        <div class="q-field">
          <label for="ping-host">{{ i18n.t("cfg.cameras.pingHost") }}</label>
          <input id="ping-host" v-model="pingHost" type="text" class="q-input mono" placeholder="192.168.1.100" required />
        </div>
        <div class="q-field q-port">
          <label for="ping-port">{{ i18n.t("cfg.cameras.pingPort") }}</label>
          <input id="ping-port" v-model.number="pingPort" type="number" min="1" max="65535" class="q-input mono" />
        </div>
        <button type="submit" class="btn o" :disabled="pinging">
          {{ pinging ? i18n.t("cfg.cameras.pinging") : i18n.t("cfg.cameras.pingBtn") }}
        </button>
      </form>
      <p v-if="pingStatus" :class="['q-ping-msg', pingReachable ? 'ok' : 'err']">{{ pingStatus }}</p>
    </article>

    <ConfirmDialog
      :open="Boolean(archiveTarget)"
      :title="i18n.t('cfg.cameras.archiveConfirmTitle')"
      :description="i18n.t('cfg.cameras.archiveConfirmDesc', { name: archiveTarget?.name || '' })"
      :confirm-label="i18n.t('cfg.cameras.archiveBtn')"
      :cancel-label="i18n.t('cfg.actions.cancel')"
      @cancel="archiveTarget = null"
      @confirm="confirmArchive"
    />

    <ConfirmDialog
      :open="Boolean(purgeTarget)"
      :title="i18n.t('cfg.cameras.purgeConfirmTitle')"
      :description="i18n.t('cfg.cameras.purgeConfirmDesc', { name: purgeTarget?.name || '' })"
      :confirm-label="i18n.t('cfg.cameras.purgeBtn')"
      :cancel-label="i18n.t('cfg.actions.cancel')"
      :require-match="purgeTarget?.name || ''"
      :match-prompt="i18n.t('cfg.cameras.purgeTypeNamePrompt')"
      destructive
      @cancel="purgeTarget = null"
      @confirm="confirmPurge"
    />
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from "vue";
import Badge from "../../../components/ui/Badge.vue";
import ConfirmDialog from "../../../components/ui/ConfirmDialog.vue";
import Switch from "../../../components/ui/Switch.vue";
import { useI18n } from "../../../i18n/index.js";
import { apiClient } from "../../../services/apiClient.js";
import { useCamerasStore } from "../../../stores/cameras.js";

defineEmits<{
  (e: "open-camera-modal", camera: any | null): void;
  (e: "open-discovery"): void;
}>();

const i18n = useI18n();
const camerasStore = useCamerasStore();
const cameras = ref<any[]>([]);
const loading = ref(false);
const showArchived = ref(false);
const actionError = ref("");
const actionWarning = ref("");
const archiveTarget = ref<any | null>(null);
const purgeTarget = ref<any | null>(null);

const pingHost = ref("");
const pingPort = ref(554);
const pinging = ref(false);
const pingReachable = ref(false);
const pingStatus = ref("");

async function loadCameras(preserveWarning = false): Promise<void> {
  loading.value = true;
  actionError.value = "";
  if (!preserveWarning) {
    actionWarning.value = "";
  }
  try {
    const query = showArchived.value ? "?include_archived=true" : "";
    cameras.value = await apiClient.request<any[]>(`/api/cameras${query}`);
    await camerasStore.fetchCameras().catch(() => {});
  } catch (err: any) {
    actionError.value = err?.message || i18n.t("cfg.cameras.loadFailed");
  } finally {
    loading.value = false;
  }
}

function captureWarning(res: { warning?: string; projection_synced?: boolean } | undefined): void {
  if (res?.warning || res?.projection_synced === false) {
    actionWarning.value = res?.warning || i18n.t("cfg.cameras.projectionPendingWarning");
  }
}

async function toggleEnabled(cam: any, nextVal: boolean): Promise<void> {
  actionError.value = "";
  actionWarning.value = "";
  try {
    const res = await apiClient.request<{ warning?: string; projection_synced?: boolean }>(`/api/cameras/${cam.id}`, {
      method: "PATCH",
      body: { enabled: nextVal },
    });
    captureWarning(res);
    await loadCameras(true);
  } catch (err: any) {
    actionError.value = err?.message || i18n.t("cfg.cameras.saveFailed");
  }
}

async function confirmArchive(): Promise<void> {
  if (!archiveTarget.value) return;
  actionError.value = "";
  actionWarning.value = "";
  try {
    const res = await apiClient.request<{ warning?: string; projection_synced?: boolean }>(
      `/api/cameras/${archiveTarget.value.id}/archive`,
      { method: "POST" }
    );
    archiveTarget.value = null;
    captureWarning(res);
    await loadCameras(true);
  } catch (err: any) {
    actionError.value = err?.message || i18n.t("cfg.cameras.saveFailed");
  }
}

async function restoreCam(cam: any): Promise<void> {
  actionError.value = "";
  actionWarning.value = "";
  try {
    const res = await apiClient.request<{ warning?: string; projection_synced?: boolean }>(
      `/api/cameras/${cam.id}/restore`,
      { method: "POST" }
    );
    captureWarning(res);
    await loadCameras(true);
  } catch (err: any) {
    actionError.value = err?.message || i18n.t("cfg.cameras.saveFailed");
  }
}

async function confirmPurge(): Promise<void> {
  if (!purgeTarget.value) return;
  actionError.value = "";
  actionWarning.value = "";
  try {
    const res = await apiClient.request<{ warning?: string; projection_synced?: boolean }>(
      `/api/cameras/${purgeTarget.value.id}?purgeMedia=true`,
      { method: "DELETE" }
    );
    purgeTarget.value = null;
    captureWarning(res);
    await loadCameras(true);
  } catch (err: any) {
    actionError.value = err?.message || i18n.t("cfg.cameras.saveFailed");
  }
}

async function runPing(): Promise<void> {
  pinging.value = true;
  pingStatus.value = "";
  try {
    const res = await apiClient.request<{ reachable: boolean; latencyMs: number; error?: string }>(
      "/api/config/test-camera-ping",
      { method: "POST", body: { host: pingHost.value.trim(), port: pingPort.value } }
    );
    pingReachable.value = Boolean(res.reachable);
    pingStatus.value = res.reachable
      ? i18n.t("cfg.cameras.pingOk", { host: pingHost.value.trim(), port: pingPort.value, ms: res.latencyMs })
      : i18n.t("cfg.cameras.pingUnreachable", { reason: res.error || "timeout" });
  } catch (err: any) {
    pingReachable.value = false;
    pingStatus.value = err?.message || i18n.t("cfg.cameras.pingFailed");
  } finally {
    pinging.value = false;
  }
}

defineExpose({
  reload: loadCameras,
  isModalOpen: () => Boolean(archiveTarget.value || purgeTarget.value),
  closeModal: () => {
    archiveTarget.value = null;
    purgeTarget.value = null;
  },
});
onMounted(() => void loadCameras());
</script>

<style scoped>
.cfg-sec { display: grid; gap: 16px; }
.q-head-btns { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.q-filter-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.q-arch-toggle { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-sm); font-weight: 600; cursor: pointer; min-height: 44px; }
.q-count { font-size: var(--fs-xs); color: var(--mu); }
.q-empty { padding: 24px; text-align: center; color: var(--mu); border: 1px solid var(--line); border-radius: 14px; }
.q-table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 14px; background: var(--raised); }
.q-table { width: 100%; border-collapse: collapse; font-size: var(--fs-sm); }
.q-table th, .q-table td { padding: 10px 12px; text-align: left; border-bottom: 1px solid var(--line); }
.q-table th { font-size: var(--fs-xs); color: var(--mu); font-weight: 600; }
.q-table tr.muted { opacity: 0.68; }
.q-cam-cell { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.q-row-btns { display: flex; gap: 6px; flex-wrap: wrap; }
.q-sub { font-size: var(--fs-xs); color: var(--mu); }
.q-ping-row { display: flex; align-items: flex-end; gap: 10px; flex-wrap: wrap; }
.q-field { flex: 1; min-width: 180px; display: grid; gap: 4px; }
.q-field.q-port { flex: 0 0 110px; min-width: 100px; }
.q-field label { font-size: var(--fs-xs); font-weight: 600; color: var(--mu); }
.q-input { width: 100%; min-height: 44px; padding: 0 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--raised); color: var(--tx); }
.q-ping-msg { margin-top: 10px; font-size: var(--fs-sm); font-weight: 600; }
.q-ping-msg.ok { color: var(--good); }
.q-ping-msg.err, .q-err { color: var(--crit); margin-top: 10px; font-size: var(--fs-sm); font-weight: 600; }
.q-warn { color: var(--warn); margin-top: 10px; font-size: var(--fs-sm); font-weight: 600; }
.btn { min-height: 44px; }
.btn.s { min-height: 40px; padding: 0 12px; }
.btn.danger { background: #c42b23; color: #ffffff; }
</style>

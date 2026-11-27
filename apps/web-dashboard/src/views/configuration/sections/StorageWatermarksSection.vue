<template>
  <section class="cfg-sec">
    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.storage.cardTitle") }}</h2>
          <p>{{ i18n.t("cfg.storage.cardDesc") }}</p>
        </div>
        <div class="q-own-group">
          <Badge variant="default">{{ i18n.t("cfg.ownership.nextJob") }}</Badge>
          <span v-if="breakdown" class="pill iris mono">
            {{ breakdown.usedPct }}% {{ i18n.t("cfg.storage.volumeUsed") }}
          </span>
        </div>
      </div>

      <div class="q-mount-notice">
        <div class="q-mount-head">
          <b>{{ i18n.t("cfg.storage.sandboxNoticeTitle") }}</b>
          <Badge variant="secondary">{{ i18n.t("cfg.ownership.deploymentManaged") }}</Badge>
        </div>
        <span>{{ i18n.t("cfg.storage.sandboxNoticeDesc", { mount: hostMountHint }) }}</span>
      </div>

      <div class="q-role-list">
        <div v-for="role in roleEntries" :key="role.key" class="q-role-row">
          <div class="q-role-info">
            <span class="q-role-title">{{ i18n.t(`cfg.storage.role_${role.key}`) }}</span>
            <span class="mono q-role-path">{{ draft.storage[role.field] }}</span>
            <small v-if="role.stats" class="mono q-role-stat">
              {{ i18n.t("cfg.storage.fileStat", { count: role.stats.fileCount, size: formatBytes(role.stats.bytes) }) }}
            </small>
          </div>
          <button type="button" class="btn o" @click="openPicker(role.key, draft.storage[role.field])">
            {{ i18n.t("cfg.storage.browseBtn") }}
          </button>
        </div>
      </div>

      <p v-if="validationErrors['storage.rawDir']" class="q-err" role="alert">
        {{ i18n.t(validationErrors["storage.rawDir"]) }}
      </p>
    </article>

    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.storage.watermarksTitle") }}</h2>
          <p>{{ i18n.t("cfg.storage.watermarksDesc") }}</p>
        </div>
        <Badge variant="success">{{ i18n.t("cfg.ownership.liveRuntime") }}</Badge>
      </div>

      <div class="q-two-col">
        <div class="q-field">
          <div class="q-label-row">
            <label for="wm-high">{{ i18n.t("cfg.storage.highWatermark") }}</label>
            <input
              id="wm-high"
              v-model.number="draft.storage.highWatermarkPct"
              type="number"
              min="50"
              max="94"
              class="q-num-box mono"
              :aria-invalid="Boolean(validationErrors['storage.highWatermarkPct'])"
              :aria-describedby="validationErrors['storage.highWatermarkPct'] ? 'wm-order-err' : undefined"
            />
          </div>
          <Slider
            v-model="draft.storage.highWatermarkPct"
            :min="50"
            :max="94"
            :step="1"
            :aria-label="i18n.t('cfg.storage.highWatermark')"
          />
          <small class="q-hint">{{ i18n.t("cfg.storage.highWatermarkHint") }}</small>
        </div>

        <div class="q-field">
          <div class="q-label-row">
            <label for="wm-crit">{{ i18n.t("cfg.storage.criticalWatermark") }}</label>
            <input
              id="wm-crit"
              v-model.number="draft.storage.criticalWatermarkPct"
              type="number"
              min="60"
              max="99"
              class="q-num-box mono"
              :aria-invalid="Boolean(validationErrors['storage.highWatermarkPct'])"
              :aria-describedby="validationErrors['storage.highWatermarkPct'] ? 'wm-order-err' : undefined"
            />
          </div>
          <Slider
            v-model="draft.storage.criticalWatermarkPct"
            :min="60"
            :max="99"
            :step="1"
            :aria-label="i18n.t('cfg.storage.criticalWatermark')"
          />
          <small class="q-hint">{{ i18n.t("cfg.storage.criticalWatermarkHint") }}</small>
        </div>
      </div>

      <p v-if="validationErrors['storage.highWatermarkPct']" id="wm-order-err" class="q-err" role="alert">
        {{ i18n.t(validationErrors["storage.highWatermarkPct"]) }}
      </p>

        <div class="q-field">
          <label for="wm-grace">{{ i18n.t("cfg.storage.retentionGraceHours") }}</label>
          <input
            id="wm-grace"
            v-model.number="draft.storage.retentionGraceHours"
            type="number"
            min="0"
            max="720"
            step="1"
            class="q-input mono"
          />
          <small class="q-hint">{{ i18n.t("cfg.storage.retentionGraceHint") }}</small>
        </div>
    </article>

    <StorageFolderPickerModal
      :open="pickerOpen"
      :target-role="pickerRole"
      :current-path="pickerCurrentPath"
      :directories="directories"
      :loading="browsing"
      @close="pickerOpen = false"
      @refresh="loadStorageBrowse"
      @select="applySelectedFolder"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import Badge from "../../../components/ui/Badge.vue";
import Slider from "../../../components/ui/Slider.vue";
import { useI18n } from "../../../i18n/index.js";
import { useSystemConfig } from "../../../modules/config/useSystemConfig.js";
import { apiClient } from "../../../services/apiClient.js";
import StorageFolderPickerModal, {
  type BrowseDirItem,
} from "../modals/StorageFolderPickerModal.vue";

const i18n = useI18n();
const { draft, validationErrors } = useSystemConfig();

const browsing = ref(false);
const hostMountHint = ref("./data:/data");
const directories = ref<BrowseDirItem[]>([]);
const breakdown = ref<any | null>(null);

const pickerOpen = ref(false);
const pickerRole = ref<"raw" | "compressed" | "tmp">("raw");
const pickerCurrentPath = ref("/data/raw");

const roleEntries = computed(() => [
  { key: "raw" as const, field: "rawDir" as const, stats: breakdown.value?.raw },
  { key: "compressed" as const, field: "compressedDir" as const, stats: breakdown.value?.compressed },
  { key: "tmp" as const, field: "tmpDir" as const, stats: breakdown.value?.tmp },
]);

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, idx);
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

async function loadStorageBrowse(): Promise<void> {
  browsing.value = true;
  try {
    const res = await apiClient.request<{
      hostMountHint: string;
      directories: BrowseDirItem[];
      breakdown: any;
    }>("/api/config/storage/browse");
    hostMountHint.value = res.hostMountHint || "./data:/data";
    directories.value = res.directories || [];
    breakdown.value = res.breakdown || null;
  } catch {
    // non-fatal
  } finally {
    browsing.value = false;
  }
}

function openPicker(role: "raw" | "compressed" | "tmp", currentPath: string): void {
  pickerRole.value = role;
  pickerCurrentPath.value = currentPath;
  pickerOpen.value = true;
  void loadStorageBrowse();
}

function applySelectedFolder(posixPath: string): void {
  if (pickerRole.value === "raw") draft.value.storage.rawDir = posixPath;
  else if (pickerRole.value === "compressed") draft.value.storage.compressedDir = posixPath;
  else draft.value.storage.tmpDir = posixPath;
  pickerOpen.value = false;
}

defineExpose({ isModalOpen: () => pickerOpen.value, closeModal: () => { pickerOpen.value = false; } });
onMounted(() => void loadStorageBrowse());
</script>

<style scoped>
.cfg-sec { display: grid; gap: 16px; }
.q-mount-notice { padding: 12px 14px; border-radius: 14px; border: 1px solid var(--line); background: var(--raised); display: grid; gap: 4px; font-size: var(--fs-sm); margin-bottom: 14px; }
.q-mount-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.q-own-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.q-mount-notice span { color: var(--mu); }
.q-role-list { display: grid; gap: 10px; }
.q-role-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 14px; border-radius: 14px; border: 1px solid var(--line); background: var(--raised); }
.q-role-info { display: grid; gap: 2px; min-width: 0; }
.q-role-title { font-size: var(--fs-xs); font-weight: 600; color: var(--mu); }
.q-role-path { font-size: var(--fs-md); font-weight: 700; }
.q-role-stat { font-size: var(--fs-xs); color: var(--mu); }
.q-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 14px; }
.q-field { display: grid; gap: 6px; }
.q-field label { font-size: var(--fs-xs); font-weight: 600; color: var(--mu); }
.q-label-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.q-num-box { width: 74px; min-height: 36px; padding: 0 8px; border-radius: 8px; border: 1px solid var(--line); background: var(--raised); color: var(--tx); text-align: right; }
.q-input { width: 100%; min-height: 44px; padding: 0 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--raised); color: var(--tx); }
.q-hint { font-size: var(--fs-xs); color: var(--mu); }
.q-err { margin-top: 10px; color: var(--crit); font-size: var(--fs-sm); font-weight: 600; }
.btn { min-height: 44px; }
</style>

<template>
  <ModalDialog
    :open="open"
    title-id="folder-picker-title"
    :close-on-backdrop="true"
    initial-focus-selector="#new-subfolder-input"
    @close="$emit('close')"
  >
    <div
      ref="dialogRef"
      class="q-modal-panel"
      role="document"
    >
      <div class="q-modal-head">
        <div>
          <p class="eb">{{ i18n.t("cfg.storage.sandboxBadge") }}</p>
          <h2 id="folder-picker-title">{{ i18n.t("cfg.storage.pickerTitle") }}</h2>
        </div>
        <button
          type="button"
          class="q-icon-close"
          :aria-label="i18n.t('cfg.actions.close')"
          @click="$emit('close')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      <p class="q-note">{{ i18n.t("cfg.storage.pickerHint") }}</p>

      <div v-if="loading" class="q-state">{{ i18n.t("cfg.storage.loadingDirs") }}</div>
      <div v-else class="q-dir-list" role="radiogroup" :aria-label="i18n.t('cfg.storage.pickerTitle')">
        <label
          v-for="dir in directories"
          :key="dir.posixPath"
          :class="[
            'q-dir-row',
            selectedPath === dir.posixPath ? 'selected' : '',
            !dir.writable || Boolean(dir.assignedRole && dir.assignedRole !== targetRole) ? 'disabled' : ''
          ]"
        >
          <input
            type="radio"
            name="storage-folder-choice"
            :value="dir.posixPath"
            :checked="selectedPath === dir.posixPath"
            :disabled="!dir.writable || Boolean(dir.assignedRole && dir.assignedRole !== targetRole)"
            class="q-radio-input"
            @change="selectedPath = dir.posixPath"
          />
          <div class="q-dir-main">
            <span class="mono q-dir-path">{{ dir.posixPath }}</span>
            <span class="q-dir-meta tabular-nums">
              {{ i18n.t("cfg.storage.fileStat", { count: dir.fileCount, size: formatBytes(dir.sizeBytes) }) }}
            </span>
          </div>
          <span v-if="dir.assignedRole" class="pill iris">
            {{ i18n.t(`cfg.storage.role_${dir.assignedRole}`) }}
          </span>
        </label>
      </div>

      <div aria-live="polite" class="sr-only">{{ liveAnnouncement }}</div>

      <form class="q-create-row" @submit.prevent="createSubfolder">
          <label for="new-subfolder-input" class="q-label">{{ i18n.t("cfg.storage.newSubfolderLabel") }}</label>
          <div class="q-create-controls">
            <span class="mono q-prefix">/data/</span>
            <input
              id="new-subfolder-input"
              v-model="newFolderName"
              type="text"
              class="q-input mono"
              :placeholder="i18n.t('cfg.storage.newSubfolderPlaceholder')"
            />
            <button type="submit" class="btn o" :disabled="creating || !newFolderName.trim()">
              {{ i18n.t("cfg.storage.createBtn") }}
            </button>
          </div>
        </form>

        <p v-if="errorMsg" class="q-err" role="alert">{{ errorMsg }}</p>

        <div class="q-modal-actions">
          <button type="button" class="btn o" @click="$emit('close')">
            {{ i18n.t("cfg.actions.cancel") }}
          </button>
          <button
            type="button"
            class="btn p"
            :disabled="!selectedPath"
            @click="$emit('select', selectedPath)"
          >
            {{ i18n.t("cfg.storage.useFolderBtn") }}
          </button>
        </div>
      </div>
  </ModalDialog>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import ModalDialog from "../../../components/ui/ModalDialog.vue";
import { useI18n } from "../../../i18n/index.js";
import { apiClient } from "../../../services/apiClient.js";

export interface BrowseDirItem {
  name: string;
  posixPath: string;
  fileCount: number;
  sizeBytes: number;
  writable: boolean;
  assignedRole: "raw" | "compressed" | "tmp" | null;
}

const props = defineProps<{
  open: boolean;
  targetRole: "raw" | "compressed" | "tmp";
  currentPath: string;
  directories: BrowseDirItem[];
  loading?: boolean;
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "select", posixPath: string): void;
  (e: "refresh"): void;
}>();

const i18n = useI18n();
const dialogRef = ref<HTMLElement | null>(null);
const selectedPath = ref("");
const newFolderName = ref("");
const creating = ref(false);
const errorMsg = ref("");
const liveAnnouncement = ref("");

watch(
  () => props.open,
  (_isOpen) => {
    errorMsg.value = "";
    newFolderName.value = "";
    selectedPath.value = props.currentPath;
    liveAnnouncement.value = "";
  }
);

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, idx);
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

async function createSubfolder(): Promise<void> {
  const clean = newFolderName.value.trim().replace(/^\/+/, "");
  if (!clean) return;
  creating.value = true;
  errorMsg.value = "";
  try {
    const res = await apiClient.request<{ posixPath: string }>("/api/config/storage/validate", {
      method: "POST",
      body: { path: `/data/${clean}`, createIfMissing: true },
    });
    selectedPath.value = res.posixPath;
    newFolderName.value = "";
    liveAnnouncement.value = i18n.t("cfg.storage.folderCreated", { path: res.posixPath });
    emit("refresh");
  } catch (err: any) {
    errorMsg.value = err?.message || i18n.t("cfg.storage.validateFailed");
  } finally {
    creating.value = false;
  }
}
</script>

<style scoped>
.q-modal-backdrop { position: fixed; inset: 0; z-index: 80; background: rgba(10, 10, 10, 0.62); display: grid; place-items: center; padding: 16px; }
.q-modal-panel { width: min(560px, 100%); background: var(--raised); color: var(--tx); border: 1px solid var(--line); border-radius: 20px; padding: 22px; box-shadow: var(--sh); display: grid; gap: 14px; }
.q-modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.q-modal-head h2 { font-size: var(--fs-lg); font-weight: 700; }
.q-icon-close { width: 44px; height: 44px; border-radius: 999px; display: grid; place-items: center; color: var(--mu); }
.q-icon-close svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2; }
.q-note { font-size: var(--fs-sm); color: var(--mu); }
.q-state { padding: 18px; text-align: center; color: var(--mu); border: 1px solid var(--line); border-radius: 14px; }
.q-dir-list { display: grid; gap: 8px; max-height: 240px; overflow-y: auto; }
.q-dir-row { min-height: 50px; padding: 10px 14px; border-radius: 14px; border: 1px solid var(--line); background: var(--glass); display: flex; align-items: center; justify-content: space-between; gap: 12px; text-align: left; }
.q-dir-row.selected { border-color: var(--iris); background: var(--well); }
.q-dir-row:disabled { opacity: 0.45; cursor: not-allowed; }
.q-dir-main { display: grid; gap: 2px; }
.q-dir-path { font-weight: 600; font-size: var(--fs-md); }
.q-dir-meta { font-size: var(--fs-xs); color: var(--mu); }
.q-create-row { display: grid; gap: 6px; padding-top: 8px; border-top: 1px solid var(--line); }
.q-label { font-size: var(--fs-xs); font-weight: 600; color: var(--mu); }
.q-create-controls { display: flex; align-items: center; gap: 8px; }
.q-prefix { padding: 0 10px; min-height: 44px; display: inline-flex; align-items: center; border-radius: 12px; background: var(--well); border: 1px solid var(--line); font-size: var(--fs-sm); }
.q-input { flex: 1; min-width: 0; min-height: 44px; padding: 0 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--glass); color: var(--tx); }
.q-err { color: var(--crit); font-size: var(--fs-sm); font-weight: 600; }
.q-modal-actions { display: flex; justify-content: flex-end; gap: 10px; }
.btn { min-height: 44px; }
</style>

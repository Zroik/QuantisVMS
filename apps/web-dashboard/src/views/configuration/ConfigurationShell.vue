<template>
  <div class="cfg-page">
    <header class="hd">
      <div>
        <p class="crumb">
          <span>Quantis</span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
          <b>{{ i18n.t("nav.configuration") }}</b>
        </p>
        <h1>{{ i18n.t("cfg.shell.title") }}</h1>
      </div>
      <div class="chip">
        <span :class="['dot', dirtyCount > 0 ? 'warn-dot' : '']" aria-hidden="true"></span>
        <div>
          <b>{{ dirtyCount > 0 ? i18n.t("cfg.shell.unsavedChanges", { count: dirtyCount }) : i18n.t("cfg.shell.allSaved") }}</b>
          <small>{{ draft.general.instanceName }}</small>
        </div>
      </div>
    </header>

    <div v-if="isLoading && !isLoaded" class="card q-loading">
      {{ i18n.t("cfg.shell.loading") }}
    </div>

    <div v-else class="cfg-grid">
      <nav class="cfg-left" role="tablist" :aria-label="i18n.t('cfg.shell.sectionsAria')">
        <button
          v-for="(tab, idx) in tabs"
          :id="'tab-' + tab.id"
          :key="tab.id"
          type="button"
          role="tab"
          :aria-selected="activeTab === tab.id"
          :aria-controls="'panel-' + tab.id"
          :tabindex="activeTab === tab.id ? 0 : -1"
          :class="['cfg-tab', activeTab === tab.id ? 'active' : '']"
          @click="activeTab = tab.id"
          @keydown="onTabKeydown($event, idx)"
        >
          <span>{{ i18n.t(tab.labelKey) }}</span>
          <i v-if="tabDirty(tab.sections)" class="dirty-dot" :aria-label="i18n.t('cfg.shell.modifiedBadge')"></i>
        </button>
      </nav>

      <div :id="'panel-' + activeTab" class="cfg-right" role="tabpanel" :aria-labelledby="'tab-' + activeTab">
        <p v-if="bannerMsg" class="q-banner" role="status">{{ bannerMsg }}</p>
        <p v-if="lastError" class="q-banner err" role="alert">{{ resolveErrorText(lastError) }}</p>

        <GeneralTimeSection v-if="activeTab === 'general'" />
        <CamerasOnvifSection
          v-else-if="activeTab === 'cameras'"
          ref="camerasSectionRef"
          @open-camera-modal="openCameraModal"
          @open-discovery="isDiscoveryOpen = true"
        />
        <RecordingStreamSection v-else-if="activeTab === 'recording'" />
        <AiCompressionSection v-else-if="activeTab === 'ai_compression'" />
        <StorageWatermarksSection v-else-if="activeTab === 'storage'" ref="storageSectionRef" />
        <SecurityAuditSection
          v-else-if="activeTab === 'security'"
          ref="securitySectionRef"
          @toast="showBanner"
        />

        <div v-if="dirtyCount > 0" class="sv" role="region" :aria-label="i18n.t('cfg.shell.saveBarAria')">
          <div class="sv-info">
            <span class="sv-text">
              {{ i18n.t("cfg.shell.unsavedChanges", { count: dirtyCount }) }}
            </span>
            <div v-if="!isValid" class="sv-invalid-list">
              <span class="sv-invalid-title">{{ i18n.t('cfg.shell.invalidTitle') }}:</span>
              <button
                v-for="(errKey, field) in validationErrors"
                :key="field"
                type="button"
                class="sv-err-link"
                @click="goToInvalidField(String(field))"
              >
                {{ i18n.t(errKey) }}
              </button>
            </div>
          </div>
          <div class="sv-actions">
            <button type="button" class="btn o" :disabled="isSaving" @click="isConfirmDiscardOpen = true">
              {{ i18n.t("cfg.actions.discard") }}
            </button>
            <button type="button" class="btn p" :disabled="isSaving || !isValid" @click="saveChanges">
              {{ isSaving ? i18n.t("cfg.actions.saving") : i18n.t("cfg.actions.saveChanges") }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <CameraFormModal
      :open="isCameraModalOpen"
      :camera="editingCamera"
      @close="isCameraModalOpen = false"
      @saved="onCameraSaved"
    />

    <OnvifDiscoveryModal
      :open="isDiscoveryOpen"
      @close="isDiscoveryOpen = false"
      @added="onCameraSaved"
    />

    <ConfirmDialog
      :open="isConfirmDiscardOpen"
      :title="i18n.t('cfg.shell.discardTitle')"
      :description="i18n.t('cfg.shell.discardDesc')"
      :confirm-label="i18n.t('cfg.actions.discard')"
      :cancel-label="i18n.t('cfg.actions.keepEditing')"
      destructive
      @cancel="isConfirmDiscardOpen = false"
      @confirm="confirmDiscard"
    />
  </div>
</template>

<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { onBeforeRouteLeave, useRoute } from "vue-router";
import ConfirmDialog from "../../components/ui/ConfirmDialog.vue";
import { useI18n } from "../../i18n/index.js";
import {
  useSystemConfig,
  type SystemConfigSection,
} from "../../modules/config/useSystemConfig.js";
import CameraFormModal from "./modals/CameraFormModal.vue";
import OnvifDiscoveryModal from "./modals/OnvifDiscoveryModal.vue";
import AiCompressionSection from "./sections/AiCompressionSection.vue";
import CamerasOnvifSection from "./sections/CamerasOnvifSection.vue";
import GeneralTimeSection from "./sections/GeneralTimeSection.vue";
import RecordingStreamSection from "./sections/RecordingStreamSection.vue";
import SecurityAuditSection from "./sections/SecurityAuditSection.vue";
import StorageWatermarksSection from "./sections/StorageWatermarksSection.vue";

type TabId = "general" | "cameras" | "recording" | "ai_compression" | "storage" | "security";

const i18n = useI18n();
const {
  draft,
  isLoaded,
  isLoading,
  isSaving,
  lastError,
  dirtySections,
  dirtyCount,
  validationErrors,
  isValid,
  loadFullConfig,
  save,
  revert,
} = useSystemConfig();

const VALID_TABS: readonly TabId[] = [
  "general",
  "cameras",
  "recording",
  "ai_compression",
  "storage",
  "security",
];

const route = useRoute();
const activeTab = ref<TabId>("general");

function applyRouteTab(tabParam: unknown): void {
  const candidate = String(tabParam || "").trim() as TabId;
  if (VALID_TABS.includes(candidate)) {
    activeTab.value = candidate;
  }
}

applyRouteTab(route?.query?.tab);
watch(
  () => route?.query?.tab,
  (nextTab) => applyRouteTab(nextTab)
);
const bannerMsg = ref("");
const isCameraModalOpen = ref(false);
const editingCamera = ref<any | null>(null);
const isDiscoveryOpen = ref(false);
const isConfirmDiscardOpen = ref(false);
const pendingRouteNext = ref<null | (() => void)>(null);

const camerasSectionRef = ref<InstanceType<typeof CamerasOnvifSection> | null>(null);
const storageSectionRef = ref<any>(null);
const securitySectionRef = ref<any>(null);

const tabs: Array<{ id: TabId; labelKey: string; sections: SystemConfigSection[] }> = [
  { id: "general", labelKey: "cfg.tabs.general", sections: ["general"] },
  { id: "cameras", labelKey: "cfg.tabs.cameras", sections: [] },
  { id: "recording", labelKey: "cfg.tabs.recording", sections: ["recording", "camera_streaming", "network"] },
  { id: "ai_compression", labelKey: "cfg.tabs.aiCompression", sections: ["compression", "ai_engine", "performance"] },
  { id: "storage", labelKey: "cfg.tabs.storage", sections: ["storage"] },
  { id: "security", labelKey: "cfg.tabs.security", sections: ["security"] },
];

function tabDirty(secs: SystemConfigSection[]): boolean {
  return secs.some((s) => dirtySections.value.includes(s));
}

function resolveErrorText(raw: string): string {
  return raw.startsWith("cfg.") ? i18n.t(raw) : raw;
}

function showBanner(msg: string): void {
  bannerMsg.value = msg;
  setTimeout(() => {
    if (bannerMsg.value === msg) bannerMsg.value = "";
  }, 4000);
}

function onTabKeydown(e: KeyboardEvent, currentIndex: number): void {
  let targetIndex = -1;
  if (e.key === "ArrowDown" || e.key === "ArrowRight") {
    e.preventDefault();
    targetIndex = (currentIndex + 1) % tabs.length;
  } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
    e.preventDefault();
    targetIndex = (currentIndex - 1 + tabs.length) % tabs.length;
  } else if (e.key === "Home") {
    e.preventDefault();
    targetIndex = 0;
  } else if (e.key === "End") {
    e.preventDefault();
    targetIndex = tabs.length - 1;
  }
  if (targetIndex >= 0) {
    const nextTab = tabs[targetIndex]!;
    activeTab.value = nextTab.id;
    nextTick(() => {
      document.getElementById(`tab-${nextTab.id}`)?.focus();
    });
  }
}

function getFieldTab(field: string): TabId {
  if (field.startsWith("compression") || field.startsWith("ai_engine") || field.startsWith("performance")) {
    return "ai_compression";
  }
  if (field.startsWith("storage")) {
    return "storage";
  }
  if (field.startsWith("recording") || field.startsWith("camera_streaming") || field.startsWith("network")) {
    return "recording";
  }
  if (field.startsWith("security")) {
    return "security";
  }
  return "general";
}

function goToInvalidField(field: string): void {
  const tab = getFieldTab(field);
  activeTab.value = tab;
  nextTick(() => {
    const invalidEl = document.querySelector<HTMLElement>("[aria-invalid='true']");
    invalidEl?.focus();
    invalidEl?.scrollIntoView({ behavior: "smooth", block: "center" });
  });
}

function openCameraModal(camera: any | null): void {
  editingCamera.value = camera;
  isCameraModalOpen.value = true;
}

function onCameraSaved(): void {
  camerasSectionRef.value?.reload();
  showBanner(i18n.t("cfg.cameras.savedToast"));
}

async function saveChanges(): Promise<void> {
  const ok = await save();
  if (ok) {
    showBanner(i18n.t("cfg.shell.savedToast"));
    securitySectionRef.value?.reloadAudit?.();
  }
}

function confirmDiscard(): void {
  revert();
  isConfirmDiscardOpen.value = false;
  if (pendingRouteNext.value) {
    const go = pendingRouteNext.value;
    pendingRouteNext.value = null;
    go();
  }
}

function handleGlobalKeydown(e: KeyboardEvent): void {
  if (e.key !== "Escape") return;
  if (isConfirmDiscardOpen.value) {
    isConfirmDiscardOpen.value = false;
    pendingRouteNext.value = null;
    return;
  }
  if (isCameraModalOpen.value) {
    isCameraModalOpen.value = false;
    return;
  }
  if (isDiscoveryOpen.value) {
    isDiscoveryOpen.value = false;
    return;
  }
  if ((camerasSectionRef.value as any)?.isModalOpen?.()) {
    (camerasSectionRef.value as any).closeModal();
    return;
  }
  if (storageSectionRef.value?.isModalOpen?.()) {
    storageSectionRef.value.closeModal();
    return;
  }
  if (securitySectionRef.value?.isModalOpen?.()) {
    securitySectionRef.value.closeModal();
    return;
  }
  if (dirtyCount.value > 0) {
    e.preventDefault();
    isConfirmDiscardOpen.value = true;
  }
}

onBeforeRouteLeave((_to, _from, next) => {
  if (dirtyCount.value > 0) {
    pendingRouteNext.value = () => next();
    isConfirmDiscardOpen.value = true;
    next(false);
    return;
  }
  next();
});

onMounted(() => {
  void loadFullConfig();
  window.addEventListener("keydown", handleGlobalKeydown);
});

onUnmounted(() => {
  window.removeEventListener("keydown", handleGlobalKeydown);
});
</script>

<style scoped>
.cfg-page { padding: 24px 28px 96px; max-width: 1320px; margin: 0 auto; }
.q-loading { text-align: center; padding: 36px; color: var(--mu); }
.cfg-grid { display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: 20px; align-items: start; }
.cfg-left { position: sticky; top: 20px; display: grid; gap: 6px; padding: 10px; border-radius: 20px; background: var(--glass); border: 1px solid var(--line); }
.cfg-tab { min-height: 44px; padding: 0 14px; border-radius: 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px; text-align: left; font-weight: 600; font-size: var(--fs-sm); color: var(--mu); }
.cfg-tab:hover { background: var(--well); color: var(--tx); }
.cfg-tab.active { background: var(--ink); color: var(--oi); }
.dirty-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--orange); flex-shrink: 0; }
.cfg-right { min-width: 0; display: grid; gap: 16px; }
.dot.warn-dot { background: var(--orange); box-shadow: none; }
.q-banner { padding: 12px 16px; border-radius: 14px; border: 1px solid var(--line); background: var(--raised); color: var(--good); font-weight: 600; font-size: var(--fs-sm); }
.q-banner.err { color: var(--crit); }
.sv { position: sticky; bottom: 20px; margin-inline: auto; width: min(680px, 100%); z-index: 20; display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; padding: 12px 18px; border-radius: 999px; background: var(--dock); color: var(--on-dock); border: 1px solid var(--rim); box-shadow: var(--sh); }
.sv-info { display: flex; flex-direction: column; gap: 4px; }
.sv-invalid-list { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: var(--fs-xs); }
.sv-invalid-title { color: var(--crit); font-weight: 700; }
.sv-err-link { background: none; border: none; padding: 0; color: var(--crit); text-decoration: underline; cursor: pointer; font: inherit; font-size: var(--fs-xs); }
.sv-err-link:hover { opacity: 0.8; }
.sv-text { font-weight: 600; font-size: var(--fs-sm); }
.sv-actions { display: flex; gap: 8px; }
.btn { min-height: 44px; }
@media (max-width: 900px) {
  .cfg-page { padding: 16px 14px 110px; }
  .cfg-grid { grid-template-columns: 1fr; }
  .cfg-left { position: static; display: flex; overflow-x: auto; gap: 6px; }
  .cfg-tab { white-space: nowrap; flex-shrink: 0; }
  .sv { bottom: 84px; border-radius: 20px; }
}
</style>

<template>
  <div class="matrix-view app">
    <p class="crumb">
      Quantis
      <svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6" /></svg>
      <b>{{ t('nav.liveView') }}</b>
    </p>

    <div class="hd">
      <h1>{{ t('nav.liveView') }}</h1>
      <div class="chip" aria-live="off">
        <i class="dot" :class="{ pulse: streamingTileCount > 0 }"></i>
        <b class="mono">{{ camerasStore.cameras.length }} {{ t('matrix.cameraUnit') }}</b>
        <hr />
        <div>
          <b>WebRTC WHEP</b>
          <small>{{ t('matrix.lowLatency') }}</small>
        </div>
      </div>
    </div>

    <div class="card rv" style="--i:0; margin-bottom: 16px; padding: 12px 18px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px;">
      <div style="display: flex; align-items: center; gap: 12px;">
        <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .08em; color: var(--mu);">{{ t('matrix.gridCols') }}</span>
        <div class="seg" role="group" :aria-label="t('matrix.gridCols')">
          <button
            type="button"
            v-for="cols in [1, 2, 3, 4]"
            :key="cols"
            @click="gridCols = cols"
            :aria-pressed="gridCols === cols"
            class="mono"
          >
            {{ cols === 1 ? t('matrix.colSingle') : t('matrix.colPlural', { count: cols }) }}
          </button>
        </div>
      </div>

      <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
        <button
          v-if="authStore.isAdmin"
          type="button"
          class="btn o rec-btn"
          :class="{ on: recordingEnabled === true }"
          :aria-pressed="recordingEnabled === true"
          :disabled="recordingBusy"
          :title="recordingEnabled ? t('matrix.stopRecordingTooltip') : t('matrix.startRecordingTooltip')"
          @click="requestRecordingToggle"
        >
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            style="width: 18px; height: 18px"
            :fill="recordingEnabled === true ? 'currentColor' : 'none'"
            stroke="currentColor"
            stroke-width="2"
          >
            <circle cx="12" cy="12" r="7" />
          </svg>
          <span>{{ recordingEnabled === true ? t('matrix.recordingOn') : t('matrix.recordingOff') }}</span>
        </button>
        <span v-if="recordingError" class="rec-error" role="alert">{{ recordingError }}</span>
        <button
          type="button"
          @click="showTogglePanel = !showTogglePanel"
          class="btn o"
          :class="{ active: showTogglePanel }"
          :title="t('matrix.aiFilterTooltip')"
        >
          <svg viewBox="0 0 24 24">
            <path d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" />
          </svg>
          <span>{{ t('matrix.aiFilter') }}</span>
        </button>
      </div>
    </div>

    <div class="matrix-layout" :class="{ 'with-panel': showTogglePanel && activeCamera }">
      <div class="stream-area">
        <div v-if="camerasStore.isLoading" class="grid-streams" :class="gridClasses">
          <Skeleton v-for="i in 4" :key="i" class="aspect-video w-full rounded-2xl" />
        </div>

        <div v-else-if="camerasStore.error" class="card empty-card">
          <p class="text-sm font-medium" style="color:var(--warn)">{{ camerasStore.error }}</p>
          <button type="button" class="btn p" style="margin-top:12px" @click="camerasStore.fetchCameras()">
            {{ t('timeline.retry') }}
          </button>
        </div>

        <div v-else-if="camerasStore.cameras.length === 0" class="card empty-card">
          <CameraIcon class="h-10 w-10 mx-auto text-zinc-500 mb-3" />
          <p class="text-sm font-medium" style="color:var(--muted)">{{ t('matrix.noCameras') }}</p>
          <router-link
            v-if="authStore.isAdmin"
            :to="{ name: 'configuration' }"
            class="btn p inline-flex mt-4 no-underline"
          >
            {{ t('matrix.addCamera') }}
          </router-link>
        </div>

        <div v-else class="grid-streams" :class="gridClasses">
          <article
            v-for="camera in camerasStore.cameras"
            :key="camera.id"
            class="cam-tile"
            :class="{ selected: activeCamera?.id === camera.id }"
          >
            <div class="cam-header">
              <button
                type="button"
                class="cam-select-btn"
                :aria-pressed="activeCamera?.id === camera.id"
                @click="selectCamera(camera.id)"
              >
                <span class="cam-name">{{ camera.name }}</span>
                <span class="mono ip">{{ camera.rtsp_host }}</span>
              </button>
              <div style="display:flex; align-items:center; gap:6px">
                <button
                  v-if="authStore.isAdmin && camera.onvif_xaddr"
                  type="button"
                  class="ptz-pill-btn"
                  @click.stop="openOnvifPanel(camera.id)"
                  :title="t('matrix.openOnvif')"
                >
                  <svg class="w-3 h-3 inline" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                    <circle cx="12" cy="12" r="3" stroke-width="2" />
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 2v3m0 14v3M2 12h3m14 0h3" />
                  </svg>
                  <span class="mono" style="font-size:10px">ONVIF</span>
                </button>
                <span
                  v-if="recordingEnabled === true && isCameraEnabled(camera)"
                  class="rec-pill mono"
                  aria-label="REC"
                >
                  <i class="rec-dot" aria-hidden="true"></i>REC
                </span>
                <span
                  v-if="isCameraEnabled(camera) && tileStates[camera.id] === 'streaming'"
                  class="pill"
                >
                  {{ t('matrix.online') }}
                </span>
                <span
                  v-else-if="isCameraEnabled(camera) && tileStates[camera.id] !== 'offline'"
                  class="pill iris"
                >
                  {{ t('matrix.reconnecting') }}
                </span>
                <span v-else class="offline-pill mono">
                  {{ isCameraEnabled(camera) ? t('matrix.offline') : t('matrix.disabledBadge') }}
                </span>
              </div>
            </div>

            <div class="video-container" @click="selectCamera(camera.id)">
              <VideoPlayer
                v-if="isCameraEnabled(camera)"
                :camera-id="camera.id"
                :stream-path="camera.stream_path || `cam${camera.parent_camera_id ?? camera.id}`"
                :split-count="camera.split_count || 1"
                :slice-index="camera.slice_index || 0"
                :boxes="resolveCameraBoxes(camera)"
                :last-updated="resolveCameraBoxTimestamp(camera)"
                @status-change="(st) => setTileState(camera.id, st)"
              />
              <div v-else class="video-offline">{{ t('matrix.cameraDisabled') }}</div>
            </div>
          </article>
        </div>
      </div>

      <div v-if="showTogglePanel && activeCamera" class="ai-panel">
        <article class="card">
          <div class="panel-head">
            <div>
              <span class="eyebrow">{{ t('matrix.targetCamera') }} #{{ activeCamera.id }}</span>
              <h2>{{ activeCamera.name }}</h2>
            </div>
            <button
              type="button"
              @click="showTogglePanel = false"
              :aria-label="t('common.close')"
              class="close-btn"
            >
              <XIcon class="w-4 h-4" />
            </button>
          </div>

          <div v-if="authStore.isAdmin" class="panel-tabs">
            <button
              type="button"
              class="tab-btn"
              :class="{ active: panelTab === 'yolo' }"
              @click="panelTab = 'yolo'"
            >
              <svg class="w-3.5 h-3.5 inline mr-1" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                <rect x="3" y="3" width="18" height="18" rx="2" stroke-width="2" />
                <path d="M9 9h6v6H9z" stroke-width="2" />
              </svg>
              {{ t('matrix.aiDetection') }}
            </button>
            <button
              type="button"
              class="tab-btn"
              :class="{ active: panelTab === 'onvif' }"
              @click="panelTab = 'onvif'"
            >
              <svg class="w-3.5 h-3.5 inline mr-1" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                <circle cx="12" cy="12" r="4" stroke-width="2" />
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 2v4m0 12v4M2 12h4m12 0h4" />
              </svg>
              {{ t('matrix.onvifControl') }}
            </button>
          </div>

          <div v-if="panelTab === 'yolo' || !authStore.isAdmin" class="pt-1">
            <ClassTogglePanel
              :key="activeCamera.id"
              :camera-id="activeCamera.id"
              :initial-classes="activeCamera.active_yolo_classes"
              :initial-confidence="activeCamera.confidence_threshold"
            />
          </div>

          <div v-else class="pt-1">
            <CameraControlPanel :camera-id="activeCamera.id" />
          </div>
        </article>
      </div>
    </div>

    <ConfirmDialog
      :open="showStopRecordingDialog"
      :title="t('matrix.stopRecordingTitle')"
      :description="t('matrix.stopRecordingDesc')"
      :confirm-label="t('matrix.stopRecordingConfirm')"
      :cancel-label="t('common.cancel')"
      destructive
      :loading="recordingBusy"
      @confirm="applyRecordingToggle(false)"
      @cancel="showStopRecordingDialog = false"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from "vue";
import { Camera as CameraIcon, X as XIcon } from "lucide-vue-next";
import Skeleton from "../components/ui/Skeleton.vue";
import ConfirmDialog from "../components/ui/ConfirmDialog.vue";
import VideoPlayer from "../components/VideoPlayer.vue";
import ClassTogglePanel from "../components/ClassTogglePanel.vue";
import CameraControlPanel from "../components/CameraControlPanel.vue";
import { apiClient } from "../services/apiClient.js";
import { useAuthStore } from "../stores/auth.js";
import { useCamerasStore, type Camera } from "../stores/cameras.js";
import { useSocketStore } from "../stores/socket.js";
import { useI18n } from "../i18n/index.js";

const { t } = useI18n();
const authStore = useAuthStore();
const camerasStore = useCamerasStore();
const socketStore = useSocketStore();

const gridCols = ref<number>(2);
const showTogglePanel = ref<boolean>(false);
const panelTab = ref<"yolo" | "onvif">("yolo");
const tileStates = ref<Record<number, "connecting" | "streaming" | "offline">>({});

const isCameraEnabled = (cam: Camera) => Boolean(cam.enabled) && Number(cam.enabled) !== 0;

const setTileState = (camId: number, state: "connecting" | "streaming" | "offline") => {
  tileStates.value[camId] = state;
};

const streamingTileCount = computed(
  () => Object.values(tileStates.value).filter((st) => st === "streaming").length
);

const recordingEnabled = ref<boolean | null>(null);
const recordingBusy = ref<boolean>(false);
const showStopRecordingDialog = ref<boolean>(false);
const recordingError = ref<string | null>(null);
let recordingReqSeq = 0;

const fetchRecordingState = async () => {
  const seq = ++recordingReqSeq;
  recordingBusy.value = true;
  try {
    const res = await apiClient.rawFetch("/api/recordings/recording-state");
    if (seq !== recordingReqSeq) return;
    if (!res.ok) {
      recordingError.value = t("matrix.recordingUpdateFailed");
      return;
    }
    const data = await res.json();
    if (seq !== recordingReqSeq) return;
    recordingEnabled.value = Boolean(data.enabled);
    recordingError.value = null;
  } catch {
    if (seq === recordingReqSeq) {
      recordingError.value = t("matrix.recordingUpdateFailed");
    }
  } finally {
    if (seq === recordingReqSeq) {
      recordingBusy.value = false;
    }
  }
};

const applyRecordingToggle = async (enabled: boolean) => {
  const seq = ++recordingReqSeq;
  showStopRecordingDialog.value = false;
  recordingBusy.value = true;
  recordingError.value = null;
  try {
    const res = await apiClient.rawFetch("/api/recordings/recording-state", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (seq !== recordingReqSeq) return;
    if (!res.ok) {
      recordingError.value = t("matrix.recordingUpdateFailed");
      return;
    }
    const data = await res.json();
    if (seq !== recordingReqSeq) return;
    recordingEnabled.value = Boolean(data.enabled);
    if (data.recorder_acknowledged === false) {
      recordingError.value = t("matrix.recordingUpdateFailed");
    }
  } catch {
    if (seq === recordingReqSeq) {
      recordingError.value = t("matrix.recordingUpdateFailed");
    }
  } finally {
    if (seq === recordingReqSeq) {
      recordingBusy.value = false;
    }
  }
};

const requestRecordingToggle = () => {
  if (recordingBusy.value) return;
  if (recordingEnabled.value === null) {
    void fetchRecordingState();
    return;
  }
  if (recordingEnabled.value) {
    showStopRecordingDialog.value = true;
    return;
  }
  void applyRecordingToggle(true);
};

watch(
  () => authStore.isAdmin,
  (isAdmin) => {
    if (isAdmin && recordingEnabled.value === null && !recordingBusy.value) {
      void fetchRecordingState();
    }
  }
);

watch(
  () => socketStore.recordingEnabled,
  (enabled) => {
    if (typeof enabled === "boolean") {
      recordingEnabled.value = enabled;
      recordingError.value = null;
    }
  }
);

watch(
  () => socketStore.isConnected,
  (connected) => {
    if (connected && authStore.isAdmin && !recordingBusy.value) {
      void fetchRecordingState();
    }
  }
);

const resolveCameraBoxes = (camera: Camera) => {
  if (socketStore.cameraDetections[camera.id]) {
    return socketStore.cameraDetections[camera.id]!.boxes;
  }
  if (camera.parent_camera_id && socketStore.cameraDetections[camera.parent_camera_id]) {
    return socketStore.cameraDetections[camera.parent_camera_id]!.boxes;
  }
  return [];
};

const resolveCameraBoxTimestamp = (camera: Camera) => {
  if (socketStore.cameraDetections[camera.id]) {
    return socketStore.cameraDetections[camera.id]!.timestamp;
  }
  if (camera.parent_camera_id && socketStore.cameraDetections[camera.parent_camera_id]) {
    return socketStore.cameraDetections[camera.parent_camera_id]!.timestamp;
  }
  return 0;
};

const openOnvifPanel = (camId: number) => {
  if (!authStore.isAdmin) return;
  camerasStore.activeCameraId = camId;
  panelTab.value = "onvif";
  showTogglePanel.value = true;
};

const gridClasses = computed(() => {
  switch (gridCols.value) {
    case 1:
      return "cols-1";
    case 3:
      return "cols-3";
    case 4:
      return "cols-4";
    case 2:
    default:
      return "cols-2";
  }
});

const activeCamera = computed(() => {
  return (
    camerasStore.cameras.find((c) => c.id === camerasStore.activeCameraId) ||
    camerasStore.cameras[0]
  );
});

const selectCamera = (id: number) => {
  camerasStore.activeCameraId = id;
};

const joinedRooms = new Set<number>();

watch(
  () => camerasStore.cameras.map((c) => c.id),
  (nextIds) => {
    const nextSet = new Set(nextIds);
    for (const oldId of Array.from(joinedRooms)) {
      if (!nextSet.has(oldId)) {
        socketStore.leaveCameraRoom(oldId);
        joinedRooms.delete(oldId);
      }
    }
    for (const id of nextIds) {
      if (!joinedRooms.has(id)) {
        socketStore.joinCameraRoom(id);
        joinedRooms.add(id);
      }
    }
  },
  { immediate: true }
);

onMounted(async () => {
  if (authStore.isAdmin) void fetchRecordingState();
  await camerasStore.fetchCameras();
  if (camerasStore.cameras.length === 3) {
    gridCols.value = 3;
  }
});

onUnmounted(() => {
  for (const id of joinedRooms) {
    socketStore.leaveCameraRoom(id);
  }
  joinedRooms.clear();
});
</script>

<style scoped>
.matrix-view {
  min-width: 0;
  width: 100%;
  padding: 24px clamp(16px, 2vw, 32px) 48px;
}

.matrix-layout {
  display: grid;
  grid-template-columns: 1fr;
  gap: 16px;
  align-items: start;
}

.matrix-layout.with-panel {
  grid-template-columns: 8fr 4fr;
}

@media (max-width: 1024px) {
  .matrix-layout.with-panel {
    grid-template-columns: 1fr;
  }
}

.grid-streams {
  display: grid;
  gap: 16px;
}

.grid-streams.cols-1 { grid-template-columns: 1fr; }
.grid-streams.cols-2 { grid-template-columns: repeat(2, 1fr); }
.grid-streams.cols-3 { grid-template-columns: repeat(3, 1fr); }
.grid-streams.cols-4 { grid-template-columns: repeat(4, 1fr); }

@media (max-width: 768px) {
  .grid-streams.cols-2, .grid-streams.cols-3, .grid-streams.cols-4 {
    grid-template-columns: 1fr;
  }
}

.cam-tile {
  background: var(--surface);
  border-radius: 16px;
  box-shadow: var(--ring);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  transition: transform .15s, box-shadow .15s;
}

.cam-tile.selected {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.cam-header {
  padding: 8px 14px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  box-shadow: 0 1px 0 var(--hair);
  background: var(--surface);
}

.cam-select-btn {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-height: 40px;
  overflow: hidden;
  text-align: left;
  flex: 1;
}

@media (pointer: coarse) {
  .cam-select-btn,
  .ptz-pill-btn {
    min-height: 44px;
  }
}

.cam-name {
  font-weight: 600;
  font-size: 13px;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cam-header .ip {
  font-size: 11px;
  color: var(--faint);
}

.offline-pill {
  font-size: 11px;
  color: var(--muted);
  background: var(--surface-2);
  padding: 3px 10px;
  border-radius: 999px;
}

.video-container {
  aspect-ratio: 16 / 9;
  width: 100%;
  background: #000000;
  position: relative;
  cursor: pointer;
}

.video-offline {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #b8b8b2;
  font-size: 13px;
}

.empty-card {
  padding: 48px;
  text-align: center;
}

.panel-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  padding-bottom: 12px;
  margin-bottom: 14px;
  box-shadow: 0 1px 0 var(--hair);
}

.close-btn {
  min-width: 44px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  border-radius: 8px;
}

.close-btn:hover {
  color: var(--text);
  background: var(--surface-2);
}

.ptz-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 32px;
  padding: 2px 9px;
  border-radius: 9999px;
  background: var(--ac);
  border: 1px solid var(--line);
  color: var(--oa);
  cursor: pointer;
  transition: opacity 0.15s ease;
}

.ptz-pill-btn:hover {
  opacity: 0.88;
}

.panel-tabs {
  display: flex;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 3px;
  gap: 4px;
  margin-bottom: 14px;
}

.tab-btn {
  flex: 1;
  min-height: 38px;
  padding: 6px 10px;
  font-size: 12px;
  font-weight: 500;
  border-radius: 7px;
  color: var(--muted);
  border: none;
  background: transparent;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
  display: flex;
  align-items: center;
  justify-content: center;
}

.tab-btn:hover {
  color: var(--text);
}

.tab-btn.active {
  background: var(--surface-2);
  color: var(--text);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

.rec-btn.on {
  background: var(--crit);
  color: var(--oi);
  box-shadow: inset 0 0 0 1px transparent;
}

.rec-btn.on:hover {
  background: var(--crit);
  opacity: 0.9;
}

.rec-btn:disabled {
  opacity: 0.55;
  cursor: progress;
}

@media (pointer: coarse) {
  .rec-btn {
    min-height: 44px;
  }
}

.rec-error {
  font-size: 12px;
  color: var(--warn);
}

.rec-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  background: var(--crit);
  color: var(--oi);
}

.rec-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
</style>

<template>
  <div class="timeline-view workstation" :class="{ 'rail-hidden': !railOpen }" @keydown.esc="closeDetails">
    <h1 class="sr-only">{{ t('nav.playback') }}</h1>

    <section class="stage-col" :aria-label="t('timeline.playerTitle')">
      <header class="cam-header" ref="headerRef">
        <div class="cam-select-wrap">
          <select id="playback-camera" v-model="selectedCamId" class="camera-select" :aria-label="t('timeline.selectCamera')" :disabled="!hasCameras" @change="onCameraChange">
            <option v-if="!hasCameras" :value="0">{{ t('timeline.noCameras') }}</option>
            <option v-for="cam in camerasStore.cameras" :key="cam.id" :value="cam.id">{{ cam.name }}</option>
          </select>
          <button class="btn o icon" type="button" :title="t('timeline.refreshTooltip')" :aria-label="t('timeline.refresh')" :disabled="!hasCameras" @click="fetchRecordings()"><RefreshCw /></button>
        </div>
        <button v-if="activeRecording" ref="detailsTrigger" class="seg-summary-btn mono" type="button" :aria-expanded="detailsOpen" aria-controls="playback-details" :aria-label="t('timeline.segmentDetails')" @click="detailsOpen = !detailsOpen">
          <span class="sdot" :class="{ done: isRecordingPlayable(activeRecording), rec: activeRecording.status === 'RECORDING' }"></span>
          <b>#{{ activeRecording.id }}</b>
          <span>{{ formatDateTime(activeRecording.started_at) }}</span>
          <Info />
        </button>
        <div class="header-actions">
          <button class="btn o" type="button" :disabled="!isPlayerReady" :title="t('timeline.captureSnapshot')" @click="captureSnapshot"><Camera /><span>{{ t('timeline.snapshotShort') }}</span></button>
          <button class="btn p" type="button" :disabled="!activeRecording" :aria-label="t('timeline.downloadMp4')" @click="downloadVideo"><Download /><span>MP4</span></button>
          <button class="btn o icon" type="button" :aria-expanded="railOpen" aria-controls="playback-rail" :aria-label="t('timeline.toggleRail')" :title="t('timeline.toggleRail')" @click="railOpen = !railOpen"><PanelRight /></button>
        </div>

        <section v-if="activeRecording" v-show="detailsOpen" id="playback-details" class="info-popover" :aria-label="t('timeline.segmentDetails')">
          <div class="pop-head">
            <h2 class="mono">{{ t('timeline.segmentPrefix') }} #{{ activeRecording.id }}</h2>
            <button class="btn o sm icon" type="button" :aria-label="t('timeline.closeDetails')" @click="closeDetails()"><X /></button>
          </div>
          <dl class="pop-dl">
            <dt>{{ t('timeline.camera') }}</dt><dd>{{ currentCameraName }}</dd>
            <dt>{{ t('timeline.recordedAt') }}</dt><dd>{{ formatDateTime(activeRecording.started_at) }}</dd>
            <dt>{{ t('timeline.durationLabel') }}</dt><dd>{{ formatDuration(activeRecording.duration_sec) }}</dd>
            <dt>{{ t('timeline.rawFile') }}</dt><dd>{{ formatBytes(activeRecording.raw_size_bytes) }}</dd>
            <dt>{{ t('timeline.compressedFile') }}</dt><dd>{{ formatBytes(activeRecording.compressed_size_bytes) }}</dd>
            <dt>{{ t('timeline.compressionRatio') }}</dt><dd>{{ compressionRatioStr }}</dd>
            <dt>{{ t('timeline.vmafQuality') }}</dt><dd :style="{ color: vmafIndicatorColor }">{{ vmafScoreText }}</dd>
            <dt>{{ t('timeline.nodeStatus') }}</dt><dd>{{ activeRecording.status }}</dd>
          </dl>
          <div class="seg detail-stream" role="group" :aria-label="t('timeline.streamModeLabel')">
            <button type="button" :aria-pressed="streamMode === 'compressed'" :disabled="!isCurrentRecordingCompressed" @click="setStreamMode('compressed')">{{ t('timeline.streamModeCompressed') }}</button>
            <button type="button" :aria-pressed="streamMode === 'raw'" :disabled="!isCurrentRecordingRawAvailable" @click="setStreamMode('raw')">{{ t('timeline.streamModeRaw') }}</button>
          </div>
        </section>
      </header>

      <div class="viewport" ref="playerContainerRef">
        <div class="video-frame">
          <video
            v-if="videoPlaybackUrl"
            ref="playbackVideoRef"
            class="video-el"
            :style="timelineVideoStyle"
            playsinline
            preload="metadata"
            :src="videoPlaybackUrl"
            @timeupdate="onTimeUpdate"
            @loadedmetadata="onLoadedMetadata"
            @error="onVideoError"
            @ended="onVideoEnded"
            @play="isPlaying = true"
            @pause="isPlaying = false"
            @click="togglePlay"
          ></video>
          <div v-if="videoError" class="no-signal" role="status">
            <div>
              <b>{{ t('timeline.videoLoadFailed') }}</b>
              <p>{{ videoError }}</p>
              <button class="btn o sm retry" type="button" @click="retryPlayback">{{ t('timeline.retry') }}</button>
            </div>
          </div>
          <div v-else-if="!videoPlaybackUrl" class="no-signal" role="status">
            <div>
              <b>{{ !hasCameras ? t('timeline.emptyNoCameras') : isTicketLoading || isRecordingsLoading ? t('common.loading') : !hasRecordings ? t('timeline.emptyNoRecordings') : t('timeline.emptySelectSegment') }}</b>
              <p v-if="!hasCameras">
                {{ t('timeline.addCameraPrompt') }}
                <router-link v-if="authStore.isAdmin" :to="{ name: 'configuration' }">{{ t('nav.configuration') }}</router-link>
                <span v-else>{{ t('nav.configuration') }}</span>
              </p>
            </div>
          </div>
          <button v-else-if="!isPlaying" class="big-play" type="button" :aria-label="t('timeline.play')" @click="togglePlay"><Play /></button>
        </div>
      </div>

      <div class="deck">
        <div class="transport" role="group" :aria-label="t('timeline.playerTitle')">
          <div class="jog">
            <button class="btn o sm icon" type="button" :title="t('timeline.prevSegment')" :aria-label="t('timeline.prevSegment')" :disabled="!hasPreviousSegment" @click="playPreviousSegment"><SkipBack /></button>
            <button class="btn o sm mono" type="button" :disabled="!isPlayerReady" @click="stepSeconds(-5)">-5s</button>
            <button class="btn o sm mono" type="button" :disabled="!isPlayerReady" @click="stepSeconds(-1)">-1s</button>
            <button class="btn p sm" type="button" :disabled="!isPlayerReady" @click="togglePlay">
              <Pause v-if="isPlaying" /><Play v-else />
              {{ isPlaying ? t('timeline.pauseAction') : t('timeline.play') }}
            </button>
            <button class="btn o sm mono" type="button" :disabled="!isPlayerReady" @click="stepSeconds(1)">+1s</button>
            <button class="btn o sm mono" type="button" :disabled="!isPlayerReady" @click="stepSeconds(5)">+5s</button>
            <button class="btn o sm icon" type="button" :title="t('timeline.nextSegment')" :aria-label="t('timeline.nextSegment')" :disabled="!hasNextSegment" @click="playNextSegment"><SkipForward /></button>
          </div>

          <div class="time-readout mono">
            <span class="wall">{{ playbackClock }}</span>
            <span class="rel">{{ formatElapsedValueText }}</span>
          </div>

          <div class="deck-right">
            <div class="seg" role="group" :aria-label="t('timeline.playbackRate')">
              <button v-for="rate in [0.5, 1, 1.5, 2, 4]" :key="rate" type="button" :aria-pressed="playbackRate === rate" :disabled="!isPlayerReady" @click="setPlaybackRate(rate)">{{ rate }}×</button>
            </div>
            <button class="btn o sm" type="button" :aria-pressed="autoAdvance" :aria-label="t('timeline.autoAdvance')" :title="t('timeline.autoAdvanceTooltip')" @click="autoAdvance = !autoAdvance"><ArrowRight />{{ t('timeline.autoShort') }}</button>
            <button class="btn o sm icon" type="button" :title="t('timeline.fullscreen')" :aria-label="t('timeline.fullscreen')" @click="toggleFullscreen"><Maximize /></button>
          </div>
        </div>

        <div class="tl-wrap">
          <div class="tl-track" :title="activityWindowsSource === 'unavailable' ? t('timeline.activityIndexUnavailable') : undefined" :style="{ '--progress': seekProgress + '%' }">
            <div class="tl-fill"></div>
            <i v-for="w in activityWindows" :key="w.start_offset_sec" class="activity-mark" :style="getActivityBarStyle(w)" aria-hidden="true"></i>
            <div class="tl-head"></div>
            <input class="seek-input" type="range" min="0" :max="effectiveDurationSec" step="any"
              :value="currentTimeSec" :disabled="!isPlayerReady" :aria-label="t('timeline.seekTime')"
              :aria-valuetext="formatElapsedValueText" @input="seekToTime(Number(($event.target as HTMLInputElement).value))" />
          </div>
          <div class="tl-axis mono" aria-hidden="true">
            <span v-for="fraction in [0, .25, .5, .75, 1]" :key="fraction">{{ formatSeconds(effectiveDurationSec * fraction) }}</span>
          </div>
        </div>
      </div>
    </section>

    <aside id="playback-rail" v-show="railOpen" class="rail-col" :aria-label="t('timeline.playbackRail')">
      <section class="rail-card" aria-labelledby="playback-segments">
        <header class="card-hd">
          <h2 id="playback-segments">{{ t('timeline.segmentsShort') }} <span class="count-pill mono">{{ recordingsTotal }}</span></h2>
          <select v-model="recordingStatusFilter" class="sel sm" @change="fetchRecordings(1)" :aria-label="t('timeline.allStatus')">
            <option value="ALL">{{ t('timeline.allStatus') }}</option>
            <option value="FINISHED">{{ t('timeline.statusFinished') }}</option>
            <option value="COMPRESSED">{{ t('timeline.statusCompressed') }}</option>
            <option value="RECORDING">{{ t('timeline.statusRecording') }}</option>
          </select>
        </header>
        <div class="rail-filters">
          <div class="day-chips" role="group" :aria-label="t('timeline.dateFromLabel')">
            <button class="chip-btn" type="button" :aria-pressed="!recordingsFrom && !recordingsTo" @click="clearDateFilters">{{ t('timeline.allDates') }}</button>
            <button v-for="day in quickDates" :key="day" class="chip-btn" type="button" :aria-pressed="recordingsFrom === day && recordingsTo === day" @click="selectDate(day)">{{ dateChipFormat.format(new Date(day)) }}</button>
          </div>
          <div class="filter-row">
            <input v-model="recordingsFrom" type="date" class="sel sm mono" data-testid="recordings-from-input" :disabled="!hasCameras" :aria-label="t('timeline.dateFromLabel')" @change="onDateFilterChange" />
            <input v-model="recordingsTo" type="date" class="sel sm mono" data-testid="recordings-to-input" :disabled="!hasCameras" :aria-label="t('timeline.dateToLabel')" @change="onDateFilterChange" />
          </div>
        </div>
        <div class="rail-list">
          <p v-if="isRecordingsLoading" class="empty-state" role="status">{{ t('timeline.loadingRecordings') }}</p>
          <div v-else-if="recordingsError" class="empty-state" role="status">
            <p>{{ recordingsError }}</p>
            <button class="btn o sm retry" type="button" @click="fetchRecordings()">{{ t('timeline.retry') }}</button>
          </div>
          <p v-else-if="!filteredRecordings.length" class="empty-state">{{ t('timeline.emptyNoRecordings') }}</p>
          <button v-for="rec in isRecordingsLoading || recordingsError ? [] : filteredRecordings" :key="rec.id" class="seg-row segment-card-row" type="button" :aria-current="activeRecording?.id === rec.id ? 'true' : undefined" @click="selectRecording(rec)">
            <span class="row-top">
              <span class="row-time"><i class="dot-sm" :class="{ done: isRecordingPlayable(rec), rec: rec.status === 'RECORDING' }"></i>{{ formatDateTime(rec.started_at) }}</span>
              <span class="dur-tag mono">{{ formatDuration(rec.duration_sec) }}</span>
            </span>
            <span class="row-sub mono">
              <span>#{{ rec.id }} · {{ rec.status }}</span>
              <span>{{ formatBytes(rec.compressed_size_bytes || rec.raw_size_bytes) }}</span>
            </span>
          </button>
        </div>
        <footer class="rail-foot">
          <button type="button" class="btn o sm" data-testid="segments-prev-btn" :disabled="recordingsPage <= 1 || isRecordingsLoading" @click="goToRecordingsPage(recordingsPage - 1)">{{ t('timeline.prevPage') }}</button>
          <span class="mono">{{ t('timeline.pageIndicator', { page: recordingsPage, totalPages: totalRecordingsPages }) }}</span>
          <button type="button" class="btn o sm" data-testid="segments-next-btn" :disabled="recordingsPage >= totalRecordingsPages || isRecordingsLoading" @click="goToRecordingsPage(recordingsPage + 1)">{{ t('timeline.nextPage') }}</button>
        </footer>
      </section>

      <section class="rail-card" aria-labelledby="playback-events">
        <header class="card-hd">
          <h2 id="playback-events">{{ t('timeline.eventsShort') }} <span class="count-pill mono">{{ filteredEvents.length }}</span></h2>
          <select v-model="minConfidence" class="sel sm mono" :aria-label="t('timeline.allConfidence')">
            <option :value="0">{{ t('timeline.confidenceShort') }}</option>
            <option :value="0.4">≥ 40%</option>
            <option :value="0.6">≥ 60%</option>
            <option :value="0.8">≥ 80%</option>
          </select>
        </header>
        <div class="rail-filters">
          <div class="day-chips" role="group" :aria-label="t('timeline.eventCategories')">
            <button v-for="[cat, label] in eventCategories" :key="cat" class="chip-btn" type="button" :aria-pressed="selectedEventFilter === cat" @click="selectedEventFilter = cat">{{ t(label) }}</button>
          </div>
        </div>
        <div class="rail-list">
          <p v-if="!filteredEvents.length" class="empty-state">{{ t('timeline.noEventsMatch') }}</p>
          <button v-for="ev in filteredEvents" :key="ev.id" class="evt-row event-card-row" type="button" @click="seekToEvent(ev)">
            <span class="row-top">
              <span class="row-time"><i class="dot-sm evt"></i>{{ ev.class_name }}</span>
              <span class="dur-tag iris mono">{{ (ev.confidence * 100).toFixed(0) }}%</span>
            </span>
            <span class="row-sub mono"><span>{{ formatTime(ev.detected_at, true) }}</span><span>+{{ getEventOffsetSec(ev) }}s</span></span>
          </button>
        </div>
        <footer v-if="eventsTotal > detectionEvents.length" class="rail-foot" data-testid="events-truncation-notice" role="status">
          <span>{{ t('timeline.eventsTruncatedNotice', { count: detectionEvents.length, total: eventsTotal }) }}</span>
          <button type="button" class="btn o sm" data-testid="events-load-more-btn" :disabled="isLoadingMoreEvents" @click="loadMoreEvents">{{ isLoadingMoreEvents ? t('timeline.loadingMoreEvents') : t('timeline.loadMoreEvents') }}</button>
        </footer>
      </section>
    </aside>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick } from "vue";
import { ArrowRight, Camera, Download, Info, Maximize, PanelRight, Pause, Play, RefreshCw, SkipBack, SkipForward, X } from "lucide-vue-next";
import { useCamerasStore } from "../stores/cameras.js";
import { useAuthStore } from "../stores/auth.js";
import { useConfigStore } from "../stores/config.js";
import { useI18n } from "../i18n/index.js";
import { apiClient } from "../services/apiClient.js";

const apiFetch = (input: RequestInfo | URL, init?: RequestInit) => apiClient.rawFetch(input, init);
import {
  isRecordingPlayable,
  findNextPlayableIndex,
  findOlderPlayableIndex,
} from "../services/playback.js";
import { useMediaTicket } from "../modules/media/useMediaTicket.js";
import { useDateTimeFormat } from "../modules/datetime/useDateTimeFormat.js";
import { useSystemConfig } from "../modules/config/useSystemConfig.js";

const { t, locale } = useI18n();
const { formatDateTime, formatTime } = useDateTimeFormat();
const { uiPublic } = useSystemConfig();
const { acquirePlaybackStream, acquireDownloadUrl, cancelPendingPlayback } = useMediaTicket();

const camerasStore = useCamerasStore();
const authStore = useAuthStore();
const configStore = useConfigStore();

const playbackVideoRef = ref<HTMLVideoElement | null>(null);
const playerContainerRef = ref<HTMLElement | null>(null);
const headerRef = ref<HTMLElement | null>(null);
const detailsTrigger = ref<HTMLButtonElement | null>(null);
const detailsOpen = ref(false);
const railOpen = ref(true);

const closeDetails = () => {
  if (!detailsOpen.value) return;
  detailsOpen.value = false;
  detailsTrigger.value?.focus();
};

const onOutsideDetails = (event: PointerEvent) => {
  if (detailsOpen.value && !headerRef.value?.contains(event.target as Node)) {
    detailsOpen.value = false;
  }
};

const selectedCamId = ref<number>(0);
const streamMode = ref<"raw" | "compressed">("raw");
const recordings = ref<any[]>([]);
const activeRecording = ref<any | null>(null);
const activityWindows = ref<any[]>([]);
const activityWindowsSource = ref<string>("indexed");
const detectionEvents = ref<any[]>([]);
const videoPlaybackUrl = ref<string>("");
const isTicketLoading = ref<boolean>(false);

const isPlaying = ref<boolean>(false);
const playbackRate = ref<number>(1);
const autoAdvance = ref<boolean>(true);
const currentTimeSec = ref<number>(0);
const videoDurationSec = ref<number>(0);
const videoError = ref<string | null>(null);
const pendingAutoplay = ref<boolean>(false);

const selectedEventFilter = ref<string>("semua");
const minConfidence = ref<number>(0);
const recordingStatusFilter = ref<string>("ALL");

const eventCategories = [
  ["semua", "timeline.filterAll"],
  ["person", "timeline.personShort"],
  ["vehicle", "timeline.vehicleShort"],
  ["pet", "timeline.petShort"],
] as const;

const isRecordingCompressed = (rec: any): boolean => {
  if (!rec) return false;
  return Boolean(rec.has_compressed) || (rec.status === "COMPLETED" && (rec.compressed_size_bytes || 0) > 0);
};

const isRecordingRawAvailable = (rec: any): boolean => {
  if (!rec) return false;
  if (typeof rec.has_raw === "boolean") return rec.has_raw;
  return !rec.raw_deleted_at && (rec.raw_size_bytes || 0) > 0;
};

const getRecordingAgeHours = (rec: any): number => {
  if (!rec?.started_at) return 0;
  const started = new Date(rec.started_at).getTime();
  if (isNaN(started)) return 0;
  return Math.max(0, (Date.now() - started) / (1000 * 3600));
};

const isCurrentRecordingCompressed = computed(() => isRecordingCompressed(activeRecording.value));
const isCurrentRecordingRawAvailable = computed(() => isRecordingRawAvailable(activeRecording.value));

const vmafGatePass = computed(() => {
  const gate = activeRecording.value?.quality_gate_met;
  return gate === 1 || gate === true;
});

const vmafScoreText = computed(() => {
  const val = activeRecording.value?.vmaf_mean;
  return val != null && !isNaN(Number(val)) ? Number(val).toFixed(1) : "—";
});

const vmafIndicatorColor = computed(() => {
  if (activeRecording.value?.vmaf_mean == null || isNaN(Number(activeRecording.value.vmaf_mean))) {
    return "var(--mu)";
  }
  return vmafGatePass.value ? "var(--good)" : "var(--warn)";
});

const selectedCamera = computed(() =>
  camerasStore.cameras.find((cam) => cam.id === selectedCamId.value)
);

const hasCameras = computed(() => camerasStore.cameras.length > 0);
const hasRecordings = computed(() => recordings.value.length > 0);

const currentCameraName = computed(() => {
  if (selectedCamera.value) return selectedCamera.value.name;
  if (!hasCameras.value) return t("timeline.noCameras");
  return selectedCamId.value ? `${t("timeline.camera")} ${selectedCamId.value}` : t("timeline.noCameras");
});

const timelineVideoStyle = computed(() => {
  const cam = selectedCamera.value;
  if (!cam || !cam.split_count || cam.split_count <= 1) {
    return {
      width: "100%",
      height: "100%",
      objectFit: "contain" as const,
    };
  }
  const count = cam.split_count;
  const idx = cam.slice_index || 0;
  return {
    position: "absolute" as const,
    width: "100%",
    height: `${count * 100}%`,
    top: `-${idx * 100}%`,
    left: "0",
    objectFit: "fill" as const,
  };
});

const isPlayerReady = computed(() => Boolean(videoPlaybackUrl.value));

const effectiveDurationSec = computed(() =>
  Math.max(0, Number(videoDurationSec.value || activeRecording.value?.duration_sec || 0))
);

const seekProgress = computed(() =>
  effectiveDurationSec.value > 0
    ? Math.min(100, (currentTimeSec.value / effectiveDurationSec.value) * 100)
    : 0
);
const playbackClock = computed(() => {
  if (!activeRecording.value) return "—";
  const startedAt = Date.parse(activeRecording.value.started_at);
  return Number.isFinite(startedAt) ? formatTime(new Date(startedAt + currentTimeSec.value * 1000), true) : "—";
});

const compressionRatioStr = computed(() => {
  if (!isCurrentRecordingCompressed.value) {
    return t("timeline.notCompressedRaw");
  }
  if (!activeRecording.value?.raw_size_bytes || !activeRecording.value?.compressed_size_bytes) {
    return "1 : 1.0";
  }
  const ratio = activeRecording.value.raw_size_bytes / activeRecording.value.compressed_size_bytes;
  return `${ratio.toFixed(1)}x ${t("timeline.compact")}`;
});

const filteredRecordings = computed(() => {
  if (recordingStatusFilter.value === "FINISHED") {
    return recordings.value.filter((r) => isRecordingPlayable(r));
  }
  if (recordingStatusFilter.value === "COMPRESSED") {
    return recordings.value.filter((r) => isRecordingCompressed(r));
  }
  return recordings.value;
});

const activeRecordingIndex = computed(() => {
  if (!activeRecording.value) return -1;
  return recordings.value.findIndex((r) => r.id === activeRecording.value.id);
});

const hasPreviousSegment = computed(() => {
  if (activeRecordingIndex.value < 0) return false;
  return findOlderPlayableIndex(recordings.value, activeRecordingIndex.value) >= 0;
});

const hasNextSegment = computed(() => {
  if (activeRecordingIndex.value <= 0) return false;
  return findNextPlayableIndex(recordings.value, activeRecordingIndex.value) >= 0;
});

const playPreviousSegment = () => {
  const olderIndex = findOlderPlayableIndex(recordings.value, activeRecordingIndex.value);
  if (olderIndex >= 0) {
    void selectRecording(recordings.value[olderIndex]);
  }
};

const playNextSegment = () => {
  const nextIndex = findNextPlayableIndex(recordings.value, activeRecordingIndex.value);
  if (nextIndex >= 0) {
    void selectRecording(recordings.value[nextIndex]);
  }
};

const filteredEvents = computed(() => {
  return detectionEvents.value.filter((ev) => {
    if (minConfidence.value > 0 && ev.confidence < minConfidence.value) {
      return false;
    }
    if (selectedEventFilter.value === "semua") return true;
    const c = (ev.class_name || "").toLowerCase();
    if (selectedEventFilter.value === "person") return c === "person";
    if (selectedEventFilter.value === "vehicle") {
      return ["car", "truck", "bus", "motorcycle", "bicycle"].includes(c);
    }
    if (selectedEventFilter.value === "pet") return ["cat", "dog", "bird"].includes(c);
    return true;
  });
});

const getEventOffsetSec = (ev: any): number => {
  if (!activeRecording.value || !ev.detected_at) return 0;
  const startMs = new Date(activeRecording.value.started_at).getTime();
  const eventMs = new Date(ev.detected_at).getTime();
  return Math.max(0, Math.floor((eventMs - startMs) / 1000));
};

const getActivityBarColor = (score: number): string => {
  if (score >= 30) return "var(--crit)";
  if (score >= 10) return "var(--warn)";
  return "var(--iris)";
};

const getActivityBarStyle = (w: any) => {
  const dur = effectiveDurationSec.value;
  const startSec = Math.max(0, Number(w.start_offset_sec || 0));
  const leftPct = Math.min(99.2, (startSec / dur) * 100);
  const widthPct = Math.max(0.6, Math.min(100 - leftPct, (20 / dur) * 100));
  const score = Number(w.weighted_activity_score || 0);
  return {
    left: `${leftPct.toFixed(2)}%`,
    width: `calc(${widthPct.toFixed(2)}% - 1px)`,
    height: `${Math.min(100, Math.max(14, score * 3.4))}%`,
    background: getActivityBarColor(score),
    opacity: score > 0 ? 0.95 : 0.35,
  };
};

const formatSeconds = (sec: number): string => {
  if (isNaN(sec) || sec < 0) return "00:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

const formatDuration = (sec: number | null | undefined): string => {
  if (sec == null || isNaN(sec)) return t("timeline.statusRecordingText");
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
};

const formatBytes = (bytes: number | null | undefined): string => {
  if (bytes == null || isNaN(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
};

const togglePlay = () => {
  if (!playbackVideoRef.value) return;
  if (playbackVideoRef.value.paused) {
    playbackVideoRef.value.play().catch(() => {});
  } else {
    playbackVideoRef.value.pause();
  }
};

const stepSeconds = (delta: number) => {
  if (!playbackVideoRef.value) return;
  const newTime = Math.max(
    0,
    Math.min(effectiveDurationSec.value, playbackVideoRef.value.currentTime + delta)
  );
  playbackVideoRef.value.currentTime = newTime;
};

const seekToTime = (targetTime: number) => {
  const clamped = Math.max(0, Math.min(effectiveDurationSec.value, targetTime));
  if (playbackVideoRef.value) {
    playbackVideoRef.value.currentTime = clamped;
  }
  currentTimeSec.value = clamped;
};

const formatElapsedValueText = computed(() => {
  return `${formatSeconds(currentTimeSec.value)} / ${formatSeconds(effectiveDurationSec.value)}`;
});

const setPlaybackRate = (rate: number) => {
  playbackRate.value = rate;
  if (playbackVideoRef.value) {
    playbackVideoRef.value.playbackRate = rate;
  }
};

const toggleFullscreen = () => {
  if (!playerContainerRef.value) return;
  if (!document.fullscreenElement) {
    playerContainerRef.value.requestFullscreen().catch(() => {});
  } else {
    document.exitFullscreen().catch(() => {});
  }
};

const captureSnapshot = () => {
  const video = playbackVideoRef.value;
  if (!video) return;

  const vw = video.videoWidth || 1920;
  const vh = video.videoHeight || 1080;
  const splitCount = Math.max(1, Number(selectedCamera.value?.split_count || 1));
  const sliceIndex = Math.max(0, Math.min(splitCount - 1, Number(selectedCamera.value?.slice_index || 0)));

  const sx = 0;
  const sy = splitCount > 1 ? Math.round((vh * sliceIndex) / splitCount) : 0;
  const sw = vw;
  const sh = splitCount > 1 ? Math.round(vh / splitCount) : vh;

  const canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);

  if (uiPublic.value.snapshotOverlay) {
    const stamp = `${currentCameraName.value} · ${formatDateTime(new Date())}`;
    const fontSize = Math.max(14, Math.round(canvas.height * 0.026));
    ctx.font = `600 ${fontSize}px ui-monospace, monospace`;
    const metrics = ctx.measureText(stamp);
    const padX = 12;
    const padY = 8;
    const boxW = metrics.width + padX * 2;
    const boxH = fontSize + padY * 2;
    ctx.fillStyle = "rgba(17, 17, 17, 0.78)";
    ctx.fillRect(16, canvas.height - boxH - 16, boxW, boxH);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(stamp, 16 + padX, canvas.height - 16 - padY - 2);
  }

  const fmt = uiPublic.value.snapshotFormat || "jpeg";
  const mime = fmt === "png" ? "image/png" : fmt === "webp" ? "image/webp" : "image/jpeg";
  const ext = fmt === "png" ? "png" : fmt === "webp" ? "webp" : "jpg";
  const quality = Math.max(0.1, Math.min(1, Number(uiPublic.value.snapshotQuality ?? 92) / 100));
  const camName = currentCameraName.value.replace(/[^a-zA-Z0-9_-]+/g, "_");
  const filename = `Quantis_${camName}_${Date.now()}.${ext}`;

  canvas.toBlob(
    (blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.download = filename;
      link.href = url;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    mime,
    mime === "image/png" ? undefined : quality
  );
};

const downloadVideo = async () => {
  if (!activeRecording.value) return;
  const rec = activeRecording.value;
  try {
    const downloadUrl = await acquireDownloadUrl(rec.id, streamMode.value);
    const link = document.createElement("a");
    link.href = downloadUrl;
    link.download = `Cam${rec.camera_id}_${String(rec.id)}.mp4`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } catch (err: any) {
    videoError.value = err?.message || t("timeline.downloadFailed");
  }
};

const loadPlaybackUrlForActive = async (
  recId: number,
  mode: "raw" | "compressed",
  signal?: AbortSignal
): Promise<boolean> => {
  isTicketLoading.value = true;
  try {
    const result = await acquirePlaybackStream(recId, mode, signal);
    if (!result) return false;
    if (activeRecording.value?.id !== recId) return false;
    videoPlaybackUrl.value = result.streamUrl;
    return true;
  } catch (err: any) {
    if (activeRecording.value?.id === recId) {
      videoPlaybackUrl.value = "";
      videoError.value = err?.message || t("timeline.videoLoadFailed");
    }
    return false;
  } finally {
    if (activeRecording.value?.id === recId) {
      isTicketLoading.value = false;
    }
  }
};

const setStreamMode = async (mode: "raw" | "compressed") => {
  if (mode === "compressed" && !isCurrentRecordingCompressed.value) return;
  if (mode === "raw" && !isCurrentRecordingRawAvailable.value) return;
  if (streamMode.value === mode || !activeRecording.value) return;

  const prevTime = playbackVideoRef.value?.currentTime ?? 0;
  const wasPlaying = playbackVideoRef.value ? !playbackVideoRef.value.paused : false;
  const recId = activeRecording.value.id;

  streamMode.value = mode;
  videoError.value = null;

  const ok = await loadPlaybackUrlForActive(recId, mode);
  if (!ok) return;
  await nextTick();

  const videoEl = playbackVideoRef.value;
  if (videoEl) {
    videoEl.addEventListener(
      "loadedmetadata",
      () => {
        videoEl.currentTime = prevTime;
        videoEl.playbackRate = playbackRate.value;
        if (wasPlaying) {
          videoEl.play().catch(() => {});
        }
      },
      { once: true }
    );
  }
};

const onTimeUpdate = () => {
  if (playbackVideoRef.value) {
    currentTimeSec.value = playbackVideoRef.value.currentTime;
  }
};

const onLoadedMetadata = () => {
  if (playbackVideoRef.value) {
    videoDurationSec.value =
      Number.isFinite(playbackVideoRef.value.duration)
        ? playbackVideoRef.value.duration
        : (activeRecording.value?.duration_sec || 0);
    playbackVideoRef.value.playbackRate = playbackRate.value;
    videoError.value = null;
    if (pendingAutoplay.value) {
      pendingAutoplay.value = false;
      playbackVideoRef.value.play().catch(() => {});
    }
  }
};

const onVideoEnded = () => {
  isPlaying.value = false;
  if (!autoAdvance.value) return;
  const nextIndex = findNextPlayableIndex(recordings.value, activeRecordingIndex.value);
  if (nextIndex < 0) return;
  pendingAutoplay.value = true;
  void selectRecording(recordings.value[nextIndex]);
};

const onVideoError = (e: Event) => {
  const video = e.target as HTMLVideoElement;
  if (!video.currentSrc) return;
  videoError.value = t("timeline.videoLoadFailed");
};

const retryPlayback = async () => {
  if (!activeRecording.value) return;
  videoError.value = null;
  const prevTime = currentTimeSec.value || playbackVideoRef.value?.currentTime || 0;
  const wasPlaying = playbackVideoRef.value ? !playbackVideoRef.value.paused : false;

  const ok = await loadPlaybackUrlForActive(activeRecording.value.id, streamMode.value);
  if (!ok) return;

  await nextTick();
  const videoEl = playbackVideoRef.value;
  if (!videoEl) return;
  videoEl.addEventListener(
    "loadedmetadata",
    () => {
      videoEl.currentTime = prevTime;
      videoEl.playbackRate = playbackRate.value;
      if (wasPlaying) videoEl.play().catch(() => {});
    },
    { once: true }
  );
  videoEl.load();
};

let recordingsAbortController: AbortController | null = null;
let recordingDetailAbortController: AbortController | null = null;
let recordingsFetchSeq = 0;
let selectRecordingSeq = 0;

const isRecordingsLoading = ref(false);
const recordingsError = ref<string | null>(null);
const recordingsTotal = ref<number>(0);
const recordingsPage = ref<number>(1);
const recordingsPageSize = ref<number>(100);
const recordingsFrom = ref<string>("");
const recordingsTo = ref<string>("");
const quickDates = ref<string[]>([]);
const dateChipFormat = computed(() => new Intl.DateTimeFormat(locale.value, {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
}));

const selectDate = (day: string) => {
  recordingsFrom.value = day;
  recordingsTo.value = day;
  onDateFilterChange();
};
const eventsTotal = ref<number>(0);
const eventsPage = ref<number>(1);
const isLoadingMoreEvents = ref<boolean>(false);

const totalRecordingsPages = computed(() =>
  Math.max(1, Math.ceil(recordingsTotal.value / Math.max(1, recordingsPageSize.value)))
);

function toIsoBoundary(dateStr: string, endOfDay: boolean): string | null {
  const trimmed = dateStr.trim();
  if (!trimmed) return null;
  const suffix = endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z";
  const parsed = new Date(`${trimmed}${suffix}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

const fetchRecordings = async (targetPage?: number) => {
  if (recordingsAbortController) {
    recordingsAbortController.abort();
  }
  const abortCtrl = new AbortController();
  recordingsAbortController = abortCtrl;
  const currentSeq = ++recordingsFetchSeq;
  const camId = selectedCamId.value;
  const pageToFetch =
    typeof targetPage === "number" && Number.isInteger(targetPage) && targetPage >= 1
      ? targetPage
      : recordingsPage.value;

  if (!camId) {
    cancelPendingPlayback();
    if (recordingDetailAbortController) {
      recordingDetailAbortController.abort();
      recordingDetailAbortController = null;
    }
    videoPlaybackUrl.value = "";
    recordings.value = [];
    recordingsTotal.value = 0;
    recordingsPage.value = 1;
    activeRecording.value = null;
    activityWindows.value = [];
    detectionEvents.value = [];
    eventsTotal.value = 0;
    eventsPage.value = 1;
    isRecordingsLoading.value = false;
    recordingsError.value = null;
    return;
  }

  isRecordingsLoading.value = true;
  recordingsError.value = null;

  try {
    const params = new URLSearchParams({
      camera_id: String(camId),
      page: String(pageToFetch),
      limit: String(recordingsPageSize.value),
    });
    const fromIso = toIsoBoundary(recordingsFrom.value, false);
    const toIso = toIsoBoundary(recordingsTo.value, true);
    if (fromIso) params.set("from", fromIso);
    if (toIso) params.set("to", toIso);
    if (recordingStatusFilter.value === "COMPRESSED") params.set("status", "COMPLETED");
    if (recordingStatusFilter.value === "RECORDING") params.set("status", "RECORDING");

    const res = await apiFetch(`/api/recordings?${params.toString()}`, {
      signal: abortCtrl.signal,
    });
    if (currentSeq !== recordingsFetchSeq || selectedCamId.value !== camId) return;

    if (res.ok) {
      const data = await res.json();
      if (currentSeq !== recordingsFetchSeq || selectedCamId.value !== camId) return;
      recordings.value = data.recordings || [];
      if (!fromIso && !toIso && pageToFetch === 1 && recordingStatusFilter.value === "ALL") {
        const days = recordings.value.map((rec) => new Date(rec.started_at))
          .filter((date) => Number.isFinite(date.getTime()))
          .map((date) => date.toISOString().slice(0, 10));
        quickDates.value = [...new Set(days)].slice(0, 2);
      }
      recordingsTotal.value = Number(data.total ?? recordings.value.length);
      recordingsPage.value = Number(data.page ?? pageToFetch);
      if (data.limit) recordingsPageSize.value = Number(data.limit);

      if (recordings.value.length > 0) {
        if (!activeRecording.value || activeRecording.value.camera_id !== camId) {
          const healthySegment =
            recordings.value.find(
              (r: any) =>
                isRecordingPlayable(r) &&
                ((r.raw_size_bytes || 0) > 200000 || (r.compressed_size_bytes || 0) > 200000)
            ) || recordings.value.find((r: any) => isRecordingPlayable(r));

          if (healthySegment) {
            await selectRecording(healthySegment);
          } else {
            videoError.value = t("timeline.noPlayableSegments");
          }
        }
      } else {
        activeRecording.value = null;
        videoPlaybackUrl.value = "";
        currentTimeSec.value = 0;
        videoDurationSec.value = 0;
        activityWindows.value = [];
        detectionEvents.value = [];
        eventsTotal.value = 0;
        eventsPage.value = 1;
      }
    } else {
      recordingsError.value = t("timeline.fetchRecordingsFailed");
    }
  } catch (err: any) {
    if (err?.name === "AbortError" || currentSeq !== recordingsFetchSeq) return;
    recordingsError.value = t("timeline.fetchRecordingsFailed");
  } finally {
    if (currentSeq === recordingsFetchSeq) {
      isRecordingsLoading.value = false;
    }
  }
};

const goToRecordingsPage = (page: number) => {
  const clamped = Math.max(1, Math.min(totalRecordingsPages.value, page));
  recordingsPage.value = clamped;
  void fetchRecordings(clamped);
};

const onDateFilterChange = () => {
  recordingsPage.value = 1;
  void fetchRecordings(1);
};

const clearDateFilters = () => {
  recordingsFrom.value = "";
  recordingsTo.value = "";
  recordingsPage.value = 1;
  void fetchRecordings(1);
};

const selectRecording = async (rec: any) => {
  if (recordingDetailAbortController) {
    recordingDetailAbortController.abort();
  }
  const detailAbortCtrl = new AbortController();
  recordingDetailAbortController = detailAbortCtrl;
  const currentSelectSeq = ++selectRecordingSeq;

  cancelPendingPlayback();
  videoPlaybackUrl.value = "";
  activeRecording.value = rec;
  activityWindows.value = [];
  activityWindowsSource.value = "indexed";
  videoError.value = null;
  currentTimeSec.value = 0;
  videoDurationSec.value = rec.duration_sec || 0;
  detectionEvents.value = [];
  eventsTotal.value = 0;
  eventsPage.value = 1;
  isLoadingMoreEvents.value = false;

  if (!isRecordingPlayable(rec)) {
    videoError.value =
      rec?.status === "RECORDING"
        ? t("timeline.segmentStillRecording")
        : t("timeline.segmentUnavailable");
    streamMode.value = "raw";
    return;
  }

  const delayHours = configStore.config?.compression?.compressionDelayHours ?? 24;
  const ageHours = getRecordingAgeHours(rec);
  const isCompressed = isRecordingCompressed(rec);
  const hasRaw = isRecordingRawAvailable(rec);

  let desiredMode: "raw" | "compressed" = "raw";
  if (!hasRaw && isCompressed) {
    desiredMode = "compressed";
  } else if (ageHours < delayHours || !isCompressed) {
    desiredMode = "raw";
  } else {
    desiredMode = "compressed";
  }
  streamMode.value = desiredMode;

  const playbackOk = await loadPlaybackUrlForActive(rec.id, desiredMode, detailAbortCtrl.signal);
  if (!playbackOk || currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;

  try {
    const res = await apiFetch(`/api/recordings/${rec.id}/activity-windows`, {
      signal: detailAbortCtrl.signal,
    });
    if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;

    if (res.ok) {
      const data = await res.json();
      if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;
      activityWindows.value = data.windows || [];
      activityWindowsSource.value =
        data.windows_source || (activityWindows.value.length > 0 ? "indexed" : "unavailable");
    } else {
      activityWindows.value = [];
      activityWindowsSource.value = "unavailable";
    }
  } catch (err: any) {
    if (err?.name === "AbortError" || currentSelectSeq !== selectRecordingSeq) return;
    if (activeRecording.value?.id === rec.id) {
      activityWindows.value = [];
      activityWindowsSource.value = "unavailable";
    }
  }

  try {
    const fromTime = encodeURIComponent(rec.started_at);
    const toTime = encodeURIComponent(rec.ended_at || new Date().toISOString());
    const resEvents = await apiFetch(
      `/api/events?camera_id=${rec.camera_id}&from=${fromTime}&to=${toTime}&limit=100&page=1`,
      { signal: detailAbortCtrl.signal }
    );
    if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;

    if (resEvents.ok) {
      const data = await resEvents.json();
      if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;
      detectionEvents.value = data.events || [];
      eventsTotal.value = Number(data.total ?? detectionEvents.value.length);
      eventsPage.value = Number(data.page ?? 1);
    } else {
      detectionEvents.value = [];
      eventsTotal.value = 0;
    }
  } catch (err: any) {
    if (err?.name === "AbortError" || currentSelectSeq !== selectRecordingSeq) return;
    if (activeRecording.value?.id === rec.id) {
      detectionEvents.value = [];
      eventsTotal.value = 0;
    }
  }
};

const loadMoreEvents = async () => {
  const rec = activeRecording.value;
  if (!rec || isLoadingMoreEvents.value) return;
  const currentSelectSeq = selectRecordingSeq;
  const nextPage = eventsPage.value + 1;
  const signal = recordingDetailAbortController?.signal;
  isLoadingMoreEvents.value = true;
  try {
    const fromTime = encodeURIComponent(rec.started_at);
    const toTime = encodeURIComponent(rec.ended_at || new Date().toISOString());
    const resEvents = await apiFetch(
      `/api/events?camera_id=${rec.camera_id}&from=${fromTime}&to=${toTime}&limit=100&page=${nextPage}`,
      { signal }
    );
    if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;
    if (resEvents.ok) {
      const data = await resEvents.json();
      if (currentSelectSeq !== selectRecordingSeq || activeRecording.value?.id !== rec.id) return;
      const incoming: any[] = data.events || [];
      const seen = new Set(detectionEvents.value.map((e) => e.id));
      for (const ev of incoming) {
        if (!seen.has(ev.id)) {
          detectionEvents.value.push(ev);
          seen.add(ev.id);
        }
      }
      eventsTotal.value = Number(data.total ?? eventsTotal.value);
      eventsPage.value = Number(data.page ?? nextPage);
    }
  } catch (err: any) {
    if (err?.name === "AbortError" || currentSelectSeq !== selectRecordingSeq) return;
  } finally {
    if (currentSelectSeq === selectRecordingSeq) {
      isLoadingMoreEvents.value = false;
    }
  }
};

const seekToEvent = (ev: any) => {
  const offset = getEventOffsetSec(ev);
  if (playbackVideoRef.value) {
    playbackVideoRef.value.currentTime = offset;
    playbackVideoRef.value.play().catch(() => {});
  }
};

const onCameraChange = () => {
  detailsOpen.value = false;
  quickDates.value = [];
  activityWindows.value = [];
  currentTimeSec.value = 0;
  videoDurationSec.value = 0;
  cancelPendingPlayback();
  if (recordingDetailAbortController) {
    recordingDetailAbortController.abort();
    recordingDetailAbortController = null;
  }
  videoPlaybackUrl.value = "";
  activeRecording.value = null;
  videoError.value = null;
  recordingsPage.value = 1;
  recordingsTotal.value = 0;
  detectionEvents.value = [];
  eventsTotal.value = 0;
  eventsPage.value = 1;
  void fetchRecordings(1);
};

const onGlobalKeydown = (e: KeyboardEvent) => {
  const el = e.target as HTMLElement | null;
  const isEditable = Boolean(
    el &&
      (el.tagName === "INPUT" ||
        el.tagName === "SELECT" ||
        el.tagName === "TEXTAREA" ||
        el.isContentEditable ||
        el.closest("input, select, textarea, [contenteditable='true']"))
  );
  const hasOpenDialog = Boolean(document.querySelector("dialog[open], [role='dialog']"));
  if (isEditable || hasOpenDialog) {
    return;
  }
  if ((e.key === "f" || e.key === "F") && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    toggleFullscreen();
  } else if (e.altKey && e.key === "ArrowLeft") {
    e.preventDefault();
    if (hasPreviousSegment.value) playPreviousSegment();
  } else if (e.altKey && e.key === "ArrowRight") {
    e.preventDefault();
    if (hasNextSegment.value) playNextSegment();
  }
};

onMounted(() => {
  window.addEventListener("keydown", onGlobalKeydown);
  document.addEventListener("pointerdown", onOutsideDetails);
  if (authStore.isAdmin) {
    configStore.fetchConfig().catch(() => {});
  }
  camerasStore.fetchCameras().then(() => {
    if (camerasStore.cameras.length > 0) {
      selectedCamId.value = camerasStore.cameras[0]!.id;
      void fetchRecordings();
    } else {
      selectedCamId.value = 0;
      recordings.value = [];
      activeRecording.value = null;
    }
  });
});

onUnmounted(() => {
  cancelPendingPlayback();
  if (recordingsAbortController) {
    recordingsAbortController.abort();
    recordingsAbortController = null;
  }
  if (recordingDetailAbortController) {
    recordingDetailAbortController.abort();
    recordingDetailAbortController = null;
  }
  document.removeEventListener("pointerdown", onOutsideDetails);
  window.removeEventListener("keydown", onGlobalKeydown);
});
</script>

<style scoped>
.workstation {
  --well-hover: color-mix(in srgb, var(--tx) 10%, var(--glass));
  --iris-soft: color-mix(in srgb, var(--iris) 14%, var(--glass));
  --good-soft: color-mix(in srgb, var(--good) 12%, var(--glass));
}

.btn {
  height: 36px; padding: 0 14px; border-radius: 999px;
  display: inline-flex; align-items: center; justify-content: center; gap: 7px;
  font-size: var(--fs-sm); font-weight: 600; white-space: nowrap;
  transition: background-color .14s, color .14s, box-shadow .14s, transform .1s;
}
.btn:active:not(:disabled) { transform: scale(.97); }
.btn svg { width: 16px; height: 16px; }
.btn.p { background: var(--ink); color: var(--oi); }
.btn.p:hover:not(:disabled) { opacity: .9; }
.btn.o { background: var(--glass2); color: var(--tx); box-shadow: inset 0 0 0 1px var(--line); }
.btn.o:hover:not(:disabled) { background: var(--well-hover); }
.btn.icon { width: 36px; padding: 0; }
.btn.sm { height: 32px; padding: 0 11px; font-size: 12.5px; }
.btn.sm.icon { width: 32px; padding: 0; }
.btn[aria-pressed="true"].o,
.btn[aria-expanded="true"].o {
  background: var(--iris-soft);
  color: var(--iris);
  box-shadow: inset 0 0 0 1px var(--iris);
}

.sel {
  appearance: none;
  height: 36px;
  padding: 0 30px 0 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--raised) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none'%3E%3Cpath d='m4 6 4 4 4-4' stroke='%238c8c85' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") no-repeat right 9px center / 15px;
  color: var(--tx);
  font-size: var(--fs-sm);
  font-weight: 600;
  cursor: pointer;
  min-width: 0;
  max-width: 100%;
  transition: border-color .14s, background-color .14s;
}
.sel:hover:not(:disabled) { border-color: var(--mu); }
.sel.sm { height: 32px; font-size: 12px; padding: 0 26px 0 10px; border-radius: 9px; }
input[type="date"].sel {
  background-image: none;
  padding: 0 10px;
}

.seg {
  display: inline-flex;
  background: var(--well);
  border-radius: 999px;
  padding: 3px;
  gap: 2px;
}
.seg button {
  height: 30px; padding: 0 11px; border-radius: 999px;
  font-size: 12.5px; font-weight: 600; color: var(--mu); white-space: nowrap;
  transition: background-color .14s, color .14s;
}
.seg button:hover:not(:disabled):not([aria-pressed="true"]) { color: var(--tx); }
.seg button[aria-pressed="true"] {
  background: var(--raised);
  color: var(--tx);
  box-shadow: 0 1px 3px #00000024, 0 0 0 1px var(--rim);
}


.workstation {
  flex: 1;
  min-height: 570px;
  height: 100%;
  padding: 12px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 336px;
  gap: 12px;
  min-width: 0;
}
.workstation.rail-hidden {
  grid-template-columns: minmax(0, 1fr);
}
.workstation.rail-hidden .rail-col { display: none; }


.stage-col {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  min-height: 0;
}


.cam-header {
  background: var(--glass);
  box-shadow: 0 0 0 1px var(--rim), var(--sh);
  border-radius: 18px;
  padding: 8px 12px;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  flex-shrink: 0;
  position: relative;
  z-index: 15;
}

.cam-select-wrap {
  display: flex; align-items: center; gap: 6px;
  min-width: 0;
}

.seg-summary-btn {
  height: 36px;
  padding: 0 12px;
  border-radius: 999px;
  background: var(--well);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--mu);
  transition: background-color .14s, color .14s;
}
.seg-summary-btn:hover { background: var(--well-hover); color: var(--tx); }
.seg-summary-btn b { color: var(--tx); font-weight: 700; }
.seg-summary-btn .sdot {
  width: 7px; height: 7px; border-radius: 50%; background: var(--mu);
}
.seg-summary-btn .sdot.done { background: var(--good); }
.seg-summary-btn .sdot.rec { background: var(--crit); }


.header-actions {
  margin-inline-start: auto;
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
}


.info-popover {
  position: absolute;
  top: calc(100% + 8px);
  left: 12px;
  width: min(332px, calc(100vw - 32px));
  background: var(--glass2);
  border: 1px solid var(--rim);
  border-radius: 18px;
  padding: 14px 16px;
  box-shadow: 0 18px 44px -10px #00000066;
  z-index: 40;
}
.info-popover[hidden] { display: none; }
.pop-head {
  display: flex; align-items: center; justify-content: space-between;
  padding-bottom: 10px; margin-bottom: 10px;
  border-bottom: 1px solid var(--line);
}
.pop-head h2 { font-size: 14px; font-weight: 700; }
.pop-dl {
  display: grid; grid-template-columns: auto 1fr; gap: 7px 14px;
  font-size: 12.5px;
}
.pop-dl dt { color: var(--mu); }
.pop-dl dd { text-align: right; font-weight: 600; color: var(--tx); }


.viewport {
  flex: 1;
  min-height: 220px;
  background: #050505;
  border-radius: 20px;
  box-shadow: 0 0 0 1px var(--rim);
  position: relative;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
}

.video-frame {
  width: 100%;
  height: 100%;
  max-width: 100%;
  max-height: 100%;
  aspect-ratio: 16 / 9;
  position: relative;
  overflow: hidden;
  background: #000;
  cursor: pointer;
}

.video-el { position: absolute; inset: 0; display: block; cursor: pointer; }

.big-play {
  position: absolute;
  top: 50%; left: 50%; transform: translate(-50%, -50%);
  width: 64px; height: 64px; border-radius: 50%;
  background: #f7f7f5; color: #111;
  border: 1px solid #00000026;
  box-shadow: 0 10px 30px #00000066;
  display: grid; place-items: center;
  z-index: 5;
  transition: transform .14s var(--ease), opacity .14s;
}
.big-play:hover { transform: translate(-50%, -50%) scale(1.06); background: #fff; }
.big-play svg { width: 26px; height: 26px; margin-left: 3px; fill: currentColor; stroke: none; }

.no-signal {
  position: absolute; inset: 0; z-index: 3;
  background: #080808;
  display: grid; place-items: center; text-align: center; padding: 20px;
  color: #a8a8a2;
}
.no-signal[hidden] { display: none; }
.no-signal b { display: block; color: #f2f2ee; font-size: 15px; margin-bottom: 4px; }


.deck {
  background: var(--glass);
  box-shadow: 0 0 0 1px var(--rim), var(--sh);
  border-radius: 20px;
  padding: 12px 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex-shrink: 0;
}

.transport {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.jog {
  display: flex; align-items: center; gap: 5px; flex-wrap: wrap;
}

.time-readout {
  display: inline-flex; align-items: baseline; gap: 8px;
  font-size: 13px;
}
.time-readout .wall { font-size: 15px; font-weight: 700; color: var(--tx); }
.time-readout .rel { font-size: 12px; color: var(--mu); }

.deck-right {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
}


.tl-wrap {
  display: flex; flex-direction: column; gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
}

.tl-track {
  position: relative;
  height: 36px;
  border-radius: 10px;
  background: var(--well);
  border: 1px solid var(--line);
  cursor: pointer;
  touch-action: none;
  user-select: none;
  overflow: hidden;
}
.tl-track:hover { border-color: var(--mu); }

.tl-fill {
  position: absolute;
  left: 0; top: 0; bottom: 0;
  width: var(--progress);
  background: var(--iris-soft);
  border-right: 2px solid var(--iris);
  pointer-events: none;
}

.tl-head {
  position: absolute; top: 0; bottom: 0; width: 2px; left: var(--progress);
  background: var(--tx);
  pointer-events: none;
  z-index: 5;
}
.tl-head::before {
  content: "";
  position: absolute; top: 0; left: -4px;
  width: 10px; height: 6px;
  background: var(--tx);
  clip-path: polygon(0 0, 100% 0, 50% 100%);
}


.tl-axis {
  display: flex; justify-content: space-between;
  font-size: 11px; color: var(--fa);
  padding: 0 2px;
}


.rail-col {
  display: grid;
  grid-template-rows: minmax(0, 1.55fr) minmax(200px, 0.85fr);
  gap: 10px;
  min-height: 0;
  overflow: hidden;
}

.rail-card {
  background: var(--glass);
  box-shadow: 0 0 0 1px var(--rim), var(--sh);
  border-radius: 20px;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.card-hd {
  padding: 10px 14px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
}
.card-hd h2 {
  font-size: 14px;
  font-weight: 700;
  letter-spacing: -.01em;
  display: inline-flex;
  align-items: center;
  gap: 7px;
}
.count-pill {
  font-size: 11px;
  font-weight: 700;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--well);
  color: var(--mu);
}

.rail-filters {
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
  display: grid;
  gap: 7px;
  flex-shrink: 0;
}
.filter-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.day-chips {
  display: flex; gap: 5px; flex-wrap: wrap;
}
.chip-btn {
  height: 27px; padding: 0 10px; border-radius: 999px;
  font-size: 12px; font-weight: 600; color: var(--mu);
  background: var(--well);
  transition: background-color .12s, color .12s;
}
.chip-btn:hover { color: var(--tx); background: var(--well-hover); }
.chip-btn[aria-pressed="true"] {
  background: var(--ink); color: var(--oi);
}

.rail-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  scrollbar-width: thin;
}

.seg-row, .evt-row {
  width: 100%;
  text-align: left;
  padding: 8px 11px;
  border-radius: 12px;
  background: var(--glass2);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 3px;
  transition: background-color .12s, border-color .12s;
}
.seg-row:hover, .evt-row:hover {
  background: var(--well);
  border-color: var(--iris);
}
.seg-row[aria-current="true"] {
  background: var(--iris-soft);
  border-color: var(--iris);
}

.row-top {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
}
.row-time {
  display: inline-flex; align-items: center; gap: 7px;
  font-size: 13px; font-weight: 700; color: var(--tx);
}
.dot-sm {
  width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0;
  background: var(--fa);
}
.dot-sm.done { background: var(--good); }
.dot-sm.rec { background: var(--crit); }
.dot-sm.evt { background: var(--warn); }

.dur-tag {
  font-size: 11px; font-weight: 700;
  padding: 2px 7px; border-radius: 999px;
  background: var(--well); color: var(--tx);
}
.dur-tag.done { color: var(--good); background: var(--good-soft); }
.dur-tag.iris { color: var(--iris); background: var(--iris-soft); }

.row-sub {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  font-size: 11.5px; color: var(--mu);
}

.rail-foot {
  padding: 7px 12px;
  border-top: 1px solid var(--line);
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  flex-shrink: 0;
  font-size: 12px; color: var(--mu);
}

.empty-state {
  padding: 20px 12px;
  text-align: center;
  font-size: 12.5px;
  color: var(--mu);
}

.workstation svg {
  flex-shrink: 0;
  stroke-width: 1.8;
}

.seg-summary-btn svg { width: 14px; height: 14px; }
.seg-summary-btn span:not(.sdot) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.seg-summary-btn, .cam-select-wrap { max-width: 100%; }
.camera-select { max-width: min(40vw, 230px); }
.detail-stream, .retry { margin-top: 10px; }
.no-signal a { text-decoration: underline; color: #f2f2ee; }
.rail-list > * { flex-shrink: 0; }
.filter-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.filter-row input { width: 100%; }

.seek-input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  z-index: 8;
  cursor: pointer;
}
.tl-track:focus-within { outline: 2px solid var(--iris); outline-offset: 2px; }
.activity-mark { position: absolute; bottom: 0; max-height: 5px; pointer-events: none; }
.workstation button:disabled { opacity: .45; cursor: not-allowed; }

@media (max-width: 1120px) {
  .workstation {
    grid-template-columns: minmax(0, 1fr);
    height: auto;
  }
  .viewport {
    flex: none;
    min-height: 180px;
    aspect-ratio: 16 / 9;
  }
  .rail-col { grid-template-rows: 360px 240px; }
}

@media (max-width: 480px) {
  .workstation { padding: 8px; }
  .deck { padding-inline: 10px; }
  .seg button { padding-inline: 8px; }
  .camera-select { max-width: min(66vw, 230px); }
}

@media (prefers-reduced-motion: reduce) {
  .workstation *, .workstation *::before { transition: none; }
}
</style>

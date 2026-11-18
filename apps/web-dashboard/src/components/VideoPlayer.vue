<template>
  <div
    class="relative w-full h-full bg-black rounded-lg overflow-hidden flex items-center justify-center group"
    ref="wrapperRef"
  >
    <video
      ref="videoRef"
      :class="videoClasses"
      :style="videoStyle"
      autoplay
      muted
      playsinline
    ></video>

    <BboxOverlay
      :video-element="videoRef"
      :boxes="boxes"
      :last-updated="lastUpdated"
      :is-hls="isHlsMode"
      :split-count="splitCount"
      :slice-index="sliceIndex"
    />

    <div class="absolute top-2 left-2 flex items-center gap-2 pointer-events-none">
      <Badge :variant="isPlaying ? 'success' : 'secondary'">
        {{ isPlaying ? $t('matrix.liveBadge') : $t('common.status') }}
      </Badge>
      <Badge :variant="isHlsMode ? 'warning' : 'default'">
        {{ isHlsMode ? $t('matrix.hlsFallback') : $t('matrix.webrtc') }}
      </Badge>
      <Badge
        v-if="splitCount && splitCount > 1"
        variant="secondary"
        class="font-mono text-[10px]"
      >
        {{ `${$t('matrix.sensorSlice', { index: sliceIndex + 1, total: splitCount })}` }}
      </Badge>
    </div>

    <div
      v-if="isLoading || errorMessage"
      class="absolute inset-0 bg-black/65 flex flex-col items-center justify-center p-4 text-center z-10"
    >
      <div v-if="isLoading" class="flex flex-col items-center space-y-2">
        <span
          class="inline-block h-6 w-6 animate-spin rounded-full border-2 border-white border-t-transparent"
        ></span>
        <span class="text-xs text-zinc-200 font-medium">{{ $t('matrix.reconnecting') }}</span>
      </div>
      <div v-else-if="errorMessage" class="flex flex-col items-center space-y-2">
        <span class="text-xs text-red-300 font-medium">{{ errorMessage }}</span>
        <Button variant="outline" size="sm" @click.stop="manualRetry">
          {{ $t('common.retry') }}
        </Button>
      </div>
    </div>

    <div
      class="absolute bottom-2 right-2 flex items-center gap-1.5 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity z-20"
    >
      <button
        type="button"
        @click.stop="toggleFullscreen"
        class="w-11 h-11 inline-flex items-center justify-center rounded-lg bg-black/75 hover:bg-black text-white transition-colors cursor-pointer"
        :title="$t('matrix.fullscreen')"
        :aria-label="$t('matrix.fullscreen')"
      >
        <Maximize2 class="h-4 w-4" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from "vue";
import type HlsType from "hls.js";
import { Maximize2 } from "lucide-vue-next";
import Badge from "./ui/Badge.vue";
import Button from "./ui/Button.vue";
import BboxOverlay from "./BboxOverlay.vue";
import type { DetectionBox } from "../stores/socket.js";
import { useConfigStore } from "../stores/config.js";
import { useI18n } from "../i18n/index.js";
import { useMediaTicket, attachStreamTicketToUrl } from "../modules/media/useMediaTicket.js";

const props = withDefaults(
  defineProps<{
    cameraId?: number;
    streamPath: string;
    boxes?: DetectionBox[];
    lastUpdated?: number;
    forceHls?: boolean;
    splitCount?: number;
    sliceIndex?: number;
  }>(),
  {
    splitCount: 1,
    sliceIndex: 0,
  }
);

const emit = defineEmits<{
  statusChange: [state: "connecting" | "streaming" | "offline"];
}>();

const { t } = useI18n();
const configStore = useConfigStore();
const { acquireLiveStreamTicket } = useMediaTicket();

const isSplit = computed(() => (props.splitCount || 1) > 1);

const videoClasses = computed(() => {
  return isSplit.value
    ? "pointer-events-none select-none max-w-none transition-all duration-300"
    : "w-full h-full object-contain";
});

const videoStyle = computed(() => {
  if (!isSplit.value) return {};
  const count = props.splitCount || 1;
  const idx = props.sliceIndex || 0;
  return {
    position: "absolute" as const,
    width: "100%",
    height: `${count * 100}%`,
    top: `-${idx * 100}%`,
    left: "0",
    objectFit: "fill" as const,
  };
});

const videoRef = ref<HTMLVideoElement | null>(null);
const wrapperRef = ref<HTMLDivElement | null>(null);
const isPlaying = ref<boolean>(false);
const isLoading = ref<boolean>(true);
const isHlsMode = ref<boolean>(false);
const errorMessage = ref<string | null>(null);

let streamGen = 0;
let activeAbort: AbortController | null = null;
let pc: RTCPeerConnection | null = null;
let hls: HlsType | null = null;
let HlsLib: typeof import("hls.js").default | null = null;
let whepWatchdog: ReturnType<typeof setTimeout> | null = null;
let iceDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let ticketRefreshTimer: ReturnType<typeof setInterval> | null = null;
let activeStreamTicket = "";
let retryAttempt = 0;
let mediaErrorRecoveredOnce = false;
let nativeMetadataHandler: (() => void) | null = null;

function resolveTargetCameraId(): number {
  if (props.cameraId && props.cameraId > 0) return props.cameraId;
  const match = String(props.streamPath || "").match(/^cam(\d+)$/);
  return match ? Number(match[1]) : 0;
}

const clearTimers = () => {
  if (whepWatchdog) {
    clearTimeout(whepWatchdog);
    whepWatchdog = null;
  }
  if (iceDisconnectTimer) {
    clearTimeout(iceDisconnectTimer);
    iceDisconnectTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ticketRefreshTimer) {
    clearInterval(ticketRefreshTimer);
    ticketRefreshTimer = null;
  }
};

const stopAll = () => {
  streamGen++;
  clearTimers();
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
  if (pc) {
    pc.oniceconnectionstatechange = null;
    pc.ontrack = null;
    pc.close();
    pc = null;
  }
  if (hls) {
    hls.destroy();
    hls = null;
  }
  const v = videoRef.value;
  if (v) {
    if (nativeMetadataHandler) {
      v.removeEventListener("loadedmetadata", nativeMetadataHandler);
      nativeMetadataHandler = null;
    }
    v.onloadedmetadata = null;
    v.onloadeddata = null;
    v.onplaying = null;
    v.ontimeupdate = null;
    v.srcObject = null;
    v.removeAttribute("src");
    try {
      v.load();
    } catch {}
  }
  isPlaying.value = false;
};

async function ensureFreshTicket(gen: number, signal: AbortSignal): Promise<string> {
  const camId = resolveTargetCameraId();
  if (!camId) return "";
  const res = await acquireLiveStreamTicket(camId, signal);
  if (gen === streamGen) {
    activeStreamTicket = res.ticket;
  }
  return res.ticket;
}

function startProactiveTicketRenewal(gen: number) {
  if (ticketRefreshTimer) clearInterval(ticketRefreshTimer);
  const camId = resolveTargetCameraId();
  if (!camId) return;
  ticketRefreshTimer = setInterval(() => {
    if (gen !== streamGen) return;
    void acquireLiveStreamTicket(camId)
      .then((res) => {
        if (gen === streamGen) {
          activeStreamTicket = res.ticket;
        }
      })
      .catch(() => {});
  }, 90_000);
}

function scheduleStreamReconnect(path: string, gen: number): void {
  if (gen !== streamGen) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const delayMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(retryAttempt, 4)));
  retryAttempt++;
  emit("statusChange", "offline");
  reconnectTimer = setTimeout(() => {
    if (gen !== streamGen) return;
    if (!props.forceHls && retryAttempt % 4 === 0) {
      void startWhep(path);
    } else {
      void startHls(path);
    }
  }, delayMs);
}

const startHls = async (path: string) => {
  stopAll();
  const gen = streamGen;
  const abort = new AbortController();
  activeAbort = abort;

  isHlsMode.value = true;
  isLoading.value = true;
  errorMessage.value = null;
  mediaErrorRecoveredOnce = false;
  emit("statusChange", "connecting");

  const v = videoRef.value;
  if (!v) return;

  try {
    await ensureFreshTicket(gen, abort.signal);
  } catch {
    if (gen !== streamGen) return;
    isLoading.value = false;
    errorMessage.value = t("matrix.streamError");
    scheduleStreamReconnect(path, gen);
    return;
  }
  if (gen !== streamGen || !videoRef.value || videoRef.value !== v) return;

  startProactiveTicketRenewal(gen);

  const masterUrl = attachStreamTicketToUrl(`/stream/hls/${path}/index.m3u8`, path, activeStreamTicket);

  v.onloadedmetadata = () => {
    if (gen !== streamGen) return;
    v.play().catch(() => {});
  };
  v.onplaying = () => {
    if (gen !== streamGen) return;
    retryAttempt = 0;
    isLoading.value = false;
    isPlaying.value = true;
    errorMessage.value = null;
    emit("statusChange", "streaming");
  };

  if (!HlsLib) {
    try {
      const mod = await import("hls.js");
      HlsLib = mod.default;
    } catch {
      if (gen !== streamGen) return;
      isLoading.value = false;
      errorMessage.value = t("matrix.hlsUnsupported");
      emit("statusChange", "offline");
      return;
    }
  }
  if (gen !== streamGen || !videoRef.value || videoRef.value !== v) return;

  const Hls = HlsLib!;
  if (Hls.isSupported()) {
    hls = new Hls({
      enableWorker: true,
      lowLatencyMode: true,
      liveSyncDurationCount: 1,
      liveMaxLatencyDurationCount: 2,
      maxBufferLength: 1,
      maxMaxBufferLength: 2,
      backBufferLength: 0,
      highBufferWatchdogPeriod: 1,
      liveDurationInfinity: true,
      xhrSetup(xhr: XMLHttpRequest, url: string) {
        xhr.open("GET", attachStreamTicketToUrl(url, path, activeStreamTicket), true);
      },
      fetchSetup(context: { url: string }, initParams: RequestInit) {
        return new Request(attachStreamTicketToUrl(context.url, path, activeStreamTicket), initParams);
      },
    });
    hls.loadSource(masterUrl);
    hls.attachMedia(v);

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      if (gen !== streamGen) return;
      v.play().catch(() => {});
    });

    hls.on(Hls.Events.LEVEL_UPDATED, () => {
      if (gen !== streamGen) return;
      if (v && v.buffered.length > 0) {
        const liveEdge = v.buffered.end(v.buffered.length - 1);
        const lag = liveEdge - v.currentTime;
        if (lag > 1.8) {
          v.currentTime = Math.max(0, liveEdge - 0.2);
        }
      }
    });

    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (gen !== streamGen) return;
      if (data.fatal) {
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaErrorRecoveredOnce && hls) {
          mediaErrorRecoveredOnce = true;
          hls.recoverMediaError();
          return;
        }
        if (hls) {
          hls.destroy();
          hls = null;
        }
        isPlaying.value = false;
        isLoading.value = false;
        errorMessage.value = t("matrix.streamError");
        scheduleStreamReconnect(path, gen);
      }
    });
  } else if (v.canPlayType("application/vnd.apple.mpegurl")) {
    v.src = masterUrl;
    nativeMetadataHandler = () => {
      if (gen === streamGen) v.play().catch(() => {});
    };
    v.addEventListener("loadedmetadata", nativeMetadataHandler);
  } else {
    isLoading.value = false;
    errorMessage.value = t("matrix.hlsUnsupported");
    emit("statusChange", "offline");
  }
};

const startWhep = async (path: string) => {
  if (props.forceHls || typeof RTCPeerConnection === "undefined") {
    await startHls(path);
    return;
  }

  stopAll();
  const gen = streamGen;
  const abort = new AbortController();
  activeAbort = abort;

  isHlsMode.value = false;
  isLoading.value = true;
  errorMessage.value = null;
  emit("statusChange", "connecting");

  try {
    const ticket = await ensureFreshTicket(gen, abort.signal);
    if (gen !== streamGen) return;

    const rawStun =
      configStore.uiPublic?.stunServer !== undefined
        ? configStore.uiPublic.stunServer
        : (configStore.config?.camera_streaming?.stunServer ?? "");
    const configuredStun = String(rawStun).trim();
    const iceServers: RTCIceServer[] = configuredStun ? [{ urls: configuredStun }] : [];

    pc = new RTCPeerConnection({ iceServers });
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });

    pc.oniceconnectionstatechange = () => {
      if (gen !== streamGen || !pc) return;
      const state = pc.iceConnectionState;
      if (state === "connected" || state === "completed") {
        if (iceDisconnectTimer) {
          clearTimeout(iceDisconnectTimer);
          iceDisconnectTimer = null;
        }
        return;
      }
      if (state === "disconnected") {
        if (!iceDisconnectTimer) {
          iceDisconnectTimer = setTimeout(() => {
            if (
              gen === streamGen &&
              pc &&
              (pc.iceConnectionState === "disconnected" || pc.iceConnectionState === "failed")
            ) {
              void startHls(path);
            }
          }, 5000);
        }
        return;
      }
      if (state === "failed") {
        void startHls(path);
      }
    };

    const markWhepPlaying = () => {
      if (gen !== streamGen) return;
      if (whepWatchdog) {
        clearTimeout(whepWatchdog);
        whepWatchdog = null;
      }
      retryAttempt = 0;
      isPlaying.value = true;
      isLoading.value = false;
      errorMessage.value = null;
      emit("statusChange", "streaming");
    };

    pc.ontrack = (event) => {
      if (gen !== streamGen) return;
      const v = videoRef.value;
      if (v && event.streams[0]) {
        v.srcObject = event.streams[0];
        v.play().catch(() => {});
        v.onplaying = markWhepPlaying;
        v.onloadeddata = markWhepPlaying;
        v.ontimeupdate = () => {
          if (v.currentTime > 0) markWhepPlaying();
        };
      }
    };

    const offer = await pc.createOffer();
    if (gen !== streamGen || !pc) return;
    await pc.setLocalDescription(offer);
    if (gen !== streamGen || !pc) return;

    const ticketParam = ticket ? `?ticket=${encodeURIComponent(ticket)}` : "";
    const whepUrl = `/stream/webrtc/${path}/whep${ticketParam}`;
    const res = await fetch(whepUrl, {
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: offer.sdp,
      signal: abort.signal,
    });

    if (!res.ok) {
      throw new Error(`WHEP HTTP ${res.status}`);
    }

    const answerSdp = await res.text();
    if (gen !== streamGen || !pc) return;
    await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
    if (gen !== streamGen) return;

    startProactiveTicketRenewal(gen);

    whepWatchdog = setTimeout(() => {
      if (gen !== streamGen) return;
      if (!videoRef.value || videoRef.value.videoWidth === 0 || !isPlaying.value) {
        void startHls(path);
      }
    }, 5000);
  } catch (err: any) {
    if (err?.name === "AbortError" || gen !== streamGen) return;
    void startHls(path);
  }
};

const initStream = () => {
  if (!props.streamPath) return;
  if (props.forceHls) {
    void startHls(props.streamPath);
  } else {
    void startWhep(props.streamPath);
  }
};

const manualRetry = () => {
  retryAttempt = 0;
  initStream();
};

const toggleFullscreen = () => {
  if (!wrapperRef.value) return;
  if (!document.fullscreenElement) {
    wrapperRef.value.requestFullscreen().catch(() => {});
  } else {
    document.exitFullscreen().catch(() => {});
  }
};

watch(
  () => [props.streamPath, props.forceHls, props.cameraId],
  () => initStream()
);

onMounted(() => {
  initStream();
});

onUnmounted(() => {
  stopAll();
});
</script>

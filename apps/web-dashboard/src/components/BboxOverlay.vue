<template>
  <div class="absolute inset-0 pointer-events-none overflow-hidden" ref="containerRef">
    <div
      v-if="isHls"
      class="absolute top-2 left-2 px-2 py-0.5 rounded bg-black/75 text-zinc-200 text-[11px] font-medium select-none"
      role="status"
    >
      {{ t("matrix.hlsOverlayDisabled") }}
    </div>

    <!-- SVG Layer for Bounding Boxes -->
    <svg
      v-if="!isHls && videoRect.width > 0 && videoRect.height > 0"
      class="absolute inset-0 w-full h-full"
      :viewBox="`0 0 ${containerWidth} ${containerHeight}`"
    >
      <g v-for="(box, idx) in visibleBoxes" :key="idx">
        <rect
          :x="box.x"
          :y="box.y"
          :width="box.w"
          :height="box.h"
          rx="4"
          ry="4"
          fill="rgba(29, 91, 191, 0.1)"
          stroke="#1d5bbf"
          stroke-width="1.5"
        />

        <rect
          :x="box.x"
          :y="Math.max(0, box.y - 18)"
          :width="box.labelWidth"
          height="18"
          rx="3"
          ry="3"
          fill="#1d5bbf"
        />

        <text
          :x="box.x + 4"
          :y="Math.max(0, box.y - 18) + 12"
          fill="#FFFFFF"
          font-size="10"
          font-weight="600"
          class="tabular-nums font-mono select-none"
        >
          {{ box.label }}
        </text>
      </g>
    </svg>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from "vue";
import { useI18n } from "../i18n/index.js";
import type { DetectionBox } from "../stores/socket.js";

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    boxes?: DetectionBox[];
    lastUpdated?: number;
    isHls?: boolean;
    videoElement?: HTMLVideoElement | null;
    splitCount?: number;
    sliceIndex?: number;
  }>(),
  {
    boxes: () => [],
    lastUpdated: 0,
    isHls: false,
    videoElement: null,
    splitCount: 1,
    sliceIndex: 0,
  }
);

const containerRef = ref<HTMLDivElement | null>(null);
const containerWidth = ref<number>(640);
const containerHeight = ref<number>(360);
const intrinsicWidth = ref<number>(1920);
const intrinsicHeight = ref<number>(1080);
const now = ref<number>(Date.now());

let expiryTimer: ReturnType<typeof setTimeout> | null = null;
let resizeObserver: ResizeObserver | null = null;

const clearExpiryTimer = () => {
  if (expiryTimer !== null) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
};

const scheduleExpiryCheck = () => {
  clearExpiryTimer();
  if (props.isHls || !props.boxes || props.boxes.length === 0 || !props.lastUpdated) {
    return;
  }
  const currentNow = Date.now();
  now.value = currentNow;
  const age = currentNow - props.lastUpdated;
  if (age <= 1000) {
    expiryTimer = setTimeout(() => {
      now.value = Date.now();
    }, Math.max(16, 1005 - age));
  }
};

const syncVideoDimensions = () => {
  const el = props.videoElement;
  if (el && el.videoWidth > 0 && el.videoHeight > 0) {
    intrinsicWidth.value = el.videoWidth;
    intrinsicHeight.value = el.videoHeight;
  }
};

watch(
  () => props.videoElement,
  (newEl, oldEl) => {
    if (oldEl) {
      oldEl.removeEventListener("loadedmetadata", syncVideoDimensions);
      oldEl.removeEventListener("resize", syncVideoDimensions);
    }
    if (newEl) {
      syncVideoDimensions();
      newEl.addEventListener("loadedmetadata", syncVideoDimensions);
      newEl.addEventListener("resize", syncVideoDimensions);
    }
  },
  { immediate: true }
);

watch(
  () => [props.lastUpdated, props.boxes?.length ?? 0, props.isHls],
  () => {
    scheduleExpiryCheck();
  },
  { immediate: true }
);

onMounted(() => {
  if (containerRef.value) {
    containerWidth.value = containerRef.value.clientWidth || 640;
    containerHeight.value = containerRef.value.clientHeight || 360;

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          containerWidth.value = entry.contentRect.width;
          containerHeight.value = entry.contentRect.height;
        }
      });
      resizeObserver.observe(containerRef.value);
    }
  }
});

onUnmounted(() => {
  if (resizeObserver) resizeObserver.disconnect();
  if (props.videoElement) {
    props.videoElement.removeEventListener("loadedmetadata", syncVideoDimensions);
    props.videoElement.removeEventListener("resize", syncVideoDimensions);
  }
  clearExpiryTimer();
});

const videoRect = computed(() => {
  const cw = containerWidth.value;
  const ch = containerHeight.value;
  if (!cw || !ch) return { x: 0, y: 0, width: 0, height: 0 };

  const vw = intrinsicWidth.value || 1920;
  const vh = intrinsicHeight.value || 1080;

  const containerRatio = cw / ch;
  const videoRatio = vw / vh;

  let renderW = cw;
  let renderH = ch;
  let offsetX = 0;
  let offsetY = 0;

  if (containerRatio > videoRatio) {
    renderW = ch * videoRatio;
    renderH = ch;
    offsetX = (cw - renderW) / 2;
  } else {
    renderW = cw;
    renderH = cw / videoRatio;
    offsetY = (ch - renderH) / 2;
  }

  return {
    x: offsetX,
    y: offsetY,
    width: renderW,
    height: renderH,
  };
});

const visibleBoxes = computed(() => {
  if (props.isHls) return [];
  const age = now.value - (props.lastUpdated || 0);
  if (age > 1000) return [];

  const split = props.splitCount || 1;
  const slice = props.sliceIndex || 0;
  const isSplit = split > 1;

  const rect = videoRect.value;
  if (!isSplit && (rect.width <= 0 || rect.height <= 0)) return [];

  const results: Array<{
    x: number;
    y: number;
    w: number;
    h: number;
    label: string;
    labelWidth: number;
  }> = [];
  const sliceMinY = slice / split;
  const sliceMaxY = (slice + 1) / split;

  for (const b of props.boxes || []) {
    if (!b || !Array.isArray(b.bbox) || b.bbox.length !== 4) continue;
    let [x1, y1, x2, y2] = b.bbox;

    if (x1 > x2) [x1, x2] = [x2, x1];
    if (y1 > y2) [y1, y2] = [y2, y1];

    let mappedX = 0;
    let mappedY = 0;
    let mappedW = 0;
    let mappedH = 0;

    if (isSplit) {
      // Note: if worker already remapped per-slice boxes (slice_id), y1..y2 are in [0,1];
      // if boxes came from parent stream, crop to slice band.
      const cw = containerWidth.value;
      const ch = containerHeight.value;
      if ((b as any).slice_remapped) {
        mappedX = x1 * cw;
        mappedY = y1 * ch;
        mappedW = (x2 - x1) * cw;
        mappedH = (y2 - y1) * ch;
      } else {
        if (y2 <= sliceMinY || y1 >= sliceMaxY) continue;
        const relY1 = Math.max(0, (y1 - sliceMinY) * split);
        const relY2 = Math.min(1, (y2 - sliceMinY) * split);
        mappedX = x1 * cw;
        mappedY = relY1 * ch;
        mappedW = (x2 - x1) * cw;
        mappedH = (relY2 - relY1) * ch;
      }
    } else {
      mappedX = rect.x + x1 * rect.width;
      mappedY = rect.y + y1 * rect.height;
      mappedW = (x2 - x1) * rect.width;
      mappedH = (y2 - y1) * rect.height;
    }

    const confPct = Math.round((b.confidence || 0) * 100);
    const label = `${b.class_name} ${confPct}%`;
    const labelWidth = Math.max(50, label.length * 6.5 + 8);

    results.push({
      x: Math.max(0, mappedX),
      y: Math.max(0, mappedY),
      w: Math.max(10, mappedW),
      h: Math.max(10, mappedH),
      label,
      labelWidth,
    });
  }

  return results;
});
</script>

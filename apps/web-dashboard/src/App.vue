<template>
  <div class="conn-lost-wrap" role="status" aria-live="polite">
    <div v-if="showConnectionLost" class="conn-lost">
      <span class="conn-dot" aria-hidden="true"></span>
      <span>{{ t('nav.liveConnectionLost') }}</span>
    </div>
  </div>
  <div v-if="socketStore.systemAlerts.length > 0" class="sys-alerts" role="region" :aria-label="t('common.systemAlerts')">
    <div
      v-for="alert in socketStore.systemAlerts"
      :key="alert.id"
      class="sys-alert-banner"
      :class="alert.level"
      role="alert"
    >
      <div class="sys-alert-body">
        <strong>[{{ alert.type }}]</strong>
        <span>{{ alert.message }}</span>
      </div>
      <button type="button" class="sys-alert-close" @click="socketStore.dismissAlert(alert.id)" :aria-label="t('common.close')">
        ×
      </button>
    </div>
  </div>
  <router-view />
</template>

<script setup lang="ts">
import { ref, watch, onUnmounted } from "vue";
import { useSocketStore } from "./stores/socket.js";
import { useI18n } from "./i18n/index.js";

const socketStore = useSocketStore();
const { t } = useI18n();

const showConnectionLost = ref(false);
let connLostTimer: ReturnType<typeof setTimeout> | null = null;

watch(
  () => socketStore.hasConnectedOnce && !socketStore.isConnected,
  (lost) => {
    if (connLostTimer) {
      clearTimeout(connLostTimer);
      connLostTimer = null;
    }
    if (!lost) {
      showConnectionLost.value = false;
      return;
    }
    connLostTimer = setTimeout(() => {
      connLostTimer = null;
      showConnectionLost.value = true;
    }, 1500);
  },
  { immediate: true }
);

onUnmounted(() => {
  if (connLostTimer) {
    clearTimeout(connLostTimer);
    connLostTimer = null;
  }
});
</script>

<style scoped>
.conn-lost-wrap {
  position: fixed;
  top: calc(16px + env(safe-area-inset-top, 0px));
  left: 50%;
  transform: translateX(-50%);
  z-index: 9999;
  max-width: calc(100vw - 32px);
  pointer-events: none;
}
.conn-lost {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 8px;
  max-width: 100%;
  padding: 8px 16px;
  border-radius: 999px;
  background: rgba(24, 24, 28, 0.94);
  color: #f8fafc;
  border: 1px solid rgba(245, 158, 11, 0.55);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
  font-size: 13px;
  line-height: 1.35;
  text-align: center;
}
.conn-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #f59e0b;
  flex-shrink: 0;
  animation: conn-pulse 1.4s ease-in-out infinite;
}
@keyframes conn-pulse {
  0%,
  100% {
    opacity: 0.35;
  }
  50% {
    opacity: 1;
  }
}
.sys-alerts {
  position: fixed;
  top: 16px;
  right: 16px;
  z-index: 9999;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: 420px;
}
.sys-alert-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-radius: 10px;
  background: rgba(24, 24, 28, 0.94);
  color: #f8fafc;
  border: 1px solid rgba(245, 158, 11, 0.45);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
  font-size: 13px;
}
.sys-alert-banner.critical,
.sys-alert-banner.error {
  border-color: rgba(239, 68, 68, 0.65);
}
.sys-alert-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sys-alert-close {
  background: transparent;
  border: 0;
  color: #94a3b8;
  font-size: 18px;
  cursor: pointer;
  line-height: 1;
}
@media (forced-colors: active) {
  .conn-lost {
    background: Canvas;
    color: CanvasText;
    border: 2px solid CanvasText;
  }
  .conn-dot {
    background: CanvasText;
  }
}
@media (prefers-reduced-motion: reduce) {
  .conn-dot {
    animation: none;
  }
}
</style>

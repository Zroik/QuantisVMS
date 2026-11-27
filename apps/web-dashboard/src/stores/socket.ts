import { defineStore } from "pinia";
import { ref, watch } from "vue";
import { io, type Socket } from "socket.io-client";
import { useAuthStore, onAuthCleared } from "./auth.js";
import { useTelemetryStore } from "./telemetry.js";
import { useCamerasStore } from "./cameras.js";
import { cocoClassName } from "../data/cocoClasses.js";

export interface DetectionBox {
  bbox: [number, number, number, number];
  confidence: number;
  class_id: number;
  class_name: string;
}

export function normalizeDetectionBox(raw: any): DetectionBox | null {
  if (!raw) return null;
  const bbox = Array.isArray(raw.bbox) ? raw.bbox : [raw.x1, raw.y1, raw.x2, raw.y2];
  if (bbox.length !== 4 || bbox.some((v: unknown) => typeof v !== "number" || !Number.isFinite(v))) {
    return null;
  }
  const classId = Number(raw.class_id ?? raw.cls ?? -1);
  return {
    bbox: [bbox[0], bbox[1], bbox[2], bbox[3]],
    confidence: Number(raw.confidence ?? raw.conf ?? 0),
    class_id: classId,
    class_name: String(raw.class_name ?? cocoClassName(classId)),
  };
}

export interface CameraDetections {
  cameraId: number;
  timestamp: number;
  boxes: DetectionBox[];
}

export interface SystemAlertItem {
  id: number;
  level: string;
  type: string;
  message: string;
  timestamp: string;
}

export const useSocketStore = defineStore("socket", () => {
  const authStore = useAuthStore();
  const socket = ref<Socket | null>(null);
  const isConnected = ref<boolean>(false);
  const hasConnectedOnce = ref<boolean>(false);
  const activeRooms = ref<Set<number>>(new Set());
  let lastConnectRefresh = 0;

  const cameraDetections = ref<Record<number, CameraDetections>>({});
  const systemAlerts = ref<SystemAlertItem[]>([]);
  const recordingStatusUpdates = ref<Record<number, string>>({});
  const recordingEnabled = ref<boolean | null>(null);
  const activeRecordingCameras = ref<Record<number, boolean>>({});
  const hasRecordingSnapshot = ref<boolean>(false);
  let nextAlertId = 1;
  let lastAuthenticatedToken: string | null = null;
  let serverReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let serverReconnectAttempt = 0;
  const recordingClearTimers = new Map<number, ReturnType<typeof setTimeout>>();

  const clearServerReconnectTimer = () => {
    if (serverReconnectTimer) {
      clearTimeout(serverReconnectTimer);
      serverReconnectTimer = null;
    }
  };

  const clearRecordingClearTimers = () => {
    for (const timer of recordingClearTimers.values()) {
      clearTimeout(timer);
    }
    recordingClearTimers.clear();
  };

  const applyRecordingStateSnapshot = (payload: {
    enabled?: unknown;
    active_recording_camera_ids?: unknown;
  }) => {
    if (!payload || typeof payload !== "object") return;
    if (typeof payload.enabled === "boolean") {
      recordingEnabled.value = payload.enabled;
      if (!payload.enabled) {
        clearRecordingClearTimers();
        activeRecordingCameras.value = {};
        hasRecordingSnapshot.value = true;
        return;
      }
    }
    if (Array.isArray(payload.active_recording_camera_ids)) {
      clearRecordingClearTimers();
      const next: Record<number, boolean> = {};
      for (const rawId of payload.active_recording_camera_ids) {
        const camId = Number(rawId);
        if (Number.isInteger(camId) && camId > 0) {
          next[camId] = true;
        }
      }
      activeRecordingCameras.value = next;
      hasRecordingSnapshot.value = true;
    }
  };

  const dismissAlert = (id: number) => {
    systemAlerts.value = systemAlerts.value.filter((a) => a.id !== id);
  };

  const pushSystemAlert = (alert: any) => {
    const id = nextAlertId++;
    const item: SystemAlertItem = {
      id,
      level: String(alert?.level || alert?.severity || "warn"),
      type: String(alert?.type || "system_alert"),
      message: String(alert?.reason || alert?.message || alert?.type || "System alert"),
      timestamp: String(alert?.timestamp || new Date().toISOString()),
    };
    systemAlerts.value = [item, ...systemAlerts.value].slice(0, 5);
    setTimeout(() => {
      dismissAlert(id);
    }, 10000);
  };

  const disconnect = () => {
    clearServerReconnectTimer();
    clearRecordingClearTimers();
    serverReconnectAttempt = 0;
    lastAuthenticatedToken = null;
    if (socket.value) {
      socket.value.disconnect();
      socket.value = null;
    }
    isConnected.value = false;
    hasConnectedOnce.value = false;
    cameraDetections.value = {};
    useTelemetryStore().markStale();
  };

  onAuthCleared(() => {
    disconnect();
    activeRooms.value.clear();
    systemAlerts.value = [];
    recordingStatusUpdates.value = {};
    recordingEnabled.value = null;
    activeRecordingCameras.value = {};
    hasRecordingSnapshot.value = false;
  });

  const scheduleServerDisconnectReconnect = () => {
    if (serverReconnectTimer || !socket.value || !authStore.token) return;
    const delayMs =
      serverReconnectAttempt === 0
        ? 1000
        : Math.min(15000, 1000 * Math.pow(2, Math.min(serverReconnectAttempt, 4)));
    serverReconnectAttempt++;
    serverReconnectTimer = setTimeout(async () => {
      serverReconnectTimer = null;
      if (!socket.value || isConnected.value) return;

      const now = Date.now();
      if (now - lastConnectRefresh >= 5000) {
        lastConnectRefresh = now;
        await authStore.refreshAccessToken();
      }

      if (!socket.value || isConnected.value) return;
      if (!authStore.token) {
        authStore.clearAuth();
        disconnect();
        if (typeof window !== "undefined" && window.location.pathname !== "/login") {
          window.location.replace("/login");
        }
        return;
      }

      lastAuthenticatedToken = authStore.token;
      socket.value.connect();
    }, delayMs);
  };

  watch(
    () => authStore.token,
    (nextToken) => {
      if (
        nextToken &&
        nextToken !== lastAuthenticatedToken &&
        socket.value &&
        isConnected.value
      ) {
        lastAuthenticatedToken = nextToken;
        socket.value.emit("auth:refresh", { token: nextToken }, (ack?: { ok?: boolean }) => {
          if (ack && ack.ok === false && socket.value) {
            isConnected.value = false;
            scheduleServerDisconnectReconnect();
          }
        });
      }
    }
  );

  const connect = () => {
    if (socket.value || !authStore.token) return;

    lastAuthenticatedToken = authStore.token;
    socket.value = io("/", {
      auth: (cb) => cb({ token: authStore.token ?? "" }),
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 15000,
      randomizationFactor: 0.3,
    });

    socket.value.on("connect", () => {
      clearServerReconnectTimer();
      serverReconnectAttempt = 0;
      lastAuthenticatedToken = authStore.token ?? null;
      isConnected.value = true;
      hasConnectedOnce.value = true;
      socket.value?.emit("join:system");
      for (const camId of activeRooms.value) {
        socket.value?.emit("join:camera", camId);
      }
    });

    socket.value.on("disconnect", (reason?: string) => {
      isConnected.value = false;
      cameraDetections.value = {};
      useTelemetryStore().markStale();
      if (reason === "io server disconnect") {
        scheduleServerDisconnectReconnect();
      }
    });

    socket.value.on("connect_error", async (err: any) => {
      isConnected.value = false;
      const message = String(err?.message || "");
      if (!/authentication|token|unauthorized|forbidden/i.test(message)) {
        return;
      }
      const now = Date.now();
      if (now - lastConnectRefresh < 5000) return;
      lastConnectRefresh = now;
      const refreshed = await authStore.refreshAccessToken();
      if (refreshed && authStore.token) {
        lastAuthenticatedToken = authStore.token;
        socket.value?.connect();
      } else if (!authStore.token) {
        authStore.clearAuth();
        disconnect();
        if (typeof window !== "undefined" && window.location.pathname !== "/login") {
          window.location.replace("/login");
        }
      }
    });

    socket.value.on("ai:detections", (data: any) => {
      const camId = Number(data.camera_id);
      if (camId) {
        const boxes = Array.isArray(data.boxes)
          ? data.boxes
              .map(normalizeDetectionBox)
              .filter((b: DetectionBox | null): b is DetectionBox => b !== null)
          : [];
        cameraDetections.value[camId] = {
          cameraId: camId,
          timestamp: Date.now(),
          boxes,
        };
      }
    });

    socket.value.on("system:alert", (alert: any) => {
      pushSystemAlert(alert);
    });

    socket.value.on("ai:class_state", (state: any) => {
      const camId = Number(state?.camera_id);
      if (!camId) return;
      const classes = Array.isArray(state.active_classes)
        ? state.active_classes
        : Array.isArray(state.resolved_active_ids)
          ? state.resolved_active_ids
          : [];
      useCamerasStore().applyClassState(camId, classes, Number(state.confidence_threshold));
    });

    socket.value.on("recording:status", (payload: any) => {
      const id = Number(payload?.recording_id);
      const camId = Number(payload?.camera_id);
      const status = String(payload?.status || "");
      if (id) {
        recordingStatusUpdates.value[id] = status;
      }
      if (Number.isInteger(camId) && camId > 0) {
        const pendingClear = recordingClearTimers.get(camId);
        if (pendingClear) {
          clearTimeout(pendingClear);
          recordingClearTimers.delete(camId);
        }
        if (status === "RECORDING") {
          activeRecordingCameras.value = {
            ...activeRecordingCameras.value,
            [camId]: true,
          };
          hasRecordingSnapshot.value = true;
        } else if (status === "RAW" || status === "SKIPPED" || status === "FAILED") {
          // Wait briefly across segment rollover (RAW -> next RECORDING) before clearing badge.
          const timer = setTimeout(() => {
            recordingClearTimers.delete(camId);
            const next = { ...activeRecordingCameras.value };
            delete next[camId];
            activeRecordingCameras.value = next;
          }, 1500);
          recordingClearTimers.set(camId, timer);
        }
      }
    });

    socket.value.on("recording:state", (payload: any) => {
      applyRecordingStateSnapshot(payload);
    });

    socket.value.on("hw:stats", (payload: any) => {
      const telemetryStore = useTelemetryStore();
      if (typeof (telemetryStore as any).applyLiveHwStats === "function") {
        (telemetryStore as any).applyLiveHwStats(payload);
      }
    });
  };

  const joinCameraRoom = (cameraId: number) => {
    activeRooms.value.add(cameraId);
    if (socket.value && isConnected.value) {
      socket.value.emit("join:camera", cameraId);
    }
  };

  const leaveCameraRoom = (cameraId: number) => {
    activeRooms.value.delete(cameraId);
    if (socket.value && isConnected.value) {
      socket.value.emit("leave:camera", cameraId);
    }
    delete cameraDetections.value[cameraId];
  };

  return {
    isConnected,
    hasConnectedOnce,
    cameraDetections,
    systemAlerts,
    recordingStatusUpdates,
    recordingEnabled,
    activeRecordingCameras,
    hasRecordingSnapshot,
    applyRecordingStateSnapshot,
    pushSystemAlert,
    dismissAlert,
    connect,
    disconnect,
    joinCameraRoom,
    leaveCameraRoom,
  };
});

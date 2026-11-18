import { defineStore } from "pinia";
import { ref } from "vue";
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
  const vmafProgress = ref<Record<number, any>>({});
  let nextAlertId = 1;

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
    if (socket.value) {
      socket.value.disconnect();
      socket.value = null;
    }
    isConnected.value = false;
    hasConnectedOnce.value = false;
    cameraDetections.value = {};
  };

  onAuthCleared(() => {
    disconnect();
    activeRooms.value.clear();
    systemAlerts.value = [];
    recordingStatusUpdates.value = {};
    vmafProgress.value = {};
  });

  const connect = () => {
    if (socket.value || !authStore.token) return;

    socket.value = io("/", {
      auth: (cb) => cb({ token: authStore.token ?? "" }),
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 15000,
      randomizationFactor: 0.3,
    });

    socket.value.on("connect", () => {
      isConnected.value = true;
      hasConnectedOnce.value = true;
      socket.value?.emit("join:system");
      for (const camId of activeRooms.value) {
        socket.value?.emit("join:camera", camId);
      }
    });

    socket.value.on("disconnect", () => {
      isConnected.value = false;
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
        socket.value?.connect();
      } else {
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

    socket.value.on("transcode:probe_step", (payload: any) => {
      const telemetryStore = useTelemetryStore();
      telemetryStore.addProbeStep(payload);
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
      const status = String(payload?.status || "");
      if (id) {
        recordingStatusUpdates.value[id] = status;
        const upper = status.toUpperCase();
        if (upper === "COMPLETED" || upper === "SKIPPED" || upper === "FAILED") {
          delete vmafProgress.value[id];
        }
      }
    });

    socket.value.on("vmaf:progress", (payload: any) => {
      const id = Number(payload?.recording_id);
      if (!id) return;
      const phase = String(payload?.phase || payload?.stage || "").toUpperCase();
      if (payload?.done || phase === "COMPLETED" || phase === "SKIPPED" || phase === "FAILED") {
        delete vmafProgress.value[id];
      } else {
        vmafProgress.value[id] = payload;
      }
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
    vmafProgress,
    pushSystemAlert,
    dismissAlert,
    connect,
    disconnect,
    joinCameraRoom,
    leaveCameraRoom,
  };
});

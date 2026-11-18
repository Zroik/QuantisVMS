import { computed, ref } from "vue";
import { apiClient } from "../../services/apiClient.js";
import { onAuthCleared } from "../../stores/auth.js";
import { coercePresetForEncoder, type EncoderId } from "./encoderPresets.js";

export interface SystemConfig {
  general: {
    instanceName: string;
    location: string;
    timezone: string;
    ntpServer: string;
    language: "id" | "en";
    theme: "dark" | "light" | "system";
  };
  camera_streaming: {
    defaultTransport: "tcp" | "udp";
    stunServer: string;
    internalRtspPort: number;
    whepPort: number;
    hlsPort: number;
  };
  ai_engine: {
    model: string;
    engineVersion: string;
    inferenceFps: number;
    confidenceThreshold: number;
    weights: {
      person: number;
      vehicle: number;
      pet: number;
      other: number;
    };
  };
  recording: {
    segmentDurationMin: number;
    durationPreset: string;
    clockAligned: boolean;
    autoConsolidateHourly: boolean;
    snapshotFormat: "jpeg" | "png" | "webp";
    snapshotQuality: number;
    snapshotOverlay: boolean;
  };
  compression: {
    preferredEncoder: EncoderId;
    encoderPreset: string;
    targetVmafMean: number;
    targetVmafP25: number;
    vmafBackend: "cuda" | "cpu";
    compressionDelayHours: number;
    pixelFormat: "nv12" | "p010le";
  };
  storage: {
    rawDir: string;
    compressedDir: string;
    tmpDir: string;
    highWatermarkPct: number;
    criticalWatermarkPct: number;
    retentionGraceHours: number;
  };
  network: {
    httpPort: number;
    apiPort: number;
    rtspPort: number;
    whepPort: number;
    hlsPort: number;
    rtspConnectTimeoutMs: number;
    rtspReadTimeoutMs: number;
    allowedCors: string[];
  };
  performance: {
    transcodeWorkers: number;
    gpuVramCapMb: number;
    schedulerTickSec: number;
  };
  security: {
    jwtAccessExpiryMin: number;
    jwtRefreshExpiryDays: number;
    encryptionAlgo: "AES-256-GCM";
    auditTrailEnabled: true;
  };
}

export type SystemConfigSection = keyof SystemConfig;

export interface PublicUiConfig {
  timezone: string;
  language: "id" | "en";
  theme: "dark" | "light" | "system";
  instanceName: string;
  stunServer: string;
  snapshotFormat: "jpeg" | "png" | "webp";
  snapshotQuality: number;
  snapshotOverlay: boolean;
  highWatermarkPct: number;
  criticalWatermarkPct: number;
}

export function createDefaultSystemConfig(): SystemConfig {
  return {
    general: {
      instanceName: "Quantis Forensic Node 01",
      location: "Main Facility - Server Rack A",
      timezone: "Asia/Jakarta",
      ntpServer: "id.pool.ntp.org",
      language: "id",
      theme: "dark",
    },
    camera_streaming: {
      defaultTransport: "tcp",
      stunServer: "stun:stun.l.google.com:19302",
      internalRtspPort: 8554,
      whepPort: 8889,
      hlsPort: 8888,
    },
    ai_engine: {
      model: "yolov8n",
      engineVersion: "YOLOv8n (PyTorch FP32)",
      inferenceFps: 10,
      confidenceThreshold: 0.35,
      weights: {
        person: 3,
        vehicle: 2,
        pet: 1,
        other: 1,
      },
    },
    recording: {
      segmentDurationMin: 60,
      durationPreset: "60",
      clockAligned: true,
      autoConsolidateHourly: true,
      snapshotFormat: "jpeg",
      snapshotQuality: 90,
      snapshotOverlay: true,
    },
    compression: {
      preferredEncoder: "av1_nvenc",
      encoderPreset: "p5",
      targetVmafMean: 85.0,
      targetVmafP25: 81.0,
      vmafBackend: "cuda",
      compressionDelayHours: 24,
      pixelFormat: "nv12",
    },
    storage: {
      rawDir: "/data/raw",
      compressedDir: "/data/compressed",
      tmpDir: "/data/tmp",
      highWatermarkPct: 85,
      criticalWatermarkPct: 95,
      retentionGraceHours: 24,
    },
    network: {
      httpPort: 8080,
      apiPort: 3000,
      rtspPort: 8554,
      whepPort: 8889,
      hlsPort: 8888,
      rtspConnectTimeoutMs: 5000,
      rtspReadTimeoutMs: 10000,
      allowedCors: ["http://localhost:8080", "http://127.0.0.1:8080"],
    },
    performance: {
      transcodeWorkers: 1,
      gpuVramCapMb: 6144,
      schedulerTickSec: 5,
    },
    security: {
      jwtAccessExpiryMin: 15,
      jwtRefreshExpiryDays: 7,
      encryptionAlgo: "AES-256-GCM",
      auditTrailEnabled: true,
    },
  };
}

function normalizePixelFormat(raw: unknown): "nv12" | "p010le" {
  const s = String(raw || "").trim().toLowerCase();
  return s === "p010le" || s.includes("p010") || s.includes("10-bit") ? "p010le" : "nv12";
}

export function deepMergeSystemConfig(incoming?: Record<string, any> | null): SystemConfig {
  const base = createDefaultSystemConfig();
  if (!incoming || typeof incoming !== "object") return base;

  const merged: SystemConfig = {
    general: { ...base.general, ...(incoming.general || {}) },
    camera_streaming: { ...base.camera_streaming, ...(incoming.camera_streaming || {}) },
    ai_engine: {
      ...base.ai_engine,
      ...(incoming.ai_engine || {}),
      weights: {
        ...base.ai_engine.weights,
        ...(incoming.ai_engine?.weights || {}),
      },
    },
    recording: { ...base.recording, ...(incoming.recording || {}) },
    compression: { ...base.compression, ...(incoming.compression || {}) },
    storage: {
      rawDir: incoming.storage?.rawDir ?? base.storage.rawDir,
      compressedDir: incoming.storage?.compressedDir ?? base.storage.compressedDir,
      tmpDir: incoming.storage?.tmpDir ?? base.storage.tmpDir,
      highWatermarkPct: Number(incoming.storage?.highWatermarkPct ?? base.storage.highWatermarkPct),
      criticalWatermarkPct: Number(
        incoming.storage?.criticalWatermarkPct ?? base.storage.criticalWatermarkPct
      ),
      retentionGraceHours: Number(
        incoming.storage?.retentionGraceHours ?? base.storage.retentionGraceHours
      ),
    },
    network: {
      ...base.network,
      ...(incoming.network || {}),
      allowedCors: Array.isArray(incoming.network?.allowedCors)
        ? [...incoming.network.allowedCors]
        : [...base.network.allowedCors],
    },
    performance: { ...base.performance, ...(incoming.performance || {}) },
    security: {
      ...base.security,
      ...(incoming.security || {}),
      encryptionAlgo: "AES-256-GCM",
      auditTrailEnabled: true,
    },
  };

  merged.compression.pixelFormat = normalizePixelFormat(merged.compression.pixelFormat);
  merged.compression.encoderPreset = coercePresetForEncoder(
    merged.compression.preferredEncoder,
    merged.compression.encoderPreset
  );
  return merged;
}

const SECTION_KEYS: readonly SystemConfigSection[] = [
  "general",
  "camera_streaming",
  "ai_engine",
  "recording",
  "compression",
  "storage",
  "network",
  "performance",
  "security",
] as const;

const savedState = ref<SystemConfig>(createDefaultSystemConfig());
const draftState = ref<SystemConfig>(createDefaultSystemConfig());
const uiPublicState = ref<PublicUiConfig>({
  timezone: "Asia/Jakarta",
  language: "id",
  theme: "dark",
  instanceName: "Quantis Forensic Node 01",
  stunServer: "stun:stun.l.google.com:19302",
  snapshotFormat: "jpeg",
  snapshotQuality: 90,
  snapshotOverlay: true,
  highWatermarkPct: 85,
  criticalWatermarkPct: 95,
});
const isLoaded = ref(false);
const isLoading = ref(false);
const isSaving = ref(false);
const lastError = ref<string | null>(null);

onAuthCleared(() => {
  savedState.value = createDefaultSystemConfig();
  draftState.value = createDefaultSystemConfig();
  isLoaded.value = false;
  isLoading.value = false;
  isSaving.value = false;
  lastError.value = null;
});

function syncUiPublicFromConfig(cfg: SystemConfig): void {
  uiPublicState.value = {
    timezone: cfg.general.timezone,
    language: cfg.general.language,
    theme: cfg.general.theme,
    instanceName: cfg.general.instanceName,
    stunServer: cfg.camera_streaming.stunServer,
    snapshotFormat: cfg.recording.snapshotFormat,
    snapshotQuality: cfg.recording.snapshotQuality,
    snapshotOverlay: cfg.recording.snapshotOverlay,
    highWatermarkPct: cfg.storage.highWatermarkPct,
    criticalWatermarkPct: cfg.storage.criticalWatermarkPct,
  };
}

export function validateSystemConfigDraft(cfg: SystemConfig): Record<string, string> {
  const errors: Record<string, string> = {};
  if (cfg.compression.targetVmafP25 > cfg.compression.targetVmafMean) {
    errors["compression.targetVmafP25"] = "cfg.errors.vmafOrder";
  }
  if (cfg.storage.highWatermarkPct >= cfg.storage.criticalWatermarkPct) {
    errors["storage.highWatermarkPct"] = "cfg.errors.watermarkOrder";
  }
  const dirs = new Set([
    cfg.storage.rawDir.trim(),
    cfg.storage.compressedDir.trim(),
    cfg.storage.tmpDir.trim(),
  ]);
  if (dirs.size < 3) {
    errors["storage.rawDir"] = "cfg.errors.distinctDirs";
  }
  if (cfg.ai_engine.confidenceThreshold < 0.05 || cfg.ai_engine.confidenceThreshold > 0.95) {
    errors["ai_engine.confidenceThreshold"] = "cfg.errors.confidenceBounds";
  }
  return errors;
}

export function useSystemConfig() {
  const dirtySections = computed<SystemConfigSection[]>(() => {
    return SECTION_KEYS.filter(
      (key) => JSON.stringify(savedState.value[key]) !== JSON.stringify(draftState.value[key])
    );
  });

  const dirtyCount = computed(() => dirtySections.value.length);
  const validationErrors = computed(() => validateSystemConfigDraft(draftState.value));
  const isValid = computed(() => Object.keys(validationErrors.value).length === 0);

  async function loadPublicUiConfig(): Promise<void> {
    try {
      const data = await apiClient.request<{ success: boolean; uiPublic?: PublicUiConfig }>(
        "/api/config/ui-public"
      );
      if (data?.uiPublic) {
        uiPublicState.value = { ...uiPublicState.value, ...data.uiPublic };
      }
    } catch {
      // keep defaults when unauthenticated
    }
  }

  async function loadFullConfig(): Promise<boolean> {
    isLoading.value = true;
    lastError.value = null;
    try {
      const data = await apiClient.request<{ success: boolean; config?: Record<string, any> }>(
        "/api/config"
      );
      const hydrated = deepMergeSystemConfig(data?.config);
      savedState.value = JSON.parse(JSON.stringify(hydrated));
      draftState.value = JSON.parse(JSON.stringify(hydrated));
      syncUiPublicFromConfig(hydrated);
      isLoaded.value = true;
      return true;
    } catch (err: any) {
      lastError.value = err?.message || "Failed to load configuration";
      return false;
    } finally {
      isLoading.value = false;
    }
  }

  function setPreferredEncoder(encoder: EncoderId): void {
    draftState.value.compression.preferredEncoder = encoder;
    draftState.value.compression.encoderPreset = coercePresetForEncoder(
      encoder,
      draftState.value.compression.encoderPreset
    );
  }

  function revert(): void {
    draftState.value = JSON.parse(JSON.stringify(savedState.value));
    lastError.value = null;
  }

  async function save(): Promise<boolean> {
    if (!isValid.value) {
      lastError.value = Object.values(validationErrors.value)[0] || "Invalid configuration";
      return false;
    }
    if (dirtySections.value.length === 0) {
      return true;
    }

    const partialPayload: Partial<Record<SystemConfigSection, unknown>> = {};
    for (const sec of dirtySections.value) {
      partialPayload[sec] = draftState.value[sec];
    }

    isSaving.value = true;
    lastError.value = null;
    try {
      const res = await apiClient.request<{ success: boolean; config: Record<string, any> }>(
        "/api/config",
        {
          method: "PUT",
          body: partialPayload,
        }
      );
      const hydrated = deepMergeSystemConfig(res?.config);
      savedState.value = JSON.parse(JSON.stringify(hydrated));
      draftState.value = JSON.parse(JSON.stringify(hydrated));
      syncUiPublicFromConfig(hydrated);
      return true;
    } catch (err: any) {
      lastError.value = err?.message || "Failed to save configuration";
      return false;
    } finally {
      isSaving.value = false;
    }
  }

  async function resetToFactory(): Promise<boolean> {
    isSaving.value = true;
    lastError.value = null;
    try {
      const res = await apiClient.request<{ success: boolean; config: Record<string, any> }>(
        "/api/config",
        {
          method: "PUT",
          body: { reset: true },
        }
      );
      const hydrated = deepMergeSystemConfig(res?.config);
      savedState.value = JSON.parse(JSON.stringify(hydrated));
      draftState.value = JSON.parse(JSON.stringify(hydrated));
      syncUiPublicFromConfig(hydrated);
      return true;
    } catch (err: any) {
      lastError.value = err?.message || "Failed to reset configuration";
      return false;
    } finally {
      isSaving.value = false;
    }
  }

  function applyImportedJson(rawJson: string): boolean {
    const parsed = JSON.parse(rawJson);
    const candidate = parsed?.config && typeof parsed.config === "object" ? parsed.config : parsed;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new Error("Invalid JSON configuration object");
    }
    draftState.value = deepMergeSystemConfig(candidate);
    return true;
  }

  return {
    saved: savedState,
    draft: draftState,
    uiPublic: uiPublicState,
    isLoaded,
    isLoading,
    isSaving,
    lastError,
    dirtySections,
    dirtyCount,
    validationErrors,
    isValid,
    loadPublicUiConfig,
    loadFullConfig,
    setPreferredEncoder,
    revert,
    save,
    resetToFactory,
    applyImportedJson,
  };
}

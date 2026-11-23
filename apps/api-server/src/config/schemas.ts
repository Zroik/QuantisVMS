import { z } from "zod";

export const NVENC_PRESETS = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"] as const;
export const X265_PRESETS = [
  "ultrafast",
  "superfast",
  "veryfast",
  "faster",
  "fast",
  "medium",
  "slow",
  "slower",
  "veryslow",
] as const;

export function normalizeLegacyPixelFormat(raw: unknown): "nv12" | "p010le" {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "p010le" || s.includes("p010") || s.includes("10-bit")) {
    return "p010le";
  }
  return "nv12";
}

export const FullGeneralConfigSchema = z
  .object({
    instanceName: z.string().min(1).max(100),
    location: z.string().max(200),
    timezone: z.string().min(1).max(64),
    ntpServer: z.string().min(1).max(100),
    language: z.enum(["id", "en"]),
    theme: z.enum(["dark", "light", "system"]),
  })
  .strict();

export const PartialGeneralConfigSchema = FullGeneralConfigSchema.partial().strict();

export const FullCameraStreamingConfigSchema = z
  .object({
    defaultTransport: z.enum(["tcp", "udp"]),
    stunServer: z.string().max(200),
    internalRtspPort: z.number().int().positive().max(65535),
    whepPort: z.number().int().positive().max(65535),
    hlsPort: z.number().int().positive().max(65535),
  })
  .strict();

export const PartialCameraStreamingConfigSchema = FullCameraStreamingConfigSchema.partial().strict();

export const FullAiWeightsSchema = z
  .object({
    person: z.number().min(0).max(10),
    vehicle: z.number().min(0).max(10),
    pet: z.number().min(0).max(10),
    other: z.number().min(0).max(10),
  })
  .strict();

export const PartialAiWeightsSchema = FullAiWeightsSchema.partial().strict();

export const FullAiEngineConfigSchema = z
  .object({
    model: z.string().min(1).max(50),
    engineVersion: z.string().max(100),
    inferenceFps: z.number().int().min(1).max(60),
    confidenceThreshold: z.number().min(0.05).max(0.95),
    weights: FullAiWeightsSchema,
  })
  .strict();

export const PartialAiEngineConfigSchema = z
  .object({
    model: z.string().min(1).max(50).optional(),
    engineVersion: z.string().max(100).optional(),
    inferenceFps: z.number().int().min(1).max(60).optional(),
    confidenceThreshold: z.number().min(0.05).max(0.95).optional(),
    weights: PartialAiWeightsSchema.optional(),
  })
  .strict();

export const FullRecordingConfigSchema = z
  .object({
    segmentDurationMin: z.number().int().positive().max(1440),
    durationPreset: z.union([z.string(), z.number()]).transform(String),
    clockAligned: z.boolean(),
    autoConsolidateHourly: z.boolean(),
    snapshotFormat: z.enum(["jpeg", "png", "webp"]),
    snapshotQuality: z.number().int().min(10).max(100),
    snapshotOverlay: z.boolean(),
  })
  .strict();

export const PartialRecordingConfigSchema = z
  .object({
    segmentDurationMin: z.number().int().positive().max(1440).optional(),
    durationPreset: z.union([z.string(), z.number()]).transform(String).optional(),
    clockAligned: z.boolean().optional(),
    autoConsolidateHourly: z.boolean().optional(),
    snapshotFormat: z.enum(["jpeg", "png", "webp"]).optional(),
    snapshotQuality: z.number().int().min(10).max(100).optional(),
    snapshotOverlay: z.boolean().optional(),
  })
  .strict();

const BaseCompressionObjectSchema = z
  .object({
    preferredEncoder: z.enum(["av1_nvenc", "hevc_nvenc", "libx265", "libsvtav1"]),
    encoderPreset: z.string().min(1).max(20),
    targetVmafMean: z.number().min(50).max(99),
    targetVmafP25: z.number().min(40).max(99),
    vmafBackend: z.enum(["cuda", "cpu"]),
    compressionDelayHours: z.number().min(0).max(720),
    pixelFormat: z.preprocess(normalizeLegacyPixelFormat, z.enum(["nv12", "p010le"])),
  })
  .strict();

export const PartialCompressionConfigSchema = z
  .object({
    preferredEncoder: z.enum(["av1_nvenc", "hevc_nvenc", "libx265", "libsvtav1"]).optional(),
    encoderPreset: z.string().min(1).max(20).optional(),
    targetVmafMean: z.number().min(50).max(99).optional(),
    targetVmafP25: z.number().min(40).max(99).optional(),
    vmafBackend: z.enum(["cuda", "cpu"]).optional(),
    compressionDelayHours: z.number().min(0).max(720).optional(),
    pixelFormat: z.preprocess(
      (v) => (v === undefined ? undefined : normalizeLegacyPixelFormat(v)),
      z.enum(["nv12", "p010le"]).optional()
    ),
  })
  .strict();

export const FullCompressionConfigSchema = BaseCompressionObjectSchema.superRefine((val, ctx) => {
  if (val.targetVmafP25 > val.targetVmafMean) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["targetVmafP25"],
      message: "targetVmafP25 must be less than or equal to targetVmafMean",
    });
  }
  const isGpu = val.preferredEncoder === "av1_nvenc" || val.preferredEncoder === "hevc_nvenc";
  if (isGpu && !(NVENC_PRESETS as readonly string[]).includes(val.encoderPreset)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["encoderPreset"],
      message: `NVENC encoder requires preset p1..p7 (got '${val.encoderPreset}')`,
    });
  }
  if (val.preferredEncoder === "libx265" && !(X265_PRESETS as readonly string[]).includes(val.encoderPreset)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["encoderPreset"],
      message: `libx265 requires preset ultrafast..veryslow (got '${val.encoderPreset}')`,
    });
  }
  if (val.preferredEncoder === "libsvtav1") {
    const n = Number(val.encoderPreset);
    if (!Number.isInteger(n) || n < 0 || n > 13 || String(n) !== val.encoderPreset.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["encoderPreset"],
        message: `libsvtav1 requires integer preset 0..13 (got '${val.encoderPreset}')`,
      });
    }
  }
});

const BaseStorageObjectSchema = z
  .object({
    rawDir: z.string().min(1).max(255),
    compressedDir: z.string().min(1).max(255),
    tmpDir: z.string().min(1).max(255),
    highWatermarkPct: z.number().int().min(50).max(94),
    criticalWatermarkPct: z.number().int().min(60).max(99),
    retentionGraceHours: z.number().min(0).max(720),
  })
  .strict();

export const PartialStorageConfigSchema = BaseStorageObjectSchema.partial().strict();

export const FullStorageConfigSchema = BaseStorageObjectSchema.superRefine((val, ctx) => {
  if (val.highWatermarkPct >= val.criticalWatermarkPct) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["highWatermarkPct"],
      message: "High watermark (%) must be strictly lower than Critical watermark (%)",
    });
  }
  if (new Set([val.rawDir.trim(), val.compressedDir.trim(), val.tmpDir.trim()]).size < 3) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["rawDir"],
      message: "rawDir, compressedDir, and tmpDir must point to distinct subdirectories",
    });
  }
});

export const FullNetworkConfigSchema = z
  .object({
    httpPort: z.number().int().positive().max(65535),
    apiPort: z.number().int().positive().max(65535),
    rtspPort: z.number().int().positive().max(65535),
    whepPort: z.number().int().positive().max(65535),
    hlsPort: z.number().int().positive().max(65535),
    rtspConnectTimeoutMs: z.number().int().min(500).max(60000),
    rtspReadTimeoutMs: z.number().int().min(1000).max(120000),
    allowedCors: z.array(z.string().min(1).max(255)).max(32),
  })
  .strict();

export const PartialNetworkConfigSchema = FullNetworkConfigSchema.partial().strict();

export const FullPerformanceConfigSchema = z
  .object({
    transcodeWorkers: z.number().int().min(1).max(8),
    gpuVramCapMb: z.number().int().min(1024).max(65536),
    schedulerTickSec: z.number().int().min(5).max(300),
  })
  .strict();

export const PartialPerformanceConfigSchema = FullPerformanceConfigSchema.partial().strict();

export const FullSecurityConfigSchema = z
  .object({
    jwtAccessExpiryMin: z.number().int().min(5).max(1440),
    jwtRefreshExpiryDays: z.number().int().min(1).max(365),
    encryptionAlgo: z.literal("AES-256-GCM"),
    auditTrailEnabled: z.literal(true),
  })
  .strict();

export const PartialSecurityConfigSchema = z
  .object({
    jwtAccessExpiryMin: z.number().int().min(5).max(1440).optional(),
    jwtRefreshExpiryDays: z.number().int().min(1).max(365).optional(),
    encryptionAlgo: z.literal("AES-256-GCM").optional(),
    auditTrailEnabled: z.literal(true).optional(),
  })
  .strict();

export const PutConfigSectionsSchema = z
  .object({
    general: PartialGeneralConfigSchema.optional(),
    camera_streaming: PartialCameraStreamingConfigSchema.optional(),
    ai_engine: PartialAiEngineConfigSchema.optional(),
    recording: PartialRecordingConfigSchema.optional(),
    compression: PartialCompressionConfigSchema.optional(),
    storage: PartialStorageConfigSchema.optional(),
    network: PartialNetworkConfigSchema.optional(),
    performance: PartialPerformanceConfigSchema.optional(),
    security: PartialSecurityConfigSchema.optional(),
  })
  .strict();

export const FactoryResetPayloadSchema = z
  .object({
    reset: z.literal(true),
  })
  .strict();

export type FullSystemConfig = {
  general: z.infer<typeof FullGeneralConfigSchema>;
  camera_streaming: z.infer<typeof FullCameraStreamingConfigSchema>;
  ai_engine: z.infer<typeof FullAiEngineConfigSchema>;
  recording: z.infer<typeof FullRecordingConfigSchema>;
  compression: z.infer<typeof FullCompressionConfigSchema>;
  storage: z.infer<typeof FullStorageConfigSchema>;
  network: z.infer<typeof FullNetworkConfigSchema>;
  performance: z.infer<typeof FullPerformanceConfigSchema>;
  security: z.infer<typeof FullSecurityConfigSchema>;
};

export type SystemConfigSectionKey = keyof FullSystemConfig;
export type PartialSystemConfigInput = z.infer<typeof PutConfigSectionsSchema>;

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
  targetVmafMean: number;
  targetVmafP25: number;
  vmafBackend: "cuda" | "cpu";
}

export const CONFIG_SECTION_KEYS: readonly SystemConfigSectionKey[] = [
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

export const DEFAULT_CONFIG: FullSystemConfig = {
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
    schedulerTickSec: 15,
  },
  security: {
    jwtAccessExpiryMin: 15,
    jwtRefreshExpiryDays: 7,
    encryptionAlgo: "AES-256-GCM",
    auditTrailEnabled: true,
  },
};

export const FULL_SECTION_VALIDATORS: {
  [K in SystemConfigSectionKey]: z.ZodType<FullSystemConfig[K]>;
} = {
  general: FullGeneralConfigSchema,
  camera_streaming: FullCameraStreamingConfigSchema,
  ai_engine: FullAiEngineConfigSchema,
  recording: FullRecordingConfigSchema,
  compression: FullCompressionConfigSchema,
  storage: FullStorageConfigSchema,
  network: FullNetworkConfigSchema,
  performance: FullPerformanceConfigSchema,
  security: FullSecurityConfigSchema,
};

export function cloneDefaultConfig(): FullSystemConfig {
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as FullSystemConfig;
}

export function sanitizeStoredSectionForHydration(
  sectionKey: SystemConfigSectionKey,
  rawStored: unknown
): Record<string, unknown> {
  if (!rawStored || typeof rawStored !== "object" || Array.isArray(rawStored)) {
    return {};
  }
  const copy: Record<string, unknown> = { ...(rawStored as Record<string, unknown>) };

  if (sectionKey === "storage") {
    delete copy.snapshotsDir;
  } else if (sectionKey === "compression" && "pixelFormat" in copy) {
    copy.pixelFormat = normalizeLegacyPixelFormat(copy.pixelFormat);
  } else if (sectionKey === "security") {
    copy.auditTrailEnabled = true;
    copy.encryptionAlgo = "AES-256-GCM";
  } else if (sectionKey === "ai_engine") {
    if (typeof copy.confidenceThreshold === "number") {
      copy.confidenceThreshold = Math.min(0.95, Math.max(0.05, copy.confidenceThreshold));
    }
  } else if (sectionKey === "performance") {
    if (typeof copy.transcodeWorkers === "number" && Number.isFinite(copy.transcodeWorkers)) {
      copy.transcodeWorkers = Math.min(8, Math.max(1, Math.round(copy.transcodeWorkers)));
    }
    if (typeof copy.schedulerTickSec === "number" && Number.isFinite(copy.schedulerTickSec)) {
      copy.schedulerTickSec = Math.min(300, Math.max(5, Math.round(copy.schedulerTickSec)));
    }
  }

  const allowedKeys = new Set(Object.keys(DEFAULT_CONFIG[sectionKey]));
  for (const k of Object.keys(copy)) {
    if (!allowedKeys.has(k)) {
      delete copy[k];
    }
  }
  if (sectionKey === "ai_engine" && copy.weights && typeof copy.weights === "object") {
    const allowedWeights = new Set(Object.keys(DEFAULT_CONFIG.ai_engine.weights));
    const wCopy: Record<string, unknown> = { ...(copy.weights as Record<string, unknown>) };
    for (const wk of Object.keys(wCopy)) {
      if (!allowedWeights.has(wk)) delete wCopy[wk];
    }
    copy.weights = wCopy;
  }

  return copy;
}

export function mergeSectionWithDefaults<K extends SystemConfigSectionKey>(
  sectionKey: K,
  base: FullSystemConfig[K],
  patch: Record<string, unknown>
): FullSystemConfig[K] {
  const next: Record<string, unknown> = {
    ...(base as unknown as Record<string, unknown>),
    ...patch,
  };
  if (sectionKey === "ai_engine") {
    const baseWeights = (base as FullSystemConfig["ai_engine"]).weights;
    const patchWeights =
      patch.weights && typeof patch.weights === "object" && !Array.isArray(patch.weights)
        ? (patch.weights as Record<string, unknown>)
        : {};
    next.weights = { ...baseWeights, ...patchWeights };
  }
  return next as FullSystemConfig[K];
}

export function extractPublicUiConfig(cfg: FullSystemConfig): PublicUiConfig {
  return {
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
    targetVmafMean: cfg.compression.targetVmafMean,
    targetVmafP25: cfg.compression.targetVmafP25,
    vmafBackend: cfg.compression.vmafBackend,
  };
}

export type EncoderId = "av1_nvenc" | "hevc_nvenc" | "libx265" | "libsvtav1";

export interface PresetOption {
  value: string;
  labelKey: string;
}

export const ENCODER_PRESET_OPTIONS: Record<EncoderId, PresetOption[]> = {
  av1_nvenc: [
    { value: "p1", labelKey: "cfg.presets.p1" },
    { value: "p2", labelKey: "cfg.presets.p2" },
    { value: "p3", labelKey: "cfg.presets.p3" },
    { value: "p4", labelKey: "cfg.presets.p4" },
    { value: "p5", labelKey: "cfg.presets.p5" },
    { value: "p6", labelKey: "cfg.presets.p6" },
    { value: "p7", labelKey: "cfg.presets.p7" },
  ],
  hevc_nvenc: [
    { value: "p1", labelKey: "cfg.presets.p1" },
    { value: "p2", labelKey: "cfg.presets.p2" },
    { value: "p3", labelKey: "cfg.presets.p3" },
    { value: "p4", labelKey: "cfg.presets.p4" },
    { value: "p5", labelKey: "cfg.presets.p5" },
    { value: "p6", labelKey: "cfg.presets.p6" },
    { value: "p7", labelKey: "cfg.presets.p7" },
  ],
  libx265: [
    { value: "ultrafast", labelKey: "cfg.presets.ultrafast" },
    { value: "superfast", labelKey: "cfg.presets.superfast" },
    { value: "veryfast", labelKey: "cfg.presets.veryfast" },
    { value: "faster", labelKey: "cfg.presets.faster" },
    { value: "fast", labelKey: "cfg.presets.fast" },
    { value: "medium", labelKey: "cfg.presets.medium" },
    { value: "slow", labelKey: "cfg.presets.slow" },
    { value: "slower", labelKey: "cfg.presets.slower" },
    { value: "veryslow", labelKey: "cfg.presets.veryslow" },
  ],
  libsvtav1: Array.from({ length: 14 }, (_, idx) => ({
    value: String(idx),
    labelKey: idx === 7 ? "cfg.presets.svtDefault" : idx <= 3 ? "cfg.presets.svtQuality" : "cfg.presets.svtFast",
  })),
};

export const DEFAULT_PRESET_BY_ENCODER: Record<EncoderId, string> = {
  av1_nvenc: "p5",
  hevc_nvenc: "p5",
  libx265: "medium",
  libsvtav1: "7",
};

export function isGpuEncoder(encoder: string): boolean {
  return encoder === "av1_nvenc" || encoder === "hevc_nvenc";
}

export function coercePresetForEncoder(encoder: string, currentPreset: string): string {
  const key = (encoder in ENCODER_PRESET_OPTIONS ? encoder : "av1_nvenc") as EncoderId;
  const options = ENCODER_PRESET_OPTIONS[key];
  if (options.some((opt) => opt.value === currentPreset)) {
    return currentPreset;
  }
  return DEFAULT_PRESET_BY_ENCODER[key];
}

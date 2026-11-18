import { describe, it, expect, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { apiClient } from "../../services/apiClient.js";
import { useAuthStore } from "../../stores/auth.js";
import { coercePresetForEncoder } from "./encoderPresets.js";
import {
  createDefaultSystemConfig,
  deepMergeSystemConfig,
  useSystemConfig,
  validateSystemConfigDraft,
} from "./useSystemConfig.js";
import { resolveTimezoneAbbr } from "../datetime/useDateTimeFormat.js";

describe("Phase 3 Frontend Deepened Modules: useSystemConfig, encoderPresets, useDateTimeFormat & ApiClient", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("deepMergeSystemConfig preserves nested weights, coerces legacy pixelFormat, and strips snapshotsDir", () => {
    const merged = deepMergeSystemConfig({
      ai_engine: { inferenceFps: 15, weights: { person: 6 } },
      compression: { preferredEncoder: "libx265", encoderPreset: "p5", pixelFormat: "10-bit P010" },
      storage: { rawDir: "/data/raw_fast", snapshotsDir: "/data/snapshots" },
    });

    expect(merged.ai_engine.inferenceFps).toBe(15);
    expect(merged.ai_engine.weights).toEqual({ person: 6, vehicle: 2, pet: 1, other: 1 });
    expect(merged.compression.pixelFormat).toBe("p010le");
    // Auto-coerces invalid NVENC preset p5 to libx265 default 'medium'
    expect(merged.compression.encoderPreset).toBe("medium");
    expect((merged.storage as any).snapshotsDir).toBeUndefined();
    expect(merged.recording.snapshotOverlay).toBe(true);
  });

  it("coercePresetForEncoder maps each encoder family cleanly", () => {
    expect(coercePresetForEncoder("av1_nvenc", "medium")).toBe("p5");
    expect(coercePresetForEncoder("libx265", "p5")).toBe("medium");
    expect(coercePresetForEncoder("libsvtav1", "medium")).toBe("7");
    expect(coercePresetForEncoder("libsvtav1", "4")).toBe("4");
  });

  it("validateSystemConfigDraft enforces watermark, VMAF, and distinct-directory invariants", () => {
    const cfg = createDefaultSystemConfig();
    expect(validateSystemConfigDraft(cfg)).toEqual({});

    cfg.storage.highWatermarkPct = 95;
    cfg.storage.criticalWatermarkPct = 95;
    cfg.compression.targetVmafMean = 80;
    cfg.compression.targetVmafP25 = 84;
    cfg.storage.compressedDir = cfg.storage.rawDir;

    const errs = validateSystemConfigDraft(cfg);
    expect(errs["storage.highWatermarkPct"]).toBe("cfg.errors.watermarkOrder");
    expect(errs["compression.targetVmafP25"]).toBe("cfg.errors.vmafOrder");
    expect(errs["storage.rawDir"]).toBe("cfg.errors.distinctDirs");
  });

  it("useSystemConfig tracks dirtySections, sends only dirty sections on save, and reverts cleanly", async () => {
    let capturedBody: any = null;
    apiClient.setTransport(async (input, init) => {
      const url = String(input);
      if (url === "/api/config" && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({ success: true, config: createDefaultSystemConfig() }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/config" && init?.method === "PUT") {
        capturedBody = JSON.parse(String(init.body));
        const nextCfg = deepMergeSystemConfig(capturedBody);
        return new Response(JSON.stringify({ success: true, config: nextCfg }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    const sys = useSystemConfig();
    await sys.loadFullConfig();
    expect(sys.dirtyCount.value).toBe(0);

    sys.setPreferredEncoder("libsvtav1");
    expect(sys.draft.value.compression.encoderPreset).toBe("7");
    expect(sys.dirtySections.value).toEqual(["compression"]);

    sys.revert();
    expect(sys.dirtyCount.value).toBe(0);

    sys.draft.value.general.timezone = "Asia/Makassar";
    expect(sys.dirtySections.value).toEqual(["general"]);
    const savedOk = await sys.save();
    expect(savedOk).toBe(true);
    expect(Object.keys(capturedBody)).toEqual(["general"]);
    expect(sys.uiPublic.value.timezone).toBe("Asia/Makassar");
  });

  it("resolveTimezoneAbbr maps Indonesian zones and UTC dynamically", () => {
    expect(resolveTimezoneAbbr("Asia/Jakarta")).toBe("WIB");
    expect(resolveTimezoneAbbr("Asia/Makassar")).toBe("WITA");
    expect(resolveTimezoneAbbr("Asia/Jayapura")).toBe("WIT");
    expect(resolveTimezoneAbbr("UTC")).toBe("UTC");
  });

  it("ApiClient coordinates single-flight 401 refresh and injects X-Requested-With", async () => {
    const authStore = useAuthStore();
    authStore.setTokens("expired-token");

    let refreshCount = 0;
    const seenHeaders: string[] = [];

    apiClient.setTransport(async (input, init) => {
      const url = String(input);
      const h = new Headers(init?.headers || {});
      seenHeaders.push(h.get("X-Requested-With") || "");

      if (url === "/api/auth/refresh") {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(JSON.stringify({ accessToken: "fresh-token" }), { status: 200 });
      }
      if (h.get("Authorization") === "Bearer expired-token") {
        return new Response(JSON.stringify({ error: "Expired" }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true, auth: h.get("Authorization") }), {
        status: 200,
      });
    });

    const [r1, r2] = await Promise.all([
      apiClient.request("/api/cameras"),
      apiClient.request("/api/recordings"),
    ]);

    expect(refreshCount).toBe(1);
    expect(r1.auth).toBe("Bearer fresh-token");
    expect(r2.auth).toBe("Bearer fresh-token");
    expect(seenHeaders.every((v) => v === "XMLHttpRequest")).toBe(true);
  });
});

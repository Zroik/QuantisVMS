import { describe, it, expect, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { mount, flushPromises } from "@vue/test-utils";
import { apiClient } from "../../services/apiClient.js";
import { useAuthStore } from "../../stores/auth.js";
import { i18nPlugin, setLocale } from "../../i18n/index.js";
import RecordingStreamSection from "../../views/configuration/sections/RecordingStreamSection.vue";
import GeneralTimeSection from "../../views/configuration/sections/GeneralTimeSection.vue";
import AiCompressionSection from "../../views/configuration/sections/AiCompressionSection.vue";
import StorageWatermarksSection from "../../views/configuration/sections/StorageWatermarksSection.vue";
import SecurityAuditSection from "../../views/configuration/sections/SecurityAuditSection.vue";
import { coercePresetForEncoder } from "./encoderPresets.js";
import { ref } from "vue";
import {
  createDefaultSystemConfig,
  deepEqual,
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

  it("guards older out-of-order load responses and preserves concurrent draft edits during save", async () => {
    let resolveFirstLoad!: (val: any) => void;
    let resolveSave!: (val: any) => void;

    let loadCount = 0;
    apiClient.setTransport(async (input, init) => {
      const url = String(input);
      if (url === "/api/config" && (!init?.method || init.method === "GET")) {
        loadCount++;
        if (loadCount === 1) {
          return new Promise((resolve) => {
            resolveFirstLoad = () => {
              const cfg = createDefaultSystemConfig();
              cfg.general.instanceName = "Stale Slow Node";
              resolve(new Response(JSON.stringify({ success: true, config: cfg }), { status: 200 }));
            };
          });
        }
        const cfg = createDefaultSystemConfig();
        cfg.general.instanceName = "Fresh Fast Node";
        return new Response(JSON.stringify({ success: true, config: cfg }), { status: 200 });
      }

      if (url === "/api/config" && init?.method === "PUT") {
        return new Promise((resolve) => {
          resolveSave = () => {
            const body = JSON.parse(String(init.body));
            const cfg = createDefaultSystemConfig();
            cfg.general.instanceName = body.general?.instanceName || "Committed Node";
            resolve(new Response(JSON.stringify({ success: true, config: cfg }), { status: 200 }));
          };
        });
      }

      return new Response("{}", { status: 200 });
    });

    const sys = useSystemConfig();

    // 1. Trigger first slow load, then second fast load
    const p1 = sys.loadFullConfig();
    const p2 = sys.loadFullConfig();
    await p2;
    expect(sys.saved.value.general.instanceName).toBe("Fresh Fast Node");

    // Resolve slow load late
    resolveFirstLoad(null);
    await p1;
    // Should NOT be overwritten by stale slow response
    expect(sys.saved.value.general.instanceName).toBe("Fresh Fast Node");

    // 2. Test edits during save
    sys.draft.value.general.instanceName = "Submitted Edit";
    const savePromise = sys.save();

    // While save is in flight, user edits storage section
    sys.draft.value.storage.rawDir = "/custom/raw";

    resolveSave(null);
    const saveOk = await savePromise;
    expect(saveOk).toBe(true);

    // Submitted general section was committed
    expect(sys.saved.value.general.instanceName).toBe("Submitted Edit");
    // User's concurrent edit to storage section was preserved
    expect(sys.draft.value.storage.rawDir).toBe("/custom/raw");
  });

  it("Q-06: normalizes legacy udp defaultTransport to tcp on merge, import, and save", async () => {
    const merged = deepMergeSystemConfig({
      camera_streaming: { defaultTransport: "udp" },
    });
    expect(merged.camera_streaming.defaultTransport).toBe("tcp");

    let submittedPayload: any = null;
    apiClient.setTransport(async (input, init) => {
      const url = String(input);
      if (url === "/api/config" && (!init?.method || init.method === "GET")) {
        const cfg = createDefaultSystemConfig();
        (cfg.camera_streaming as any).defaultTransport = "udp";
        return new Response(JSON.stringify({ success: true, config: cfg }), { status: 200 });
      }
      if (url === "/api/config" && init?.method === "PUT") {
        submittedPayload = JSON.parse(String(init.body));
        const nextCfg = deepMergeSystemConfig(submittedPayload);
        return new Response(JSON.stringify({ success: true, config: nextCfg }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });

    const sys = useSystemConfig();
    await sys.loadFullConfig();
    expect(sys.saved.value.camera_streaming.defaultTransport).toBe("tcp");
    expect(sys.draft.value.camera_streaming.defaultTransport).toBe("tcp");

    sys.applyImportedJson(JSON.stringify({ camera_streaming: { defaultTransport: "udp" } }));
    expect(sys.draft.value.camera_streaming.defaultTransport).toBe("tcp");

    // Even if draft is mutated in memory, save() never submits "udp"
    sys.draft.value.camera_streaming.defaultTransport = "udp";
    const ok = await sys.save();
    expect(ok).toBe(true);
    expect(submittedPayload?.camera_streaming?.defaultTransport).toBe("tcp");
  });

  it("Q-06: RecordingStreamSection constrains transport to tcp and normalizes legacy udp draft", async () => {
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }

    setLocale("en");
    const sys = useSystemConfig();
    sys.revert();
    sys.draft.value.camera_streaming.defaultTransport = "udp";

    const wrapper = mount(RecordingStreamSection, {
      global: {
        plugins: [i18nPlugin],
      },
    });
    await wrapper.vm.$nextTick();

    const selectEl = wrapper.find("#stream-transport");
    expect(selectEl.exists()).toBe(true);
    const options = selectEl.findAll("option");
    expect(options).toHaveLength(1);
    expect(options[0]!.attributes("value")).toBe("tcp");
    expect((selectEl.element as HTMLSelectElement).value).toBe("tcp");
    expect(sys.draft.value.camera_streaming.defaultTransport).toBe("tcp");

    const hint = wrapper.find("#stream-transport-hint");
    expect(hint.exists()).toBe(true);
    expect(selectEl.attributes("aria-describedby")).toBe("stream-transport-hint");
    expect(hint.text()).toContain("rtsp-proxy");
    expect(hint.text()).toContain("TCP/TLS");

    const notice = wrapper.find("[role='status']");
    expect(notice.exists()).toBe(true);
    expect(notice.text()).toContain("UDP");

    wrapper.unmount();
    sys.revert();
  });

  it("Q-13: GeneralTimeSection labels SNTP probe accurately, states clockAdjusted=false, and clears stale result on ntpServer edit", async () => {
    setLocale("en");
    const sys = useSystemConfig();
    sys.revert();

    apiClient.setTransport(async (input) => {
      if (String(input) === "/api/config/test-ntp") {
        return new Response(
          JSON.stringify({
            success: true,
            mode: "diagnostic_probe",
            clockAdjusted: false,
            host: "id.pool.ntp.org",
            stratum: 2,
            offsetMs: -4,
            rttMs: 18,
            serverUtcIso: "2026-11-20T16:00:00.000Z",
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 200 });
    });

    const wrapper = mount(GeneralTimeSection, {
      global: { plugins: [i18nPlugin] },
    });

    const probeBtn = wrapper.find("button.btn.o");
    expect(probeBtn.text()).toContain("Probe NTP Offset");

    await probeBtn.trigger("click");
    await flushPromises();

    expect(wrapper.find(".q-probe-res").exists()).toBe(true);
    expect(wrapper.text()).toContain("server OS clock was not modified");

    // Editing ntpServer immediately clears prior probe result so stale feedback is never shown
    await wrapper.find("#cfg-ntp").setValue("time.cloudflare.com");
    await wrapper.vm.$nextTick();

    expect(wrapper.find(".q-probe-res").exists()).toBe(false);
    expect(wrapper.find(".q-probe-err").exists()).toBe(false);

    wrapper.unmount();
    sys.revert();
  });

  it("Q-13: Configuration sections display explicit setting ownership badges and deployment-managed parameters", async () => {
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    setLocale("en");
    const sys = useSystemConfig();
    sys.revert();

    apiClient.setTransport(async () => new Response(JSON.stringify({ directories: [], logs: [] }), { status: 200 }));

    const recWrapper = mount(RecordingStreamSection, { global: { plugins: [i18nPlugin] } });
    expect(recWrapper.text()).toContain("Live runtime");
    expect(recWrapper.text()).toContain("Next job / segment");
    expect(recWrapper.text()).toContain("Deployment / Compose managed");
    expect(recWrapper.text()).toContain("8080");
    recWrapper.unmount();

    const aiWrapper = mount(AiCompressionSection, { global: { plugins: [i18nPlugin] } });
    expect(aiWrapper.text()).toContain("Next job / segment");
    expect(aiWrapper.text()).toContain("Live runtime");
    expect(aiWrapper.text()).toContain("Deployment / Compose managed");
    expect(aiWrapper.text()).toContain("6144");
    aiWrapper.unmount();

    const storeWrapper = mount(StorageWatermarksSection, { global: { plugins: [i18nPlugin] } });
    expect(storeWrapper.text()).toContain("Live runtime");
    expect(storeWrapper.text()).toContain("Deployment / Compose managed");
    storeWrapper.unmount();

    const secWrapper = mount(SecurityAuditSection, { global: { plugins: [i18nPlugin] } });
    expect(secWrapper.text()).toContain("Live runtime");
    expect(secWrapper.text()).toContain("Deployment / Compose managed");
    secWrapper.unmount();
  });

  it("deepEqual compares nested structures, key-order variants, and reactive proxies accurately", () => {
    expect(
      deepEqual(
        { a: 1, nested: { x: "ok", arr: [1, 2, 3] }, b: true },
        { b: true, nested: { arr: [1, 2, 3], x: "ok" }, a: 1 }
      )
    ).toBe(true);

    expect(deepEqual({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(deepEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(deepEqual(NaN, NaN)).toBe(true);
    expect(deepEqual(null, {})).toBe(false);

    const reactiveObj = ref({
      weights: { person: 3, vehicle: 2 },
      allowedCors: ["http://localhost:8080"],
    });
    expect(
      deepEqual(reactiveObj.value, {
        allowedCors: ["http://localhost:8080"],
        weights: { vehicle: 2, person: 3 },
      })
    ).toBe(true);

    const sys = useSystemConfig();
    sys.revert();
    expect(sys.dirtyCount.value).toBe(0);
    const originalTz = sys.draft.value.general.timezone;
    sys.draft.value.general.timezone = "UTC";
    expect(sys.dirtySections.value).toEqual(["general"]);
    sys.draft.value.general.timezone = originalTz;
    expect(sys.dirtySections.value).toEqual([]);
  });
});

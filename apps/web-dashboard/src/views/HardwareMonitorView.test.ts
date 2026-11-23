import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { i18nPlugin, setLocale } from "../i18n/index.js";

const mocks = vi.hoisted(() => ({
  fetchStats: vi.fn(),
  fetchCameras: vi.fn().mockResolvedValue(undefined),
  telemetryState: null as any,
}));

vi.mock("../stores/telemetry.js", () => ({
  useTelemetryStore: () => mocks.telemetryState,
}));

vi.mock("../stores/cameras.js", () => ({
  useCamerasStore: () => ({
    cameras: [],
    fetchCameras: mocks.fetchCameras,
  }),
}));

vi.mock("../stores/auth.js", () => ({
  useAuthStore: () => ({
    isAdmin: false,
    user: { username: "operator" },
  }),
  onAuthCleared: () => () => {},
}));

import HardwareMonitorView from "./HardwareMonitorView.vue";

describe("HardwareMonitorView polling & chart redraw guards (FRONTEND-002)", () => {
  let resizeCallbacks: Array<(entries: any[]) => void> = [];
  let clientWidthSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setActivePinia(createPinia());
    setLocale("en");
    vi.useFakeTimers();
    resizeCallbacks = [];

    mocks.telemetryState = reactive({
      hwStats: {
        cpuModel: "Ryzen 7",
        cpuCores: 8,
        cpuThreads: 16,
        cpuPercent: 12.5,
        ramPercent: 50,
        ramUsedBytes: 16 * 1024 ** 3,
        ramTotalBytes: 32 * 1024 ** 3,
        gpuName: "RTX 4060",
        gpuUtil: 25,
        vramUsedMb: 2048,
        vramTotalMb: 8188,
        gpuTemp: 55,
        encUtil: 10,
        decUtil: 5,
        diskUsedBytes: 100 * 1024 ** 3,
        diskTotalBytes: 500 * 1024 ** 3,
        diskFreeBytes: 400 * 1024 ** 3,
        diskPercent: 20,
        diskBreakdown: { rawBytes: 0, compressedBytes: 0, otherBytes: 0, freeBytes: 0 },
        network: { totalIngestMbps: 10, streams: [] },
      },
      queueStatus: { queued: 0, probing: 0, encoding: 0, verifying: 0 },
      savingsSummary: { totalRawBytes: 0, totalCompressedBytes: 0, savingsPct: 0 },
      historyCpu: [12.5],
      historyGpu: [25],
      historyVram: [2.0],
      historyNet: [10.0],
      fetchStats: mocks.fetchStats,
    });

    mocks.fetchStats.mockReset();

    (globalThis as any).ResizeObserver = vi.fn(function (cb: (entries: any[]) => void) {
      resizeCallbacks.push(cb);
      return {
        observe: vi.fn(),
        unobserve: vi.fn(),
        disconnect: vi.fn(),
      };
    });

    clientWidthSpy = vi.fn(() => 640);
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: clientWidthSpy as unknown as () => number,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("prevents overlapping fetchStats calls while a slow request is in flight and cleans up on unmount", async () => {
    let resolveSlowFetch!: () => void;
    mocks.fetchStats.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveSlowFetch = resolve;
        })
    );

    const wrapper = mount(HardwareMonitorView, {
      global: {
        plugins: [i18nPlugin],
        stubs: { RouterLink: { template: "<a><slot /></a>" } },
      },
    });
    await flushPromises();

    // Initial mount fires 1 fetchStats call
    expect(mocks.fetchStats).toHaveBeenCalledTimes(1);

    // Advance across multiple 2s intervals while first fetch is still pending -> no overlap
    await vi.advanceTimersByTimeAsync(6000);
    expect(mocks.fetchStats).toHaveBeenCalledTimes(1);

    // Resolve slow fetch and advance 2s -> next poll proceeds normally
    resolveSlowFetch();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(2000);
    expect(mocks.fetchStats).toHaveBeenCalledTimes(2);

    // Unmount while second fetch is in flight -> resolves cleanly and stops further polling
    resolveSlowFetch();
    wrapper.unmount();
    await flushPromises();

    await vi.advanceTimersByTimeAsync(6000);
    expect(mocks.fetchStats).toHaveBeenCalledTimes(2);
  });

  it("does not double-redraw the chart on mount ResizeObserver initialization or historyGpu.length updates", async () => {
    let sampleCount = 1;
    mocks.fetchStats.mockImplementation(async () => {
      sampleCount++;
      mocks.telemetryState.historyGpu.push(25 + sampleCount);
      mocks.telemetryState.historyCpu.push(10 + sampleCount);
      mocks.telemetryState.historyVram.push(2.0);
      mocks.telemetryState.historyNet.push(10.0);
    });

    const wrapper = mount(HardwareMonitorView, {
      global: {
        plugins: [i18nPlugin],
        stubs: { RouterLink: { template: "<a><slot /></a>" } },
      },
    });
    await flushPromises();

    // Baseline: 1 nextTick mount render + 1 render from initial fetchStats()
    // Note nextTick reads clientWidth twice (lastObservedChartWidth + renderChart),
    // and updateTelemetryAndChart reads clientWidth once inside renderChart().
    const readsAfterMountAndFirstPoll = clientWidthSpy.mock.calls.length;
    expect(readsAfterMountAndFirstPoll).toBe(3);

    // Initial ResizeObserver callback with unchanged width (640) must NOT trigger a redundant redraw
    expect(resizeCallbacks).toHaveLength(1);
    resizeCallbacks[0]!([{ contentRect: { width: 640 } }]);
    await flushPromises();
    expect(clientWidthSpy.mock.calls.length).toBe(readsAfterMountAndFirstPoll);

    // Poll tick pushes to historyGpu (increasing length) -> renders ONCE, not twice via watcher
    await vi.advanceTimersByTimeAsync(2000);
    await flushPromises();
    expect(mocks.telemetryState.historyGpu.length).toBe(3);
    expect(clientWidthSpy.mock.calls.length).toBe(readsAfterMountAndFirstPoll + 1);

    // Genuine container resize triggers a chart redraw
    resizeCallbacks[0]!([{ contentRect: { width: 820 } }]);
    await flushPromises();
    expect(clientWidthSpy.mock.calls.length).toBe(readsAfterMountAndFirstPoll + 2);

    wrapper.unmount();
  });
});

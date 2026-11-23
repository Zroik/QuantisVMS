import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { i18nPlugin, setLocale } from "../i18n/index.js";

const mocks = vi.hoisted(() => ({
  rawFetch: vi.fn(),
  fetchCameras: vi.fn().mockResolvedValue(undefined),
  socketState: null as any,
}));

vi.mock("../services/apiClient.js", () => ({
  apiClient: {
    rawFetch: mocks.rawFetch,
  },
}));

vi.mock("../stores/cameras.js", () => ({
  useCamerasStore: () => ({
    cameras: [],
    isLoading: false,
    error: null,
    activeCameraId: null,
    fetchCameras: mocks.fetchCameras,
  }),
}));

vi.mock("../stores/auth.js", () => ({
  useAuthStore: () => ({
    isAdmin: true,
    user: { id: 1, username: "admin", role: "admin" },
  }),
  onAuthCleared: () => () => {},
}));

vi.mock("../stores/socket.js", () => ({
  useSocketStore: () => mocks.socketState,
}));

import LiveMatrixView from "./LiveMatrixView.vue";

function mountView() {
  return mount(LiveMatrixView, {
    global: {
      plugins: [i18nPlugin],
      stubs: {
        RouterLink: true,
        Skeleton: true,
        VideoPlayer: true,
        ClassTogglePanel: true,
        CameraControlPanel: true,
      },
    },
  });
}

describe("LiveMatrixView Start/Stop Recording control", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setLocale("en");
    mocks.rawFetch.mockReset();
    mocks.fetchCameras.mockClear();
    mocks.socketState = reactive({
      isConnected: true,
      cameraDetections: {},
      recordingEnabled: null as boolean | null,
      joinCameraRoom: vi.fn(),
      leaveCameraRoom: vi.fn(),
    });
  });

  it("shows error and recovers via click retry when initial recording-state fetch fails", async () => {
    mocks.rawFetch
      .mockResolvedValueOnce(new Response("err", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ enabled: false }), { status: 200 }));

    const wrapper = mountView();
    await flushPromises();

    const recBtn = wrapper.find("button.rec-btn");
    expect(recBtn.attributes("disabled")).toBeUndefined();
    expect(wrapper.find(".rec-error").exists()).toBe(true);

    await recBtn.trigger("click");
    await flushPromises();

    expect(mocks.rawFetch).toHaveBeenCalledTimes(2);
    expect(wrapper.find(".rec-error").exists()).toBe(false);
    expect(recBtn.text()).toContain("Recording Off");
  });

  it("starts and stops recording via API and syncs with socket recording:state", async () => {
    mocks.rawFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ enabled: false }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ enabled: true, recorder_acknowledged: true }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ enabled: false, recorder_acknowledged: true }), { status: 200 })
      );

    const wrapper = mountView();
    await flushPromises();

    const recBtn = wrapper.find("button.rec-btn");
    expect(recBtn.text()).toContain("Recording Off");

    await recBtn.trigger("click");
    await flushPromises();
    expect(mocks.rawFetch).toHaveBeenLastCalledWith("/api/recordings/recording-state", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(recBtn.text()).toContain("Recording On");

    await recBtn.trigger("click");
    await flushPromises();
    const confirmBtn = wrapper.find("button.q-confirm-btn");
    expect(confirmBtn.exists()).toBe(true);
    await confirmBtn.trigger("click");
    await flushPromises();

    expect(mocks.rawFetch).toHaveBeenLastCalledWith("/api/recordings/recording-state", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(recBtn.text()).toContain("Recording Off");

    mocks.socketState.recordingEnabled = true;
    await flushPromises();
    expect(recBtn.text()).toContain("Recording On");
  });
});

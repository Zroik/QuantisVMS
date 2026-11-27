import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { i18nPlugin, setLocale } from "../i18n/index.js";

const mocks = vi.hoisted(() => ({
  rawFetch: vi.fn(),
  fetchCameras: vi.fn().mockResolvedValue(undefined),
  socketState: null as any,
  camerasState: null as any,
}));

vi.mock("../services/apiClient.js", () => ({
  apiClient: {
    rawFetch: mocks.rawFetch,
  },
}));

vi.mock("../stores/cameras.js", () => ({
  useCamerasStore: () => mocks.camerasState,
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
    mocks.camerasState = reactive({
      cameras: [] as any[],
      isLoading: false,
      error: null,
      activeCameraId: null,
      fetchCameras: mocks.fetchCameras,
    });
    mocks.socketState = reactive({
      isConnected: true,
      cameraDetections: {},
      recordingEnabled: null as boolean | null,
      activeRecordingCameras: {} as Record<number, boolean>,
      hasRecordingSnapshot: false,
      applyRecordingStateSnapshot: (payload: any) => {
        if (!payload || typeof payload !== "object") return;
        if (typeof payload.enabled === "boolean") {
          mocks.socketState.recordingEnabled = payload.enabled;
          if (!payload.enabled) {
            mocks.socketState.activeRecordingCameras = {};
            mocks.socketState.hasRecordingSnapshot = true;
            return;
          }
        }
        if (Array.isArray(payload.active_recording_camera_ids)) {
          const next: Record<number, boolean> = {};
          for (const id of payload.active_recording_camera_ids) {
            next[Number(id)] = true;
          }
          mocks.socketState.activeRecordingCameras = next;
          mocks.socketState.hasRecordingSnapshot = true;
        }
      },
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

  it("renders total, online, and offline camera counts without WebRTC WHEP text", async () => {
    mocks.rawFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ enabled: false }), { status: 200 })
    );
    mocks.camerasState.cameras = [
      { id: 1, name: "Front", rtsp_host: "10.0.0.1", enabled: 1, active_yolo_classes: [], confidence_threshold: 0.5, target_vmaf: 80, target_vmaf_p25: 75, preferred_encoder: "hevc", smart_ai_sampling: 1 },
      { id: 2, name: "Gate", rtsp_host: "10.0.0.2", enabled: 1, active_yolo_classes: [], confidence_threshold: 0.5, target_vmaf: 80, target_vmaf_p25: 75, preferred_encoder: "hevc", smart_ai_sampling: 1 },
      { id: 3, name: "Lobby", rtsp_host: "10.0.0.3", enabled: 1, active_yolo_classes: [], confidence_threshold: 0.5, target_vmaf: 80, target_vmaf_p25: 75, preferred_encoder: "hevc", smart_ai_sampling: 1 },
      { id: 4, name: "Disabled Cam", rtsp_host: "10.0.0.4", enabled: 0, active_yolo_classes: [], confidence_threshold: 0.5, target_vmaf: 80, target_vmaf_p25: 75, preferred_encoder: "hevc", smart_ai_sampling: 1 },
    ];

    const wrapper = mountView();
    await flushPromises();

    expect(wrapper.text()).not.toContain("WebRTC WHEP");
    expect(wrapper.text()).not.toContain("Low-Latency WebRTC");

    expect(wrapper.get('[data-testid="summary-total"]').text()).toContain("4");
    expect(wrapper.get('[data-testid="summary-total"]').text()).toContain("Total Cameras");
    expect(wrapper.get('[data-testid="summary-online"]').text()).toContain("0");
    expect(wrapper.get('[data-testid="summary-offline"]').text()).toContain("4");

    const players = wrapper.findAllComponents({ name: "VideoPlayer" });
    expect(players).toHaveLength(3);
    players[0].vm.$emit("status-change", "streaming");
    players[1].vm.$emit("status-change", "streaming");
    players[2].vm.$emit("status-change", "offline");
    await flushPromises();

    expect(wrapper.get('[data-testid="summary-total"]').text()).toContain("4");
    expect(wrapper.get('[data-testid="summary-online"]').text()).toContain("2");
    expect(wrapper.get('[data-testid="summary-online"] .dot').classes()).not.toContain("pulse");
    expect(wrapper.get('[data-testid="summary-offline"]').text()).toContain("2");

    setLocale("id");
    await flushPromises();
    expect(wrapper.get('[data-testid="summary-total"]').text()).toContain("Total Kamera");
  });

  it("shows REC pill only when camera is streaming AND active in backend recording state, never on offline/disabled/reconnecting tiles", async () => {
    mocks.rawFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          enabled: true,
          recorder_online: true,
          active_recording_camera_ids: [73],
        }),
        { status: 200 }
      )
    );
    mocks.camerasState.cameras = [
      { id: 73, name: "Sensor 1", rtsp_host: "10.0.0.1", enabled: 1, split_count: 2, slice_index: 0, active_yolo_classes: [], confidence_threshold: 0.5, target_vmaf: 80, target_vmaf_p25: 75, preferred_encoder: "hevc", smart_ai_sampling: 1 },
      { id: 75, name: "Sensor 2", rtsp_host: "10.0.0.1", enabled: 1, parent_camera_id: 73, split_count: 2, slice_index: 1, active_yolo_classes: [], confidence_threshold: 0.5, target_vmaf: 80, target_vmaf_p25: 75, preferred_encoder: "hevc", smart_ai_sampling: 1 },
      { id: 74, name: "Hikvision (Recorder stalled)", rtsp_host: "10.0.0.2", enabled: 1, active_yolo_classes: [], confidence_threshold: 0.5, target_vmaf: 80, target_vmaf_p25: 75, preferred_encoder: "hevc", smart_ai_sampling: 1 },
      { id: 177, name: "Hotspot", rtsp_host: "10.0.0.3", enabled: 1, active_yolo_classes: [], confidence_threshold: 0.5, target_vmaf: 80, target_vmaf_p25: 75, preferred_encoder: "hevc", smart_ai_sampling: 1 },
      { id: 180, name: "Disabled", rtsp_host: "10.0.0.4", enabled: 0, active_yolo_classes: [], confidence_threshold: 0.5, target_vmaf: 80, target_vmaf_p25: 75, preferred_encoder: "hevc", smart_ai_sampling: 1 },
    ];

    const wrapper = mountView();
    await flushPromises();

    // Before VideoPlayer emits streaming, NO tile (not even 73) shows REC
    expect(wrapper.findAll(".cam-tile .rec-pill")).toHaveLength(0);

    const players = wrapper.findAllComponents({ name: "VideoPlayer" });
    expect(players).toHaveLength(4);
    players[0].vm.$emit("status-change", "streaming"); // cam 73 -> active on backend -> REC
    players[1].vm.$emit("status-change", "streaming"); // cam 75 (child of 73) -> REC
    players[2].vm.$emit("status-change", "streaming"); // cam 74 -> NOT in active_recording_camera_ids -> no REC
    players[3].vm.$emit("status-change", "offline");   // cam 177 -> offline -> no REC
    await flushPromises();

    const tiles = wrapper.findAll(".cam-tile");
    expect(tiles[0].find(".rec-pill").exists()).toBe(true);
    expect(tiles[1].find(".rec-pill").exists()).toBe(true);
    expect(tiles[2].find(".rec-pill").exists()).toBe(false);
    expect(tiles[3].find(".rec-pill").exists()).toBe(false);
    expect(tiles[4].find(".rec-pill").exists()).toBe(false);

    // If cam 73 drops offline in browser, REC immediately hides even before backend row finalizes
    players[0].vm.$emit("status-change", "offline");
    await flushPromises();
    expect(tiles[0].find(".rec-pill").exists()).toBe(false);
  });

  it("unifies Live View title, grid selector, recording, AI filter, and camera summary inside the single header", async () => {
    mocks.rawFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ enabled: false }), { status: 200 })
    );
    mocks.camerasState.cameras = [
      { id: 1, name: "Front", rtsp_host: "10.0.0.1", enabled: 1, active_yolo_classes: [], confidence_threshold: 0.5, target_vmaf: 80, target_vmaf_p25: 75, preferred_encoder: "hevc", smart_ai_sampling: 1 },
    ];

    const wrapper = mountView();
    await flushPromises();

    const header = wrapper.get("header.hd.matrix-header");
    expect(header.find("h1").text()).toContain("Live View");

    const gridButtons = header.findAll(".grid-seg button");
    expect(gridButtons).toHaveLength(4);
    expect(header.find("button.rec-btn").exists()).toBe(true);
    expect(header.find("button.filter-btn").exists()).toBe(true);
    expect(header.find('[data-testid="summary-total"]').exists()).toBe(true);
    expect(header.find('[data-testid="summary-online"]').exists()).toBe(true);
    expect(header.find('[data-testid="summary-offline"]').exists()).toBe(true);

    expect(wrapper.get(".grid-streams").classes()).toContain("cols-2");
    expect(gridButtons[1].attributes("aria-pressed")).toBe("true");

    await gridButtons[2].trigger("click");
    expect(gridButtons[2].attributes("aria-pressed")).toBe("true");
    expect(wrapper.get(".grid-streams").classes()).toContain("cols-3");
  });
});

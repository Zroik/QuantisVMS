import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { i18nPlugin, setLocale } from "../i18n/index.js";
import { useAuthStore } from "../stores/auth.js";
import { resetSharedWhepPool } from "../modules/whep/sharedWhepPool.js";

const mocks = vi.hoisted(() => ({
  RTCPeerConnectionCtor: vi.fn(),
  acquireLiveStreamTicket: vi.fn(),
  fetchMock: vi.fn(),
  hlsSupported: false,
  hlsInstances: [] as Array<{
    loadSource: ReturnType<typeof vi.fn>;
    attachMedia: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    emit: (event: string, payload: any) => void;
  }>,
}));

vi.mock("../modules/media/useMediaTicket.js", () => ({
  useMediaTicket: () => ({
    acquireLiveStreamTicket: mocks.acquireLiveStreamTicket,
  }),
  attachStreamTicketToUrl: (url: string, _path: string, ticket: string) =>
    ticket ? `${url}?ticket=${encodeURIComponent(ticket)}` : url,
}));

vi.mock("../stores/config.js", () => ({
  useConfigStore: () => ({
    uiPublic: { stunServer: "" },
    config: { camera_streaming: { stunServer: "" } },
  }),
}));

vi.mock("hls.js", () => {
  class FakeHls {
    private handlers = new Map<string, Array<(ev: string, data: any) => void>>();
    loadSource = vi.fn();
    attachMedia = vi.fn();
    destroy = vi.fn();
    recoverMediaError = vi.fn();

    constructor() {
      mocks.hlsInstances.push({
        loadSource: this.loadSource,
        attachMedia: this.attachMedia,
        destroy: this.destroy,
        emit: (event: string, payload: any) => {
          for (const cb of this.handlers.get(event) ?? []) {
            cb(event, payload);
          }
        },
      });
    }

    static isSupported() {
      return mocks.hlsSupported;
    }
    static Events = {
      MANIFEST_PARSED: "hlsManifestParsed",
      LEVEL_UPDATED: "hlsLevelUpdated",
      ERROR: "hlsError",
    };
    static ErrorTypes = { MEDIA_ERROR: "mediaError" };
    on(event: string, cb: (ev: string, data: any) => void) {
      const list = this.handlers.get(event) ?? [];
      list.push(cb);
      this.handlers.set(event, list);
    }
  }
  return { default: FakeHls };
});

import VideoPlayer from "./VideoPlayer.vue";

function createFakePc() {
  return {
    addTransceiver: vi.fn(),
    createOffer: vi.fn().mockResolvedValue({ type: "offer", sdp: "v=0\r\n" }),
    setLocalDescription: vi.fn().mockResolvedValue(undefined),
    setRemoteDescription: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    iceConnectionState: "new",
    oniceconnectionstatechange: null as null | (() => void),
    ontrack: null as null | ((e: any) => void),
  };
}

describe("VideoPlayer WHEP session lifecycle (Task 3.3 / Q-09)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setLocale("en");
    vi.clearAllMocks();
    resetSharedWhepPool();
    mocks.hlsSupported = false;
    mocks.hlsInstances.length = 0;
    mocks.acquireLiveStreamTicket.mockResolvedValue({
      ticket: "whep-tkt",
      streamPath: "cam1",
      expiresInSec: 120,
    });
    globalThis.fetch = mocks.fetchMock as any;
    (globalThis as any).RTCPeerConnection = vi.fn(function () {
      return createFakePc();
    });
    if (typeof HTMLMediaElement !== "undefined") {
      HTMLMediaElement.prototype.load = vi.fn();
    }
  });

  afterEach(() => {
    resetSharedWhepPool();
    vi.useRealTimers();
  });

  it("captures Location header from 201 WHEP response and sends DELETE on unmount", async () => {
    mocks.fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "POST") {
        return new Response("v=0\r\n", {
          status: 201,
          headers: { Location: "/cam1/whep/session-123" },
        });
      }
      return new Response("", { status: 204 });
    });

    const wrapper = mount(VideoPlayer, {
      props: { cameraId: 1, streamPath: "cam1" },
      global: { plugins: [i18nPlugin] },
    });
    await flushPromises();

    // Unmount triggers stopAll()
    wrapper.unmount();
    await flushPromises();

    const deleteCall = mocks.fetchMock.mock.calls.find(
      ([, init]) => init?.method === "DELETE"
    );
    expect(deleteCall).toBeDefined();
    expect(String(deleteCall![0])).toContain("/stream/webrtc/cam1/whep/session-123");
    expect(deleteCall![1]).toMatchObject({ method: "DELETE", keepalive: true });
  });

  it("normalizes already-prefixed Location without double-prefixing and sends DELETE on HLS fallback", async () => {
    mocks.fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "POST") {
        return new Response("v=0\r\n", {
          status: 201,
          headers: { Location: "/stream/webrtc/cam1/whep/session-456" },
        });
      }
      return new Response("", { status: 204 });
    });

    const wrapper = mount(VideoPlayer, {
      props: { cameraId: 1, streamPath: "cam1", forceHls: false },
      global: { plugins: [i18nPlugin] },
    });
    await flushPromises();

    await wrapper.setProps({ forceHls: true });
    await flushPromises();

    const deleteCall = mocks.fetchMock.mock.calls.find(
      ([, init]) => init?.method === "DELETE"
    );
    expect(deleteCall).toBeDefined();
    const deleteUrl = String(deleteCall![0]);
    expect(deleteUrl).toContain("/stream/webrtc/cam1/whep/session-456");
    expect(deleteUrl).not.toContain("/stream/webrtc/stream/webrtc/");

    wrapper.unmount();
  });

  it("immediately disposes a late WHEP POST session when stopAll() ran while POST was in flight", async () => {
    let resolvePost!: (res: Response) => void;
    mocks.fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "POST") {
        return new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      }
      return new Response("", { status: 204 });
    });

    const Host = defineComponent({
      components: { VideoPlayer },
      props: ["show"],
      template: `<VideoPlayer v-if="show" :camera-id="1" stream-path="cam1" />`,
    });

    const wrapper = mount(Host, {
      props: { show: true },
      global: { plugins: [i18nPlugin] },
    });
    await flushPromises();

    // Unmount while POST is still in flight
    await wrapper.setProps({ show: false });
    await flushPromises();

    // Now the late 201 Created arrives with a session Location
    resolvePost(
      new Response("v=0\r\n", {
        status: 201,
        headers: { Location: "/cam1/whep/late-session-789" },
      })
    );
    await flushPromises();

    const deleteCall = mocks.fetchMock.mock.calls.find(
      ([, init]) => init?.method === "DELETE"
    );
    expect(deleteCall).toBeDefined();
    expect(String(deleteCall![0])).toContain("/stream/webrtc/cam1/whep/late-session-789");

    wrapper.unmount();
  });

  it("stops active HLS playback and reconnect timers on clearAuth and unsubscribes cleanly on unmount", async () => {
    vi.useFakeTimers();
    mocks.hlsSupported = true;
    const authStore = useAuthStore();
    authStore.setTokens("active-jwt");

    const wrapper = mount(VideoPlayer, {
      props: { cameraId: 1, streamPath: "cam1", forceHls: true },
      global: { plugins: [i18nPlugin] },
    });
    await flushPromises();

    expect(mocks.hlsInstances).toHaveLength(1);
    const hlsInstance = mocks.hlsInstances[0]!;
    expect(hlsInstance.loadSource).toHaveBeenCalledTimes(1);

    hlsInstance.emit("hlsError", { fatal: true, type: "networkError" });
    expect(hlsInstance.destroy).toHaveBeenCalledTimes(1);

    (HTMLMediaElement.prototype.load as ReturnType<typeof vi.fn>).mockClear();
    authStore.clearAuth();

    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.hlsInstances).toHaveLength(1);

    wrapper.unmount();
    (HTMLMediaElement.prototype.load as ReturnType<typeof vi.fn>).mockClear();
    hlsInstance.destroy.mockClear();

    authStore.clearAuth();
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
    expect(hlsInstance.destroy).not.toHaveBeenCalled();

    const secondWrapper = mount(VideoPlayer, {
      props: { cameraId: 1, streamPath: "cam1", forceHls: true },
      global: { plugins: [i18nPlugin] },
    });
    await flushPromises();
    expect(mocks.hlsInstances).toHaveLength(2);

    secondWrapper.unmount();
    (HTMLMediaElement.prototype.load as ReturnType<typeof vi.fn>).mockClear();
    mocks.hlsInstances[1]!.destroy.mockClear();

    authStore.clearAuth();
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
    expect(mocks.hlsInstances[1]!.destroy).not.toHaveBeenCalled();
  });

  it("falls back immediately to HLS when retryAttempt === 0 and schedules backoff without a 0ms burst when retryAttempt > 0", async () => {
    vi.useFakeTimers();
    mocks.hlsSupported = true;
    mocks.fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "POST") {
        return new Response("WHEP unavailable", { status: 502 });
      }
      return new Response("", { status: 204 });
    });

    const wrapper = mount(VideoPlayer, {
      props: { cameraId: 1, streamPath: "cam1" },
      global: { plugins: [i18nPlugin] },
    });
    await flushPromises();

    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.hlsInstances).toHaveLength(1);
    expect(wrapper.text()).not.toContain("HLS (Fallback)");

    for (const expectedDelayMs of [1_000, 2_000, 4_000, 8_000]) {
      const prevCount = mocks.hlsInstances.length;
      mocks.hlsInstances[prevCount - 1]!.emit("hlsError", { fatal: true, type: "networkError" });
      await vi.advanceTimersByTimeAsync(expectedDelayMs - 1);
      expect(mocks.hlsInstances).toHaveLength(prevCount);
      expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();
      if (expectedDelayMs < 8_000) {
        expect(mocks.hlsInstances).toHaveLength(prevCount + 1);
      }
    }

    expect(mocks.fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.hlsInstances).toHaveLength(4);
    expect(wrapper.emitted("statusChange")?.at(-1)).toEqual(["offline"]);

    await vi.advanceTimersByTimeAsync(14_999);
    expect(mocks.hlsInstances).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(mocks.hlsInstances).toHaveLength(5);

    wrapper.unmount();
  });
});

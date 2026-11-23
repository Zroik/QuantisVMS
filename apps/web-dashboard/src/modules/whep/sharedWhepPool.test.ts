import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { i18nPlugin, setLocale } from "../../i18n/index.js";
import { useAuthStore } from "../../stores/auth.js";

const mocks = vi.hoisted(() => ({
  acquireLiveStreamTicket: vi.fn(),
  fetchMock: vi.fn(),
  createdPcs: [] as Array<ReturnType<typeof makeFakePc>>,
}));

function makeFakeTrack() {
  return { stop: vi.fn(), kind: "video" };
}

function makeFakeStream() {
  const track = makeFakeTrack();
  return {
    id: `stream-${Math.random().toString(36).slice(2, 8)}`,
    _tracks: [track],
    getTracks: () => [track],
    addTrack: vi.fn(),
  };
}

function makeFakePc() {
  const receiverTrack = makeFakeTrack();
  return {
    addTransceiver: vi.fn(),
    createOffer: vi.fn().mockResolvedValue({ type: "offer", sdp: "v=0\r\n" }),
    setLocalDescription: vi.fn().mockResolvedValue(undefined),
    setRemoteDescription: vi.fn().mockResolvedValue(undefined),
    getReceivers: vi.fn(() => [{ track: receiverTrack }]),
    close: vi.fn(),
    iceConnectionState: "new",
    oniceconnectionstatechange: null as null | (() => void),
    ontrack: null as null | ((e: any) => void),
    _receiverTrack: receiverTrack,
  };
}

vi.mock("../media/useMediaTicket.js", () => ({
  useMediaTicket: () => ({
    acquireLiveStreamTicket: mocks.acquireLiveStreamTicket,
  }),
  attachStreamTicketToUrl: (url: string, _path: string, ticket: string) =>
    ticket ? `${url}?ticket=${encodeURIComponent(ticket)}` : url,
}));

vi.mock("../../stores/config.js", () => ({
  useConfigStore: () => ({
    uiPublic: { stunServer: "" },
    config: { camera_streaming: { stunServer: "" } },
  }),
}));

vi.mock("hls.js", () => {
  class FakeHls {
    static isSupported() {
      return false;
    }
    static Events = {
      MANIFEST_PARSED: "hlsManifestParsed",
      LEVEL_UPDATED: "hlsLevelUpdated",
      ERROR: "hlsError",
    };
    static ErrorTypes = { MEDIA_ERROR: "mediaError" };
    loadSource() {}
    attachMedia() {}
    on() {}
    destroy() {}
    recoverMediaError() {}
  }
  return { default: FakeHls };
});

import {
  subscribeSharedWhepStream,
  getSharedWhepPoolSubscriberCount,
  getSharedWhepPoolActiveStreamCount,
  resetSharedWhepPool,
} from "./sharedWhepPool.js";
import VideoPlayer from "../../components/VideoPlayer.vue";

describe("sharedWhepPool (FRONTEND-001)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    setLocale("en");
    vi.clearAllMocks();
    mocks.createdPcs.length = 0;
    resetSharedWhepPool();

    mocks.acquireLiveStreamTicket.mockResolvedValue({
      ticket: "tkt-initial",
      streamPath: "cam73",
      expiresInSec: 120,
    });
    globalThis.fetch = mocks.fetchMock as any;
    (globalThis as any).RTCPeerConnection = vi.fn(function () {
      const pc = makeFakePc();
      mocks.createdPcs.push(pc);
      return pc;
    });
    if (typeof HTMLMediaElement !== "undefined") {
      HTMLMediaElement.prototype.load = vi.fn();
      HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    }
  });

  afterEach(() => {
    resetSharedWhepPool();
    vi.useRealTimers();
  });

  it("deduplicates concurrent in-flight negotiations for the same streamPath and delivers one shared stream", async () => {
    let resolveTicket!: (t: string) => void;
    const acquireTicket = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveTicket = resolve;
        })
    );
    mocks.fetchMock.mockResolvedValue(
      new Response("v=0\r\n", {
        status: 201,
        headers: { Location: "/cam73/whep/sess-1" },
      })
    );

    const onStreamA = vi.fn();
    const onStreamB = vi.fn();
    const onFallbackA = vi.fn();
    const onFallbackB = vi.fn();

    const subA = subscribeSharedWhepStream({
      streamPath: "cam73",
      acquireTicket,
      onStream: onStreamA,
      onFallback: onFallbackA,
    });
    const subB = subscribeSharedWhepStream({
      streamPath: "cam73",
      acquireTicket,
      onStream: onStreamB,
      onFallback: onFallbackB,
    });

    expect(acquireTicket).toHaveBeenCalledTimes(1);
    expect(getSharedWhepPoolActiveStreamCount()).toBe(1);
    expect(getSharedWhepPoolSubscriberCount("cam73")).toBe(2);

    resolveTicket("tkt-1");
    await flushPromises();

    expect(mocks.createdPcs).toHaveLength(1);
    const postCalls = mocks.fetchMock.mock.calls.filter(
      ([, init]) => !init?.method || init.method === "POST"
    );
    expect(postCalls).toHaveLength(1);

    const fakeStream = makeFakeStream();
    mocks.createdPcs[0]!.ontrack?.({ streams: [fakeStream], track: fakeStream.getTracks()[0] } as any);

    expect(onStreamA).toHaveBeenCalledTimes(1);
    expect(onStreamB).toHaveBeenCalledTimes(1);
    expect(onStreamA.mock.calls[0]![0]).toBe(fakeStream);
    expect(onStreamB.mock.calls[0]![0]).toBe(fakeStream);

    // Late joiner immediately gets the existing stream without creating another PeerConnection
    const onStreamC = vi.fn();
    const subC = subscribeSharedWhepStream({
      streamPath: "cam73",
      acquireTicket,
      onStream: onStreamC,
      onFallback: vi.fn(),
    });
    await flushPromises();
    expect(mocks.createdPcs).toHaveLength(1);
    expect(onStreamC).toHaveBeenCalledWith(fakeStream);

    subA.release();
    subB.release();
    subC.release();
  });

  it("closes RTCPeerConnection, stops tracks, and sends DELETE only when the last subscriber releases", async () => {
    mocks.fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "POST") {
        return new Response("v=0\r\n", {
          status: 201,
          headers: { Location: "/cam73/whep/sess-refcount" },
        });
      }
      return new Response("", { status: 204 });
    });

    const subA = subscribeSharedWhepStream({
      streamPath: "cam73",
      acquireTicket: async () => "tkt-a",
      onStream: vi.fn(),
      onFallback: vi.fn(),
    });
    const subB = subscribeSharedWhepStream({
      streamPath: "cam73",
      acquireTicket: async () => "tkt-b",
      onStream: vi.fn(),
      onFallback: vi.fn(),
    });

    await flushPromises();
    const pc = mocks.createdPcs[0]!;
    const fakeStream = makeFakeStream();
    pc.ontrack?.({ streams: [fakeStream] } as any);

    // Releasing first subscriber must keep connection & stream alive
    subA.release();
    subA.release(); // idempotent repeat release must not double-decrement
    expect(getSharedWhepPoolSubscriberCount("cam73")).toBe(1);
    expect(pc.close).not.toHaveBeenCalled();
    expect(fakeStream.getTracks()[0]!.stop).not.toHaveBeenCalled();
    expect(
      mocks.fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")
    ).toHaveLength(0);

    // Releasing last subscriber tears everything down cleanly
    subB.release();
    expect(getSharedWhepPoolSubscriberCount("cam73")).toBe(0);
    expect(getSharedWhepPoolActiveStreamCount()).toBe(0);
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(pc._receiverTrack.stop).toHaveBeenCalledTimes(1);
    expect(fakeStream.getTracks()[0]!.stop).toHaveBeenCalledTimes(1);

    const deleteCalls = mocks.fetchMock.mock.calls.filter(
      ([, init]) => init?.method === "DELETE"
    );
    expect(deleteCalls).toHaveLength(1);
    expect(String(deleteCalls[0]![0])).toContain("/stream/webrtc/cam73/whep/sess-refcount");
  });

  it("renews tickets using remaining active subscribers and tears down failed connections for retry", async () => {
    mocks.fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "POST") {
        return new Response("v=0\r\n", {
          status: 201,
          headers: { Location: "/cam73/whep/sess-renew" },
        });
      }
      return new Response("", { status: 204 });
    });

    const acquireA = vi.fn().mockResolvedValue("tkt-1");
    const acquireB = vi.fn().mockResolvedValue("tkt-refreshed");
    const onFallbackA = vi.fn();
    const onFallbackB = vi.fn();

    const subA = subscribeSharedWhepStream({
      streamPath: "cam73",
      acquireTicket: acquireA,
      onStream: vi.fn(),
      onFallback: onFallbackA,
      ticketRefreshIntervalMs: 10_000,
    });
    const subB = subscribeSharedWhepStream({
      streamPath: "cam73",
      acquireTicket: acquireB,
      onStream: vi.fn(),
      onFallback: onFallbackB,
      ticketRefreshIntervalMs: 10_000,
    });
    await flushPromises();

    // Deliver media track so media watchdog disarms before testing long-lived ticket renewal
    const firstPc = mocks.createdPcs[0]!;
    firstPc.ontrack?.({ streams: [makeFakeStream()] } as any);

    // Initiator A leaves; B remains and performs proactive ticket renewal
    subA.release();
    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    expect(acquireB).toHaveBeenCalledTimes(1);

    // Simulate ICE failure -> pool tears down and notifies remaining subscriber B
    firstPc.iceConnectionState = "failed";
    firstPc.oniceconnectionstatechange?.();
    await flushPromises();

    expect(onFallbackA).not.toHaveBeenCalled();
    expect(onFallbackB).toHaveBeenCalledWith("WHEP ICE failed");
    expect(firstPc.close).toHaveBeenCalledTimes(1);
    expect(getSharedWhepPoolActiveStreamCount()).toBe(0);

    const deleteCall = mocks.fetchMock.mock.calls.find(
      ([, init]) => init?.method === "DELETE"
    );
    expect(String(deleteCall![0])).toContain("ticket=tkt-refreshed");

    // Subsequent retry creates a fresh RTCPeerConnection cleanly
    const subRetry = subscribeSharedWhepStream({
      streamPath: "cam73",
      acquireTicket: async () => "tkt-retry",
      onStream: vi.fn(),
      onFallback: vi.fn(),
    });
    await flushPromises();
    expect(mocks.createdPcs).toHaveLength(2);
    subRetry.release();
  });

  it("triggers onFallback when no media track arrives before mediaTimeoutMs", async () => {
    mocks.fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "POST") {
        return new Response("v=0\r\n", {
          status: 201,
          headers: { Location: "/cam73/whep/sess-timeout" },
        });
      }
      return new Response("", { status: 204 });
    });

    const onFallback = vi.fn();
    subscribeSharedWhepStream({
      streamPath: "cam73",
      acquireTicket: async () => "tkt-timeout",
      onStream: vi.fn(),
      onFallback,
      mediaTimeoutMs: 5_000,
    });
    await flushPromises();

    await vi.advanceTimersByTimeAsync(5_000);
    await flushPromises();

    expect(onFallback).toHaveBeenCalledWith("WHEP media timeout");
    expect(getSharedWhepPoolActiveStreamCount()).toBe(0);
    expect(mocks.createdPcs[0]!.close).toHaveBeenCalledTimes(1);
  });

  it("shares a single RTCPeerConnection across dual-sensor VideoPlayer slices and supports streamPath switches", async () => {
    mocks.fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "POST") {
        const sessId = url.includes("cam74") ? "sess-cam74" : "sess-cam73";
        const path = url.includes("cam74") ? "cam74" : "cam73";
        return new Response("v=0\r\n", {
          status: 201,
          headers: { Location: `/${path}/whep/${sessId}` },
        });
      }
      return new Response("", { status: 204 });
    });

    const DualHost = defineComponent({
      components: { VideoPlayer },
      props: {
        showTop: { type: Boolean, default: true },
        showBottom: { type: Boolean, default: true },
        bottomPath: { type: String, default: "cam73" },
      },
      template: `
        <div>
          <VideoPlayer v-if="showTop" :camera-id="73" stream-path="cam73" :split-count="2" :slice-index="0" />
          <VideoPlayer v-if="showBottom" :camera-id="75" :stream-path="bottomPath" :split-count="2" :slice-index="1" />
        </div>
      `,
    });

    const wrapper = mount(DualHost, {
      global: { plugins: [i18nPlugin] },
    });
    await flushPromises();

    // Only 1 PeerConnection and 1 POST /whep for both split tiles
    expect(mocks.createdPcs).toHaveLength(1);
    const initialPosts = mocks.fetchMock.mock.calls.filter(
      ([, init]) => !init?.method || init.method === "POST"
    );
    expect(initialPosts).toHaveLength(1);
    expect(getSharedWhepPoolSubscriberCount("cam73")).toBe(2);

    const sharedStream = makeFakeStream();
    mocks.createdPcs[0]!.ontrack?.({ streams: [sharedStream] } as any);
    await flushPromises();

    const videos = wrapper.findAll("video");
    expect(videos).toHaveLength(2);
    expect((videos[0]!.element as HTMLVideoElement).srcObject).toBe(sharedStream as any);
    expect((videos[1]!.element as HTMLVideoElement).srcObject).toBe(sharedStream as any);
    expect(videos[0]!.attributes("style")).toContain("height: 200%");
    expect(videos[0]!.attributes("style")).toContain("top: 0%");
    expect(videos[1]!.attributes("style")).toContain("height: 200%");
    expect(videos[1]!.attributes("style")).toContain("top: -100%");

    // Switch bottom tile to cam74 -> cam73 stays alive for top tile, cam74 negotiates separately
    await wrapper.setProps({ bottomPath: "cam74" });
    await flushPromises();
    expect(getSharedWhepPoolSubscriberCount("cam73")).toBe(1);
    expect(getSharedWhepPoolSubscriberCount("cam74")).toBe(1);
    expect(mocks.createdPcs[0]!.close).not.toHaveBeenCalled();
    expect(mocks.createdPcs).toHaveLength(2);

    // Unmount top tile -> cam73 closes & sends DELETE; cam74 stays active
    await wrapper.setProps({ showTop: false });
    await flushPromises();
    expect(getSharedWhepPoolSubscriberCount("cam73")).toBe(0);
    expect(mocks.createdPcs[0]!.close).toHaveBeenCalledTimes(1);
    expect(mocks.createdPcs[1]!.close).not.toHaveBeenCalled();

    wrapper.unmount();
    await flushPromises();
    expect(mocks.createdPcs[1]!.close).toHaveBeenCalledTimes(1);
  });

  it("terminates active WHEP sessions, sends DELETE, and prevents reuse immediately on clearAuth without unmount", async () => {
    mocks.fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "POST") {
        return new Response("v=0\r\n", {
          status: 201,
          headers: { Location: "/cam73/whep/sess-auth-clear" },
        });
      }
      return new Response("", { status: 204 });
    });

    const authStore = useAuthStore();
    authStore.setTokens("user-a-token");

    const wrapper = mount(VideoPlayer, {
      props: { cameraId: 73, streamPath: "cam73" },
      global: { plugins: [i18nPlugin] },
    });
    await flushPromises();

    const firstPc = mocks.createdPcs[0]!;
    const stream = makeFakeStream();
    firstPc.ontrack?.({ streams: [stream] } as any);
    await flushPromises();

    expect(getSharedWhepPoolActiveStreamCount()).toBe(1);
    expect(getSharedWhepPoolSubscriberCount("cam73")).toBe(1);
    expect((wrapper.find("video").element as HTMLVideoElement).srcObject).toBe(stream as any);

    authStore.clearAuth();

    const deleteCalls = mocks.fetchMock.mock.calls.filter(
      ([, init]) => init?.method === "DELETE"
    );
    expect(deleteCalls).toHaveLength(1);
    expect(String(deleteCalls[0]![0])).toContain("/stream/webrtc/cam73/whep/sess-auth-clear");
    expect(firstPc.close).toHaveBeenCalledTimes(1);
    expect(firstPc._receiverTrack.stop).toHaveBeenCalledTimes(1);
    expect(stream.getTracks()[0]!.stop).toHaveBeenCalledTimes(1);
    expect(getSharedWhepPoolActiveStreamCount()).toBe(0);
    expect(getSharedWhepPoolSubscriberCount("cam73")).toBe(0);
    expect((wrapper.find("video").element as HTMLVideoElement).srcObject).toBeNull();

    const subNext = subscribeSharedWhepStream({
      streamPath: "cam73",
      acquireTicket: async () => "tkt-user-b",
      onStream: vi.fn(),
      onFallback: vi.fn(),
    });
    await flushPromises();
    expect(mocks.createdPcs).toHaveLength(2);

    wrapper.unmount();
    expect(
      mocks.fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")
    ).toHaveLength(1);
    subNext.release();
  });
});

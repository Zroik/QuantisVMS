import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { setLocale } from "../i18n/index.js";

const mockCameras: any[] = [];
const fetchCameras = vi.fn().mockResolvedValue(undefined);
const fetchConfig = vi.fn().mockResolvedValue(undefined);

vi.mock("../stores/cameras.js", () => ({
  useCamerasStore: () => ({
    get cameras() {
      return mockCameras;
    },
    fetchCameras,
  }),
}));

vi.mock("../stores/auth.js", () => ({
  useAuthStore: () => ({ token: "test-jwt", isAdmin: false }),
  onAuthCleared: () => () => {},
}));

vi.mock("../stores/config.js", () => ({
  useConfigStore: () => ({ config: null, fetchConfig }),
}));

const rawFetchMock = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) });
const requestMock = vi.fn().mockResolvedValue({ ticket: "playback-tkt", expiresIn: 300 });
vi.mock("../services/apiClient.js", () => ({
  apiClient: {
    rawFetch: rawFetchMock,
    request: requestMock,
  },
}));

const TimelineView = (await import("./TimelineView.vue")).default;

function mountPlayback() {
  return mount(TimelineView, {
    global: {
      stubs: {
        RouterLink: { template: "<a><slot /></a>" },
      },
    },
  });
}

describe("Playback zero-camera state", () => {
  beforeEach(() => {
    setLocale("id");
    mockCameras.length = 0;
    rawFetchMock.mockClear();
  });

  it("shows the empty video stage with the Configuration hint", async () => {
    const wrapper = mountPlayback();
    await Promise.resolve();

    const banner = wrapper.find(".viewport [role='status']");
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain("Belum ada kamera terhubung");
    expect(banner.text()).toContain("Konfigurasi");

    wrapper.unmount();
  });

  it("disables the camera selector and the player controls", async () => {
    const wrapper = mountPlayback();
    await Promise.resolve();

    expect(wrapper.get("#playback-camera").attributes("disabled")).toBeDefined();
    expect(wrapper.find(".viewport [role='status']").text()).toContain("Belum ada kamera terhubung");

    const playButton = wrapper.findAll(".transport button").find((button) =>
      button.text().includes("Putar")
    );
    expect(playButton?.attributes("disabled")).toBeDefined();

    wrapper.unmount();
  });

  it("does not request recordings without a selected camera", async () => {
    const wrapper = mountPlayback();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchCameras).toHaveBeenCalled();
    // The selector falls back to id 0, so no /api/recordings request is issued.
    expect(rawFetchMock).not.toHaveBeenCalled();

    wrapper.unmount();
  });
});

describe("TimelineView pagination, truncation disclosure, and AbortController (Task 3.2 / Q-08)", () => {
  beforeEach(() => {
    setLocale("en");
    mockCameras.length = 0;
    mockCameras.push(
      { id: 1, name: "Gate Cam", split_count: 1, slice_index: 0 },
      { id: 2, name: "Yard Cam", split_count: 1, slice_index: 0 }
    );
    rawFetchMock.mockReset();
    requestMock.mockResolvedValue({ ticket: "playback-tkt", expiresIn: 300 });
  });

  it("displays segment pagination totals, navigates pages, and passes from/to date filters", async () => {
    const requestedUrls: string[] = [];
    rawFetchMock.mockImplementation(async (input: string) => {
      requestedUrls.push(input);
      if (input.startsWith("/api/recordings?")) {
        const url = new URL(input, "http://localhost");
        const page = Number(url.searchParams.get("page") || "1");
        const startId = page === 1 ? 300 : 200;
        const recs = Array.from({ length: 100 }, (_, i) => ({
          id: startId - i,
          camera_id: 1,
          started_at: "2026-11-19T10:00:00.000Z",
          ended_at: "2026-11-19T10:05:00.000Z",
          duration_sec: 300,
          status: "COMPLETED",
          raw_size_bytes: 500000,
          compressed_size_bytes: 250000,
          has_raw: true,
          has_compressed: true,
          playable: true,
        }));
        return new Response(
          JSON.stringify({ total: 250, page, limit: 100, recordings: recs }),
          { status: 200 }
        );
      }
      if (input.includes("/activity-windows")) {
        return new Response(JSON.stringify({ windows: [] }), { status: 200 });
      }
      if (input.startsWith("/api/events?")) {
        return new Response(JSON.stringify({ total: 0, page: 1, limit: 100, events: [] }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 200 });
    });

    const wrapper = mountPlayback();
    await flushPromises();

    expect(wrapper.get("#playback-segments .count-pill").text()).toBe("250");
    expect(wrapper.get(".rail-foot").text()).toContain("Page 1 / 3");

    const prevBtn = wrapper.find("[data-testid='segments-prev-btn']");
    const nextBtn = wrapper.find("[data-testid='segments-next-btn']");
    expect(prevBtn.exists()).toBe(true);
    expect(nextBtn.exists()).toBe(true);
    expect(prevBtn.attributes("disabled")).toBeDefined();
    expect(nextBtn.attributes("disabled")).toBeUndefined();

    // Navigate to page 2
    await nextBtn.trigger("click");
    await flushPromises();
    expect(requestedUrls.some((u) => u.includes("/api/recordings?") && u.includes("page=2"))).toBe(true);
    expect(wrapper.get(".rail-foot").text()).toContain("Page 2 / 3");

    // Apply date range filter resets to page 1 and includes from & to
    const fromInput = wrapper.find("[data-testid='recordings-from-input']");
    const toInput = wrapper.find("[data-testid='recordings-to-input']");
    expect(fromInput.exists()).toBe(true);
    expect(toInput.exists()).toBe(true);
    await fromInput.setValue("2026-11-18");
    await toInput.setValue("2026-11-19");
    await flushPromises();

    const filteredReq = requestedUrls.find(
      (u) => u.includes("/api/recordings?") && u.includes("from=") && u.includes("to=")
    );
    expect(filteredReq).toBeDefined();
    expect(filteredReq).toContain("page=1");

    wrapper.unmount();
  });

  it("discloses truncated detection events and loads additional pages on demand", async () => {
    rawFetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith("/api/recordings?")) {
        return new Response(
          JSON.stringify({
            total: 1,
            page: 1,
            limit: 100,
            recordings: [
              {
                id: 50,
                camera_id: 1,
                started_at: "2026-11-19T10:00:00.000Z",
                ended_at: "2026-11-19T10:05:00.000Z",
                duration_sec: 300,
                status: "COMPLETED",
                raw_size_bytes: 500000,
                has_raw: true,
                playable: true,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (input.includes("/activity-windows")) {
        return new Response(JSON.stringify({ windows: [] }), { status: 200 });
      }
      if (input.startsWith("/api/events?")) {
        const url = new URL(input, "http://localhost");
        const page = Number(url.searchParams.get("page") || "1");
        const count = page === 1 ? 100 : 45;
        const baseId = page === 1 ? 1000 : 2000;
        const events = Array.from({ length: count }, (_, i) => ({
          id: baseId + i,
          camera_id: 1,
          class_name: "person",
          confidence: 0.9,
          detected_at: "2026-11-19T10:00:10.000Z",
        }));
        return new Response(JSON.stringify({ total: 145, page, limit: 100, events }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 200 });
    });

    const wrapper = mountPlayback();
    await flushPromises();

    const truncationBanner = wrapper.find("[data-testid='events-truncation-notice']");
    expect(truncationBanner.exists()).toBe(true);
    expect(truncationBanner.text()).toContain("100");
    expect(truncationBanner.text()).toContain("145");

    const loadMoreBtn = wrapper.find("[data-testid='events-load-more-btn']");
    expect(loadMoreBtn.exists()).toBe(true);
    await loadMoreBtn.trigger("click");
    await flushPromises();

    // After loading page 2, all 145 detections are loaded and truncation notice disappears
    expect(wrapper.find("[data-testid='events-truncation-notice']").exists()).toBe(false);
    expect(wrapper.findAll(".event-card-row")).toHaveLength(145);

    wrapper.unmount();
  });

  it("aborts in-flight requests on rapid camera switch so delayed responses do not overwrite newer state", async () => {
    let resolveCam1!: (res: Response) => void;
    let cam1Signal: AbortSignal | undefined;

    rawFetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input.startsWith("/api/recordings?") && input.includes("camera_id=1")) {
        cam1Signal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveCam1 = resolve;
        });
      }
      if (input.startsWith("/api/recordings?") && input.includes("camera_id=2")) {
        return new Response(
          JSON.stringify({
            total: 1,
            page: 1,
            limit: 100,
            recordings: [
              {
                id: 902,
                camera_id: 2,
                started_at: "2026-11-19T12:00:00.000Z",
                ended_at: "2026-11-19T12:05:00.000Z",
                duration_sec: 300,
                status: "COMPLETED",
                raw_size_bytes: 500000,
                has_raw: true,
                playable: true,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (input.includes("/activity-windows")) {
        return new Response(JSON.stringify({ windows: [] }), { status: 200 });
      }
      if (input.startsWith("/api/events?")) {
        return new Response(JSON.stringify({ total: 0, page: 1, limit: 100, events: [] }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 200 });
    });

    const wrapper = mountPlayback();
    await wrapper.vm.$nextTick();

    // Rapidly switch from camera 1 to camera 2 before camera 1 responds
    await wrapper.get("#playback-camera").setValue("2");
    await flushPromises();

    expect(cam1Signal?.aborted).toBe(true);
    expect(wrapper.text()).toContain("#902");

    // Now delayed camera 1 response resolves late
    resolveCam1(
      new Response(
        JSON.stringify({
          total: 1,
          page: 1,
          limit: 100,
          recordings: [
            {
              id: 801,
              camera_id: 1,
              started_at: "2026-11-19T08:00:00.000Z",
              ended_at: "2026-11-19T08:05:00.000Z",
              duration_sec: 300,
              status: "COMPLETED",
              raw_size_bytes: 500000,
              has_raw: true,
              playable: true,
            },
          ],
        }),
        { status: 200 }
      )
    );
    await flushPromises();

    // Camera 2 state must NOT be overwritten
    expect(wrapper.text()).toContain("#902");
    expect(wrapper.text()).not.toContain("#801");

    wrapper.unmount();
  });
});

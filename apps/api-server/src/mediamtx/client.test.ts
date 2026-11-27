import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { syncCameraToMediaMTX } from "./client.js";
import { InMemoryConfigAdapter, MysqlRedisConfigAdapter, systemConfigStore } from "../config/store.js";

describe("MediaMTX Client RTSP Transport Pinning (Q-06)", () => {
  const originalSecret = process.env.MEDIAMTX_AUTH_SECRET;
  const originalHost = process.env.MEDIAMTX_HOST;
  const originalPort = process.env.MEDIAMTX_API_PORT;

  beforeEach(() => {
    process.env.MEDIAMTX_AUTH_SECRET = "test-mediamtx-secret";
    process.env.MEDIAMTX_HOST = "mediamtx";
    process.env.MEDIAMTX_API_PORT = "9997";
    systemConfigStore.setPersistence(new InMemoryConfigAdapter());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    systemConfigStore.setPersistence(new MysqlRedisConfigAdapter());
    if (originalSecret === undefined) delete process.env.MEDIAMTX_AUTH_SECRET;
    else process.env.MEDIAMTX_AUTH_SECRET = originalSecret;
    if (originalHost === undefined) delete process.env.MEDIAMTX_HOST;
    else process.env.MEDIAMTX_HOST = originalHost;
    if (originalPort === undefined) delete process.env.MEDIAMTX_API_PORT;
    else process.env.MEDIAMTX_API_PORT = originalPort;
  });

  function mockMediaMtxFetch(existingPath = false) {
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      calls.push({ url, method, body });

      if (url.includes("/v3/config/paths/get/")) {
        return new Response("{}", { status: existingPath ? 200 : 404 });
      }
      return new Response("{}", { status: 200 });
    });
    return calls;
  }

  it("forces rtspTransport to 'tcp' when default proxy source is used even if 'udp' is explicitly requested", async () => {
    const calls = mockMediaMtxFetch(false);

    const ok = await syncCameraToMediaMTX(1, { rtspTransport: "udp" });

    expect(ok).toBe(true);
    const addCall = calls.find((c) => c.url.endsWith("/v3/config/paths/add/cam1"));
    expect(addCall).toBeDefined();
    expect(addCall?.method).toBe("POST");
    expect(addCall?.body).toEqual({
      source: "rtsp://rtsp-proxy:8555/cam1",
      sourceOnDemand: false,
      rtspTransport: "tcp",
    });
  });

  it("forces rtspTransport to 'tcp' on existing path PATCH when systemConfigStore has defaultTransport='udp'", async () => {
    await systemConfigStore.updateSections(
      { camera_streaming: { defaultTransport: "udp" } },
      { username: "admin", ip: "127.0.0.1" }
    );
    const calls = mockMediaMtxFetch(true);

    const ok = await syncCameraToMediaMTX(4);

    expect(ok).toBe(true);
    const patchCall = calls.find((c) => c.url.endsWith("/v3/config/paths/patch/cam4"));
    expect(patchCall).toBeDefined();
    expect(patchCall?.method).toBe("PATCH");
    expect(patchCall?.body).toEqual({
      source: "rtsp://rtsp-proxy:8555/cam4",
      sourceOnDemand: false,
      rtspTransport: "tcp",
    });
  });

  it("forces rtspTransport to 'tcp' when customSource explicitly points to rtsp-proxy", async () => {
    const calls = mockMediaMtxFetch(false);

    const ok = await syncCameraToMediaMTX(2, {
      customSource: "rtsp://user:pass@RTSP-PROXY:8555/cam2",
      rtspTransport: "udp",
    });

    expect(ok).toBe(true);
    const addCall = calls.find((c) => c.url.endsWith("/v3/config/paths/add/cam2"));
    expect(addCall?.body).toEqual({
      source: "rtsp://user:pass@RTSP-PROXY:8555/cam2",
      sourceOnDemand: false,
      rtspTransport: "tcp",
    });
  });

  it("permits rtspTransport 'udp' when customSource explicitly bypasses rtsp-proxy", async () => {
    const calls = mockMediaMtxFetch(false);

    const ok = await syncCameraToMediaMTX(3, {
      customSource: "rtsp://192.168.1.50:554/stream1",
      rtspTransport: "udp",
    });

    expect(ok).toBe(true);
    const addCall = calls.find((c) => c.url.endsWith("/v3/config/paths/add/cam3"));
    expect(addCall?.body).toEqual({
      source: "rtsp://192.168.1.50:554/stream1",
      sourceOnDemand: false,
      rtspTransport: "udp",
    });
  });

  it("uses configured defaultTransport for non-proxy string customSource when transport is omitted", async () => {
    await systemConfigStore.updateSections(
      { camera_streaming: { defaultTransport: "udp" } },
      { username: "admin", ip: "127.0.0.1" }
    );
    const calls = mockMediaMtxFetch(false);

    const ok = await syncCameraToMediaMTX(5, "rtsp://192.168.1.99:554/main");

    expect(ok).toBe(true);
    const addCall = calls.find((c) => c.url.endsWith("/v3/config/paths/add/cam5"));
    expect(addCall?.body).toEqual({
      source: "rtsp://192.168.1.99:554/main",
      sourceOnDemand: false,
      rtspTransport: "udp",
    });
  });

  it("forces 'tcp' for vms-rtsp-proxy, blank customSource, or unparseable source URLs", async () => {
    const calls = mockMediaMtxFetch(false);

    expect(
      await syncCameraToMediaMTX(6, {
        customSource: "rtsp://vms-rtsp-proxy:8555/cam6",
        rtspTransport: "udp",
      })
    ).toBe(true);
    expect(
      await syncCameraToMediaMTX(7, {
        customSource: "   ",
        rtspTransport: "udp",
      })
    ).toBe(true);
    expect(
      await syncCameraToMediaMTX(8, {
        customSource: "not a valid url",
        rtspTransport: "udp",
      })
    ).toBe(true);

    expect(calls.find((c) => c.url.endsWith("/add/cam6"))?.body?.rtspTransport).toBe("tcp");
    expect(calls.find((c) => c.url.endsWith("/add/cam7"))?.body).toEqual({
      source: "rtsp://rtsp-proxy:8555/cam7",
      sourceOnDemand: false,
      rtspTransport: "tcp",
    });
    expect(calls.find((c) => c.url.endsWith("/add/cam8"))?.body?.rtspTransport).toBe("tcp");
  });

  it("skips PATCH when GET returns an identical path configuration", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (url.includes("/v3/config/paths/get/")) {
        return new Response(
          JSON.stringify({
            source: "rtsp://rtsp-proxy:8555/cam9",
            sourceOnDemand: false,
            rtspTransport: "tcp",
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 200 });
    });

    const ok = await syncCameraToMediaMTX(9);
    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("/v3/config/paths/get/cam9");
  });
});

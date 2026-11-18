import { describe, it, expect, vi, afterEach } from "vitest";
import { useMediaTicket, attachStreamTicketToUrl } from "./useMediaTicket.js";
import { apiClient } from "../../services/apiClient.js";

describe("useMediaTicket & attachStreamTicketToUrl (CRIT-02 / HIGH-02)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("injects ?ticket= only on same-origin HLS paths matching expectedPath", () => {
    const origin = "http://127.0.0.1:8080";
    expect(
      attachStreamTicketToUrl("/stream/hls/cam3/seg12.ts", "cam3", "tkt_abc", origin)
    ).toBe("/stream/hls/cam3/seg12.ts?ticket=tkt_abc");

    expect(
      attachStreamTicketToUrl("/stream/hls/cam9/seg12.ts", "cam3", "tkt_abc", origin)
    ).toBe("/stream/hls/cam9/seg12.ts");

    expect(
      attachStreamTicketToUrl("https://evil.example.com/stream/hls/cam3/seg12.ts", "cam3", "tkt_abc", origin)
    ).toBe("https://evil.example.com/stream/hls/cam3/seg12.ts");
  });

  it("aborts superseded acquirePlaybackStream calls and returns ?ticket= URL without ?token=", async () => {
    let firstReject!: (reason?: unknown) => void;
    const reqSpy = vi
      .spyOn(apiClient, "request")
      .mockImplementationOnce((_path, init) => {
        return new Promise((_resolve, reject) => {
          firstReject = reject;
          init?.signal?.addEventListener("abort", () => {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        });
      })
      .mockResolvedValueOnce({ ticket: "rec_ticket_42", expiresIn: 300 });

    const { acquirePlaybackStream } = useMediaTicket();

    const p1 = acquirePlaybackStream(10, "compressed");
    const p2 = acquirePlaybackStream(42, "raw");

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(firstReject).toBeDefined();
    expect(reqSpy).toHaveBeenCalledTimes(2);
    expect(r1).toBeNull();
    expect(r2).not.toBeNull();
    expect(r2?.streamUrl).toBe("/api/recordings/42/stream?mode=raw&ticket=rec_ticket_42");
    expect(r2?.streamUrl).not.toContain("token=");
  });
});

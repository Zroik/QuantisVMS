import { apiClient } from "../../services/apiClient.js";

export interface PlaybackStreamAcquisition {
  streamUrl: string;
  ticket: string;
  expiresInSec: number;
}

export interface LiveStreamTicketResult {
  ticket: string;
  streamPath: string;
  expiresInSec: number;
}

export function attachStreamTicketToUrl(
  rawUrl: string,
  expectedPath: string,
  ticket: string,
  origin: string = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8080"
): string {
  if (!ticket) return rawUrl;
  try {
    const u = new URL(rawUrl, origin);
    if (u.origin === origin && u.pathname.startsWith(`/stream/hls/${expectedPath}/`)) {
      u.searchParams.set("ticket", ticket);
      return `${u.pathname}${u.search}`;
    }
  } catch {
    return rawUrl;
  }
  return rawUrl;
}

export function useMediaTicket() {
  let playbackSeq = 0;
  let activePlaybackAbort: AbortController | null = null;

  async function acquirePlaybackStream(
    recordingId: number,
    mode: "raw" | "compressed" = "compressed",
    externalSignal?: AbortSignal
  ): Promise<PlaybackStreamAcquisition | null> {
    if (externalSignal?.aborted) return null;
    if (activePlaybackAbort) {
      activePlaybackAbort.abort();
    }
    const seq = ++playbackSeq;
    const abort = new AbortController();
    activePlaybackAbort = abort;

    if (externalSignal) {
      externalSignal.addEventListener(
        "abort",
        () => {
          abort.abort();
        },
        { once: true }
      );
    }

    try {
      const data = await apiClient.request<{ ticket: string; expiresIn: number }>(
        `/api/recordings/${recordingId}/ticket`,
        {
          method: "POST",
          signal: abort.signal,
        }
      );
      if (seq !== playbackSeq || externalSignal?.aborted) return null;

      const streamUrl = `/api/recordings/${recordingId}/stream?mode=${encodeURIComponent(mode)}&ticket=${encodeURIComponent(data.ticket)}`;
      return {
        streamUrl,
        ticket: data.ticket,
        expiresInSec: Number(data.expiresIn) || 300,
      };
    } catch (err: any) {
      if (err?.name === "AbortError" || seq !== playbackSeq || externalSignal?.aborted) {
        return null;
      }
      throw err;
    }
  }

  async function acquireDownloadUrl(
    recordingId: number,
    mode: "raw" | "compressed" = "compressed",
    signal?: AbortSignal
  ): Promise<string> {
    const data = await apiClient.request<{ ticket: string; expiresIn: number }>(
      `/api/recordings/${recordingId}/ticket`,
      { method: "POST", signal }
    );
    return `/api/recordings/${recordingId}/download?mode=${encodeURIComponent(mode)}&ticket=${encodeURIComponent(data.ticket)}`;
  }

  async function acquireLiveStreamTicket(
    cameraId: number,
    signal?: AbortSignal
  ): Promise<LiveStreamTicketResult> {
    return apiClient.request<LiveStreamTicketResult>(`/api/cameras/${cameraId}/stream-ticket`, {
      method: "POST",
      signal,
    });
  }

  function cancelPendingPlayback(): void {
    playbackSeq++;
    if (activePlaybackAbort) {
      activePlaybackAbort.abort();
      activePlaybackAbort = null;
    }
  }

  return {
    acquirePlaybackStream,
    acquireDownloadUrl,
    acquireLiveStreamTicket,
    cancelPendingPlayback,
  };
}

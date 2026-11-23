import { onAuthCleared } from "@/stores/auth";

export interface SharedWhepSubscribeOptions {
  streamPath: string;
  acquireTicket: (signal: AbortSignal) => Promise<string>;
  getIceServers?: () => RTCIceServer[];
  onStream: (stream: MediaStream) => void;
  onFallback: (reason?: string) => void;
  iceDisconnectTimeoutMs?: number;
  mediaTimeoutMs?: number;
  ticketRefreshIntervalMs?: number;
}

export interface SharedWhepSubscription {
  release: () => void;
}

interface SubscriberRecord {
  acquireTicket: (signal: AbortSignal) => Promise<string>;
  onStream: (stream: MediaStream) => void;
  onFallback: (reason?: string) => void;
  released: boolean;
}

interface PoolEntry {
  streamPath: string;
  subscribers: Set<SubscriberRecord>;
  abortController: AbortController;
  pc: RTCPeerConnection | null;
  stream: MediaStream | null;
  sessionUrl: string | null;
  latestTicket: string;
  mediaTimer: ReturnType<typeof setTimeout> | null;
  iceDisconnectTimer: ReturnType<typeof setTimeout> | null;
  ticketRefreshTimer: ReturnType<typeof setInterval> | null;
  disposed: boolean;
  iceDisconnectTimeoutMs: number;
  mediaTimeoutMs: number;
  ticketRefreshIntervalMs: number;
}

const DEFAULT_ICE_DISCONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_MEDIA_TIMEOUT_MS = 5_000;
const DEFAULT_TICKET_REFRESH_INTERVAL_MS = 90_000;

const poolEntries = new Map<string, PoolEntry>();

export function normalizeWhepSessionUrl(locationHeader: string | null): string | null {
  const trimmed = String(locationHeader || "").trim();
  if (!trimmed) return null;
  try {
    const origin =
      typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8080";
    const parsed = new URL(trimmed, origin);
    let pathname = parsed.pathname;
    if (!pathname.startsWith("/stream/webrtc/")) {
      pathname = `/stream/webrtc/${pathname.replace(/^\/+/, "")}`;
    }
    return `${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function disposeWhepSession(sessionUrl: string | null, ticket: string): void {
  if (!sessionUrl) return;
  let targetUrl = sessionUrl;
  if (ticket) {
    try {
      const origin =
        typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8080";
      const parsed = new URL(sessionUrl, origin);
      if (!parsed.searchParams.has("ticket")) {
        parsed.searchParams.set("ticket", ticket);
      }
      targetUrl = `${parsed.pathname}${parsed.search}`;
    } catch {
      // Keep normalized relative URL
    }
  }
  try {
    void fetch(targetUrl, { method: "DELETE", keepalive: true }).catch(() => {});
  } catch {
    // Best-effort teardown
  }
}

function clearEntryTimers(entry: PoolEntry): void {
  if (entry.mediaTimer !== null) {
    clearTimeout(entry.mediaTimer);
    entry.mediaTimer = null;
  }
  if (entry.iceDisconnectTimer !== null) {
    clearTimeout(entry.iceDisconnectTimer);
    entry.iceDisconnectTimer = null;
  }
  if (entry.ticketRefreshTimer !== null) {
    clearInterval(entry.ticketRefreshTimer);
    entry.ticketRefreshTimer = null;
  }
}

function teardownEntry(entry: PoolEntry): void {
  if (entry.disposed) return;
  entry.disposed = true;
  if (poolEntries.get(entry.streamPath) === entry) {
    poolEntries.delete(entry.streamPath);
  }
  clearEntryTimers(entry);
  entry.abortController.abort();

  if (entry.sessionUrl) {
    const sessionToDispose = entry.sessionUrl;
    entry.sessionUrl = null;
    disposeWhepSession(sessionToDispose, entry.latestTicket);
  }

  if (entry.pc) {
    entry.pc.oniceconnectionstatechange = null;
    entry.pc.ontrack = null;
    try {
      for (const receiver of entry.pc.getReceivers?.() ?? []) {
        try {
          receiver.track?.stop?.();
        } catch {}
      }
    } catch {}
    try {
      entry.pc.close();
    } catch {}
    entry.pc = null;
  }

  if (entry.stream) {
    try {
      for (const track of entry.stream.getTracks?.() ?? []) {
        try {
          track.stop?.();
        } catch {}
      }
    } catch {}
    entry.stream = null;
  }
}

function failEntry(entry: PoolEntry, reason: string): void {
  if (entry.disposed) return;
  const activeSubs = Array.from(entry.subscribers);
  teardownEntry(entry);
  for (const sub of activeSubs) {
    if (!sub.released) {
      sub.onFallback(reason);
    }
  }
}

function startProactiveTicketRenewal(entry: PoolEntry): void {
  if (entry.ticketRefreshTimer !== null) {
    clearInterval(entry.ticketRefreshTimer);
  }
  if (entry.ticketRefreshIntervalMs <= 0) return;
  entry.ticketRefreshTimer = setInterval(() => {
    if (entry.disposed) return;
    const activeSub = entry.subscribers.values().next().value;
    if (!activeSub) return;
    void activeSub
      .acquireTicket(entry.abortController.signal)
      .then((freshTicket) => {
        if (!entry.disposed && freshTicket) {
          entry.latestTicket = freshTicket;
        }
      })
      .catch(() => {});
  }, entry.ticketRefreshIntervalMs);
}

async function negotiateEntry(
  entry: PoolEntry,
  initialSub: SubscriberRecord,
  getIceServers?: () => RTCIceServer[]
): Promise<void> {
  try {
    const ticket = await initialSub.acquireTicket(entry.abortController.signal);
    if (entry.disposed) return;
    entry.latestTicket = ticket;

    const iceServers = getIceServers ? getIceServers() : [];
    const pc = new RTCPeerConnection({ iceServers });
    entry.pc = pc;
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });

    pc.oniceconnectionstatechange = () => {
      if (entry.disposed || !entry.pc) return;
      const state = pc.iceConnectionState;
      if (state === "connected" || state === "completed") {
        if (entry.iceDisconnectTimer !== null) {
          clearTimeout(entry.iceDisconnectTimer);
          entry.iceDisconnectTimer = null;
        }
        return;
      }
      if (state === "disconnected") {
        if (entry.iceDisconnectTimer === null) {
          entry.iceDisconnectTimer = setTimeout(() => {
            if (
              !entry.disposed &&
              entry.pc &&
              (entry.pc.iceConnectionState === "disconnected" ||
                entry.pc.iceConnectionState === "failed")
            ) {
              failEntry(entry, "WHEP ICE disconnected");
            }
          }, entry.iceDisconnectTimeoutMs);
        }
        return;
      }
      if (state === "failed") {
        failEntry(entry, "WHEP ICE failed");
      }
    };

    pc.ontrack = (event) => {
      if (entry.disposed) return;
      let stream = event.streams?.[0] ?? null;
      if (!stream && event.track && typeof MediaStream !== "undefined") {
        stream = entry.stream ?? new MediaStream();
        if (!stream.getTracks().includes(event.track)) {
          stream.addTrack(event.track);
        }
      }
      if (!stream) return;

      if (entry.mediaTimer !== null) {
        clearTimeout(entry.mediaTimer);
        entry.mediaTimer = null;
      }

      const isNewStream = entry.stream !== stream;
      entry.stream = stream;
      if (isNewStream) {
        for (const sub of Array.from(entry.subscribers)) {
          if (!sub.released) {
            sub.onStream(stream);
          }
        }
      }
    };

    const offer = await pc.createOffer();
    if (entry.disposed || !entry.pc) return;
    await pc.setLocalDescription(offer);
    if (entry.disposed || !entry.pc) return;

    const ticketParam = ticket ? `?ticket=${encodeURIComponent(ticket)}` : "";
    const whepUrl = `/stream/webrtc/${entry.streamPath}/whep${ticketParam}`;
    const res = await fetch(whepUrl, {
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: offer.sdp,
      signal: entry.abortController.signal,
    });

    const rawLocation = res.headers?.get?.("Location") ?? res.headers?.get?.("location") ?? null;
    const sessionUrl = res.ok ? normalizeWhepSessionUrl(rawLocation) : null;

    if (entry.disposed || !entry.pc) {
      if (sessionUrl) {
        disposeWhepSession(sessionUrl, entry.latestTicket || ticket);
      }
      return;
    }

    if (!res.ok) {
      throw new Error(`WHEP HTTP ${res.status}`);
    }

    entry.sessionUrl = sessionUrl;
    const answerSdp = await res.text();
    if (entry.disposed || !entry.pc) {
      if (entry.sessionUrl) {
        const sessionToDispose = entry.sessionUrl;
        entry.sessionUrl = null;
        disposeWhepSession(sessionToDispose, entry.latestTicket || ticket);
      }
      return;
    }

    await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
    if (entry.disposed) return;

    startProactiveTicketRenewal(entry);

    if (!entry.stream && entry.mediaTimeoutMs > 0) {
      entry.mediaTimer = setTimeout(() => {
        if (!entry.disposed && !entry.stream) {
          failEntry(entry, "WHEP media timeout");
        }
      }, entry.mediaTimeoutMs);
    }
  } catch (err: any) {
    if (entry.disposed || err?.name === "AbortError") return;
    const reason = err?.message || "WHEP negotiation failed";
    queueMicrotask(() => {
      failEntry(entry, reason);
    });
  }
}

/**
 * Subscribe a VideoPlayer instance to a ref-counted shared WHEP session keyed by `streamPath`.
 * Concurrent subscribers reuse the same in-flight negotiation, RTCPeerConnection, and MediaStream.
 */
export function subscribeSharedWhepStream(
  options: SharedWhepSubscribeOptions
): SharedWhepSubscription {
  const { streamPath } = options;
  const sub: SubscriberRecord = {
    acquireTicket: options.acquireTicket,
    onStream: options.onStream,
    onFallback: options.onFallback,
    released: false,
  };

  let entry = poolEntries.get(streamPath);
  if (!entry) {
    entry = {
      streamPath,
      subscribers: new Set([sub]),
      abortController: new AbortController(),
      pc: null,
      stream: null,
      sessionUrl: null,
      latestTicket: "",
      mediaTimer: null,
      iceDisconnectTimer: null,
      ticketRefreshTimer: null,
      disposed: false,
      iceDisconnectTimeoutMs:
        options.iceDisconnectTimeoutMs ?? DEFAULT_ICE_DISCONNECT_TIMEOUT_MS,
      mediaTimeoutMs: options.mediaTimeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS,
      ticketRefreshIntervalMs:
        options.ticketRefreshIntervalMs ?? DEFAULT_TICKET_REFRESH_INTERVAL_MS,
    };
    poolEntries.set(streamPath, entry);
    void negotiateEntry(entry, sub, options.getIceServers);
  } else {
    entry.subscribers.add(sub);
    if (entry.stream) {
      const existingStream = entry.stream;
      queueMicrotask(() => {
        if (!sub.released && !entry!.disposed && entry!.stream === existingStream) {
          sub.onStream(existingStream);
        }
      });
    }
  }

  return {
    release: () => {
      if (sub.released) return;
      sub.released = true;
      if (!entry) return;
      entry.subscribers.delete(sub);
      if (entry.subscribers.size === 0) {
        teardownEntry(entry);
      }
    },
  };
}

export function getSharedWhepPoolSubscriberCount(streamPath: string): number {
  return poolEntries.get(streamPath)?.subscribers.size ?? 0;
}

export function getSharedWhepPoolActiveStreamCount(): number {
  return poolEntries.size;
}

export function resetSharedWhepPool(): void {
  for (const entry of Array.from(poolEntries.values())) {
    for (const sub of entry.subscribers) {
      sub.released = true;
    }
    entry.subscribers.clear();
    teardownEntry(entry);
  }
  poolEntries.clear();
}

onAuthCleared(() => {
  resetSharedWhepPool();
});

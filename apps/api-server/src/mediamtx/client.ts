/**
 * Centralized MediaMTX API client with timeouts, configurable RTSP transport,
 * and unified secret management (Spec §6.4, B-M18, HIGH-18).
 */

export type RtspTransportMode = "tcp" | "udp";

export interface SyncMediaMtxOptions {
  customSource?: string;
  rtspTransport?: RtspTransportMode;
}

export function getMediaMtxAuthHeader(): string | null {
  const mediamtxSecret = process.env.MEDIAMTX_AUTH_SECRET;
  if (!mediamtxSecret) {
    console.error(
      "[MediaMTX Client] MEDIAMTX_AUTH_SECRET is not set; MediaMTX API sync is disabled. " +
        "Set it in the service environment."
    );
    return null;
  }
  return "Basic " + Buffer.from(`internal_reader:${mediamtxSecret}`).toString("base64");
}

export function getMediaMtxApiBaseUrl(): string {
  const host = process.env.MEDIAMTX_HOST || "mediamtx";
  const port = process.env.MEDIAMTX_API_PORT || 9997;
  return `http://${host}:${port}`;
}

async function resolveDefaultRtspTransport(): Promise<RtspTransportMode> {
  try {
    const { systemConfigStore } = await import("../config/store.js");
    const streaming = await systemConfigStore.getSection("camera_streaming");
    return streaming.defaultTransport === "udp" ? "udp" : "tcp";
  } catch {
    return "tcp";
  }
}

function isRtspProxySource(source: string): boolean {
  try {
    const host = new URL(source).hostname.toLowerCase();
    return host === "rtsp-proxy" || host === "vms-rtsp-proxy";
  } catch {
    return true;
  }
}

export async function syncCameraToMediaMTX(
  camId: number,
  options?: string | SyncMediaMtxOptions
): Promise<boolean> {
  if (!Number.isInteger(camId) || camId <= 0) return false;

  const baseUrl = getMediaMtxApiBaseUrl();
  const authHeader = getMediaMtxAuthHeader();
  if (!authHeader && process.env.NODE_ENV === "production") return false;

  const customSource = typeof options === "string" ? options : options?.customSource;
  const explicitTransport = typeof options === "object" ? options?.rtspTransport : undefined;
  const source = customSource?.trim() || `rtsp://rtsp-proxy:8555/cam${camId}`;

  // rtsp-proxy only frames RTP over TCP interleaved channels; never negotiate UDP on that hop.
  const resolvedTransport: RtspTransportMode = isRtspProxySource(source)
    ? "tcp"
    : explicitTransport === "udp" || explicitTransport === "tcp"
      ? explicitTransport
      : await resolveDefaultRtspTransport();

  const body = JSON.stringify({
    source,
    sourceOnDemand: false,
    rtspTransport: resolvedTransport,
  });

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (authHeader) {
    headers["Authorization"] = authHeader;
  }

  try {
    const checkHeaders: Record<string, string> = {};
    if (authHeader) checkHeaders["Authorization"] = authHeader;
    const checkRes = await fetch(`${baseUrl}/v3/config/paths/get/cam${camId}`, {
      headers: checkHeaders,
      signal: AbortSignal.timeout(5000),
    });

    if (checkRes.ok) {
      const existing = (await checkRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (
        existing &&
        existing.source === source &&
        existing.sourceOnDemand === false &&
        existing.rtspTransport === resolvedTransport
      ) {
        return true;
      }
      const patchRes = await fetch(`${baseUrl}/v3/config/paths/patch/cam${camId}`, {
        method: "PATCH",
        headers,
        body,
        signal: AbortSignal.timeout(5000),
      });
      return patchRes.ok;
    } else {
      const addRes = await fetch(`${baseUrl}/v3/config/paths/add/cam${camId}`, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(5000),
      });
      return addRes.ok;
    }
  } catch (err: any) {
    console.warn(`[MediaMTX Client] Could not sync camera ${camId}: ${err.message}`);
    return false;
  }
}

export async function removeCameraFromMediaMTX(camId: number): Promise<boolean> {
  const baseUrl = getMediaMtxApiBaseUrl();
  const authHeader = getMediaMtxAuthHeader();
  if (!authHeader && process.env.NODE_ENV === "production") return false;

  const headers: Record<string, string> = {};
  if (authHeader) {
    headers["Authorization"] = authHeader;
  }

  try {
    const res = await fetch(`${baseUrl}/v3/config/paths/delete/cam${camId}`, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch (err: any) {
    console.warn(`[MediaMTX Client] Could not delete camera ${camId}: ${err.message}`);
    return false;
  }
}


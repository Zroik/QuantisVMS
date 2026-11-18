import crypto from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { assertSafeOutboundUrl, isBlockedHostname } from "../security/outbound-guard.js";

export interface OnvifCapabilities {
  device: string;
  media?: string;
  imaging?: string;
  ptz?: string;
  events?: string;
}

export interface OnvifProfile {
  token: string;
  name: string;
  videoSourceToken?: string;
  width?: number;
  height?: number;
  streamUri?: string;
}

export interface OnvifImagingSettings {
  brightness?: number;
  colorSaturation?: number;
  contrast?: number;
  sharpness?: number;
  irCutFilter?: "AUTO" | "ON" | "OFF";
  wdr?: boolean;
}

const MAX_SOAP_RESPONSE_BYTES = 512 * 1024;
const ALLOWED_IR_CUT_MODES = new Set(["AUTO", "ON", "OFF"]);

const safeXmlParser = new XMLParser({
  processEntities: false,
  htmlEntities: false,
  removeNSPrefix: true,
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  trimValues: true,
});

export function parseSafeSoapXml(xml: string): Record<string, any> {
  if (Buffer.byteLength(xml, "utf8") > MAX_SOAP_RESPONSE_BYTES) {
    throw new Error(`SOAP XML exceeds ${MAX_SOAP_RESPONSE_BYTES} bytes limit`);
  }
  const parsed = safeXmlParser.parse(xml);
  return parsed && typeof parsed === "object" ? parsed : {};
}

export async function readResponseTextBounded(
  res: Response,
  maxBytes = MAX_SOAP_RESPONSE_BYTES
): Promise<string> {
  if (!res.body) {
    const fallback = await res.text();
    if (Buffer.byteLength(fallback, "utf8") > maxBytes) {
      throw new Error(`Response exceeded ${maxBytes} bytes`);
    }
    return fallback;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`ONVIF response exceeded maximum size (${maxBytes} bytes)`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString("utf8");
}

function findFirstTag(node: any, targetKeyLower: string): any {
  if (!node || typeof node !== "object") return undefined;
  for (const [k, v] of Object.entries(node)) {
    if (k.toLowerCase() === targetKeyLower) return v;
  }
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) {
      for (const item of v) {
        const found = findFirstTag(item, targetKeyLower);
        if (found !== undefined) return found;
      }
    } else if (v && typeof v === "object") {
      const found = findFirstTag(v, targetKeyLower);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function textOf(val: unknown): string | undefined {
  if (typeof val === "string") return val.trim();
  if (typeof val === "number") return String(val);
  if (val && typeof val === "object" && "#text" in (val as any)) {
    return String((val as any)["#text"]).trim();
  }
  return undefined;
}

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

export async function getClockOffset(deviceServiceUrl: string): Promise<number> {
  const { url: safeUrl } = await assertSafeOutboundUrl(deviceServiceUrl, {
    allowedProtocols: ["http:", "https:"],
  });

  const soap = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  <s:Body><GetSystemDateAndTime xmlns="http://www.onvif.org/ver10/device/wsdl"/></s:Body>
</s:Envelope>`;

  try {
    const res = await fetch(safeUrl.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/soap+xml; charset=utf-8" },
      body: soap,
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    const xml = await readResponseTextBounded(res);
    const doc = parseSafeSoapXml(xml);
    const utcNode = findFirstTag(doc, "utcdatetime") ?? doc;
    const dateNode = findFirstTag(utcNode, "date");
    const timeNode = findFirstTag(utcNode, "time");

    const year = Number(textOf(findFirstTag(dateNode, "year")));
    const month = Number(textOf(findFirstTag(dateNode, "month")));
    const day = Number(textOf(findFirstTag(dateNode, "day")));
    const hour = Number(textOf(findFirstTag(timeNode, "hour")));
    const minute = Number(textOf(findFirstTag(timeNode, "minute")));
    const second = Number(textOf(findFirstTag(timeNode, "second")));

    if (
      [year, month, day, hour, minute, second].every((n) => Number.isInteger(n) && n >= 0) &&
      year >= 1970 &&
      month >= 1 &&
      month <= 12
    ) {
      const camDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
      return camDate.getTime() - Date.now();
    }
  } catch {
    // Fallback to local system clock if camera omits UTCDateTime
  }
  return 0;
}

export function escapeXml(unsafe: string): string {
  return String(unsafe)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildWsSecurityHeader(username?: string, password?: string, offsetMs = 0): string {
  if (!username) return "";
  const safePass = password || "";
  const nonceBuf = crypto.randomBytes(16);
  const safeOffset = Number.isFinite(offsetMs) ? offsetMs : 0;
  const createdDate = new Date(Date.now() + safeOffset);
  const created = createdDate.toISOString().replace(/\.\d{3}Z$/, "Z");

  const sha = crypto.createHash("sha1");
  sha.update(
    Buffer.concat([nonceBuf, Buffer.from(created, "utf8"), Buffer.from(safePass, "utf8")])
  );
  const passwordDigest = sha.digest("base64");
  const nonceB64 = nonceBuf.toString("base64");

  return `<s:Header>
    <wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">
      <wsse:UsernameToken>
        <wsse:Username>${escapeXml(username)}</wsse:Username>
        <wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${passwordDigest}</wsse:Password>
        <wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonceB64}</wsse:Nonce>
        <wsu:Created>${created}</wsu:Created>
      </wsse:UsernameToken>
    </wsse:Security>
  </s:Header>`;
}

/**
 * Rewrites camera-reported localhost / 0.0.0.0 XAddr hostnames to the camera's
 * verified IP and rejects redirects to blocked or mismatched hosts.
 */
export function sanitizeXAddr(reportedUrl: string, actualIp: string): string {
  try {
    const parsed = new URL(reportedUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Unsupported XAddr protocol");
    }
    const cleanExpected = String(actualIp || "").trim().replace(/^\[|\]$/g, "");
    if (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "0.0.0.0" ||
      parsed.hostname === "[::1]"
    ) {
      if (!cleanExpected || isBlockedHostname(cleanExpected)) {
        throw new Error("Blocked fallback camera IP");
      }
      parsed.hostname = cleanExpected.includes(":") ? `[${cleanExpected}]` : cleanExpected;
      return parsed.toString();
    }
    if (isBlockedHostname(parsed.hostname)) {
      throw new Error("Blocked XAddr host");
    }
    return parsed.toString();
  } catch {
    throw new Error("Invalid ONVIF XAddr URL");
  }
}

async function resolvePinnedServiceXAddr(
  candidateUrl: string | undefined,
  pinnedCameraIp: string
): Promise<string | undefined> {
  if (!candidateUrl) return undefined;
  try {
    const rewritten = sanitizeXAddr(candidateUrl, pinnedCameraIp);
    const { url } = await assertSafeOutboundUrl(rewritten, {
      allowedProtocols: ["http:", "https:"],
      pinHostIp: pinnedCameraIp,
    });
    return url.toString();
  } catch {
    return undefined;
  }
}

export async function getCapabilities(
  deviceServiceUrl: string,
  username?: string,
  password?: string,
  offsetMs = 0
): Promise<OnvifCapabilities> {
  const { url: safeDeviceUrl, resolvedIps } = await assertSafeOutboundUrl(deviceServiceUrl, {
    allowedProtocols: ["http:", "https:"],
  });
  const pinnedIp = resolvedIps[0]!;

  const soap = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  ${buildWsSecurityHeader(username, password, offsetMs)}
  <s:Body><GetCapabilities xmlns="http://www.onvif.org/ver10/device/wsdl"><Category>All</Category></GetCapabilities></s:Body>
</s:Envelope>`;

  const res = await fetch(safeDeviceUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/soap+xml; charset=utf-8" },
    body: soap,
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });

  if (!res.ok) {
    throw new Error(`GetCapabilities failed with HTTP ${res.status}`);
  }

  const xml = await readResponseTextBounded(res);
  const doc = parseSafeSoapXml(xml);
  const capsNode = findFirstTag(doc, "capabilities") ?? doc;

  const extractServiceXAddr = (serviceName: string): string | undefined => {
    const svcNode = findFirstTag(capsNode, serviceName.toLowerCase());
    if (!svcNode || typeof svcNode !== "object") return undefined;
    return textOf(findFirstTag(svcNode, "xaddr"));
  };

  const [media, imaging, ptz, events] = await Promise.all([
    resolvePinnedServiceXAddr(extractServiceXAddr("Media"), pinnedIp),
    resolvePinnedServiceXAddr(extractServiceXAddr("Imaging"), pinnedIp),
    resolvePinnedServiceXAddr(extractServiceXAddr("PTZ"), pinnedIp),
    resolvePinnedServiceXAddr(extractServiceXAddr("Events"), pinnedIp),
  ]);

  return {
    device: safeDeviceUrl.toString(),
    media,
    imaging,
    ptz,
    events,
  };
}

export async function getProfiles(
  mediaUrl: string,
  username?: string,
  password?: string,
  offsetMs = 0
): Promise<OnvifProfile[]> {
  const { url: safeMediaUrl } = await assertSafeOutboundUrl(mediaUrl, {
    allowedProtocols: ["http:", "https:"],
  });

  const soap = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  ${buildWsSecurityHeader(username, password, offsetMs)}
  <s:Body><GetProfiles xmlns="http://www.onvif.org/ver10/media/wsdl"/></s:Body>
</s:Envelope>`;

  const res = await fetch(safeMediaUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/soap+xml; charset=utf-8" },
    body: soap,
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });

  if (!res.ok) {
    throw new Error(`GetProfiles failed with HTTP ${res.status}`);
  }

  const xml = await readResponseTextBounded(res);
  const doc = parseSafeSoapXml(xml);
  const respNode = findFirstTag(doc, "getprofilesresponse") ?? doc;
  const rawProfiles = asArray(findFirstTag(respNode, "profiles"));

  const profiles: OnvifProfile[] = [];
  for (const p of rawProfiles) {
    if (!p || typeof p !== "object") continue;
    const token = textOf(p["@_token"]);
    if (!token) continue;
    const name = textOf(findFirstTag(p, "name")) || token;
    const vsCfg = findFirstTag(p, "videosourceconfiguration");
    const videoSourceToken = textOf(findFirstTag(vsCfg, "sourcetoken"));
    const veCfg = findFirstTag(p, "videoencoderconfiguration");
    const resNode = findFirstTag(veCfg, "resolution");
    const widthRaw = Number(textOf(findFirstTag(resNode, "width")));
    const heightRaw = Number(textOf(findFirstTag(resNode, "height")));

    profiles.push({
      token,
      name,
      videoSourceToken,
      width: Number.isInteger(widthRaw) && widthRaw > 0 ? widthRaw : undefined,
      height: Number.isInteger(heightRaw) && heightRaw > 0 ? heightRaw : undefined,
    });
  }

  return profiles;
}

export async function getStreamUri(
  mediaUrl: string,
  profileToken: string,
  username?: string,
  password?: string,
  offsetMs = 0
): Promise<string | null> {
  const { url: safeMediaUrl, resolvedIps } = await assertSafeOutboundUrl(mediaUrl, {
    allowedProtocols: ["http:", "https:"],
  });
  const pinnedIp = resolvedIps[0]!;

  const soap = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  ${buildWsSecurityHeader(username, password, offsetMs)}
  <s:Body>
    <GetStreamUri xmlns="http://www.onvif.org/ver10/media/wsdl">
      <StreamSetup>
        <Stream xmlns="http://www.onvif.org/ver10/schema">RTP-Unicast</Stream>
        <Transport xmlns="http://www.onvif.org/ver10/schema">
          <Protocol>RTSP</Protocol>
        </Transport>
      </StreamSetup>
      <ProfileToken>${escapeXml(profileToken)}</ProfileToken>
    </GetStreamUri>
  </s:Body>
</s:Envelope>`;

  const res = await fetch(safeMediaUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/soap+xml; charset=utf-8" },
    body: soap,
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });

  if (!res.ok) {
    return null;
  }

  const xml = await readResponseTextBounded(res);
  const doc = parseSafeSoapXml(xml);
  const mediaUriNode = findFirstTag(doc, "mediauri") ?? doc;
  const rawUri = textOf(findFirstTag(mediaUriNode, "uri"));
  if (!rawUri) return null;

  let streamUri = rawUri.replace(/&amp;/g, "&");
  try {
    const parsedStream = new URL(streamUri);
    if (
      parsedStream.hostname === "localhost" ||
      parsedStream.hostname === "127.0.0.1" ||
      parsedStream.hostname === "0.0.0.0"
    ) {
      parsedStream.hostname = pinnedIp;
      streamUri = parsedStream.toString();
    }
    await assertSafeOutboundUrl(streamUri, {
      allowedProtocols: ["rtsp:", "rtsps:"],
      pinHostIp: pinnedIp,
    });
  } catch {
    return null;
  }

  if (username) {
    try {
      const parsed = new URL(streamUri);
      if (!parsed.username) {
        parsed.username = encodeURIComponent(username);
        if (password) {
          parsed.password = encodeURIComponent(password);
        }
        streamUri = parsed.toString();
      }
    } catch {
      return null;
    }
  }

  return streamUri;
}

export async function getImagingSettings(
  imagingUrl: string,
  videoSourceToken: string,
  username?: string,
  password?: string,
  offsetMs = 0
): Promise<OnvifImagingSettings> {
  const { url: safeImagingUrl } = await assertSafeOutboundUrl(imagingUrl, {
    allowedProtocols: ["http:", "https:"],
  });

  const soap = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  ${buildWsSecurityHeader(username, password, offsetMs)}
  <s:Body>
    <GetImagingSettings xmlns="http://www.onvif.org/ver20/imaging/wsdl">
      <VideoSourceToken>${escapeXml(videoSourceToken)}</VideoSourceToken>
    </GetImagingSettings>
  </s:Body>
</s:Envelope>`;

  const res = await fetch(safeImagingUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/soap+xml; charset=utf-8" },
    body: soap,
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });

  if (!res.ok) {
    throw new Error(`GetImagingSettings failed with HTTP ${res.status}`);
  }

  const xml = await readResponseTextBounded(res);
  const doc = parseSafeSoapXml(xml);
  const imgNode = findFirstTag(doc, "imagingsettings") ?? doc;

  const parseNum = (tag: string): number | undefined => {
    const raw = textOf(findFirstTag(imgNode, tag.toLowerCase()));
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };

  const irRaw = textOf(findFirstTag(imgNode, "ircutfilter"))?.toUpperCase();
  const irCutFilter =
    irRaw && ALLOWED_IR_CUT_MODES.has(irRaw) ? (irRaw as "AUTO" | "ON" | "OFF") : undefined;

  const wdrNode = findFirstTag(imgNode, "widedynamicrange");
  const wdrMode = textOf(findFirstTag(wdrNode, "mode"))?.toUpperCase();
  const wdr = wdrMode ? wdrMode === "ON" : undefined;

  return {
    brightness: parseNum("brightness"),
    colorSaturation: parseNum("colorsaturation"),
    contrast: parseNum("contrast"),
    sharpness: parseNum("sharpness"),
    irCutFilter,
    wdr,
  };
}

export async function setImagingSettings(
  imagingUrl: string,
  videoSourceToken: string,
  settings: OnvifImagingSettings,
  username?: string,
  password?: string,
  offsetMs = 0
): Promise<boolean> {
  const { url: safeImagingUrl } = await assertSafeOutboundUrl(imagingUrl, {
    allowedProtocols: ["http:", "https:"],
  });

  const clampFinite = (val: number | undefined): number | undefined => {
    if (val === undefined) return undefined;
    if (!Number.isFinite(val)) throw new Error("Invalid numeric imaging value");
    return Math.max(0, Math.min(100, val));
  };

  let settingsXml = "";
  const b = clampFinite(settings.brightness);
  const s = clampFinite(settings.colorSaturation);
  const c = clampFinite(settings.contrast);
  const sh = clampFinite(settings.sharpness);

  if (b !== undefined) settingsXml += `<tt:Brightness>${b}</tt:Brightness>`;
  if (s !== undefined) settingsXml += `<tt:ColorSaturation>${s}</tt:ColorSaturation>`;
  if (c !== undefined) settingsXml += `<tt:Contrast>${c}</tt:Contrast>`;
  if (sh !== undefined) settingsXml += `<tt:Sharpness>${sh}</tt:Sharpness>`;

  if (settings.irCutFilter !== undefined) {
    const mode = String(settings.irCutFilter).toUpperCase();
    if (!ALLOWED_IR_CUT_MODES.has(mode)) {
      throw new Error(`Invalid irCutFilter mode: ${mode}`);
    }
    settingsXml += `<tt:IrCutFilter>${mode}</tt:IrCutFilter>`;
  }
  if (settings.wdr !== undefined) {
    settingsXml += `<tt:WideDynamicRange><tt:Mode>${settings.wdr ? "ON" : "OFF"}</tt:Mode></tt:WideDynamicRange>`;
  }

  const soap = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tt="http://www.onvif.org/ver10/schema">
  ${buildWsSecurityHeader(username, password, offsetMs)}
  <s:Body>
    <SetImagingSettings xmlns="http://www.onvif.org/ver20/imaging/wsdl">
      <VideoSourceToken>${escapeXml(videoSourceToken)}</VideoSourceToken>
      <ImagingSettings>${settingsXml}</ImagingSettings>
      <ForcePersistence>true</ForcePersistence>
    </SetImagingSettings>
  </s:Body>
</s:Envelope>`;

  const res = await fetch(safeImagingUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/soap+xml; charset=utf-8" },
    body: soap,
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });

  return res.ok;
}

export async function continuousMove(
  ptzUrl: string,
  profileToken: string,
  velocity: { x?: number; y?: number; zoom?: number },
  username?: string,
  password?: string,
  offsetMs = 0
): Promise<boolean> {
  const { url: safePtzUrl } = await assertSafeOutboundUrl(ptzUrl, {
    allowedProtocols: ["http:", "https:"],
  });

  const safeVec = (val: number | undefined): number => {
    if (val === undefined) return 0;
    if (!Number.isFinite(val)) throw new Error("Invalid PTZ velocity parameter");
    return Math.max(-1, Math.min(1, val));
  };

  const panTiltXml =
    velocity.x !== undefined || velocity.y !== undefined
      ? `<tt:PanTilt x="${safeVec(velocity.x)}" y="${safeVec(velocity.y)}"/>`
      : "";
  const zoomXml =
    velocity.zoom !== undefined ? `<tt:Zoom x="${safeVec(velocity.zoom)}"/>` : "";

  const soap = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tt="http://www.onvif.org/ver10/schema">
  ${buildWsSecurityHeader(username, password, offsetMs)}
  <s:Body>
    <ContinuousMove xmlns="http://www.onvif.org/ver20/ptz/wsdl">
      <ProfileToken>${escapeXml(profileToken)}</ProfileToken>
      <Velocity>
        ${panTiltXml}
        ${zoomXml}
      </Velocity>
    </ContinuousMove>
  </s:Body>
</s:Envelope>`;

  const res = await fetch(safePtzUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/soap+xml; charset=utf-8" },
    body: soap,
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  });

  return res.ok;
}

export async function stopMove(
  ptzUrl: string,
  profileToken: string,
  username?: string,
  password?: string,
  offsetMs = 0
): Promise<boolean> {
  const { url: safePtzUrl } = await assertSafeOutboundUrl(ptzUrl, {
    allowedProtocols: ["http:", "https:"],
  });

  const soap = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  ${buildWsSecurityHeader(username, password, offsetMs)}
  <s:Body>
    <Stop xmlns="http://www.onvif.org/ver20/ptz/wsdl">
      <ProfileToken>${escapeXml(profileToken)}</ProfileToken>
      <PanTilt>true</PanTilt>
      <Zoom>true</Zoom>
    </Stop>
  </s:Body>
</s:Envelope>`;

  const res = await fetch(safePtzUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/soap+xml; charset=utf-8" },
    body: soap,
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  });

  return res.ok;
}

export async function rebootCamera(
  deviceServiceUrl: string,
  username?: string,
  password?: string,
  offsetMs = 0
): Promise<boolean> {
  const { url: safeDeviceUrl } = await assertSafeOutboundUrl(deviceServiceUrl, {
    allowedProtocols: ["http:", "https:"],
  });

  const soap = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  ${buildWsSecurityHeader(username, password, offsetMs)}
  <s:Body>
    <SystemReboot xmlns="http://www.onvif.org/ver10/device/wsdl"/>
  </s:Body>
</s:Envelope>`;

  const res = await fetch(safeDeviceUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/soap+xml; charset=utf-8" },
    body: soap,
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });

  return res.ok;
}

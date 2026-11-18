import dgram from "node:dgram";
import { assertSafeOutboundUrl, type DnsResolver } from "../security/outbound-guard.js";

const NTP_EPOCH_DELTA_SEC = 2_208_988_800;

export interface NtpProbeResult {
  reachable: boolean;
  host: string;
  resolvedIp: string;
  stratum: number;
  offsetMs: number;
  rttMs: number;
  serverUtcIso: string;
}

export interface ParsedSntpPacket {
  stratum: number;
  offsetMs: number;
  rttMs: number;
  serverUtcIso: string;
}

export function parseSntpResponsePacket(msg: Buffer, t1Ms: number, t4Ms: number): ParsedSntpPacket {
  if (msg.length < 48) {
    throw new Error("Truncated SNTP packet (< 48 bytes)");
  }

  const stratum = msg.readUInt8(1);
  if (stratum === 0 || stratum > 15) {
    throw new Error(`Unsynchronized or Kiss-o'-Death NTP stratum (${stratum})`);
  }

  const txSec = msg.readUInt32BE(40) - NTP_EPOCH_DELTA_SEC;
  const txFrac = msg.readUInt32BE(44);
  const serverTxMs = txSec * 1000 + Math.round((txFrac * 1000) / 0x1_0000_0000);
  const rttMs = Math.max(0, t4Ms - t1Ms);
  const midpointMs = t1Ms + rttMs / 2;
  const offsetMs = Math.round(serverTxMs - midpointMs);

  return {
    stratum,
    offsetMs,
    rttMs,
    serverUtcIso: new Date(serverTxMs).toISOString(),
  };
}

export async function probeSntpOffset(
  host: string,
  options: { timeoutMs?: number; port?: number; resolver?: DnsResolver } = {}
): Promise<NtpProbeResult> {
  const cleanHost = String(host || "").trim();
  if (!cleanHost) {
    throw new Error("NTP server host is required");
  }

  const { resolvedIps } = await assertSafeOutboundUrl(`http://${cleanHost}`, {
    allowedProtocols: ["http:"],
    resolver: options.resolver,
  });
  const targetIp = resolvedIps[0]!;
  const family = targetIp.includes(":") ? "udp6" : "udp4";
  const timeoutMs = options.timeoutMs ?? 3500;
  const ntpPort = options.port ?? 123;

  return new Promise<NtpProbeResult>((resolve, reject) => {
    const socket = dgram.createSocket(family);
    const reqBuf = Buffer.alloc(48, 0);
    reqBuf[0] = 0x23; // LI = 0, VN = 4, Mode = 3 (Client)
    const t1Ms = Date.now();
    let settled = false;

    const closeSafe = () => {
      try {
        socket.close();
      } catch {}
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      closeSafe();
      reject(new Error(`SNTP timeout after ${timeoutMs}ms contacting ${cleanHost}`));
    }, timeoutMs);
    timer.unref?.();

    socket.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeSafe();
      reject(err);
    });

    socket.once("message", (msg) => {
      if (settled) return;
      settled = true;
      const t4Ms = Date.now();
      clearTimeout(timer);
      closeSafe();

      try {
        const parsed = parseSntpResponsePacket(msg, t1Ms, t4Ms);
        resolve({
          reachable: true,
          host: cleanHost,
          resolvedIp: targetIp,
          ...parsed,
        });
      } catch (err) {
        reject(err);
      }
    });

    socket.send(reqBuf, 0, 48, ntpPort, targetIp, (err) => {
      if (err && !settled) {
        settled = true;
        clearTimeout(timer);
        closeSafe();
        reject(err);
      }
    });
  });
}

import dns from "node:dns/promises";
import net from "node:net";
import { normalizeRtspUrlAuthority } from "../crypto/credentials.js";

export interface DnsAddress {
  address: string;
  family: 4 | 6;
}

export type DnsResolver = (hostname: string) => Promise<DnsAddress[]>;

const INTERNAL_SERVICE_HOSTS = new Set([
  "localhost",
  "mysql",
  "vms-mysql",
  "redis",
  "vms-redis",
  "mediamtx",
  "vms-mediamtx",
  "api-server",
  "vms-api-server",
  "rtsp-proxy",
  "vms-rtsp-proxy",
  "recorder",
  "vms-recorder",
  "transcode-worker",
  "vms-transcode-worker",
  "ai-vision-worker",
  "vms-ai-vision-worker",
  "web-dashboard",
  "vms-web-dashboard",
  "metadata",
  "metadata.google.internal",
  "host.docker.internal",
]);

const BLOCKED_SUBNETS = new net.BlockList();
BLOCKED_SUBNETS.addSubnet("0.0.0.0", 8, "ipv4");
BLOCKED_SUBNETS.addSubnet("127.0.0.0", 8, "ipv4");
BLOCKED_SUBNETS.addSubnet("169.254.0.0", 16, "ipv4");
BLOCKED_SUBNETS.addAddress("100.100.100.200", "ipv4");
BLOCKED_SUBNETS.addAddress("::", "ipv6");
BLOCKED_SUBNETS.addAddress("::1", "ipv6");
BLOCKED_SUBNETS.addSubnet("fe80::", 10, "ipv6");
BLOCKED_SUBNETS.addAddress("fd00:ec2::254", "ipv6");

function extractMappedIpv4(cleaned: string): string | null {
  if (!cleaned.startsWith("::ffff:")) return null;
  const rest = cleaned.slice(7);
  if (net.isIPv4(rest)) return rest;
  const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!hexMatch) return null;
  const hi = parseInt(hexMatch[1]!, 16);
  const lo = parseInt(hexMatch[2]!, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const cleaned = String(rawIp || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!cleaned) return true;
  const mappedV4 = extractMappedIpv4(cleaned);
  if (mappedV4) {
    return BLOCKED_SUBNETS.check(mappedV4, "ipv4");
  }
  const family = net.isIP(cleaned);
  if (family === 4) return BLOCKED_SUBNETS.check(cleaned, "ipv4");
  if (family === 6) return BLOCKED_SUBNETS.check(cleaned, "ipv6");
  return true;
}

export function isBlockedHostname(rawHost: string): boolean {
  const host = String(rawHost || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (INTERNAL_SERVICE_HOSTS.has(host) || host.endsWith(".internal") || host.endsWith(".localhost")) {
    return true;
  }
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }
  if (/^(?:\d+|0x[0-9a-f]+)(?:\.(?:\d+|0x[0-9a-f]+)){1,3}$/i.test(host) && !net.isIPv4(host)) {
    return true;
  }
  if (net.isIP(host) || host.startsWith("::ffff:")) {
    return isBlockedIpAddress(host);
  }
  return false;
}

const defaultResolver: DnsResolver = async (hostname) => {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
};

let activeDnsResolver: DnsResolver = defaultResolver;

export function setDefaultDnsResolver(resolver: DnsResolver | null): void {
  activeDnsResolver = resolver ?? defaultResolver;
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  options: {
    allowedProtocols: string[];
    pinHostIp?: string;
    resolver?: DnsResolver;
  }
): Promise<{ url: URL; resolvedIps: string[] }> {
  const trimmed = String(rawUrl || "").trim();
  const normalizedInput = /^rtsps?:\/\//i.test(trimmed)
    ? normalizeRtspUrlAuthority(trimmed)
    : trimmed;

  let parsed: URL;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    throw new Error("Malformed URL");
  }

  if (!options.allowedProtocols.includes(parsed.protocol)) {
    throw new Error(`Unsupported protocol: ${parsed.protocol}`);
  }

  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || isBlockedHostname(host)) {
    throw new Error(`Blocked outbound host: ${host || "<empty>"}`);
  }

  let resolvedIps: string[];
  if (net.isIP(host)) {
    resolvedIps = [host];
  } else {
    const resolve = options.resolver ?? activeDnsResolver;
    const records = await resolve(host);
    if (records.length === 0) {
      throw new Error(`Unable to resolve host: ${host}`);
    }
    resolvedIps = records.map((r) => r.address);
  }

  for (const ip of resolvedIps) {
    if (isBlockedIpAddress(ip)) {
      throw new Error(`Outbound target resolves to blocked address: ${ip}`);
    }
    if (options.pinHostIp && ip !== options.pinHostIp) {
      throw new Error(`ONVIF XAddr IP (${ip}) diverges from camera IP (${options.pinHostIp})`);
    }
  }

  return { url: parsed, resolvedIps };
}

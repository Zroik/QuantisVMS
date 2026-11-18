import { assertSafeOutboundUrl, isBlockedHostname } from "./outbound-guard.js";

export function isBlockedOutboundHost(host: string): boolean {
  return isBlockedHostname(host);
}

export async function assertAllowedOutboundUrl(
  rawUrl: string,
  allowedProtocols: string[] = ["http:", "https:"]
): Promise<void> {
  await assertSafeOutboundUrl(rawUrl, { allowedProtocols });
}

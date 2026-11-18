import { describe, it, expect } from "vitest";
import {
  assertSafeOutboundUrl,
  isBlockedHostname,
  isBlockedIpAddress,
  type DnsResolver,
} from "./outbound-guard.js";

describe("OutboundNetworkGuard SSRF & DNS-Rebinding Protection (CRIT-03 / HIGH-05)", () => {
  it("blocks loopback, unspecified, link-local, metadata, and IPv4-mapped IPv6 addresses", async () => {
    const blockedUrls = [
      "http://127.0.0.1:8080/onvif/device_service",
      "http://127.0.0.2:8080/onvif/device_service",
      "http://0.0.0.0:8080/onvif/device_service",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.100.100.200/latest/meta-data/",
      "http://[::1]:8080/onvif/device_service",
      "http://[::ffff:127.0.0.1]:8080/onvif/device_service",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[fe80::1]:8080/onvif/device_service",
      "http://[fd00:ec2::254]/latest/meta-data/",
    ];

    for (const url of blockedUrls) {
      await expect(
        assertSafeOutboundUrl(url, { allowedProtocols: ["http:", "https:"] })
      ).rejects.toThrow(/Blocked outbound host|blocked address/);
    }
  });

  it("blocks numeric, hex, and octal IPv4 forms plus Docker internal service hostnames", async () => {
    expect(isBlockedHostname("2130706433")).toBe(true);
    expect(isBlockedHostname("0x7f000001")).toBe(true);
    expect(isBlockedHostname("0177.0.0.1")).toBe(true);
    expect(isBlockedHostname("mediamtx")).toBe(true);
    expect(isBlockedHostname("redis")).toBe(true);
    expect(isBlockedHostname("mysql")).toBe(true);
    expect(isBlockedHostname("host.docker.internal")).toBe(true);
    expect(isBlockedHostname("metadata.google.internal")).toBe(true);
    expect(isBlockedIpAddress("::ffff:7f00:1")).toBe(true);

    await expect(
      assertSafeOutboundUrl("rtsp://2130706433:554/live", {
        allowedProtocols: ["rtsp:", "rtsps:"],
      })
    ).rejects.toThrow();

    await expect(
      assertSafeOutboundUrl("rtsp://mediamtx:8554/cam1", {
        allowedProtocols: ["rtsp:", "rtsps:"],
      })
    ).rejects.toThrow(/Blocked outbound host/);
  });

  it("defeats DNS rebinding when a domain resolves to loopback or IPv4-mapped loopback", async () => {
    const rebindingV4: DnsResolver = async () => [{ address: "127.0.0.2", family: 4 }];
    const rebindingV6: DnsResolver = async () => [{ address: "::ffff:127.0.0.1", family: 6 }];

    await expect(
      assertSafeOutboundUrl("rtsp://rebind-cam.example.com:554/live", {
        allowedProtocols: ["rtsp:", "rtsps:"],
        resolver: rebindingV4,
      })
    ).rejects.toThrow(/blocked address/);

    await expect(
      assertSafeOutboundUrl("http://rebind-onvif.example.com/onvif/device_service", {
        allowedProtocols: ["http:", "https:"],
        resolver: rebindingV6,
      })
    ).rejects.toThrow(/blocked address/);
  });

  it("enforces pinHostIp so rogue ONVIF XAddrs cannot redirect to another LAN host", async () => {
    await expect(
      assertSafeOutboundUrl("http://192.168.1.99:8000/onvif/ptz_service", {
        allowedProtocols: ["http:", "https:"],
        pinHostIp: "192.168.1.50",
      })
    ).rejects.toThrow(/diverges from camera IP/);

    const ok = await assertSafeOutboundUrl("http://192.168.1.50:8000/onvif/ptz_service", {
      allowedProtocols: ["http:", "https:"],
      pinHostIp: "192.168.1.50",
    });
    expect(ok.resolvedIps).toEqual(["192.168.1.50"]);
  });

  it("accepts valid LAN RTSP URLs with '#', '?', and '@' in credentials while blocking loopback", async () => {
    const ok = await assertSafeOutboundUrl(
      "rtsp://admin:pa@ss#123?x=1@192.168.1.50:554/Streaming/Channels/101?transportmode=unicast",
      { allowedProtocols: ["rtsp:", "rtsps:"] }
    );
    expect(ok.resolvedIps).toEqual(["192.168.1.50"]);

    await expect(
      assertSafeOutboundUrl("rtsp://admin:pa@ss#123@127.0.0.1:554/live", {
        allowedProtocols: ["rtsp:", "rtsps:"],
      })
    ).rejects.toThrow(/Blocked outbound host/);
  });
});

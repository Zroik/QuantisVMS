import { describe, it, expect } from "vitest";
import {
  encryptRtspUrl,
  decryptRtspUrl,
  maskRtspUrl,
  extractRtspHost,
  deriveCredentialKey,
} from "./credentials.js";

describe("RTSP Credentials Security (Spec §10 item 6, Gate G3.3)", () => {
  // 32-byte key encoded in Base64
  const testKeyBase64 = Buffer.from("01234567890123456789012345678901").toString("base64");
  const testKey = deriveCredentialKey(testKeyBase64);

  const rawUrl = "rtsp://admin:SecretPassword123%40@192.168.1.100:554/Streaming/Channels/101";

  it("encrypts and decrypts RTSP URL with AES-256-GCM reversibly", () => {
    const encrypted = encryptRtspUrl(rawUrl, testKey);
    expect(Buffer.isBuffer(encrypted)).toBe(true);
    // IV (12) + Tag (16) + Ciphertext (> 0)
    expect(encrypted.length).toBeGreaterThan(28);

    // Verify ciphertext does not contain plaintext password
    expect(encrypted.toString("utf-8")).not.toContain("SecretPassword123");
    expect(encrypted.toString("utf-8")).not.toContain("admin");

    // Decrypt and verify exact match
    const decrypted = decryptRtspUrl(encrypted, testKey);
    expect(decrypted).toBe(rawUrl);
  });

  it("produces different ciphertexts for the same plaintext due to random IV", () => {
    const enc1 = encryptRtspUrl(rawUrl, testKey);
    const enc2 = encryptRtspUrl(rawUrl, testKey);
    expect(enc1.equals(enc2)).toBe(false);

    expect(decryptRtspUrl(enc1, testKey)).toBe(rawUrl);
    expect(decryptRtspUrl(enc2, testKey)).toBe(rawUrl);
  });

  it("fails decryption if ciphertext or authentication tag is tampered", () => {
    const encrypted = encryptRtspUrl(rawUrl, testKey);
    // Tamper with last byte
    encrypted[encrypted.length - 1] ^= 0xff;
    expect(() => decryptRtspUrl(encrypted, testKey)).toThrow();
  });

  it("masks credentials in RTSP URL (maskRtspUrl)", () => {
    const masked = maskRtspUrl(rawUrl);
    expect(masked).toBe("rtsp://***:***@192.168.1.100:554/Streaming/Channels/101");
    expect(masked).not.toContain("SecretPassword123");
    expect(masked).not.toContain("admin");

    // URL without credentials remains unchanged
    expect(maskRtspUrl("rtsp://mediamtx:8554/cam1")).toBe("rtsp://mediamtx:8554/cam1");
  });

  it("extracts display host without credentials (extractRtspHost)", () => {
    const host = extractRtspHost(rawUrl);
    expect(host).toBe("192.168.1.100:554");
    expect(host).not.toContain("SecretPassword123");
    expect(host).not.toContain("admin");
    expect(host).not.toContain("rtsp://");
  });

  it("handles IPv6 and domain names in host extraction", () => {
    expect(extractRtspHost("rtsp://user:pass@camera.local:8554/live")).toBe("camera.local:8554");
    expect(extractRtspHost("rtsps://user:pass@[::1]:554/live")).toBe("[::1]:554");
  });

  it("masks a password containing '@' without leaking its tail", () => {
    const masked = maskRtspUrl("rtsp://admin:pa@ss@192.168.1.100:554/live");
    expect(masked).toBe("rtsp://***:***@192.168.1.100:554/live");
    expect(masked).not.toContain("pa@ss");
    expect(masked).not.toContain("ss@");

    expect(extractRtspHost("rtsp://admin:pa@ss@192.168.1.100:554/live")).toBe("192.168.1.100:554");
  });

  it("masks passwords containing '#' or '?' without leaking credentials", () => {
    const hashUrl = "rtsp://admin:1234#secret@192.168.1.100:554/live";
    const maskedHash = maskRtspUrl(hashUrl);
    expect(maskedHash).toBe("rtsp://***:***@192.168.1.100:554/live");
    expect(maskedHash).not.toContain("admin");
    expect(maskedHash).not.toContain("1234");
    expect(maskedHash).not.toContain("secret");
    expect(extractRtspHost(hashUrl)).toBe("192.168.1.100:554");

    const queryUrl = "rtsps://oper:pw?v=1@camera.local:322/h264?channel=1";
    const maskedQuery = maskRtspUrl(queryUrl);
    expect(maskedQuery).toBe("rtsps://***:***@camera.local:322/h264?channel=1");
    expect(maskedQuery).not.toContain("oper");
    expect(maskedQuery).not.toContain("pw");
    expect(extractRtspHost(queryUrl)).toBe("camera.local:322");
  });

  it("rejects invalid key length and enforces 32-byte requirement without silent hash derivation", () => {
    const invalidShortKey = Buffer.from("short").toString("base64");
    expect(() => deriveCredentialKey(invalidShortKey)).toThrow(/must decode to exactly 32 bytes/);
  });
});


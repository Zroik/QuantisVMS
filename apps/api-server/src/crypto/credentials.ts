/**
 * AES-256-GCM Credential Encryption & Masking Utilities (Spec §10 item 6, §7, Gate G3.3).
 */

import crypto from "node:crypto";
import net from "node:net";

const IV_LENGTH = 12; // 96 bits for AES-GCM
const TAG_LENGTH = 16; // 128 bits auth tag
const REDIS_ENC_PREFIX = "enc:v1:";

let devFallbackCredentialKey: Buffer | null = null;

/**
 * Validates and derives 32-byte key buffer from base64 string.
 * Refuses all-zero fallback and silent hash derivation.
 */
export function deriveCredentialKey(keyInput?: string): Buffer {
  const rawKey = keyInput || process.env.CREDENTIAL_KEY;
  if (!rawKey) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("CREDENTIAL_KEY environment variable is mandatory in production");
    }
    if (!devFallbackCredentialKey) {
      devFallbackCredentialKey = crypto.randomBytes(32);
      console.warn(
        "[Credentials] CREDENTIAL_KEY is not set; generated ephemeral process-scoped 32-byte key for non-production runtime."
      );
    }
    return devFallbackCredentialKey;
  }
  const buf = Buffer.from(rawKey, "base64");
  if (buf.length !== 32) {
    throw new Error(
      `Invalid CREDENTIAL_KEY: must decode to exactly 32 bytes (got ${buf.length}). Silent derivation is disabled.`
    );
  }
  if (buf.every((byte) => byte === 0)) {
    throw new Error(
      "Refusing to use an all-zero CREDENTIAL_KEY. Generate a random 32-byte base64 key (openssl rand -base64 32)."
    );
  }
  return buf;
}

/**
 * Encodes an AES-256-GCM encrypted buffer as a tagged base64 string for Redis storage.
 */
export function encodeEncryptedRtspForRedis(encryptedBuf: Buffer): string {
  return `${REDIS_ENC_PREFIX}${encryptedBuf.toString("base64")}`;
}

/**
 * Encrypts an RTSP URL with AES-256-GCM and encodes it for Redis storage.
 */
export function encryptRtspUrlForRedis(url: string, key?: Buffer): string {
  const resolvedKey = key ?? deriveCredentialKey();
  return encodeEncryptedRtspForRedis(encryptRtspUrl(url, resolvedKey));
}

/**
 * Decrypts a Redis-stored RTSP value (`enc:v1:<base64>`) back to plaintext in memory.
 */
export function decryptRtspUrlFromRedis(redisVal: string, key?: Buffer): string {
  const resolvedKey = key ?? deriveCredentialKey();
  if (redisVal.startsWith(REDIS_ENC_PREFIX)) {
    const b64 = redisVal.slice(REDIS_ENC_PREFIX.length);
    return decryptRtspUrl(Buffer.from(b64, "base64"), resolvedKey);
  }
  return decryptRtspUrl(Buffer.from(redisVal, "base64"), resolvedKey);
}

/**
 * Encrypts full RTSP URL using AES-256-GCM.
 * Output binary format: [12-byte IV][16-byte Auth Tag][Ciphertext]
 */
export function encryptRtspUrl(url: string, key: Buffer): Buffer {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

  const ciphertext = Buffer.concat([
    cipher.update(url, "utf-8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return Buffer.concat([iv, tag, ciphertext]);
}

/**
 * Decrypts binary buffer produced by encryptRtspUrl into plaintext RTSP URL.
 * Throws if auth tag verification fails or buffer is truncated.
 */
export function decryptRtspUrl(encrypted: Buffer, key: Buffer): string {
  if (encrypted.length < IV_LENGTH + TAG_LENGTH) {
    throw new Error("Invalid encrypted buffer: truncated header");
  }

  const iv = encrypted.subarray(0, IV_LENGTH);
  const tag = encrypted.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const ciphertext = encrypted.subarray(IV_LENGTH + TAG_LENGTH);

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);

  return decrypted.toString("utf-8");
}

const HOST_PORT_RE = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(:\d+)?$/;

function splitRtspAuthority(rawUrl: string): {
  scheme: string;
  userInfo: string | null;
  hostPort: string;
  pathAndQuery: string;
} | null {
  const trimmed = String(rawUrl || "").trim();
  const schemeMatch = trimmed.match(/^(rtsps?:\/\/)(.*)$/i);
  if (!schemeMatch) return null;

  const scheme = schemeMatch[1]!.toLowerCase();
  const rest = schemeMatch[2]!;
  const slashIdx = rest.indexOf("/");
  const beforeSlash = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const afterSlash = slashIdx === -1 ? "" : rest.slice(slashIdx);

  const lastAt = beforeSlash.lastIndexOf("@");
  if (lastAt !== -1) {
    const candidateUser = beforeSlash.slice(0, lastAt);
    const candidateHostTail = beforeSlash.slice(lastAt + 1);
    const tailQIdx = candidateHostTail.search(/[?#]/);
    const hostPort = tailQIdx === -1 ? candidateHostTail : candidateHostTail.slice(0, tailQIdx);
    const tailQuery = tailQIdx === -1 ? "" : candidateHostTail.slice(tailQIdx);

    const preQuery = beforeSlash.split(/[?#]/)[0] || "";
    const preHostOnly = preQuery.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    const isQueryAt =
      !preQuery.includes("@") &&
      net.isIP(preHostOnly) !== 0 &&
      /[?=]/.test(candidateUser);

    if (!isQueryAt && HOST_PORT_RE.test(hostPort)) {
      return {
        scheme,
        userInfo: candidateUser,
        hostPort,
        pathAndQuery: `${tailQuery}${afterSlash}`,
      };
    }
  }

  const qIdx = beforeSlash.search(/[?#]/);
  const hostPort = qIdx === -1 ? beforeSlash : beforeSlash.slice(0, qIdx);
  const queryTail = qIdx === -1 ? "" : beforeSlash.slice(qIdx);
  if (!hostPort || !HOST_PORT_RE.test(hostPort)) return null;

  return {
    scheme,
    userInfo: null,
    hostPort,
    pathAndQuery: `${queryTail}${afterSlash}`,
  };
}

/**
 * Percent-encodes raw `@`, `#`, `?` characters inside RTSP userinfo so WHATWG `new URL()`
 * parses host/port/path accurately even when camera passwords contain `#` or `?`.
 */
export function normalizeRtspUrlAuthority(rawUrl: string): string {
  const split = splitRtspAuthority(rawUrl);
  if (!split) return rawUrl;
  if (split.userInfo === null) {
    return `${split.scheme}${split.hostPort}${split.pathAndQuery}`;
  }
  const colonIdx = split.userInfo.indexOf(":");
  const safeDecode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  if (colonIdx === -1) {
    const userEnc = encodeURIComponent(safeDecode(split.userInfo));
    return `${split.scheme}${userEnc}@${split.hostPort}${split.pathAndQuery}`;
  }
  const userEnc = encodeURIComponent(safeDecode(split.userInfo.slice(0, colonIdx)));
  const passEnc = encodeURIComponent(safeDecode(split.userInfo.slice(colonIdx + 1)));
  return `${split.scheme}${userEnc}:${passEnc}@${split.hostPort}${split.pathAndQuery}`;
}

/**
 * Masks credentials in RTSP URL for safe logging and API display (Spec §10 item 6).
 * Safely handles passwords containing `@`, `#`, or `?` without leaking credentials.
 */
export function maskRtspUrl(url: string): string {
  const split = splitRtspAuthority(url);
  if (!split) {
    return "rtsp://***:***@invalid-url";
  }
  if (split.userInfo === null || split.userInfo === "") {
    return `${split.scheme}${split.hostPort}${split.pathAndQuery}`;
  }
  return `${split.scheme}***:***@${split.hostPort}${split.pathAndQuery}`;
}

/**
 * Extracts host (with port if present) for public display without credentials or protocol.
 * Example: rtsp://admin:secret@192.168.1.1:554/live -> 192.168.1.1:554
 */
export function extractRtspHost(url: string): string {
  const split = splitRtspAuthority(url);
  if (!split || !split.hostPort) {
    return "unknown-host";
  }
  return split.hostPort;
}


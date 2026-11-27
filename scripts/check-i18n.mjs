#!/usr/bin/env node
/**
 * Strict Non-Bypassable i18n Gate (Spec §11 & §12 Gate G5.8).
 *
 * Verifies:
 *   1. Exact key-set parity between en.json and id.json.
 *   2. Exact `{placeholder}` parameter-set parity on every key.
 *   3. Outer greedy `<template>[\s\S]*</template>` scanning on all `.vue` SFCs
 *      for hardcoded natural-language text nodes and static user-facing
 *      attributes (`title`, `placeholder`, `aria-label`).
 *   4. `<script>` literal assignments to `showToast("...")` or `errorMessage.value = "..."`.
 *
 * Exits with code 1 on ANY violation (zero silent warnings).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const localesDir = path.join(rootDir, "apps/web-dashboard/src/locales");
const srcDir = path.join(rootDir, "apps/web-dashboard/src");

const enPath = path.join(localesDir, "en.json");
const idPath = path.join(localesDir, "id.json");

if (!fs.existsSync(enPath) || !fs.existsSync(idPath)) {
  console.error("[FAIL] Missing locale files en.json or id.json");
  process.exit(1);
}

const en = JSON.parse(fs.readFileSync(enPath, "utf8"));
const id = JSON.parse(fs.readFileSync(idPath, "utf8"));

const violations = [];

const enKeys = Object.keys(en);
const idKeys = Object.keys(id);
const enSet = new Set(enKeys);
const idSet = new Set(idKeys);

for (const k of enKeys) {
  if (!idSet.has(k)) violations.push(`Missing key in id.json: "${k}"`);
}
for (const k of idKeys) {
  if (!enSet.has(k)) violations.push(`Missing key in en.json: "${k}"`);
}

function extractPlaceholders(value) {
  return Array.from(String(value).matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]).sort();
}

for (const k of enKeys) {
  if (!idSet.has(k)) continue;
  if (typeof en[k] !== "string" || typeof id[k] !== "string") {
    violations.push(`Non-string translation value on key "${k}"`);
    continue;
  }
  const enPh = extractPlaceholders(en[k]);
  const idPh = extractPlaceholders(id[k]);
  if (enPh.join(",") !== idPh.join(",")) {
    violations.push(
      `Placeholder mismatch on "${k}": en=[${enPh.join(", ")}] vs id=[${idPh.join(", ")}]`
    );
  }
}

function walkFiles(dir, ext, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, ext, acc);
    } else if (entry.name.endsWith(ext)) {
      acc.push(full);
    }
  }
  return acc;
}

const TECHNICAL_WORDS = new Set([
  "Quantis",
  "WebRTC",
  "WHEP",
  "HLS",
  "ONVIF",
  "PTZ",
  "Profile",
  "S",
  "NVENC",
  "NVDEC",
  "VMAF",
  "YOLO",
  "YOLO26n",
  "COCO",
  "CUDA",
  "CPU",
  "GPU",
  "VRAM",
  "RAM",
  "Mbps",
  "Kbps",
  "GB",
  "MB",
  "KB",
  "TB",
  "B",
  "Hz",
  "fps",
  "FPS",
  "ms",
  "s",
  "x",
  "CQ",
  "P25",
  "RTSP",
  "RTSPS",
  "HTTP",
  "HTTPS",
  "TCP",
  "UDP",
  "NTP",
  "UTC",
  "WIB",
  "WITA",
  "WIT",
  "JSON",
  "MP4",
  "JPG",
  "JPEG",
  "PNG",
  "WEBP",
  "WebP",
  "AES-256-GCM",
  "Argon2id",
  "HS256",
  "MySQL",
  "Redis",
  "MediaMTX",
  "H.264",
  "H.265",
  "HEVC",
  "AV1",
  "NV12",
  "P010LE",
  "1080p",
  "4K",
]);

function isTechnicalLiteral(raw) {
  const cleaned = raw
    .replace(/\{\{[\s\S]*?\}\}/g, " ")
    .replace(/&(nbsp|amp|lt|gt|deg|ge|le|times|middot|#\d+);/g, " ")
    .trim();
  if (!cleaned) return true;
  if (!/[a-zA-Z]{2,}/.test(cleaned)) return true;

  // Path-like, IANA timezone (e.g. Asia/Jakarta, Europe/London), or URL-like technical sample
  if (/^(\/[a-zA-Z0-9_./-]+|[a-z]+:\/\/\S+|stun:\S+)$/.test(cleaned)) return true;
  if (/^(?:Asia|Europe|America|Africa|Pacific|Atlantic|Australia)\/[A-Za-z_]+(?:\s*\([^)]*\))?$/.test(cleaned)) {
    return true;
  }

  // Step / unit badges like -5s, +1s, 18..48, CQ 18
  const tokens = cleaned
    .split(/[\s·|/(),:+#×−%-]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return true;

  return tokens.every((tok) => {
    if (TECHNICAL_WORDS.has(tok)) return true;
    if (/^[+-]?\d+(\.\d+)?(s|ms|m|h|d|%|x|px|GB|MB|KB|B|Mbps|Kbps|°C)?$/i.test(tok)) return true;
    if (/^[A-Z0-9_.-]{1,12}$/.test(tok) && /[A-Z0-9]/.test(tok) && !/^[A-Z][a-z]{2,}$/.test(tok)) {
      return true;
    }
    return false;
  });
}

function lineOfOffset(source, index) {
  return source.slice(0, index).split("\n").length;
}

const vueFiles = walkFiles(srcDir, ".vue");

for (const file of vueFiles) {
  const rel = path.relative(rootDir, file).replace(/\\/g, "/");
  const content = fs.readFileSync(file, "utf8");

  // 1. Greedy outer <template> extraction so nested <template v-if> never truncates
  const tplMatch = content.match(/<template>([\s\S]*)<\/template>/);
  if (tplMatch) {
    const tplStartOffset = content.indexOf("<template>") + "<template>".length;
    const tplRaw = tplMatch[1];

    // Strip HTML comments preserving newlines for accurate line numbers
    const tplNoComments = tplRaw.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));

    // Static user-facing attributes (negative lookbehind excludes bound :title / v-bind:title)
    const staticAttrRegex = /(?<![:@a-zA-Z0-9_-])(title|placeholder|aria-label)\s*=\s*"([^"]+)"/g;
    let attrMatch;
    while ((attrMatch = staticAttrRegex.exec(tplNoComments)) !== null) {
      const attrName = attrMatch[1];
      const attrVal = attrMatch[2].trim();
      if (!isTechnicalLiteral(attrVal)) {
        const line = lineOfOffset(content, tplStartOffset + attrMatch.index);
        violations.push(`${rel}:${line} static ${attrName}="${attrVal}" must be localized via t(...)`);
      }
    }

    // Strip Vue mustache expressions & HTML tags (handling '>' inside quoted attribute values) while preserving newlines
    const noMustache = tplNoComments.replace(/\{\{[\s\S]*?\}\}/g, (m) =>
      m.replace(/[^\n]/g, " ")
    );
    const textOnly = noMustache.replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, (m) =>
      m.replace(/[^\n]/g, " ")
    );

    const lines = textOnly.split("\n");
    const baseLine = lineOfOffset(content, tplStartOffset);
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i].trim();
      if (!text) continue;
      if (!isTechnicalLiteral(text)) {
        violations.push(`${rel}:${baseLine + i} hardcoded template text "${text}"`);
      }
    }
  }

  // 2. <script> hardcoded user-facing toast / errorMessage literals
  const scriptMatch = content.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  if (scriptMatch) {
    const scriptOffset = content.indexOf(scriptMatch[0]);
    const scriptBody = scriptMatch[1];
    const toastOrErrRegex =
      /\b(?:showToast|pushToast)\(\s*(["'`])([^"'`$]+)\1|(?:errorMessage|videoError|saveError)\.value\s*=\s*(["'`])([^"'`$]+)\3/g;
    let m;
    while ((m = toastOrErrRegex.exec(scriptBody)) !== null) {
      const literal = (m[2] ?? m[4] ?? "").trim();
      if (literal && !isTechnicalLiteral(literal)) {
        const line = lineOfOffset(content, scriptOffset + m.index);
        violations.push(`${rel}:${line} hardcoded script message "${literal}"`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`[FAIL] check-i18n found ${violations.length} violation(s):`);
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `[PASS] check-i18n verified ${enKeys.length} symmetric keys + placeholders across ${vueFiles.length} Vue components (0 violations).`
);

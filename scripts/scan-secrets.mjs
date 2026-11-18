#!/usr/bin/env node
/**
 * Secret hygiene scanner for tracked files.
 * Uses SHA-256 digests for historically rotated credentials so zero cleartext
 * secrets exist anywhere in git-tracked source files.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";

const LEAKED_DIGESTS = [
  { length: 11, sha256: "721b431c6ff96bf97a713bf9763d968b4f0f826cffaf516ccfddc9f069b7f2e7" },
  { length: 36, sha256: "48a3182faf7e248631c8af76634090eb40f5e45a7fc58a673bbe9f1f37f6f48c" },
  { length: 36, sha256: "7edfc74ffa423f655d591f7eb6d1c3a2827dd2c864470adf16bce71038109b77" },
];

const DIGEST_MAP = new Map(LEAKED_DIGESTS.map((d) => [d.sha256, d.length]));
const CANDIDATE_LENGTHS = [...new Set(LEAKED_DIGESTS.map((d) => d.length))];

const PATTERNS = [
  { name: "private key", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { name: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: "OpenAI key", re: /\bsk-[A-Za-z0-9]{32,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
];

const ALLOW_FILES = new Set([".env.example"]);
const TOKEN_RUN_RE = /[A-Za-z0-9!@#$%^&*_-]{11,}/g;

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export function scanLineForDigests(line) {
  for (const match of line.matchAll(TOKEN_RUN_RE)) {
    const run = match[0];
    for (const len of CANDIDATE_LENGTHS) {
      if (run.length < len) continue;
      for (let i = 0; i <= run.length - len; i++) {
        const digest = sha256Hex(run.slice(i, i + len));
        if (DIGEST_MAP.has(digest)) {
          return digest.slice(0, 12);
        }
      }
    }
  }
  return null;
}

function listTracked() {
  const out = execFileSync("git", ["ls-files", "-z"], { encoding: "buffer" });
  return out.toString("utf8").split("\0").filter(Boolean);
}

const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith("scan-secrets.mjs") || process.argv[1].endsWith("scan-secrets"));

if (isMain) {
  const args = process.argv.slice(2);
  const files = (args.length > 0 ? args : listTracked()).filter((f) => !ALLOW_FILES.has(f));

  const findings = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const lines = text.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const matchedDigest = scanLineForDigests(line);
      if (matchedDigest) {
        findings.push({
          file,
          line: idx + 1,
          name: `denylisted credential digest (${matchedDigest}...)`,
        });
      }
      for (const { name, re } of PATTERNS) {
        if (re.test(line)) {
          findings.push({ file, line: idx + 1, name });
        }
      }
    });
  }

  if (findings.length > 0) {
    console.error("[scan-secrets] Secret hygiene violation(s) detected:");
    for (const f of findings) {
      console.error(`  - ${f.file}:${f.line} -> ${f.name}`);
    }
    process.exit(1);
  }

  console.log("Secret scan PASSED: zero cleartext secrets or high-risk credential patterns found.");
}

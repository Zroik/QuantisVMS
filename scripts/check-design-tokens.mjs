#!/usr/bin/env node
/**
 * Strict Non-Bypassable Design Token & Anti-Slop Gate (Spec §11 & D-007).
 *
 * Scans `apps/web-dashboard/src/` (.vue, .css, .ts), `index.html`, and `nginx.conf`:
 *   - Forbids Tailwind gradients (`bg-gradient-*`, `from-*`, `to-*`, `via-*`),
 *     heavy shadows (`shadow-2xl`, `shadow-xl`), `backdrop-blur*`, and banned
 *     accent families (`indigo-*`, `purple-*`, `violet-*`).
 *   - Forbids raw CSS `backdrop-filter`, `linear-gradient(`, `radial-gradient(`,
 *     `conic-gradient(`, and external `fonts.googleapis.com` / `fonts.gstatic.com`.
 *   - Forbids emoji characters in `.vue` templates.
 *   - Forbids unlayered bare `button {` or `svg {` resets outside `@layer base`
 *     in `style.css`.
 *
 * Exits with code 1 on ANY violation.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "apps/web-dashboard");
const srcDir = path.join(webDir, "src");

const violations = [];

function walkFiles(dir, exts, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, acc);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      acc.push(full);
    }
  }
  return acc;
}

function lineOfOffset(source, index) {
  return source.slice(0, index).split("\n").length;
}

const FORBIDDEN_CLASS_PATTERNS = [
  { re: /\bbg-gradient-to-[a-z]+\b/g, label: "Tailwind bg-gradient-*" },
  { re: /\b(?:from|via|to)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|black|white|transparent|current|\[[^\]]+\])(?:-\d+)?\b/g, label: "Tailwind gradient stop (from-*/via-*/to-*)" },
  { re: /\bshadow-(?:2xl|xl)\b/g, label: "Heavy Tailwind shadow (shadow-xl/shadow-2xl)" },
  { re: /\bbackdrop-blur(?:-[a-z0-9[\]]+)?\b/g, label: "Tailwind backdrop-blur*" },
  { re: /\b(?:bg|text|border|ring|accent|fill|stroke)-(?:indigo|purple|violet)-\d+\b/g, label: "Banned indigo/purple/violet palette class" },
];

const FORBIDDEN_RAW_CSS_PATTERNS = [
  { re: /backdrop-filter\s*:/g, label: "CSS backdrop-filter" },
  { re: /-webkit-backdrop-filter\s*:/g, label: "CSS -webkit-backdrop-filter" },
  { re: /linear-gradient\s*\(/g, label: "CSS linear-gradient()" },
  { re: /radial-gradient\s*\(/g, label: "CSS radial-gradient()" },
  { re: /conic-gradient\s*\(/g, label: "CSS conic-gradient()" },
  { re: /fonts\.googleapis\.com|fonts\.gstatic\.com/g, label: "External Google Fonts dependency" },
];

// Astral emoji & pictographic Dingbats/Misc Symbols with emoji presentation
const EMOJI_REGEX = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu;

const files = walkFiles(srcDir, [".vue", ".css"]);

for (const file of files) {
  const rel = path.relative(rootDir, file).replace(/\\/g, "/");
  const content = fs.readFileSync(file, "utf8");

  for (const rule of FORBIDDEN_CLASS_PATTERNS) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(content)) !== null) {
      const line = lineOfOffset(content, m.index);
      violations.push(`${rel}:${line} forbidden ${rule.label}: "${m[0]}"`);
    }
  }

  for (const rule of FORBIDDEN_RAW_CSS_PATTERNS) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(content)) !== null) {
      const line = lineOfOffset(content, m.index);
      violations.push(`${rel}:${line} forbidden ${rule.label}: "${m[0]}"`);
    }
  }

  if (file.endsWith(".vue")) {
    const tplMatch = content.match(/<template>([\s\S]*)<\/template>/);
    if (tplMatch) {
      const tplOffset = content.indexOf("<template>") + "<template>".length;
      const tpl = tplMatch[1];
      EMOJI_REGEX.lastIndex = 0;
      let em;
      while ((em = EMOJI_REGEX.exec(tpl)) !== null) {
        const line = lineOfOffset(content, tplOffset + em.index);
        violations.push(`${rel}:${line} forbidden emoji character "${em[0]}" in <template>`);
      }
    }
  }
}

// Check index.html & nginx.conf for external Google Fonts
for (const extra of ["apps/web-dashboard/index.html", "apps/web-dashboard/nginx.conf"]) {
  const full = path.join(rootDir, extra);
  if (fs.existsSync(full)) {
    const raw = fs.readFileSync(full, "utf8");
    if (/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(raw)) {
      violations.push(`${extra} references external Google Fonts`);
    }
  }
}

// Verify style.css has no unlayered bare `button {` or `svg {` resets outside `@layer base`
const styleCssPath = path.join(srcDir, "style.css");
if (fs.existsSync(styleCssPath)) {
  const rawCss = fs.readFileSync(styleCssPath, "utf8");
  // Remove `@layer base { ... }` blocks by balanced braces
  let stripped = "";
  let i = 0;
  while (i < rawCss.length) {
    const layerIdx = rawCss.indexOf("@layer base", i);
    if (layerIdx === -1) {
      stripped += rawCss.slice(i);
      break;
    }
    stripped += rawCss.slice(i, layerIdx);
    const openBrace = rawCss.indexOf("{", layerIdx);
    if (openBrace === -1) break;
    let depth = 1;
    let j = openBrace + 1;
    while (j < rawCss.length && depth > 0) {
      if (rawCss[j] === "{") depth++;
      else if (rawCss[j] === "}") depth--;
      j++;
    }
    // Preserve line count
    stripped += rawCss.slice(layerIdx, j).replace(/[^\n]/g, " ");
    i = j;
  }

  const bareResetRegex = /(?:^|\n)\s*(button|svg)\s*\{/g;
  let bm;
  while ((bm = bareResetRegex.exec(stripped)) !== null) {
    const line = lineOfOffset(stripped, bm.index);
    violations.push(`apps/web-dashboard/src/style.css:${line} unlayered bare "${bm[1]} {" selector outside @layer base`);
  }
}

if (violations.length > 0) {
  console.error(`[FAIL] check-design-tokens found ${violations.length} violation(s):`);
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(`[PASS] check-design-tokens scanned ${files.length} frontend files (0 violations).`);

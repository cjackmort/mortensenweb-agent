#!/usr/bin/env node
/**
 * Structural checks on a built site. No browser, no dependencies.
 *
 *   node check.mjs dist [--report verify-report.md] [--json]
 *
 * Exit code 1 when anything is an *error* — a link or image that points at a
 * file that does not exist, an image with no alt attribute, a page with no
 * title, an image loaded from another site, a site-wide X-Frame-Options header
 * or a frame-ancestors rule that shuts out the portal (both break the portal's
 * live thumbnail of the site). Warnings (placeholder text still
 * present, very large images, a page with no h1) are reported but do not
 * fail, because a site scaffolded with placeholders is allowed to be deployed
 * to a preview; it is not allowed to have broken references.
 *
 * Why these checks and not a validator: the failures that reach a client are
 * almost never invalid HTML. They are a renamed image whose old path is still
 * in the markup, a photo that was referenced but never committed, a preload
 * pointing at the previous hero. Those are what an agent gets wrong, and they
 * are exactly what a file-resolution pass catches.
 */

import { readdirSync, readFileSync, statSync, existsSync, writeFileSync } from "node:fs";
import { join, dirname, resolve, relative, posix } from "node:path";

const args = process.argv.slice(2);
const root = resolve(args.find((a) => !a.startsWith("--")) ?? "dist");
const reportPath = args.includes("--report") ? args[args.indexOf("--report") + 1] : null;
const asJson = args.includes("--json");

if (!existsSync(root)) {
  console.error(`No such directory: ${root}`);
  process.exit(1);
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      // Skipped so the checker can be pointed at a repository root — a site
      // with no build step publishes "." — without reading the agent's own
      // skills, git internals, or installed packages as pages of the site.
      if (entry === "__preview" || entry === "node_modules" || entry.startsWith(".")) continue;
      out.push(...walk(full));
    } else out.push(full);
  }
  return out;
}

const files = walk(root);
const pages = files.filter((f) => f.endsWith(".html"));
const errors = [];
const warnings = [];

const ATTR = /\b(src|href|srcset|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const IMG = /<img\b[^>]*>/gi;
const ALT = /\balt\s*=/i;
const TITLE = /<title>\s*([^<]*?)\s*<\/title>/i;
const H1 = /<h1[\s>]/i;
const PLACEHOLDER = /\[[A-Z][A-Z0-9 ,.'’\-—–/]{2,}\]/g;
const LOREM = /lorem ipsum/i;

function resolveLocal(fromPage, target) {
  // Strip query and hash, decode percent-encoding.
  let path = target.split("#")[0].split("?")[0];
  try { path = decodeURIComponent(path); } catch { /* keep as is */ }
  if (path === "") return null;
  const base = path.startsWith("/") ? root : dirname(fromPage);
  let full = resolve(base, path.startsWith("/") ? `.${path}` : path);
  // A directory URL means its index.html; a bare path may mean path.html.
  if (existsSync(full) && statSync(full).isDirectory()) full = join(full, "index.html");
  if (!existsSync(full) && !posix.extname(path) && existsSync(`${full}.html`)) full = `${full}.html`;
  return full;
}

function isExternal(url) {
  return /^(https?:)?\/\//i.test(url) || /^(mailto|tel|sms|data|javascript|blob):/i.test(url);
}

for (const page of pages) {
  const rel = relative(root, page);
  const html = readFileSync(page, "utf8");

  const title = TITLE.exec(html)?.[1];
  if (!title) errors.push({ page: rel, message: "No <title>." });
  if (!H1.test(html)) warnings.push({ page: rel, message: "No <h1> on the page." });

  const placeholders = html.match(PLACEHOLDER) ?? [];
  if (placeholders.length) {
    warnings.push({
      page: rel,
      message: `${placeholders.length} placeholder${placeholders.length === 1 ? "" : "s"} still present: ${[...new Set(placeholders)].slice(0, 5).join(", ")}`,
    });
  }
  if (LOREM.test(html)) errors.push({ page: rel, message: "Lorem ipsum in shipped copy." });

  for (const tag of html.match(IMG) ?? []) {
    if (!ALT.test(tag)) errors.push({ page: rel, message: `<img> without alt: ${tag.slice(0, 80)}` });
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (src && /^https?:\/\//i.test(src)) {
      errors.push({ page: rel, message: `Image loaded from another site: ${src}` });
    }
  }

  ATTR.lastIndex = 0;
  let match;
  while ((match = ATTR.exec(html))) {
    const attr = match[1].toLowerCase();
    const raw = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!raw) continue;
    const candidates = attr === "srcset"
      ? raw.split(",").map((s) => s.trim().split(/\s+/)[0]).filter(Boolean)
      : [raw];
    for (const url of candidates) {
      if (isExternal(url) || url.startsWith("#")) continue;
      const full = resolveLocal(page, url);
      if (!full) continue;
      if (!existsSync(full)) {
        errors.push({ page: rel, message: `${attr}="${url}" does not resolve to a file in ${relative(process.cwd(), root)}/.` });
      } else if (/\.(jpe?g|png|webp|gif|avif)$/i.test(full)) {
        const kb = Math.round(statSync(full).size / 1024);
        if (kb > 600) warnings.push({ page: rel, message: `${url} is ${kb} KB — larger than a page should carry; resize it.` });
      }
    }
  }
}

if (pages.length === 0) errors.push({ page: "(site)", message: "No HTML pages found in the build output." });
if (!existsSync(join(root, "index.html"))) errors.push({ page: "(site)", message: "No index.html at the site root." });

// Framing. The portal shows each client's live site in its Clients grid, inside a
// frame, so a site must let https://portal.mortensenweb.com frame it. X-Frame-Options
// has no allow-list: SAMEORIGIN and DENY both block the portal, so it must not be sent
// at all; frame-ancestors does the same anti-clickjacking job with the portal allowed.
// Read from the site-wide rule ("/*") in netlify.toml and in the built _headers.
const PORTAL = "https://portal.mortensenweb.com";

function siteWideHeaderRules() {
  const rules = [];
  const toml = join(process.cwd(), "netlify.toml");
  if (existsSync(toml)) {
    const blocks = readFileSync(toml, "utf8").replace(/^\s*#.*$/gm, "").split(/\[\[headers\]\]/).slice(1);
    for (const block of blocks) if (/for\s*=\s*["']\/\*?["']/.test(block)) rules.push({ file: "netlify.toml", text: block });
  }
  const headersFile = join(root, "_headers");
  if (existsSync(headersFile)) {
    const sections = readFileSync(headersFile, "utf8").replace(/^\s*#.*$/gm, "").split(/^(?=\S)/m);
    for (const section of sections) if (/^\/\*?\s*$/.test(section.split("\n")[0])) rules.push({ file: "_headers", text: section });
  }
  return rules;
}

const framingRules = siteWideHeaderRules();
for (const { file, text } of framingRules) {
  if (/X-Frame-Options/i.test(text)) {
    errors.push({ page: file, message: `X-Frame-Options blocks the portal's live thumbnail. Remove it and send Content-Security-Policy: frame-ancestors 'self' ${PORTAL}.` });
  }
  const ancestors = text.match(/frame-ancestors([^;"\n]*)/i);
  if (ancestors && !ancestors[1].includes(PORTAL)) {
    errors.push({ page: file, message: `frame-ancestors${ancestors[1].trimEnd()} shuts out the portal. Use frame-ancestors 'self' ${PORTAL}.` });
  }
}
if (!framingRules.some(({ text }) => /frame-ancestors[^;\n]*portal\.mortensenweb\.com/i.test(text))) {
  warnings.push({ page: "(site)", message: `No site-wide frame-ancestors rule allowing ${PORTAL}. Add Content-Security-Policy: frame-ancestors 'self' ${PORTAL} so the portal can show the live site.` });
}

// Date pickers. Every date picker on a client site reads the portal's Availability
// feed, so closed days the owner sets in the portal are honoured. A picker with
// weekdays or dates written into the site keeps taking bookings and orders on days
// the owner has closed. A picker is a date input or a calendar/booking island; the
// page passes if its own HTML, its same-site scripts, or chunks those import mention
// the feed (api/public/sites and availability).
const DATE_INPUT = /<input\b[^>]*\btype\s*=\s*(?:"(?:date|datetime-local)"|'(?:date|datetime-local)'|(?:date|datetime-local)(?=[\s>/]))/i;
const PICKER_ISLAND = /<astro-island\b[^>]*\bcomponent-url\s*=\s*["']?([^"'\s>]+)/gi;
const PICKER_NAME = /date|calendar|booking|picker/i;
const SCRIPT_REFS = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']|<link\b[^>]*\brel\s*=\s*["']modulepreload["'][^>]*\bhref\s*=\s*["']([^"']+)["']|\b(?:component|renderer)-url\s*=\s*["']([^"']+)["']/gi;
const JS_IMPORTS = /\bimport\s*(?:[^'"();]*?\bfrom\s*)?["'](\.{1,2}\/[^"']+)["']|\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;
const MAX_IMPORT_DEPTH = 6;

function hasDatePicker(html) {
  if (DATE_INPUT.test(html)) return true;
  PICKER_ISLAND.lastIndex = 0;
  let m;
  while ((m = PICKER_ISLAND.exec(html))) {
    if (PICKER_NAME.test(posix.basename(m[1].split("?")[0]))) return true;
  }
  return false;
}

function pageScriptFiles(page, html) {
  const found = [];
  SCRIPT_REFS.lastIndex = 0;
  let m;
  while ((m = SCRIPT_REFS.exec(html))) {
    const url = m[1] ?? m[2] ?? m[3];
    if (!url || isExternal(url)) continue;
    const full = resolveLocal(page, url);
    if (full && existsSync(full) && statSync(full).isFile()) found.push(full);
  }
  return found;
}

function collectScriptText(entries) {
  const seen = new Set();
  let text = "";
  const visit = (file, depth) => {
    if (seen.has(file) || depth > MAX_IMPORT_DEPTH) return;
    seen.add(file);
    if (!/\.m?js$/i.test(file)) return;
    const code = readFileSync(file, "utf8");
    text += `
${code}`;
    JS_IMPORTS.lastIndex = 0;
    let m;
    while ((m = JS_IMPORTS.exec(code))) {
      const next = resolve(dirname(file), m[1] ?? m[2]);
      if (existsSync(next) && statSync(next).isFile()) visit(next, depth + 1);
    }
  };
  for (const entry of entries) visit(entry, 0);
  return text;
}

// A demo is a prospect's preview with no portal, so it is marked the way the agency
// marks every demo: _headers sends X-Robots-Tag: noindex. Demos get a warning only.
function isDemoBuild() {
  const headersFile = join(root, "_headers");
  return existsSync(headersFile) && /^\s*X-Robots-Tag:\s*noindex/im.test(readFileSync(headersFile, "utf8"));
}

function checkDatePickers() {
  const isDemo = isDemoBuild();
  for (const page of pages) {
    const html = readFileSync(page, "utf8");
    if (!hasDatePicker(html)) continue;
    const combined = html + collectScriptText(pageScriptFiles(page, html));
    if (/api\/public\/sites/.test(combined) && /availability/i.test(combined)) continue;
    (isDemo ? warnings : errors).push({
      page: relative(root, page),
      message: `${isDemo ? "Demo: " : ""}Date picker does not read the portal's Availability feed. Take open days from ${PORTAL}/api/public/sites/<site id>/availability (rule: every date picker reads the portal), or ask for the date in the message box instead.`,
    });
  }
}
checkDatePickers();

const result = { pages: pages.length, errors, warnings };

function md() {
  const lines = [];
  lines.push(`Checked ${pages.length} page${pages.length === 1 ? "" : "s"}: **${errors.length} error${errors.length === 1 ? "" : "s"}**, ${warnings.length} warning${warnings.length === 1 ? "" : "s"}.`);
  if (errors.length) {
    lines.push("", "**Errors (must fix):**");
    for (const e of errors) lines.push(`- \`${e.page}\` — ${e.message}`);
  }
  if (warnings.length) {
    lines.push("", "**Warnings:**");
    for (const w of warnings) lines.push(`- \`${w.page}\` — ${w.message}`);
  }
  return lines.join("\n");
}

if (reportPath) writeFileSync(reportPath, md() + "\n");
if (asJson) console.log(JSON.stringify(result, null, 2));
else console.log(md());

process.exit(errors.length ? 1 : 0);

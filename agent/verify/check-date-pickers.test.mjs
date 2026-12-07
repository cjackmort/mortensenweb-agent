import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CHECK = join(dirname(fileURLToPath(import.meta.url)), "check.mjs");
const FEED_CHUNK = `export const u=(id)=>\`/api/public/sites/\${id}/availability\`;`;

function build(files) {
  const dir = mkdtempSync(join(tmpdir(), "datepick-"));
  const dist = join(dir, "dist");
  for (const [name, body] of Object.entries(files)) {
    const full = join(dist, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return { dir, dist };
}

function run(files) {
  const { dir, dist } = build({
    "index.html": page("<h1>Home</h1>"),
    ...files,
  });
  try {
    const r = spawnSync(process.execPath, [CHECK, dist, "--json"], { cwd: dir, encoding: "utf8" });
    return JSON.parse(r.stdout).errors.filter((e) => /Date picker/.test(e.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function page(body, head = "") {
  return `<!doctype html><html><head><title>T</title>${head}</head><body>${body}</body></html>`;
}

test("fails when a date input has no feed", () => {
  const errs = run({ "order.html": page(`<h1>Order</h1><input type="date" name="d">`) });
  assert.equal(errs.length, 1);
  assert.equal(errs[0].page, "order.html");
});

test("passes when a date input's script imports a chunk with the feed", () => {
  const errs = run({
    "order.html": page(`<h1>O</h1><INPUT TYPE='date'>`, `<script type="module" src="/_astro/app.js"></script>`),
    "_astro/app.js": `import "./chunk.js";`,
    "_astro/chunk.js": FEED_CHUNK,
  });
  assert.deepEqual(errs, []);
});

test("fails for a DateField island without the feed", () => {
  const island = `<astro-island component-url="/_astro/DateField.abc.js" renderer-url="/_astro/client.js"></astro-island>`;
  const errs = run({
    "book.html": page(`<h1>B</h1>${island}`),
    "_astro/DateField.abc.js": `export default ()=>"Wed Fri Sat";`,
    "_astro/client.js": `export {}`,
  });
  assert.equal(errs.length, 1);
});

test("passes for a Booking island that reads the feed", () => {
  const island = `<astro-island component-url="/_astro/Booking.xyz.js" renderer-url="/_astro/client.js"></astro-island>`;
  const errs = run({
    "book.html": page(`<h1>B</h1>${island}`),
    "_astro/Booking.xyz.js": FEED_CHUNK,
    "_astro/client.js": `export {}`,
  });
  assert.deepEqual(errs, []);
});

test("leaves a page with no picker alone", () => {
  assert.deepEqual(run({ "about.html": page(`<h1>About</h1><input type="text">`) }), []);
});

test("survives an import cycle", () => {
  const errs = run({
    "o.html": page(`<h1>O</h1><input type="date">`, `<script src="/a.js"></script>`),
    "a.js": `import "./b.js";`,
    "b.js": `import "./a.js";`,
  });
  assert.equal(errs.length, 1);
});

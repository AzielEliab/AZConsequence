import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import worker, { validateDims, parseDims, MAX_MEMORY_ENTRIES, memoryCounterSize, memoryCounterRefused, HSTS, PERMISSIONS_POLICY, API_CSP } from "../worker/src/index.js";

const assets = { async fetch(req) { const p = new URL(req.url).pathname; const f = new URL("../worker/public" + (p === "/" ? "/index.html" : p), import.meta.url); return existsSync(f) ? new Response(readFileSync(f)) : new Response("nf", { status: 404 }); } };
const get = (p, env = { ASSETS: assets }, method = "GET") => worker.fetch(new Request("https://w.example" + p, { method }), env);

function assertBaseHeaders(r, label) {
  assert.equal(r.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains", label + " HSTS");
  assert.equal(r.headers.get("strict-transport-security"), HSTS, label);
  assert.equal(r.headers.get("x-frame-options"), "DENY", label + " XFO");
  assert.equal(r.headers.get("permissions-policy"), PERMISSIONS_POLICY, label + " Permissions-Policy");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff", label + " nosniff");
  assert.equal(r.headers.get("referrer-policy"), "no-referrer", label + " referrer");
  assert.ok(r.headers.get("content-security-policy"), label + " CSP present");
}

test("security headers on UI, asset, image, JSON, text, redirect and error responses", async () => {
  for (const p of ["/", "/index.html", "/styles.css", "/app.js", "/sigil.svg", "/og.png", "/src/lattice.mjs"]) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assertBaseHeaders(r, p);
    assert.match(r.headers.get("content-security-policy"), /default-src 'self'/, p + " keeps UI CSP");
    assert.match(r.headers.get("content-security-policy"), /frame-ancestors 'none'/, p);
  }
  for (const p of ["/api/health", "/api/stats", "/api/lattice", "/api/pattern-chain", "/llms.txt", "/fixtures/hvac.synthetic.json", "/nope", "/api/nope", "/fixtures/..%2Fx.json"]) {
    const r = await get(p);
    assertBaseHeaders(r, p);
    assert.equal(r.headers.get("content-security-policy"), API_CSP, p + " restrictive API CSP");
  }
  const d = await get("/api/download");
  assert.equal(d.status, 302);
  assertBaseHeaders(d, "/api/download");
  assert.equal(d.headers.get("content-security-policy"), API_CSP);
  const o = await get("/", { ASSETS: assets }, "OPTIONS");
  assert.equal(o.status, 204);
  assertBaseHeaders(o, "OPTIONS");
  const m = await get("/", { ASSETS: assets }, "DELETE");
  assert.equal(m.status, 405);
  assertBaseHeaders(m, "405");
  const bad = await get("/api/download?owner=__proto__");
  assert.equal(bad.status, 400);
  assertBaseHeaders(bad, "400");
  assert.equal(bad.headers.get("content-security-policy"), API_CSP);
});

test("download dims: valid inputs still count and redirect", async () => {
  for (const q of ["", "?branch=feat/x", "?branch=feat%2Fx", "?owner=someone&repo=AZConsequence", "?repo=other/AZConsequence", "?fork=1", "?fork=false", "?project=azconsequence", "?owner=A.b_c-1&repo=R.e_p-o&branch=release-1.0"]) {
    const r = await get("/api/download" + q);
    assert.equal(r.status, 302, q);
  }
  assert.equal(validateDims(new URLSearchParams("")).ok, true);
});

test("download dims: malformed, oversized and prototype-pollution inputs are rejected with 400", async () => {
  const big = "a".repeat(101);
  const cases = [
    "owner=__proto__", "owner=%5F%5Fproto%5F%5F", "repo=constructor", "branch=prototype", "owner=Constructor",
    "__proto__=1", "constructor=1", "prototype=1", "x%5B__proto__%5D=1",
    "owner=" + big, "repo=" + big, "branch=" + big, "fork=" + big, "project=" + big,
    "owner=", "branch=", "owner=../x", "branch=<b>", "branch=a..b", "branch=/main", "branch=main/", "branch=a//b",
    "owner=a/b", "repo=a/b/c", "repo=a%20b", "branch=a%20b", "fork=yes", "fork=2", "project=other",
    "owner=a&owner=b", "owner=someone&repo=other/AZConsequence", "branch=main%00",
  ];
  for (const q of cases) {
    for (const path of ["/api/download?", "/download?"]) {
      const r = await get(path + q.replace(/^\?/, ""));
      assert.equal(r.status, 400, path + q);
      const j = await r.json();
      assert.equal(j.error, "INVALID_DOWNLOAD_DIMS", q);
    }
    const h = await get("/api/download?" + q.replace(/^\?/, ""), { ASSETS: assets }, "HEAD");
    assert.equal(h.status, 400, "HEAD " + q);
  }
  // Rejected requests are not counted.
  const before = (await (await get("/api/stats")).json()).downloads;
  await get("/api/download?owner=__proto__");
  assert.equal((await (await get("/api/stats")).json()).downloads, before);
  // parseDims keeps its sanitizing fallback for direct callers.
  assert.deepEqual(parseDims(new URLSearchParams("owner=../x&branch=<b>")), { owner: "AzielEliab", repo: "AZConsequence", branch: "main", fork: "0" });
  assert.equal(Object.prototype.x, undefined);
});

test("in-memory download counter is capped at 256 keys when DOWNLOADS KV is unset", async () => {
  assert.equal(MAX_MEMORY_ENTRIES, 256);
  for (let i = 0; memoryCounterSize() < MAX_MEMORY_ENTRIES; i++) {
    const r = await get("/api/download?owner=filler" + i + "&repo=AZConsequence&branch=main");
    assert.equal(r.status, 302);
    assert.ok(i < 300, "cap reached");
  }
  assert.equal(memoryCounterSize(), 256);
  const refusedBefore = memoryCounterRefused();
  for (let i = 0; i < 50; i++) {
    const r = await get("/api/download?owner=overflow" + i + "&repo=AZConsequence");
    assert.equal(r.status, 302, "downloads still redirect past the cap");
    assert.equal(r.headers.get("location"), "https://github.com/AzielEliab/AZConsequence/archive/refs/heads/main.zip");
  }
  await get("/"); // view counter also cannot add a new key past the cap
  assert.equal(memoryCounterSize(), 256);
  assert.ok(memoryCounterRefused() >= refusedBefore + 50);
  // Existing keys keep counting.
  const s0 = await (await get("/api/stats")).json();
  await get("/api/download?owner=filler0&repo=AZConsequence&branch=main");
  const s1 = await (await get("/api/stats")).json();
  assert.equal(s1.counter_store, "memory");
  assert.equal(s1.downloads, s0.downloads + 1);
  assert.equal(memoryCounterSize(), 256);
});

test("/llms.txt describes AZConsequence, runtime integration, 4DMap chain and Lamb Lens", async () => {
  const r = await get("/llms.txt");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/plain/);
  const txt = await r.text();
  for (const s of ["AZConsequence", "Aziel Eliab", "aziel-runtime", "FragGate", "4dm.pattern_chain.azconsequence.v1", "non-personal public-info", "Peace → Clarity → Service", "deployed: false", "src/cli.mjs"]) assert.ok(txt.includes(s), s);
  assert.doesNotMatch(txt, /\b(signed|immutable)\b/i);
  assert.doesNotMatch(txt, /Service → Clarity → Peace/);
  assert.equal(txt, readFileSync(new URL("../ui/llms.txt", import.meta.url), "utf8"));
});

test("/og.png is a 1200x630 PNG and the UI carries OG and Twitter card tags", async () => {
  const r = await get("/og.png");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/png");
  const buf = Buffer.from(await r.arrayBuffer());
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(buf.readUInt32BE(16), 1200);
  assert.equal(buf.readUInt32BE(20), 630);
  assert.deepEqual(readFileSync(new URL("../worker/public/og.png", import.meta.url)), readFileSync(new URL("../ui/og.png", import.meta.url)));
  const html = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");
  assert.match(html, /<meta property="og:title" content="AZConsequence/);
  assert.match(html, /<meta property="og:description" content="[^"]+"/);
  assert.match(html, /<meta property="og:image" content="\/og\.png">/);
  assert.match(html, /<meta property="og:image:width" content="1200">/);
  assert.match(html, /<meta property="og:image:height" content="630">/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(html, /<meta name="twitter:image" content="\/og\.png">/);
  const served = await (await get("/")).text();
  assert.match(served, /twitter:card/);
});

test("download button label is honest while the Worker is not deployed", async () => {
  const html = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");
  assert.match(html, /Download archive \(Worker counter activates once deployed\)/);
  assert.doesNotMatch(html, /Counted download \(Worker\)/);
  assert.match(html, /deployed: false/);
});

test("wrangler Worker name is azconsequence and DOWNLOADS KV stays documented and unbound", () => {
  const toml = readFileSync(new URL("../worker/wrangler.toml", import.meta.url), "utf8");
  assert.match(toml, /^name = "azconsequence"$/m);
  assert.doesNotMatch(toml, /download-tracker/);
  assert.match(toml, /binding = "DOWNLOADS"/);
  assert.match(toml, /# \[\[kv_namespaces\]\]/);
  assert.match(toml, /does NOT deploy/);
});

test("Worker health reports worker azconsequence and no deployment claim", async () => {
  const h = await (await get("/api/health")).json();
  assert.equal(h.worker, "azconsequence");
  assert.equal(h.deployed_claim, false);
  assert.equal(h.deployed, false);
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { createWorkbench } from "../src/server.mjs";
import worker, { parseDims, counterKey } from "../worker/src/index.js";

const ui = (f) => readFileSync(new URL("../ui/" + f, import.meta.url), "utf8");
const fx = (f) => readFileSync(new URL("../fixtures/" + f, import.meta.url), "utf8");

test("UI carries the everblooming sigil, About Aziel, launch tags, download link", () => {
  const html = ui("index.html");
  assert.match(html, /class="sigil"/);
  assert.match(html, /Everblooming sigil/);
  assert.match(html, /id="about-aziel"/);
  assert.match(html, /About Aziel/);
  assert.match(html, /#AZConsequence/);
  assert.match(html, /Peace<\/b> → <b>Clarity<\/b> → <b>Service/);
  assert.match(html, /github\.com\/AzielEliab\/AZConsequence\/archive\/refs\/heads\/main\.zip/);
  assert.ok(existsSync(new URL("../ui/sigil.svg", import.meta.url)));
  assert.match(ui("sigil.svg"), /<svg/);
});
test("UI is vanilla and loads no external resources", () => {
  for (const f of ["index.html", "app.js", "styles.css"]) {
    const s = ui(f);
    assert.doesNotMatch(s, /(src|href)=["']https?:\/\/(?!github\.com)/, f);
    assert.doesNotMatch(s, /@import|cdn\./i, f);
  }
  assert.doesNotMatch(ui("app.js"), /\beval\(|innerHTML/);
});
test("UI copy avoids overclaim wording", () => {
  for (const f of ["index.html", "app.js"]) assert.doesNotMatch(ui(f), /\b(signed|immutable)\b/i, f);
});

async function withServer(fn) {
  const srv = createWorkbench();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + srv.address().port;
  try { await fn(base); } finally { await new Promise((r) => srv.close(r)); }
}
test("local server serves UI, assets, modules and fixtures", async () => {
  await withServer(async (b) => {
    for (const [p, type] of [["/", "text/html"], ["/styles.css", "text/css"], ["/app.js", "javascript"], ["/sigil.svg", "svg"], ["/src/ops.mjs", "javascript"], ["/fixtures/hvac.synthetic.json", "json"]]) {
      const r = await fetch(b + p);
      assert.equal(r.status, 200, p);
      assert.ok((r.headers.get("content-type") || "").includes(type), p);
    }
    assert.equal((await fetch(b + "/src/../LICENSE")).status, 404);
    const h = await (await fetch(b + "/api/health")).json();
    assert.equal(h.ok, true);
    assert.equal((await (await fetch(b + "/api/presets")).json()).length, 3);
  });
});
test("local server scores, seals, verifies, and applies the 4DMap gate", async () => {
  await withServer(async (b) => {
    const post = (p, body) => fetch(b + p, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    const s = await (await post("/api/score", fx("hvac.synthetic.json"))).json();
    assert.equal(s.result.status, "SCORED_MODEL_ONLY");
    assert.equal(s.receipt.seq, 1);
    const dup = await post("/api/score", '{"case_id":"a","case_id":"b"}');
    assert.equal(dup.status, 400);
    assert.equal((await dup.json()).code, "DUPLICATE_KEY");
    const blocked = await (await post("/api/export-4dmap", fx("personal.example.json"))).json();
    assert.equal(blocked.exported, false);
    assert.equal(blocked.reason, "PERSONAL_OR_NON_PUBLIC_BLOCKED");
    const ok = await (await post("/api/export-4dmap", fx("public-history.example.json"))).json();
    assert.equal(ok.exported, true);
    assert.equal(ok.entry.link_kind, "scenario_link_only");
    const l = await (await fetch(b + "/api/lattice")).json();
    assert.equal(l.verification.valid, true);
    assert.deepEqual(l.receipts.map((r) => r.kind), ["CASE_RUN", "CASE_RUN", "EXPORT_4DMAP"]);
    assert.equal((await (await post("/api/lattice/verify", "")).json()).valid, true);
    assert.equal((await (await fetch(b + "/api/pattern-chain")).json()).entries.length, 1);
    for (const op of ["trace_gaps", "report_preview", "validate_case"]) assert.equal((await post("/api/op/" + op, fx("hvac.synthetic.json"))).status, 200, op);
    assert.equal((await post("/api/op/nope", "{}")).status, 404);
  });
});

// Worker
function kv() {
  const m = new Map();
  return { m, async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); }, async list() { return { keys: [...m.keys()].map((name) => ({ name })), list_complete: true }; } };
}
const assets = { async fetch(req) { const p = new URL(req.url).pathname; const f = new URL("../worker/public" + (p === "/" ? "/index.html" : p), import.meta.url); return existsSync(f) ? new Response(readFileSync(f)) : new Response("nf", { status: 404 }); } };
test("worker assets are synced", () => {
  const files = readdirSync(new URL("../worker/public/", import.meta.url));
  for (const f of ["index.html", "app.js", "styles.css", "sigil.svg", "src", "fixtures"]) assert.ok(files.includes(f), f);
  assert.equal(readFileSync(new URL("../worker/public/app.js", import.meta.url), "utf8"), ui("app.js"));
});
test("worker serves UI with sigil and About Aziel", async () => {
  const r = await worker.fetch(new Request("https://w.example/"), { ASSETS: assets });
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Everblooming sigil/);
  assert.match(html, /About Aziel/);
  assert.match(r.headers.get("content-security-policy"), /default-src 'self'/);
  assert.equal((await worker.fetch(new Request("https://w.example/sigil.svg"), { ASSETS: assets })).status, 200);
  assert.equal((await worker.fetch(new Request("https://w.example/src/lattice.mjs"), { ASSETS: assets })).headers.get("content-type").includes("javascript"), true);
  assert.equal((await worker.fetch(new Request("https://w.example/nope"), { ASSETS: assets })).status, 404);
  const h = await (await worker.fetch(new Request("https://w.example/api/health"), {})).json();
  assert.equal(h.ok, true);
});
test("worker /api/download redirects to the GitHub archive and counts branches and forks (KV)", async () => {
  const DOWNLOADS = kv();
  const env = { ASSETS: assets, DOWNLOADS };
  const d1 = await worker.fetch(new Request("https://w.example/api/download"), env);
  assert.equal(d1.status, 302);
  assert.equal(d1.headers.get("location"), "https://github.com/AzielEliab/AZConsequence/archive/refs/heads/main.zip");
  await worker.fetch(new Request("https://w.example/api/download?branch=feat%2Fx"), env);
  await worker.fetch(new Request("https://w.example/api/download?branch=feat/x"), env);
  const f = await worker.fetch(new Request("https://w.example/api/download?owner=someone&repo=AZConsequence&branch=main"), env);
  assert.equal(f.headers.get("location"), "https://github.com/AzielEliab/AZConsequence/archive/refs/heads/main.zip");
  await worker.fetch(new Request("https://w.example/api/download", { method: "HEAD" }), env);
  const s = await (await worker.fetch(new Request("https://w.example/api/stats"), env)).json();
  assert.equal(s.downloads, 4);
  assert.equal(s.counter_store, "kv");
  assert.equal(s.by_branch.main, 2);
  assert.equal(s.by_branch["feat/x"], 2);
  assert.deepEqual(s.by_fork, { "0": 3, "1": 1 });
  assert.equal(s.by_repo["someone/AZConsequence"], 1);
});
test("worker falls back to in-memory counter without KV", async () => {
  const before = (await (await worker.fetch(new Request("https://w.example/api/stats"), {})).json()).downloads;
  await worker.fetch(new Request("https://w.example/download?fork=1"), {});
  const s = await (await worker.fetch(new Request("https://w.example/api/stats"), {})).json();
  assert.equal(s.counter_store, "memory");
  assert.equal(s.downloads, before + 1);
});
test("worker dims parsing sanitizes identifiers", () => {
  assert.deepEqual(parseDims(new URLSearchParams("owner=../x&branch=<b>")), { owner: "AzielEliab", repo: "AZConsequence", branch: "main", fork: "0" });
  assert.equal(counterKey(parseDims(new URLSearchParams("repo=other/AZConsequence"))), "azconsequence|other|AZConsequence|main|1");
});
test("worker engine API: strict validation, lattice, 4DMap gate", async () => {
  const post = (p, body) => worker.fetch(new Request("https://w.example" + p, { method: "POST", headers: { "Content-Type": "application/json" }, body }), { ASSETS: assets });
  const s = await (await post("/api/score", fx("hvac.synthetic.json"))).json();
  assert.equal(s.result.causal_conclusion, "ABSTAINED");
  assert.equal((await post("/api/score", '{"a":1,"a":2}')).status, 400);
  assert.equal((await (await post("/api/export-4dmap", fx("personal.example.json"))).json()).reason, "PERSONAL_OR_NON_PUBLIC_BLOCKED");
  assert.equal((await (await post("/api/export-4dmap", fx("public-history.example.json"))).json()).exported, true);
  assert.equal((await (await worker.fetch(new Request("https://w.example/api/lattice"), {})).json()).verification.valid, true);
  assert.equal((await (await worker.fetch(new Request("https://w.example/api/presets"), { ASSETS: assets })).json()).length, 3);
});
test("wrangler config does not deploy and declares assets", () => {
  const toml = readFileSync(new URL("../worker/wrangler.toml", import.meta.url), "utf8");
  assert.match(toml, /main = "src\/index.js"/);
  assert.match(toml, /does NOT deploy/);
});

test("Worker health and stats carry live:false and signed:false", async () => {
  for (const p of ["/api/health", "/api/stats"]) {
    const j = await (await worker.fetch(new Request("https://w.example" + p), { ASSETS: assets })).json();
    assert.equal(j.live, false, p);
    assert.equal(j.signed, false, p);
  }
});
test("UI has no visible 15:20 or identity-lock chrome and no .az names", () => {
  for (const f of ["index.html", "app.js"]) {
    assert.doesNotMatch(ui(f), /15:20|identity[- ]lock/i, f);
    assert.doesNotMatch(ui(f), /\.az(?![a-z])/i, f);
  }
});

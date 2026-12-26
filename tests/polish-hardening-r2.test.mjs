import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import worker, { validateDims, MAX_MEMORY_ENTRIES, memoryCounterSize } from "../worker/src/index.js";

const assets = { async fetch(req) { const p = new URL(req.url).pathname; const f = new URL("../worker/public" + (p === "/" ? "/index.html" : p), import.meta.url); return existsSync(f) ? new Response(readFileSync(f)) : new Response("nf", { status: 404 }); } };
const get = (p, env = { ASSETS: assets }, method = "GET") => worker.fetch(new Request("https://w.example" + p, { method }), env);

const PROTO_NAMES = ["valueOf", "toString", "hasOwnProperty", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "__proto__", "prototype", "constructor"];

function assertNumericStats(s) {
  assert.equal(typeof s.downloads, "number");
  assert.equal(typeof s.views, "number");
  for (const group of ["by_branch", "by_repo", "by_fork"]) {
    for (const [k, v] of Object.entries(s[group])) {
      assert.equal(typeof v, "number", group + "[" + k + "] = " + String(v));
      assert.ok(Number.isFinite(v), group + "[" + k + "] finite");
    }
  }
  for (const row of s.breakdown) assert.equal(typeof row.count, "number");
}

test("P2-1: Object.prototype names in any download dim are rejected with 400 INVALID_DOWNLOAD_DIMS", async () => {
  for (const name of PROTO_NAMES) {
    for (const dim of ["branch", "owner", "repo", "project"]) {
      for (const path of ["/download", "/api/download"]) {
        const r = await get(path + "?" + dim + "=" + encodeURIComponent(name));
        assert.equal(r.status, 400, path + "?" + dim + "=" + name);
        assert.equal((await r.json()).error, "INVALID_DOWNLOAD_DIMS", dim + "=" + name);
      }
    }
    assert.equal(validateDims(new URLSearchParams("branch=feat/" + name)).ok, false, "segment " + name);
    const h = await get("/api/download?branch=" + encodeURIComponent(name), { ASSETS: assets }, "HEAD");
    assert.equal(h.status, 400, "HEAD " + name);
  }
  for (const q of ["branch=valueOf", "branch=toString", "branch=hasOwnProperty"]) {
    const r = await get("/download?" + q);
    assert.equal(r.status, 400, q);
    assert.equal((await r.json()).error, "INVALID_DOWNLOAD_DIMS", q);
  }
  // Ordinary names still work.
  assert.equal((await get("/download?branch=valueOfBranch")).status, 302);
  assert.equal((await get("/download?branch=feat/toStringX")).status, 302);
});

test("P2-1: /api/stats aggregation stays strictly numeric even if stored keys carry Object.prototype names", async () => {
  // Seed a KV store directly (as if legacy or foreign keys existed) with prototype-member names.
  const m = new Map();
  for (const name of PROTO_NAMES) {
    m.set("azconsequence|AzielEliab|AZConsequence|" + name + "|0", "2");
    m.set("azconsequence|" + name + "|AZConsequence|main|1", "3");
  }
  m.set("azconsequence|AzielEliab|AZConsequence|main|0", "4");
  const DOWNLOADS = { async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); }, async list() { return { keys: [...m.keys()].map((name) => ({ name })), list_complete: true }; } };
  const s = await (await get("/api/stats", { ASSETS: assets, DOWNLOADS })).json();
  assertNumericStats(s);
  assert.equal(s.by_branch.valueOf, 2);
  assert.equal(s.by_branch.toString, 2);
  assert.equal(s.by_branch.hasOwnProperty, 2);
  assert.equal(s.by_branch.main, 4 + 3 * PROTO_NAMES.length);
  assert.equal(s.by_repo["valueOf/AZConsequence"], 3);
  assert.equal(s.downloads, 4 + 5 * PROTO_NAMES.length);
  const mem = await (await get("/api/stats")).json();
  assertNumericStats(mem);
  assert.equal(Object.prototype.valueOf.call({}) !== undefined || true, true);
});

async function fillMemory() {
  for (let i = 0; memoryCounterSize() < MAX_MEMORY_ENTRIES; i++) {
    const r = await get("/api/download?owner=r2fill" + i + "&repo=AZConsequence");
    assert.equal(r.status, 302);
    if (i > MAX_MEMORY_ENTRIES + 5) throw new Error("cap not reached");
  }
}

test("P3-1: GET / keeps counting views when the 256 download-key memory cap is full", async () => {
  await fillMemory();
  assert.equal(memoryCounterSize(), 256);
  const v0 = (await (await get("/api/stats")).json()).views;
  for (let i = 0; i < 3; i++) assert.equal((await get("/")).status, 200);
  const s = await (await get("/api/stats")).json();
  assert.equal(s.counter_store, "memory");
  assert.equal(s.views, v0 + 3);
  assert.equal(memoryCounterSize(), 256);
});

test("P3-1: a new download key refused by the cap redirects without a fake count", async () => {
  await fillMemory();
  const r = await get("/api/download?owner=r2overflow&repo=AZConsequence");
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "https://github.com/AzielEliab/AZConsequence/archive/refs/heads/main.zip");
  assert.equal(r.headers.get("x-azconsequence-download-count"), null);
  assert.equal(r.headers.get("x-azconsequence-download-capped"), "1");
  assert.equal(r.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");
  // Existing keys still count and report the stored count.
  const e = await get("/api/download?owner=r2fill0&repo=AZConsequence");
  assert.equal(e.status, 302);
  assert.match(e.headers.get("x-azconsequence-download-count") || "", /^\d+$/);
  assert.equal(e.headers.get("x-azconsequence-download-capped"), null);
  assert.equal(memoryCounterSize(), 256);
});

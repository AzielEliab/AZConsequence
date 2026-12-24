// Regression tests for AuditBot P2-1 (__proto__ bypass) and quick P3 hardenings.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseStrictJson } from "../src/validator.mjs";
import * as ops from "../src/ops.mjs";
import { Lattice, verifyChain, computeReceiptHash } from "../src/lattice.mjs";
import { splitCase, temporalWindow, verifyPatternChain, buildPatternEntry } from "../src/pattern-chain.mjs";
import { scoreScenarios } from "../src/core.mjs";
import { createWorkbench } from "../src/server.mjs";
import worker from "../worker/src/index.js";

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const raw = readFileSync(new URL("../fixtures/hvac.synthetic.json", import.meta.url), "utf8");
const dir = mkdtempSync(join(tmpdir(), "azc-hardening-"));
const write = (name, text) => { const f = join(dir, name); writeFileSync(f, text); return f; };
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

// (a) hvac plus a top-level "__proto__" key.
const protoTop = raw.replace(/^\s*\{/, '{"__proto__": {"polluted": true},');
// (b) evidence_groups and observation moved inside a top-level "__proto__" object.
function movedInsideProto() {
  const o = JSON.parse(raw);
  const inner = { evidence_groups: o.evidence_groups, observation: o.observation };
  delete o.evidence_groups; delete o.observation;
  return JSON.stringify(o).replace(/^\{/, '{"__proto__": ' + JSON.stringify(inner) + ',');
}
const protoMoved = movedInsideProto();

test("P2-1: strict parser keeps __proto__ as an own property", () => {
  const o = parseStrictJson(protoTop);
  assert.equal(Object.hasOwn(o, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(o), Object.prototype);
});

test("P2-1: splitCase never lets __proto__ become a prototype", () => {
  for (const text of [protoTop, protoMoved]) {
    const { scenario } = splitCase(parseStrictJson(text));
    assert.equal(Object.getPrototypeOf(scenario), Object.prototype);
    assert.equal(Object.hasOwn(scenario, "__proto__"), true);
  }
  const moved = splitCase(parseStrictJson(protoMoved)).scenario;
  assert.equal(Object.hasOwn(moved, "evidence_groups"), false);
});

for (const [label, text] of [["(a) top-level __proto__", protoTop], ["(b) evidence_groups/observation inside __proto__", protoMoved]]) {
  test("P2-1 " + label + ": CLI validate fails closed", () => {
    const base = cli("validate", write("base.json", raw));
    assert.equal(base.status, 0);
    const r = cli("validate", write("p.json", text));
    assert.notEqual(r.status, 0);
    assert.equal(JSON.parse(r.stdout).valid, false);
  });
  test("P2-1 " + label + ": ops.validate_case fails closed", () => {
    assert.equal(ops.validate_case(parseStrictJson(raw)).valid, true);
    const r = ops.validate_case(parseStrictJson(text));
    assert.equal(r.valid, false);
    assert.ok(r.errors.some((e) => e.code === "RESERVED_KEY"));
    assert.equal(ops.validate_case(text).valid, false);
  });
  test("P2-1 " + label + ": ops.score_scenarios fails closed", async () => {
    await assert.rejects(async () => ops.score_scenarios(parseStrictJson(text)));
    await assert.rejects(async () => ops.dispatch("score_scenarios", parseStrictJson(text)));
  });
}

test("P2-1: reserved keys at depth and non-plain prototypes are rejected", () => {
  const nested = JSON.parse(raw);
  nested.evidence_groups[0].likelihoods = JSON.parse('{"__proto__": 1}');
  assert.equal(ops.validate_case(nested).valid, false);
  const ctor = JSON.parse(raw); ctor.hypotheses[0].constructor = {};
  assert.equal(ops.validate_case(ctor).valid, false);
  const inherited = Object.create(JSON.parse(raw));
  assert.equal(ops.validate_case(inherited).valid, false);
  const viaSplit = splitCase(inherited).scenario;
  assert.notEqual(Object.getPrototypeOf(viaSplit), Object.prototype);
  assert.equal(ops.validate_case(viaSplit).valid, false);
});

test("P3: verifyChain rejects rehashed receipts with added keys", async () => {
  const l = new Lattice();
  const a = JSON.parse(raw);
  await l.append({ case_id: a.case_id, kind: "CASE_RUN", input: a, output: scoreScenarios(a) });
  const good = l.toJSON();
  assert.equal((await verifyChain(good)).valid, true);
  for (const extra of [{ live: true }, { signed: true }, { live: true, signed: true }]) {
    const t = structuredClone(good);
    Object.assign(t[0], extra);
    t[0].receipt_hash = await computeReceiptHash(t[0]);
    const v = await verifyChain(t);
    assert.equal(v.valid, false);
    assert.ok(v.errors.some((e) => /key set/.test(e)));
  }
  const missing = structuredClone(good); delete missing[0].reason;
  missing[0].receipt_hash = await computeReceiptHash(missing[0]);
  assert.equal((await verifyChain(missing)).valid, false);
});

async function patternChain() {
  const k = JSON.parse(readFileSync(new URL("../fixtures/public-history.example.json", import.meta.url), "utf8"));
  const { scenario } = splitCase(k);
  const result = scoreScenarios(scenario);
  const l = new Lattice();
  const receipt = await l.append({ case_id: scenario.case_id, input: scenario, output: result, recorded_at: "2026-12-24T00:00:00Z" });
  const b = await buildPatternEntry({ kase: k, result, receipt, seq: "0", scenario, recorded_at: "2026-12-24T00:00:00Z" });
  assert.equal(b.exported, true);
  return [b.entry];
}

test("P3: verifyPatternChain requires h on every entry", async () => {
  const chain = await patternChain();
  assert.equal((await verifyPatternChain(chain)).valid, true);
  const noH = structuredClone(chain); delete noH[0].h;
  assert.equal((await verifyPatternChain(noH)).valid, false);
  const badH = structuredClone(chain); badH[0].h = "XYZ";
  assert.equal((await verifyPatternChain(badH)).valid, false);
});

test("P3: temporal windows keep years 0000-0099 instead of mapping to 1900s", () => {
  assert.equal(temporalWindow({ start: "0000", end: "0001" }).start, "0000-01-01T00:00:00Z");
  assert.equal(temporalWindow({ start: "0000", end: "0001" }).end, "0002-01-01T00:00:00Z");
  assert.equal(temporalWindow({ start: "0050-03", end: "0050-03-05" }).start, "0050-03-01T00:00:00Z");
  assert.equal(temporalWindow({ start: "0050-03", end: "0050-03-05" }).end, "0050-03-06T00:00:00Z");
  assert.equal(temporalWindow({ start: "0099-12-31", end: "0099-12-31" }).end, "0100-01-01T00:00:00Z");
  assert.equal(temporalWindow({ start: "1936" }).start, "1936-01-01T00:00:00Z");
});

async function withServer(fn) {
  const srv = createWorkbench();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try { await fn("http://127.0.0.1:" + srv.address().port); } finally { await new Promise((r) => srv.close(r)); }
}

test("P3: local server rejects text/plain POSTs and EXPORT_4DMAP kind on /api/score", async () => {
  await withServer(async (b) => {
    const plain = await fetch(b + "/api/score", { method: "POST", headers: { "Content-Type": "text/plain" }, body: raw });
    assert.equal(plain.status, 415);
    const none = await fetch(b + "/api/op/validate_case", { method: "POST", body: raw });
    assert.equal(none.status, 415);
    const bad = await fetch(b + "/api/score", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ case: JSON.parse(raw), kind: "EXPORT_4DMAP" }) });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, "INVALID_KIND");
    assert.equal((await (await fetch(b + "/api/lattice")).json()).receipts.length, 0);
    const ok = await fetch(b + "/api/score", { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: raw });
    assert.equal(ok.status, 200);
  });
});

test("P3: Worker rejects text/plain POSTs and EXPORT_4DMAP kind on /api/score", async () => {
  const post = (p, body, ct) => worker.fetch(new Request("https://w.example" + p, { method: "POST", headers: ct ? { "Content-Type": ct } : {}, body }), {});
  assert.equal((await post("/api/score", raw, "text/plain")).status, 415);
  assert.equal((await post("/api/score", raw)).status, 415);
  const bad = await post("/api/score", JSON.stringify({ case: JSON.parse(raw), kind: "EXPORT_4DMAP" }), "application/json");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "INVALID_KIND");
  assert.equal((await post("/api/score", raw, "application/json")).status, 200);
});

test("P3: in-memory lattice is capped at 256 receipts (server and Worker)", async () => {
  const base = JSON.parse(raw);
  await withServer(async (b) => {
    let last = 200;
    for (let i = 0; i < 300 && last === 200; i++) {
      const c = { ...base, case_id: "cap-" + i };
      last = (await fetch(b + "/api/score", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(c) })).status;
    }
    assert.equal(last, 429);
    assert.equal((await (await fetch(b + "/api/lattice")).json()).receipts.length, 256);
  });
  let last = 200;
  for (let i = 0; i < 300 && last === 200; i++) {
    const c = { ...base, case_id: "wcap-" + i };
    last = (await worker.fetch(new Request("https://w.example/api/score", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(c) }), {})).status;
  }
  assert.equal(last, 429);
  assert.ok((await (await worker.fetch(new Request("https://w.example/api/lattice"), {})).json()).receipts.length <= 256);
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { privacyGate, buildPatternEntry, verifyPatternChain, BLOCKED } from "../src/pattern-chain.mjs";
import { Lattice } from "../src/lattice.mjs";
import { scoreScenarios } from "../src/core.mjs";
import { exportPattern } from "../src/ops.mjs";
import { splitCase } from "../src/pattern-chain.mjs";

const load = (f) => JSON.parse(readFileSync(new URL("../fixtures/" + f, import.meta.url), "utf8"));
async function scored(kase) {
  const { scenario } = splitCase(kase);
  const result = scoreScenarios(scenario);
  const l = new Lattice();
  const receipt = await l.append({ case_id: scenario.case_id, input: scenario, output: result });
  return { result, receipt, lattice: l };
}

test("public non-personal case is eligible", () => {
  assert.equal(privacyGate(load("public-history.example.json")).eligible, true);
});
test("public non-personal case exports a scenario-link-only hash-linked entry", async () => {
  const k = load("public-history.example.json");
  const { result, receipt } = await scored(k);
  const r = await buildPatternEntry({ kase: k, result, receipt });
  assert.equal(r.exported, true);
  const e = r.entry;
  assert.equal(e.chain, "azconsequence");
  assert.equal(e.link_kind, "scenario_link_only");
  assert.equal(e.baseline_promotion, false);
  assert.equal(e.case_id, k.case_id);
  assert.equal(e.receipt_hash, receipt.receipt_hash);
  assert.equal(e.schema, "4dm.pattern_chain.azconsequence.v1");
  assert.equal(e.personal, false);
  assert.equal(e.public_info, true);
  assert.equal(e.seq, "0");
  assert.equal(e.prev, "0".repeat(64));
  assert.match(e.recorded_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  assert.equal(e.temporal_window.start, "1815-04-01T00:00:00Z");
  assert.equal(e.temporal_window.end, "1817-01-01T00:00:00Z");
  assert.deepEqual(Object.keys(e.temporal_window).sort(), ["basis", "end", "start"]);
  assert.equal(e.spatial_region.public, true);
  assert.ok(Array.isArray(e.top_scenarios) && e.top_scenarios.length >= 1);
  for (const t of e.top_scenarios) { assert.equal(typeof t.id, "string"); assert.equal(typeof t.label, "string"); assert.ok(t.posterior >= 0 && t.posterior <= 1); }
  assert.equal(e.top_scenarios[0].id, "volcanic_forcing");
  assert.equal(typeof e.rank_unstable, "boolean");
  assert.ok(e.evidence_gaps.every((g) => typeof g === "string"));
  assert.ok(e.evidence_gaps.some((g) => g.startsWith("UNAVAILABLE_EVIDENCE:solar-proxy-series")));
  assert.deepEqual(Object.keys(e).sort(), ["baseline_promotion", "case_id", "chain", "evidence_gaps", "h", "link_kind", "personal", "prev", "public_info", "rank_unstable", "receipt_hash", "recorded_at", "schema", "seq", "spatial_region", "temporal_window", "top_scenarios"]);
  assert.equal((await verifyPatternChain([e])).valid, true);
});
test("personal case is blocked", async () => {
  const k = load("personal.example.json");
  const { result, receipt } = await scored(k);
  const r = await buildPatternEntry({ kase: k, result, receipt });
  assert.equal(r.exported, false);
  assert.equal(r.reason, BLOCKED);
});
test("missing visibility fails closed", async () => {
  const k = load("hvac.synthetic.json");
  const { result, receipt } = await scored(k);
  const r = await buildPatternEntry({ kase: k, result, receipt });
  assert.deepEqual([r.exported, r.reason], [false, BLOCKED]);
});
const ambiguous = [
  ["personal missing", { public_info: true }],
  ["public_info missing", { personal: false }],
  ["personal as string", { personal: "false", public_info: true }],
  ["public_info as string", { personal: false, public_info: "true" }],
  ["personal null", { personal: null, public_info: true }],
  ["personal true", { personal: true, public_info: true }],
  ["public_info false", { personal: false, public_info: false }],
  ["unknown visibility field", { personal: false, public_info: true, share: true }],
  ["flags array non-empty", { personal: false, public_info: true, personal_data_flags: ["email"] }],
  ["flags object ambiguous", { personal: false, public_info: true, personal_data_flags: { name: null } }],
  ["flags string", { personal: false, public_info: true, personal_data_flags: "none" }],
];
for (const [name, vis] of ambiguous) test("gate fails closed: " + name, () => {
  const k = load("public-history.example.json"); k.visibility = vis;
  assert.equal(privacyGate(k).eligible, false);
});
test("personal-data flags at case level block export", () => {
  for (const f of ["personal_data", "pii", "contains_personal_data", "living_person", "personal_notes"]) {
    const k = load("public-history.example.json"); k[f] = f === "personal_notes" ? "x" : true;
    assert.equal(privacyGate(k).eligible, false, f);
  }
  const k = load("public-history.example.json"); k.pii = false;
  assert.equal(privacyGate(k).eligible, true);
});
test("non-public spatial region is omitted", async () => {
  const k = load("public-history.example.json"); k.spatial_region = { public: false, label: "hidden", lat: 1, lon: 2 };
  const { result, receipt } = await scored(k);
  const r = await buildPatternEntry({ kase: k, result, receipt });
  assert.equal(r.exported, true);
  assert.equal(r.entry.spatial_region, null);
  const k2 = load("public-history.example.json"); delete k2.spatial_region.public;
  assert.equal((await buildPatternEntry({ kase: k2, result, receipt })).entry.spatial_region, null);
});
test("receipt must match case and result", async () => {
  const k = load("public-history.example.json");
  const { result, receipt } = await scored(k);
  assert.equal((await buildPatternEntry({ kase: k, result, receipt: null })).reason, "NO_RECEIPT");
  assert.equal((await buildPatternEntry({ kase: k, result: { ...result, status: "PRIOR_ONLY" }, receipt })).reason, "RECEIPT_OUTPUT_MISMATCH");
  assert.equal((await buildPatternEntry({ kase: { ...k, case_id: "other" }, result, receipt })).reason, "RECEIPT_CASE_MISMATCH");
});
test("pattern chain tamper, reorder and deletion fail closed", async () => {
  const lattice = new Lattice(), chain = [];
  const k = load("public-history.example.json");
  await exportPattern(lattice, chain, k);
  await exportPattern(lattice, chain, { ...k, case_id: "public-history-second" });
  assert.equal(chain.length, 2);
  assert.equal((await verifyPatternChain(chain)).valid, true);
  const t = structuredClone(chain); t[0].top_scenarios = ["other"];
  assert.equal((await verifyPatternChain(t)).valid, false);
  const b = structuredClone(chain); b[0].baseline_promotion = true;
  assert.equal((await verifyPatternChain(b)).valid, false);
  assert.equal((await verifyPatternChain([chain[1], chain[0]])).valid, false);
  assert.equal((await verifyPatternChain([chain[1]])).valid, false);
});
test("exportPattern records EXPORT_4DMAP receipt only when exported", async () => {
  const lattice = new Lattice(), chain = [];
  const blocked = await exportPattern(lattice, chain, load("personal.example.json"));
  assert.equal(blocked.exported, false);
  assert.equal(lattice.length, 0);
  const ok = await exportPattern(lattice, chain, load("public-history.example.json"));
  assert.equal(ok.exported, true);
  assert.deepEqual(lattice.toJSON().map((r) => r.kind), ["CASE_RUN", "EXPORT_4DMAP"]);
});

test("4DMap envelope: string seq links by previous h and recorded_at normalizes to UTC Z", async () => {
  const lattice = new Lattice(), chain = [];
  const k = load("public-history.example.json");
  await exportPattern(lattice, chain, k, { recorded_at: "2026-12-24T10:00:00-05:00" });
  await exportPattern(lattice, chain, { ...k, case_id: "public-history-second" });
  assert.deepEqual(chain.map((e) => e.seq), ["0", "1"]);
  assert.equal(chain[0].recorded_at, "2026-12-24T15:00:00Z");
  assert.equal(chain[1].prev, chain[0].h);
  assert.match(chain[1].recorded_at, /Z$/);
  assert.equal((await verifyPatternChain(chain, { expected_head: chain[1].h })).valid, true);
  const f = structuredClone(chain); f[1].personal = true;
  assert.equal((await verifyPatternChain(f)).valid, false);
  const g = structuredClone(chain); g[0].extra = 1;
  assert.equal((await verifyPatternChain(g)).valid, false);
});
test("4DMap envelope: invalid recorded_at and source_refs fail closed; valid source_refs pass through", async () => {
  const k = load("public-history.example.json");
  const { result, receipt } = await scored(k);
  assert.equal((await buildPatternEntry({ kase: k, result, receipt, recorded_at: "2026-12-24T10:00:00" })).reason, "INVALID_RECORDED_AT");
  assert.equal((await buildPatternEntry({ kase: { ...k, source_refs: ["zz"] }, result, receipt })).reason, "INVALID_SOURCE_REFS");
  const ok = await buildPatternEntry({ kase: { ...k, source_refs: ["a".repeat(64)] }, result, receipt });
  assert.deepEqual(ok.entry.source_refs, ["a".repeat(64)]);
  const d = await buildPatternEntry({ kase: k, result, receipt, now: new Date("2026-12-24T15:23:00Z") });
  assert.equal(d.entry.recorded_at, "2026-12-24T15:23:00Z");
  assert.equal(d.recorded_at_defaulted, true);
});
test("spatial_region rejects fabricated 0,0 and placed coordinates without uncertainty", async () => {
  const k = load("public-history.example.json");
  const { result, receipt } = await scored(k);
  const at = async (spatial_region) => (await buildPatternEntry({ kase: { ...k, spatial_region }, result, receipt })).entry.spatial_region;
  assert.equal(await at({ public: true, lat: 0, lon: 0, uncertainty_km: 5 }), null);
  assert.equal(await at({ public: true, coordinates: [0, 0] }), null);
  assert.equal(await at({ public: true, label: "region", lat: 0, lon: 0 }), null);
  assert.deepEqual(await at({ public: true, label: "region", lat: 10, lon: 20 }), { public: true, label: "region", coordinates_omitted: "placed coordinates without declared uncertainty are not emitted" });
  assert.deepEqual(await at({ public: true, lat: 10, lon: 20, uncertainty_km: 50 }), { public: true, lat: 10, lon: 20, uncertainty_km: 50 });
});
test("temporal_window leaves unparseable or reversed bounds null", async () => {
  const k = load("public-history.example.json");
  const { result, receipt } = await scored(k);
  const w = async (temporal_window) => (await buildPatternEntry({ kase: { ...k, temporal_window }, result, receipt })).entry.temporal_window;
  assert.deepEqual(await w(undefined), { start: null, end: null, basis: null });
  assert.equal((await w({ start: "soon", end: 12 })).start, null);
  const rev = await w({ start: "1820", end: "1810" });
  assert.deepEqual([rev.start, rev.end], [null, null]);
  const z = await w({ start: "1815-04-05T02:00:00+02:00", end: "1816-01-01T00:00:00Z" });
  assert.deepEqual([z.start, z.end], ["1815-04-05T00:00:00Z", "1816-01-01T00:00:00Z"]);
});

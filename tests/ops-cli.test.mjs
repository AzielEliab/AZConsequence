import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as ops from "../src/ops.mjs";
import { Lattice } from "../src/lattice.mjs";

const fx = (f) => new URL("../fixtures/" + f, import.meta.url);
const raw = (f) => readFileSync(fx(f), "utf8");
const get = () => JSON.parse(raw("hvac.synthetic.json"));
const expected = JSON.parse(raw("hvac.synthetic.result.json"));

test("exactly 8 clean operations", () => {
  assert.deepEqual([...ops.OPS], ["health", "describe_domain", "validate_case", "score_scenarios", "trace_gaps", "compare_models", "report_preview", "verify_export"]);
});
test("health is honest about mode and deployment", async () => {
  const h = await ops.dispatch("health");
  assert.equal(h.ok, true);
  assert.equal(h.runtime_registered, false);
  assert.equal(h.deployed, false);
  assert.equal(h.causal_conclusion, "ABSTAINED");
  assert.equal(h.policy, "Peace -> Clarity -> Service");
});
test("describe_domain lists domains and unknown domain falls back honestly", async () => {
  assert.ok((await ops.dispatch("describe_domain")).domains.length >= 3);
  assert.equal(ops.describe_domain({ domain_id: "hvac_synthetic" }).status, "TESTED");
  assert.equal(ops.describe_domain({ domain_id: "astrology" }).status, "UNKNOWN_DOMAIN");
});
test("validate_case accepts object and raw text, reports gate", async () => {
  assert.equal(ops.validate_case(get()).valid, true);
  assert.equal(ops.validate_case(raw("hvac.synthetic.json")).valid, true);
  const p = ops.validate_case(raw("public-history.example.json"));
  assert.equal(p.valid, true);
  assert.equal(p.pattern_chain_eligible, true);
  assert.equal(ops.validate_case(get()).pattern_chain_eligible, false);
  const bad = ops.validate_case('{"a":1,"a":2}');
  assert.equal(bad.valid, false);
});
test("score_scenarios matches reference result exactly and applies strict checks", () => {
  const REF = ["case_id", "schema_version", "engine_version", "confidence_kind", "causal_conclusion", "families_used", "duplicates_ignored", "unavailable", "assumptions", "status", "posterior", "rank_unstable", "sensitivity_grid", "grid_ranges", "notes", "reason"];
  const refOnly = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => REF.includes(k)));
  assert.deepEqual(refOnly(ops.score_scenarios(get())), expected);
  assert.deepEqual(refOnly(ops.score_scenarios(raw("hvac.synthetic.json"))), expected);
  const a = get(); a.extra = true;
  assert.throws(() => ops.score_scenarios(a), /unknown field/);
  assert.throws(() => ops.score_scenarios(raw("hvac.synthetic.json").replace('"prior":0.4', '"prior":0.4,"prior":0.1')), /duplicate/);
});
test("trace_gaps reports unavailable, instability, duplicates and next questions", () => {
  const g = ops.trace_gaps(get());
  assert.deepEqual(g.gaps.map((x) => x.kind), ["UNAVAILABLE_EVIDENCE", "RANK_UNSTABLE", "DUPLICATE_LINEAGE"]);
  assert.ok(g.next_tests.length >= 3);
  assert.equal(g.causal_conclusion, "ABSTAINED");
});
test("compare_models compares two model-conditional results", () => {
  const b = get(); b.case_id = "hvac-alt"; b.evidence_groups[3] = { id: "source-c", lineage_id: "family-c", availability: "observed", likelihoods: { thermal: 0.2, electrical: 0.8, combined: 0.4, other: 0.2 } };
  const c = ops.compare_models({ left: get(), right: b });
  assert.equal(c.deltas.length, 4);
  assert.ok(c.total_variation_distance > 0);
  const same = ops.compare_models({ left: get(), right: get() });
  assert.equal(same.total_variation_distance, 0);
  assert.equal(same.top_changed, false);
  assert.throws(() => ops.compare_models({ left: get() }), /left, right/);
});
test("report_preview writes nothing and abstains", () => {
  const r = ops.report_preview(get());
  assert.equal(r.preview, true);
  assert.equal(r.writes, false);
  assert.equal(r.closure_state, "PARTIAL");
  assert.equal(r.scenarios.length, 4);
  assert.equal(r.causal_conclusion, "ABSTAINED");
});
test("verify_export verifies lattice and linked pattern chain", async () => {
  const lattice = new Lattice();
  const chain = [];
  await ops.scoreAndRecord(lattice, get());
  await ops.exportPattern(lattice, chain, JSON.parse(raw("public-history.example.json")));
  const ok = await ops.verify_export({ lattice: lattice.toJSON(), pattern_chain: chain });
  assert.equal(ok.valid, true, JSON.stringify(ok));
  const orphan = await ops.verify_export({ lattice: lattice.toJSON().slice(0, 1), pattern_chain: chain });
  assert.equal(orphan.valid, false);
  const tampered = lattice.toJSON(); tampered[0].kind = "CORRECTION";
  assert.equal((await ops.verify_export(tampered)).valid, false);
  await assert.rejects(ops.verify_export({}), /requires/);
});
test("unknown op rejected", async () => {
  await assert.rejects(ops.dispatch("delete_everything"), /unknown op/);
});
test("scoreAndRecord versions evidence updates", async () => {
  const l = new Lattice();
  assert.equal((await ops.scoreAndRecord(l, get())).receipt.kind, "CASE_RUN");
  assert.equal((await ops.scoreAndRecord(l, get())).receipt.kind, "EVIDENCE_UPDATE");
  assert.equal((await ops.scoreAndRecord(l, get(), { kind: "CORRECTION", reason: "fix" })).receipt.kind, "CORRECTION");
});

// CLI
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
test("CLI direct file invocation preserves reference output byte-for-byte", () => {
  const r = cli(fileURLToPath(fx("hvac.synthetic.json")));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, JSON.stringify(expected, null, 2) + "\n");
  const s = cli("score", fileURLToPath(fx("hvac.synthetic.json")));
  assert.equal(s.stdout, r.stdout);
});
test("CLI validate, trace-gaps, lattice, verify-chain, export-4dmap", () => {
  const dir = mkdtempSync(join(tmpdir(), "azc-cli-"));
  try {
    assert.equal(cli("validate", fileURLToPath(fx("hvac.synthetic.json"))).status, 0);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, raw("hvac.synthetic.json").replace('"case_id":"hvac-synthetic"', '"case_id":"hvac-synthetic","case_id":"x"'));
    const b = cli("validate", bad);
    assert.equal(b.status, 1);
    assert.match(b.stdout, /DUPLICATE_KEY/);
    assert.equal(cli("trace-gaps", fileURLToPath(fx("hvac.synthetic.json"))).status, 0);
    const lat = join(dir, "lattice.json"), pc = join(dir, "pattern.json");
    assert.equal(cli("score", fileURLToPath(fx("hvac.synthetic.json")), "--lattice", lat).status, 0);
    assert.equal(cli("score", fileURLToPath(fx("public-history.example.json")), "--lattice", lat).status, 0);
    const v = cli("verify-chain", lat);
    assert.equal(v.status, 0);
    assert.equal(JSON.parse(v.stdout).valid, true);
    const e = cli("export-4dmap", fileURLToPath(fx("public-history.example.json")), "--lattice", lat, "--pattern-chain", pc);
    assert.equal(e.status, 0);
    assert.equal(JSON.parse(e.stdout).exported, true);
    const p = cli("export-4dmap", fileURLToPath(fx("personal.example.json")), "--lattice", lat, "--pattern-chain", pc);
    assert.equal(p.status, 3);
    assert.equal(JSON.parse(p.stdout).reason, "PERSONAL_OR_NON_PUBLIC_BLOCKED");
    const chain = JSON.parse(readFileSync(lat, "utf8"));
    assert.deepEqual(chain.map((r) => r.kind), ["CASE_RUN", "CASE_RUN", "EXPORT_4DMAP"]);
    chain[0].case_id = "tampered";
    writeFileSync(lat, JSON.stringify(chain));
    const t = cli("verify-chain", lat);
    assert.equal(t.status, 1);
    assert.equal(JSON.parse(t.stdout).valid, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("CLI missing file fails cleanly", () => {
  const r = cli("score", "/nonexistent/azc.json");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /INVALID/);
});

const DIAG = ["feasible_state", "observation_coverage", "model_posterior", "calibration_status", "sensitivity_interval", "identification_status", "unresolved_alternatives"];
test("score_scenarios and report_preview keep the seven diagnostic fields separate", () => {
  for (const r of [ops.score_scenarios(get()), ops.report_preview(get())]) {
    for (const k of DIAG) assert.ok(Object.hasOwn(r, k), k);
    assert.equal(r.calibration_status, "UNCALIBRATED");
    assert.equal(r.identification_status, "NOT_IDENTIFIED");
    assert.deepEqual(r.model_posterior, expected.posterior);
    assert.equal(r.observation_coverage.unavailable_groups, 1);
    assert.deepEqual(r.observation_coverage.unavailable, ["source-c"]);
    assert.equal(r.sensitivity_interval.kind, "SENSITIVITY_GRID_RANGE");
    assert.ok(Array.isArray(r.unresolved_alternatives) && r.unresolved_alternatives.length >= 2);
    assert.equal(Object.hasOwn(r, "truth_score"), false);
  }
});
test("every operation carries live:false and signed:false honesty flags", async () => {
  const outs = [await ops.dispatch("health"), ops.describe_domain(), ops.validate_case(get()), ops.score_scenarios(get()), ops.trace_gaps(get()), ops.compare_models({ left: get(), right: get() }), ops.report_preview(get()), await ops.verify_export({ lattice: [] })];
  for (const o of outs) { assert.equal(o.live, false); assert.equal(o.signed, false); }
});

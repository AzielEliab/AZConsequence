import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonicalize, sha256Hex, Lattice, verifyChain, GENESIS_HASH, computeReceiptHash } from "../src/lattice.mjs";
import { scoreScenarios } from "../src/core.mjs";

const get = () => JSON.parse(readFileSync(new URL("../fixtures/hvac.synthetic.json", import.meta.url), "utf8"));

async function build() {
  const l = new Lattice();
  const a = get(); const ra = scoreScenarios(a);
  await l.append({ case_id: a.case_id, kind: "CASE_RUN", input: a, output: ra });
  const b = get(); b.evidence_groups[3] = { id: "source-c", lineage_id: "family-c", availability: "observed", likelihoods: { thermal: 0.3, electrical: 0.6, combined: 0.5, other: 0.2 } };
  await l.append({ case_id: b.case_id, kind: "EVIDENCE_UPDATE", input: b, output: scoreScenarios(b), reason: "source-c became available" });
  await l.append({ case_id: "other-case", kind: "CASE_RUN", input: { x: 1 }, output: { y: 2 } });
  await l.append({ case_id: a.case_id, kind: "CORRECTION", input: a, output: ra, reason: "prior typo corrected" });
  return l;
}

test("JCS canonicalization sorts keys by UTF-16 code units and drops whitespace", () => {
  assert.equal(canonicalize({ b: 1, a: [true, null, "x"], c: { z: 0, y: -0 } }), '{"a":[true,null,"x"],"b":1,"c":{"y":0,"z":0}}');
  assert.equal(canonicalize({ "\u20ac": 1, "\r": 2, "1": 3, "\u00f6": 4 }), '{"\\r":2,"1":3,"\u00f6":4,"\u20ac":1}');
  assert.equal(canonicalize({ a: "\u20ac$\u000f\nA'B\"\\\\/" }), '{"a":"€$\\u000f\\nA\'B\\"\\\\\\\\/"}');
});
test("JCS number serialization follows ECMAScript", () => {
  assert.equal(canonicalize([1e21, 1e-7, 333333333.33333329, 4.5, 2e-3, 1e-27, 1e20, 5e-324]), "[1e+21,1e-7,333333333.3333333,4.5,0.002,1e-27,100000000000000000000,5e-324]");
});
test("canonicalization rejects non-finite numbers and lone surrogates", () => {
  assert.throws(() => canonicalize({ a: NaN }), /non-finite/);
  assert.throws(() => canonicalize([Infinity]), /non-finite/);
  assert.throws(() => canonicalize("\ud800"), /surrogate/);
});
test("SHA-256 known vector", async () => {
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
test("receipts carry required hash-linked fields and honest labels", async () => {
  const l = await build();
  const r = l.toJSON()[0];
  for (const k of ["seq", "prev_hash", "input_sha256", "output_sha256", "receipt_hash", "policy", "causal_conclusion"]) assert.ok(k in r, k);
  assert.equal(r.prev_hash, GENESIS_HASH);
  assert.equal(r.policy, "Peace -> Clarity -> Service");
  assert.equal(r.causal_conclusion, "ABSTAINED");
  assert.equal(l.toJSON()[1].prev_hash, r.receipt_hash);
  assert.equal(await computeReceiptHash(r), r.receipt_hash);
});
test("valid chain verifies", async () => {
  const l = await build();
  const v = await verifyChain(l.toJSON());
  assert.equal(v.valid, true, v.errors.join(";"));
  assert.equal(v.length, 4);
});
test("new evidence appends a versioned link and never rewrites past runs", async () => {
  const l = await build();
  const before = JSON.stringify(l.toJSON()[0]);
  const links = l.caseLinks("hvac-synthetic");
  assert.deepEqual(links.map((r) => [r.case_revision, r.kind]), [[1, "CASE_RUN"], [2, "EVIDENCE_UPDATE"], [3, "CORRECTION"]]);
  assert.equal(links[1].supersedes_seq, 1);
  assert.equal(links[2].supersedes_seq, 2);
  assert.equal(JSON.stringify(l.toJSON()[0]), before);
  await assert.rejects(l.append({ case_id: "hvac-synthetic", kind: "CASE_RUN", input: {}, output: {} }), /already has a run/);
  await assert.rejects(l.append({ case_id: "fresh-case", kind: "CORRECTION", input: {}, output: {} }), /requires a prior run/);
});
test("tampered field fails closed", async () => {
  const c = (await build()).toJSON();
  c[1].output_sha256 = "f".repeat(64);
  const v = await verifyChain(c);
  assert.equal(v.valid, false);
  assert.ok(v.errors.some((e) => /tampered/.test(e)));
});
test("tampered receipt re-hashed by an attacker still breaks the next link", async () => {
  const c = (await build()).toJSON();
  c[1].reason = "rewritten";
  c[1].receipt_hash = await computeReceiptHash(c[1]);
  const v = await verifyChain(c);
  assert.equal(v.valid, false);
  assert.ok(v.errors.some((e) => /prev_hash/.test(e)));
});
test("reordered receipts fail closed", async () => {
  const c = (await build()).toJSON();
  [c[1], c[2]] = [c[2], c[1]];
  assert.equal((await verifyChain(c)).valid, false);
});
test("deleted middle receipt fails closed", async () => {
  const c = (await build()).toJSON();
  c.splice(1, 1);
  assert.equal((await verifyChain(c)).valid, false);
});
test("tail truncation detected only with pinned head/length", async () => {
  const l = await build(); const c = l.toJSON(); const head = l.head();
  const cut = c.slice(0, 3);
  assert.equal((await verifyChain(cut)).valid, true);
  assert.equal((await verifyChain(cut, { expected_head: head })).valid, false);
  assert.equal((await verifyChain(cut, { expected_length: 4 })).valid, false);
});
test("fork: duplicated receipt appended fails closed", async () => {
  const c = (await build()).toJSON();
  c.push({ ...c[3] });
  assert.equal((await verifyChain(c)).valid, false);
});
test("policy or causal label change fails closed", async () => {
  const c = (await build()).toJSON();
  c[0].causal_conclusion = "CONFIRMED";
  assert.equal((await verifyChain(c)).valid, false);
});
test("recorded_at must be ISO with zone when supplied; no clock invented", async () => {
  const l = new Lattice();
  await assert.rejects(l.append({ case_id: "c", input: 1, output: 2, recorded_at: "2026-12-24T10:00:00" }), /zone/);
  const r = await l.append({ case_id: "c", input: 1, output: 2, recorded_at: "2026-12-24T10:00:00-05:00" });
  assert.equal(r.recorded_at, "2026-12-24T10:00:00-05:00");
  assert.equal((await new Lattice().append({ case_id: "c", input: 1, output: 2 })).recorded_at, null);
});
test("non-array input fails closed", async () => {
  assert.equal((await verifyChain(null)).valid, false);
  assert.equal((await verifyChain({})).valid, false);
});

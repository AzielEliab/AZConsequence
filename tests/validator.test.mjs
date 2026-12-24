import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseStrictJson, validateCase, unknownFieldErrors } from "../src/validator.mjs";
import { scoreScenarios } from "../src/core.mjs";

const raw = readFileSync(new URL("../fixtures/hvac.synthetic.json", import.meta.url), "utf8");
const get = () => JSON.parse(raw);

test("strict parser accepts the fixture and matches JSON.parse", () => {
  assert.deepEqual(parseStrictJson(raw), JSON.parse(raw));
  assert.deepEqual(parseStrictJson('\uFEFF{"a":[1,2.5e1,-3,true,false,null,"x\\u0041\\n"]}'), { a: [1, 25, -3, true, false, null, "xA\n"] });
});
test("duplicate keys rejected at top level", () => {
  assert.throws(() => parseStrictJson('{"case_id":"a","case_id":"b"}'), /duplicate JSON key/);
});
test("duplicate keys rejected when escaped differently", () => {
  assert.throws(() => parseStrictJson('{"case_id":"a","case\\u005fid":"b"}'), /duplicate JSON key/);
});
test("duplicate keys rejected in nested objects and arrays", () => {
  assert.throws(() => parseStrictJson(raw.replace('"thermal":0.75', '"thermal":0.75,"thermal":0.1')), /duplicate JSON key "thermal"/);
  assert.throws(() => parseStrictJson('[{"a":1,"a":2}]'), /duplicate/);
});
test("same key in different objects is allowed", () => {
  assert.deepEqual(parseStrictJson('{"a":{"id":1},"b":{"id":2}}'), { a: { id: 1 }, b: { id: 2 } });
});
test("__proto__ key kept as own data property (no prototype pollution)", () => {
  const o = parseStrictJson('{"__proto__":{"x":1}}');
  assert.equal(Object.getPrototypeOf(o), Object.prototype);
  assert.ok(Object.hasOwn(o, "__proto__"));
});
test("malformed JSON rejected", () => {
  for (const s of ["{", '{"a":1,}', "[1,]", "01", "'a'", '{"a":1} x', "", "NaN", '"\\x"']) assert.throws(() => parseStrictJson(s), /JSON/);
});
test("oversized JSON rejected", () => {
  assert.throws(() => parseStrictJson('"' + "a".repeat(300000) + '"'), /256 KiB/);
});
test("validateCase rejects duplicate keys in raw text", () => {
  const r = validateCase(raw.replace('"prior":0.4', '"prior":0.4,"prior":0.9'));
  assert.equal(r.valid, false);
  assert.equal(r.errors[0].code, "DUPLICATE_KEY");
});
test("fixture validates strictly", () => {
  const r = validateCase(raw);
  assert.equal(r.valid, true);
  assert.deepEqual(r.normalized.families_used, ["family-a", "family-b"]);
});
test("unknown top-level field rejected", () => {
  const a = get(); a.notes = "x";
  const r = validateCase(a);
  assert.equal(r.valid, false);
  assert.equal(r.errors[0].code, "UNKNOWN_FIELD");
  assert.equal(r.errors[0].path, "/notes");
});
test("unknown hypothesis and evidence fields rejected", () => {
  const a = get(); a.hypotheses[0].label = "Thermal";
  assert.equal(validateCase(a).errors[0].path, "/hypotheses/0/label");
  const b = get(); b.evidence_groups[0].source_url = "https://example.invalid";
  assert.equal(validateCase(b).errors[0].path, "/evidence_groups/0/source_url");
});
test("likelihood key that is not a hypothesis rejected as unknown field", () => {
  const a = get(); a.evidence_groups[0].likelihoods.ghost = 0.5;
  const r = validateCase(a);
  assert.equal(r.valid, false);
  assert.equal(r.errors[0].path, "/evidence_groups/0/likelihoods/ghost");
});
test("reserved names rejected", () => {
  const a = get(); Object.defineProperty(a, "__proto__", { value: {}, enumerable: true, configurable: true });
  assert.equal(validateCase(a).valid, false);
  assert.match(validateCase(a).errors[0].message, /reserved/);
});
test("kernel semantic errors still reported", () => {
  const a = get(); a.hypotheses[0].prior = 0.5;
  const r = validateCase(a);
  assert.equal(r.valid, false);
  assert.equal(r.errors[0].code, "KERNEL_REJECTED");
});
test("unknownFieldErrors empty for clean fixture", () => {
  assert.deepEqual(unknownFieldErrors(get()), []);
});
test("reference kernel ignores unknown fields, strict layer does not (gap closed)", () => {
  const a = get(); a.extra = 1;
  assert.equal(scoreScenarios(a).status, "SCORED_MODEL_ONLY");
  assert.equal(validateCase(a).valid, false);
});

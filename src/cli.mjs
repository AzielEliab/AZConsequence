#!/usr/bin/env node
// AZConsequence standalone CLI. Local only: no model, provider, network, or Runtime calls.
import { readFileSync, writeFileSync, statSync, existsSync } from "node:fs";
import { scoreScenarios } from "./core.mjs";
import { parseStrictJson, parseCase, validateCase, MAX_JSON_BYTES } from "./validator.mjs";
import { Lattice, verifyChain } from "./lattice.mjs";
import { splitCase } from "./pattern-chain.mjs";
import { trace_gaps, exportPattern, OPS } from "./ops.mjs";

const USAGE = "AZConsequence CLI (Aziel Eliab) - Peace -> Clarity -> Service\n" +
  "  node src/cli.mjs <case.json>                         score (reference-compatible output)\n" +
  "  node src/cli.mjs score <case.json> [--lattice f] [--kind CASE_RUN|EVIDENCE_UPDATE|CORRECTION] [--reason text] [--recorded-at ISO]\n" +
  "  node src/cli.mjs validate <case.json>\n" +
  "  node src/cli.mjs trace-gaps <case.json>\n" +
  "  node src/cli.mjs verify-chain <chain.json> [--expected-head HEX]\n" +
  "  node src/cli.mjs export-4dmap <case.json> [--lattice f] [--pattern-chain f]\n" +
  "Ops: " + OPS.join(", ");

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const FLAGS = ["--lattice", "--kind", "--reason", "--recorded-at", "--expected-head", "--pattern-chain"];
const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && FLAGS.includes(argv[i - 1])));
const out = (x) => process.stdout.write(JSON.stringify(x, null, 2) + "\n");
function readText(f, max = MAX_JSON_BYTES * 16) {
  if (!f || !existsSync(f) || statSync(f).size > max) throw new Error("provide an existing input JSON file within size limits");
  return readFileSync(f, "utf8");
}
const readJson = (f) => parseStrictJson(readText(f));
function loadLattice(f) {
  if (!f || !existsSync(f)) return new Lattice();
  const data = readJson(f);
  return new Lattice(Array.isArray(data) ? data : data.receipts);
}
async function saveLattice(f, lattice) {
  if (!f) return;
  const v = await verifyChain(lattice.toJSON());
  if (!v.valid) throw new Error("refusing to write an invalid lattice: " + v.errors.join("; "));
  writeFileSync(f, JSON.stringify(lattice.toJSON(), null, 2) + "\n");
}

try {
  const cmds = ["score", "validate", "trace-gaps", "verify-chain", "export-4dmap", "help", "--help", "-h"];
  let cmd = "score", file = positional[0];
  if (cmds.includes(positional[0])) { cmd = positional[0]; file = positional[1]; }
  if (cmd === "help" || cmd === "--help" || cmd === "-h") { process.stdout.write(USAGE + "\n"); }
  else if (cmd === "score") {
    const raw = parseStrictJson(readText(file, MAX_JSON_BYTES));
    const { scenario } = splitCase(raw);
    const result = scoreScenarios(parseCase(scenario));
    const lf = flag("--lattice");
    if (lf) {
      const lattice = loadLattice(lf);
      const kind = flag("--kind") ?? (lattice.caseLinks(scenario.case_id).length ? "EVIDENCE_UPDATE" : "CASE_RUN");
      const receipt = await lattice.append({ case_id: scenario.case_id, kind, operation: "score_scenarios", input: scenario, output: result, recorded_at: flag("--recorded-at") ?? null, reason: flag("--reason") ?? null });
      await saveLattice(lf, lattice);
      out({ result, receipt });
    } else out(result);
    if (result.status === "MODEL_MISMATCH") process.exitCode = 2;
  } else if (cmd === "validate") {
    let raw;
    try { raw = readJson(file); } catch (e) { out({ valid: false, errors: [{ code: e.code || "INVALID", path: e.path || "", message: e.message }] }); process.exitCode = 1; }
    if (raw !== undefined) {
    const r = validateCase(splitCase(raw).scenario);
    out(r);
    if (!r.valid) process.exitCode = 1; }
  } else if (cmd === "trace-gaps") {
    out(trace_gaps(splitCase(readJson(file)).scenario));
  } else if (cmd === "verify-chain") {
    const v = await verifyChain(readJson(file), { expected_head: flag("--expected-head") ?? null });
    out(v);
    if (!v.valid) process.exitCode = 1;
  } else if (cmd === "export-4dmap") {
    const raw = readJson(file);
    const lf = flag("--lattice"), pf = flag("--pattern-chain");
    const lattice = loadLattice(lf);
    const pattern = pf && existsSync(pf) ? readJson(pf) : [];
    const r = await exportPattern(lattice, pattern, raw, { recorded_at: flag("--recorded-at") ?? null });
    if (r.exported) { await saveLattice(lf, lattice); if (pf) writeFileSync(pf, JSON.stringify(pattern, null, 2) + "\n"); }
    out(r);
    if (!r.exported) process.exitCode = 3;
  }
} catch (e) {
  process.stderr.write("INVALID: " + e.message + "\n");
  process.exitCode = 1;
}

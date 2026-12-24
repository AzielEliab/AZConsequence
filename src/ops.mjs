// AZConsequence clean operations (candidate Runtime slug "azconsequence"; not registered, not live).
// Pure, portable, no I/O. Preview operations write nothing.
import { scoreScenarios } from "./core.mjs";
import { validateCase, parseCase, parseStrictJson } from "./validator.mjs";
import { Lattice, verifyChain, digestOf, POLICY } from "./lattice.mjs";
import { privacyGate, splitCase, buildPatternEntry, computeEntryHash, verifyPatternChain, evidenceGaps, BLOCKED } from "./pattern-chain.mjs";

export const VERSION = "0.2.0";
export const OPS = Object.freeze(["health", "describe_domain", "validate_case", "score_scenarios", "trace_gaps", "compare_models", "report_preview", "verify_export"]);
const HONESTY = Object.freeze({ confidence_kind: "MODEL_CONDITIONAL_UNCALIBRATED", causal_conclusion: "ABSTAINED", policy: POLICY, live: false, signed: false });
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

export function health() {
  return { ok: true, product: "AZConsequence", slug: "azconsequence", version: VERSION, engine_version: "0.1.0", ops: [...OPS], mode: "standalone-local", runtime_registered: false, deployed: false, dependencies: [], ...HONESTY };
}

export const DOMAINS = Object.freeze([
  { domain_id: "generic_scenarios", status: "IMPLEMENTED", note: "finite caller-declared scenario partition scored by the reference kernel" },
  { domain_id: "hvac_synthetic", status: "TESTED", note: "synthetic arithmetic fixture only; not measured data" },
  { domain_id: "public_historical_record", status: "DESIGNED", note: "example preset with invented likelihoods for demonstration; no domain calibration" },
]);
export function describe_domain(payload = {}) {
  const id = isObj(payload) ? payload.domain_id : undefined;
  if (id !== undefined) {
    const d = DOMAINS.find((x) => x.domain_id === id);
    if (!d) return { status: "UNKNOWN_DOMAIN", domain_id: id, fallback: "generic graph/constraint mode only; scientific likelihoods are never invented", domains: DOMAINS.map((x) => x.domain_id), ...HONESTY };
    return { ...d, ...HONESTY };
  }
  return { domains: DOMAINS.map((x) => ({ ...x })), not_implemented: ["scientific model plugins", "source retrieval", "evidence authentication", "causal identification", "calibration", "Runtime registration"], ...HONESTY };
}

/** Accept {case: ...} or the case itself; raw JSON text allowed. Returns {scenario, ext, kase}. */
function unpack(payload) {
  let p = payload;
  if (typeof p === "string") p = parseStrictJson(p);
  if (isObj(p) && Object.hasOwn(p, "case")) {
    for (const k of Object.keys(p)) if (!["case", "lattice", "pattern_chain", "recorded_at", "kind", "reason"].includes(k)) throw new TypeError("unknown request field " + JSON.stringify(k));
    p = p.case;
  }
  const { scenario, ext } = splitCase(p);
  return { scenario, ext, kase: p };
}

export function validate_case(payload) {
  let u;
  try { u = unpack(payload); } catch (e) { return { valid: false, errors: [{ code: e.code || "INVALID", message: e.message }], ...HONESTY }; }
  const r = validateCase(u.scenario);
  const gate = privacyGate(u.kase);
  return { valid: r.valid, errors: r.errors, normalized: r.normalized ?? null, pattern_chain_eligible: gate.eligible, pattern_chain_gate_reasons: gate.reasons, ...HONESTY };
}

function scoreStrict(payload) {
  const u = unpack(payload);
  const scenario = parseCase(u.scenario);
  return { ...u, scenario, result: scoreScenarios(scenario) };
}

/**
 * Separate diagnostic fields (handoff section 08). Never collapsed into one truth/confidence score.
 * feasible_state, observation_coverage, model_posterior, calibration_status, sensitivity_interval,
 * identification_status, unresolved_alternatives.
 */
export function diagnostics(result, scenario) {
  const groups = Array.isArray(scenario?.evidence_groups) ? scenario.evidence_groups : [];
  const observed = groups.filter((g) => g.availability === "observed");
  const unavailable = groups.filter((g) => g.availability === "unavailable");
  const lineages = new Set(groups.map((g) => g.lineage_id));
  const used = new Set(result.families_used || []);
  const post = Array.isArray(result.posterior) ? result.posterior : null;
  const top = post ? Math.max(...post.map((x) => x.p)) : null;
  return {
    feasible_state: {
      status: result.status === "MODEL_MISMATCH" ? "NO_FEASIBLE_SCENARIO" : "DECLARED_PARTITION_NOT_EXCLUDED",
      scenarios: (scenario?.hypotheses || []).map((h) => ({ id: h.id, feasible: post ? (post.find((x) => x.id === h.id)?.p ?? 0) > 0 : false })),
      note: "feasibility is relative to the caller-declared partition and likelihoods; no temporal or physical constraint solver is run",
    },
    observation_coverage: {
      declared_groups: groups.length,
      observed_groups: observed.length,
      unavailable_groups: unavailable.length,
      declared_lineages: lineages.size,
      used_lineages: used.size,
      ratio: lineages.size ? used.size / lineages.size : null,
      unavailable: [...(result.unavailable || [])],
      note: "usable evidence families / declared evidence families; absence of an observation is not negative evidence",
    },
    model_posterior: post ? post.map((x) => ({ id: x.id, p: x.p })) : null,
    calibration_status: "UNCALIBRATED",
    sensitivity_interval: {
      kind: "SENSITIVITY_GRID_RANGE",
      ranges: result.grid_ranges ? result.grid_ranges.map((g) => ({ id: g.id, min: g.min, max: g.max })) : null,
      note: "a tested finite grid yields a grid range only, not a guaranteed global bound",
    },
    identification_status: "NOT_IDENTIFIED",
    unresolved_alternatives: post ? post.filter((x) => x.p > 0).map((x) => x.id).sort() : (scenario?.hypotheses || []).map((h) => h.id).sort(),
    top_weight: top,
  };
}

export function score_scenarios(payload) {
  const { scenario, result } = scoreStrict(payload);
  const { top_weight, ...diag } = diagnostics(result, scenario);
  return { ...result, ...diag, ...HONESTY };
}

export function trace_gaps(payload) {
  const { scenario, result } = scoreStrict(payload);
  const gaps = evidenceGaps(result, scenario);
  const next_tests = [];
  for (const id of result.unavailable || []) next_tests.push({ target: id, suggestion: "obtain the unavailable observation from an authorized source; absence is not negative evidence" });
  if (result.rank_unstable) next_tests.push({ target: "priors", suggestion: "ranking depends on prior assumptions; seek evidence that discriminates the tied or switching top scenarios" });
  if (result.posterior) {
    const sorted = [...result.posterior].sort((a, b) => b.p - a.p);
    if (sorted.length > 1) next_tests.push({ target: sorted[0].id + " vs " + sorted[1].id, suggestion: "find an observation whose likelihood differs most between these scenarios" });
  }
  if ((scenario.hypotheses || []).some((h) => h.other)) next_tests.push({ target: "other", suggestion: "the 'other' bucket holds explanations outside the proposed partition; review whether a missing scenario belongs in it" });
  return { case_id: result.case_id, status: result.status, gaps, next_tests, unavailable: result.unavailable, duplicates_ignored: result.duplicates_ignored, rank_unstable: result.rank_unstable ?? null, note: "A gap is a question, not evidence. Suggestions are not executed and no source is retrieved.", ...HONESTY };
}

export function compare_models(payload) {
  let p = payload;
  if (typeof p === "string") p = parseStrictJson(p);
  if (!isObj(p) || !Object.hasOwn(p, "left") || !Object.hasOwn(p, "right")) throw new TypeError("compare_models requires {left, right}");
  for (const k of Object.keys(p)) if (!["left", "right"].includes(k)) throw new TypeError("unknown request field " + JSON.stringify(k));
  const L = scoreStrict(p.left).result, R = scoreStrict(p.right).result;
  const ids = [...new Set([...(L.posterior || []).map((x) => x.id), ...(R.posterior || []).map((x) => x.id)])];
  const get = (r, id) => (r.posterior ? r.posterior.find((x) => x.id === id)?.p ?? null : null);
  const deltas = ids.map((id) => { const a = get(L, id), b = get(R, id); return { id, left: a, right: b, delta: a === null || b === null ? null : b - a }; });
  let tvd = null;
  if (L.posterior && R.posterior && L.posterior.length === R.posterior.length && L.posterior.every((x) => R.posterior.some((y) => y.id === x.id))) tvd = 0.5 * L.posterior.reduce((s, x) => s + Math.abs(x.p - get(R, x.id)), 0);
  const top = (r) => (r.posterior ? r.posterior.filter((x) => Math.abs(x.p - Math.max(...r.posterior.map((y) => y.p))) < 1e-10).map((x) => x.id).sort().join(",") : null);
  return { left: { case_id: L.case_id, status: L.status, top: top(L), rank_unstable: L.rank_unstable ?? null }, right: { case_id: R.case_id, status: R.status, top: top(R), rank_unstable: R.rank_unstable ?? null }, deltas, total_variation_distance: tvd, top_changed: top(L) !== top(R), note: "Comparison of two model-conditional results. It does not select a true model.", ...HONESTY };
}

export function report_preview(payload) {
  const { scenario, result } = scoreStrict(payload);
  return {
    preview: true, writes: false, case_id: result.case_id, observation: scenario.observation, status: result.status,
    closure_state: result.status === "MODEL_MISMATCH" ? "ABSTAINED" : "PARTIAL",
    scenarios: result.posterior ? result.posterior.map((x) => ({ id: x.id, model_conditional_weight: x.p, grid_range: result.grid_ranges?.find((g) => g.id === x.id) ?? null })) : null,
    rank_unstable: result.rank_unstable ?? null, families_used: result.families_used, duplicates_ignored: result.duplicates_ignored, unavailable: result.unavailable,
    assumptions: result.assumptions, limitations: ["weights are conditional on caller-declared partition, priors, likelihoods and independence", "no calibrated probability", "no causal verdict", "grid ranges are not global guarantees"],
    summary: "Competing scenarios ranked by model-conditional weight only. No cause is established.",
    ...(({ top_weight, ...d }) => d)(diagnostics(result, scenario)),
    ...HONESTY,
  };
}

/** Verify an export bundle: {lattice?, pattern_chain?, expected_head?, expected_pattern_head?}. */
export async function verify_export(payload) {
  let p = payload;
  if (typeof p === "string") p = parseStrictJson(p);
  if (Array.isArray(p)) p = { lattice: p };
  if (!isObj(p)) throw new TypeError("verify_export requires an object");
  for (const k of Object.keys(p)) if (!["lattice", "pattern_chain", "expected_head", "expected_pattern_head"].includes(k)) throw new TypeError("unknown request field " + JSON.stringify(k));
  if (p.lattice === undefined && p.pattern_chain === undefined) throw new TypeError("verify_export requires lattice and/or pattern_chain");
  const out = { ...HONESTY };
  if (p.lattice !== undefined) out.lattice = await verifyChain(p.lattice, { expected_head: p.expected_head ?? null });
  if (p.pattern_chain !== undefined) {
    out.pattern_chain = await verifyPatternChain(p.pattern_chain, { expected_head: p.expected_pattern_head ?? null });
    if (p.lattice !== undefined && Array.isArray(p.pattern_chain)) {
      const hashes = new Set((Array.isArray(p.lattice) ? p.lattice : p.lattice.receipts || []).map((r) => r?.receipt_hash));
      const orphans = p.pattern_chain.filter((e) => !hashes.has(e?.receipt_hash)).length;
      out.pattern_chain.unlinked_receipts = orphans;
      if (orphans) { out.pattern_chain.valid = false; out.pattern_chain.errors.push(orphans + " pattern entries reference receipts not in the lattice"); }
    }
  }
  out.valid = (out.lattice?.valid ?? true) && (out.pattern_chain?.valid ?? true);
  return out;
}

/** Stateful helper for CLI/UI/server: score and append a hash-linked receipt. */
export async function scoreAndRecord(lattice, payload, { kind = null, recorded_at = null, reason = null } = {}) {
  const { scenario, kase, result } = scoreStrict(payload);
  const prior = lattice.caseLinks(scenario.case_id);
  const k = kind ?? (prior.length ? "EVIDENCE_UPDATE" : "CASE_RUN");
  const receipt = await lattice.append({ case_id: scenario.case_id, kind: k, operation: "score_scenarios", input: scenario, output: result, recorded_at, reason });
  return { result, receipt, kase };
}

/** Stateful helper: build a 4DMap export for a case and append an EXPORT_4DMAP receipt when exported. */
export async function exportPattern(lattice, patternChain, payload, { recorded_at = null } = {}) {
  const { scenario, kase, result } = scoreStrict(payload);
  const gate = privacyGate(kase);
  if (!gate.eligible) return { exported: false, reason: BLOCKED, chain: "azconsequence", case_id: scenario.case_id, details: gate.reasons };
  let links = lattice.caseLinks(scenario.case_id).filter((r) => r.kind !== "EXPORT_4DMAP");
  const inputDigest = await digestOf(scenario);
  let receipt = [...links].reverse().find((r) => r.input_sha256 === inputDigest);
  let scored = null;
  if (!receipt) {
    scored = await scoreAndRecord(lattice, scenario, { recorded_at });
    receipt = scored.receipt;
  }
  const prev = patternChain.length ? await computeEntryHash(patternChain[patternChain.length - 1]) : undefined;
  const built = await buildPatternEntry({ kase, result, receipt, seq: String(patternChain.length), recorded_at, scenario, ...(prev ? { prev } : {}) });
  if (built.exported) {
    patternChain.push(built.entry);
    built.export_receipt = await lattice.append({ case_id: scenario.case_id, kind: "EXPORT_4DMAP", operation: "export_4dmap", input: receipt, output: built.entry, recorded_at });
  }
  return built;
}

export async function dispatch(op, payload = {}, state = null) {
  switch (op) {
    case "health": return health();
    case "describe_domain": return describe_domain(payload);
    case "validate_case": return validate_case(payload);
    case "score_scenarios": return score_scenarios(payload);
    case "trace_gaps": return trace_gaps(payload);
    case "compare_models": return compare_models(payload);
    case "report_preview": return report_preview(payload);
    case "verify_export": return verify_export(payload);
    default: throw new TypeError("unknown op " + JSON.stringify(op));
  }
}

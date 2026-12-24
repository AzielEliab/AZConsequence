// AZConsequence public-info 4DMap pattern-chain bridge.
// Fail-closed privacy gate: only consequences explicitly declared non-personal AND public info,
// with no personal-data flags, may emit an "azconsequence" pattern-chain entry.
// Entries are scenario links only; they never promote a 4DMap baseline or assert a cause.
import { canonicalize, sha256Hex, digestOf, POLICY, GENESIS_HASH } from "./lattice.mjs";

export const BLOCKED = "PERSONAL_OR_NON_PUBLIC_BLOCKED";
export const CHAIN = "azconsequence";
const DOMAIN = "AZC:standalone:pattern-entry:v1\u0000";
const VIS_KEYS = ["personal", "public_info", "personal_data_flags"];
const CASE_KEYS = ["temporal_window", "spatial_region"];
const FLAGS = ["personal_data", "contains_personal_data", "pii", "personal_identifiers", "private", "sensitive", "living_person", "tracks_person"];
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/**
 * Evaluate the privacy gate on a case object (the case may carry optional
 * "visibility", "temporal_window", "spatial_region" extension fields).
 * Eligible only when visibility.personal === false && visibility.public_info === true
 * and no personal-data flag is set. Missing, non-boolean, or ambiguous values fail closed.
 */
export function privacyGate(kase) {
  const reasons = [];
  if (!isObj(kase)) return { eligible: false, reasons: ["case is not an object"] };
  const vis = kase.visibility;
  if (!isObj(vis)) return { eligible: false, reasons: ["visibility missing or not an object"] };
  for (const k of Object.keys(vis)) if (!VIS_KEYS.includes(k)) reasons.push("unknown visibility field " + JSON.stringify(k));
  if (vis.personal !== false) reasons.push(vis.personal === undefined ? "visibility.personal missing" : "visibility.personal is not exactly false");
  if (vis.public_info !== true) reasons.push(vis.public_info === undefined ? "visibility.public_info missing" : "visibility.public_info is not exactly true");
  if (vis.personal_data_flags !== undefined) {
    const f = vis.personal_data_flags;
    if (Array.isArray(f)) { if (f.length) reasons.push("personal_data_flags is non-empty"); }
    else if (isObj(f)) { for (const [k, v] of Object.entries(f)) if (v !== false) reasons.push("personal_data_flags." + k + " is not exactly false"); }
    else if (f !== false && f !== null) reasons.push("personal_data_flags has an unrecognized shape");
  }
  for (const k of FLAGS) if (Object.hasOwn(kase, k) && kase[k] !== false) reasons.push(k + " flag is set or ambiguous");
  for (const k of Object.keys(kase)) if (/^(personal|private|pii)(_|$)/i.test(k) && k !== "visibility" && kase[k] !== false) reasons.push("personal-data field " + JSON.stringify(k));
  return { eligible: reasons.length === 0, reasons };
}

/** Split a case into the strict azc.scenarios.v1 body and the bridge extension fields. */
export function splitCase(kase) {
  if (!isObj(kase)) return { scenario: kase, ext: {} };
  const scenario = {}, ext = {};
  for (const [k, v] of Object.entries(kase)) (k === "visibility" || CASE_KEYS.includes(k) ? ext : scenario)[k] = v;
  return { scenario, ext };
}

const topIds = (posterior) => { if (!posterior) return []; const m = Math.max(...posterior.map((x) => x.p)); return posterior.filter((x) => Math.abs(x.p - m) < 1e-10).map((x) => x.id).sort(); };

export function evidenceGaps(result, kase) {
  const gaps = [];
  for (const id of result.unavailable || []) gaps.push({ kind: "UNAVAILABLE_EVIDENCE", ref: id, note: "unavailable observation contributes no likelihood; it is not negative evidence" });
  if (result.status === "PRIOR_ONLY") gaps.push({ kind: "NO_OBSERVED_EVIDENCE", ref: null, note: "posterior equals prior; no observed family contributed" });
  if (result.status === "MODEL_MISMATCH") gaps.push({ kind: "MODEL_MISMATCH", ref: null, note: "all scenarios assigned zero joint likelihood" });
  if (result.rank_unstable) gaps.push({ kind: "RANK_UNSTABLE", ref: null, note: "top-ranked scenario changes across the declared sensitivity grid" });
  if ((result.duplicates_ignored || []).length) gaps.push({ kind: "DUPLICATE_LINEAGE", ref: result.duplicates_ignored.join(","), note: "same-lineage copies counted once" });
  return gaps;
}

function publicWindow(w) {
  if (w === undefined || w === null) return null;
  if (!isObj(w)) return null;
  const ok = (x) => x === null || x === undefined || typeof x === "string" || (typeof x === "number" && Number.isFinite(x));
  if (!ok(w.start) || !ok(w.end)) return null;
  const out = { start: w.start ?? null, end: w.end ?? null };
  if (typeof w.unit === "string") out.unit = w.unit.slice(0, 64);
  if (typeof w.precision === "string") out.precision = w.precision.slice(0, 64);
  return out;
}
function publicRegion(r) {
  if (!isObj(r) || r.public !== true) return null;
  const out = { public: true };
  for (const k of ["label", "region_id"]) if (typeof r[k] === "string") out[k] = r[k].slice(0, 256);
  if (typeof r.lat === "number" && Number.isFinite(r.lat) && typeof r.lon === "number" && Number.isFinite(r.lon)) { out.lat = r.lat; out.lon = r.lon; }
  if (typeof r.uncertainty_km === "number" && Number.isFinite(r.uncertainty_km) && r.uncertainty_km >= 0) out.uncertainty_km = r.uncertainty_km;
  return out;
}

export const computeEntryHash = async (entry) => { const { entry_hash, ...body } = entry; return sha256Hex(DOMAIN + canonicalize(body)); };

/**
 * Build a 4DMap pattern-chain export for one scored case.
 * Returns {exported:false, reason:BLOCKED, details} when the gate fails, or
 * {exported:true, entry} with a hash-linked scenario-link-only entry.
 */
export async function buildPatternEntry({ kase, result, receipt, prev_hash = GENESIS_HASH, seq = 1 }) {
  const gate = privacyGate(kase);
  if (!gate.eligible) return { exported: false, reason: BLOCKED, chain: CHAIN, case_id: isObj(kase) ? kase.case_id ?? null : null, details: gate.reasons };
  if (!result || typeof result !== "object") return { exported: false, reason: "NO_RESULT", chain: CHAIN };
  if (!receipt || typeof receipt.receipt_hash !== "string") return { exported: false, reason: "NO_RECEIPT", chain: CHAIN, details: ["export requires the case's lattice receipt"] };
  if (receipt.case_id !== kase.case_id) return { exported: false, reason: "RECEIPT_CASE_MISMATCH", chain: CHAIN };
  if (receipt.output_sha256 !== (await digestOf(result))) return { exported: false, reason: "RECEIPT_OUTPUT_MISMATCH", chain: CHAIN, details: ["receipt output digest does not match the supplied result"] };
  const body = {
    schema_version: "azc.pattern_entry.v1",
    chain: CHAIN,
    seq,
    prev_hash,
    link_kind: "scenario_link_only",
    baseline_promotion: false,
    case_id: kase.case_id,
    receipt_seq: receipt.seq,
    receipt_hash: receipt.receipt_hash,
    result_status: result.status,
    temporal_window: publicWindow(kase.temporal_window),
    spatial_region: publicRegion(kase.spatial_region),
    top_scenarios: topIds(result.posterior),
    scenario_weights: result.posterior ? result.posterior.map((x) => ({ id: x.id, p: x.p })) : null,
    rank_unstable: result.rank_unstable === true,
    evidence_gaps: evidenceGaps(result, kase),
    confidence_kind: "MODEL_CONDITIONAL_UNCALIBRATED",
    causal_conclusion: "ABSTAINED",
    policy: POLICY,
    note: "Scenario link only. Model-conditional weights are uncalibrated; no cause is asserted and no 4DMap baseline is promoted.",
  };
  const entry = { ...body, entry_hash: await computeEntryHash(body) };
  return { exported: true, chain: CHAIN, entry };
}

/** Verify a pattern chain: link order, hashes, scenario-only invariants. Fails closed. */
export async function verifyPatternChain(entries, { expected_head = null } = {}) {
  const errors = [];
  if (!Array.isArray(entries)) return { valid: false, errors: ["pattern chain must be an array"] };
  let prev = GENESIS_HASH;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]; const at = "entry[" + i + "]";
    if (!isObj(e)) { errors.push(at + ": not an object"); break; }
    if (e.seq !== i + 1) errors.push(at + ": seq");
    if (e.prev_hash !== prev) errors.push(at + ": prev_hash");
    if (e.chain !== CHAIN) errors.push(at + ": chain");
    if (e.link_kind !== "scenario_link_only" || e.baseline_promotion !== false) errors.push(at + ": must be scenario_link_only without baseline promotion");
    if (e.causal_conclusion !== "ABSTAINED") errors.push(at + ": causal_conclusion");
    let h; try { h = await computeEntryHash(e); } catch (err) { errors.push(at + ": " + err.message); break; }
    if (h !== e.entry_hash) errors.push(at + ": entry_hash mismatch (tampered)");
    prev = typeof e.entry_hash === "string" ? e.entry_hash : prev;
  }
  const head = entries.length ? entries[entries.length - 1]?.entry_hash ?? null : GENESIS_HASH;
  if (expected_head !== null && head !== expected_head) errors.push("head mismatch");
  return { valid: errors.length === 0, length: entries.length, head, errors };
}

// AZConsequence public-info 4DMap pattern-chain bridge.
// Fail-closed privacy gate: only consequences explicitly declared non-personal AND public info,
// with no personal-data flags, may emit an "azconsequence" pattern-chain entry.
// Entries are scenario links only; they never promote a 4DMap baseline or assert a cause.
// Emitted entries use the 4DMap ingest envelope "4dm.pattern_chain.azconsequence.v1" (AzielEliab/4dmap#18):
// exact field set, string seq from "0", prev = previous entry h (64 zeros at genesis), and
// h = SHA-256("4DM-PATTERN-AZCONSEQUENCE-V1" || 0x00 || JCS(core)) so 4DMap can verify byte-for-byte.
import { canonicalize, sha256Hex, digestOf, POLICY, GENESIS_HASH } from "./lattice.mjs";

export const BLOCKED = "PERSONAL_OR_NON_PUBLIC_BLOCKED";
export const CHAIN = "azconsequence";
export const PATTERN_SCHEMA = "4dm.pattern_chain.azconsequence.v1";
export const PATTERN_DOMAIN = "4DM-PATTERN-AZCONSEQUENCE-V1";
const VIS_KEYS = ["personal", "public_info", "personal_data_flags"];
const CASE_KEYS = ["temporal_window", "spatial_region", "source_refs"];
const FLAGS = ["personal_data", "contains_personal_data", "pii", "personal_identifiers", "private", "sensitive", "living_person", "tracks_person"];
const HEX64 = /^[a-f0-9]{64}$/;
const SEQ = /^(0|[1-9][0-9]*)$/;
const RFC3339_UTC = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|\+00:00)$/;
const RFC3339_ANY = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:\d{2})$/;
const REQUIRED = ["schema", "chain", "link_kind", "baseline_promotion", "personal", "public_info", "case_id", "receipt_hash", "prev", "seq", "recorded_at", "temporal_window", "spatial_region", "top_scenarios", "rank_unstable", "evidence_gaps"];
const ALLOWED = new Set([...REQUIRED, "source_refs", "h"]);
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/**
 * Evaluate the privacy gate on a case object (the case may carry optional
 * "visibility", "temporal_window", "spatial_region", "source_refs" extension fields).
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
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const put = (target, k, v) => Object.defineProperty(target, k, { value: v, enumerable: true, writable: true, configurable: true });

/** True when an object is not a plain object (prototype is neither Object.prototype nor null). */
export const isNonPlainObject = (x) => isObj(x) && Object.getPrototypeOf(x) !== Object.prototype && Object.getPrototypeOf(x) !== null;

export function splitCase(kase) {
  if (!isObj(kase)) return { scenario: kase, ext: {} };
  const scenario = {}, ext = {};
  // defineProperty copies so a "__proto__" key can never invoke the prototype setter and hide fields.
  for (const k of Object.getOwnPropertyNames(kase)) {
    if (!Object.prototype.propertyIsEnumerable.call(kase, k) && !RESERVED.has(k)) continue;
    const v = kase[k];
    if (RESERVED.has(k)) { put(scenario, k, v); continue; } // kept visible so strict validation rejects it
    put(k === "visibility" || CASE_KEYS.includes(k) ? ext : scenario, k, v);
  }
  // A non-plain prototype is carried onto the scenario body so validateCase rejects it.
  if (isNonPlainObject(kase)) Object.setPrototypeOf(scenario, Object.getPrototypeOf(kase));
  return { scenario, ext };
}

export function evidenceGaps(result, kase) {
  const gaps = [];
  for (const id of result.unavailable || []) gaps.push({ kind: "UNAVAILABLE_EVIDENCE", ref: id, note: "unavailable observation contributes no likelihood; it is not negative evidence" });
  if (result.status === "PRIOR_ONLY") gaps.push({ kind: "NO_OBSERVED_EVIDENCE", ref: null, note: "posterior equals prior; no observed family contributed" });
  if (result.status === "MODEL_MISMATCH") gaps.push({ kind: "MODEL_MISMATCH", ref: null, note: "all scenarios assigned zero joint likelihood" });
  if (result.rank_unstable) gaps.push({ kind: "RANK_UNSTABLE", ref: null, note: "top-ranked scenario changes across the declared sensitivity grid" });
  if ((result.duplicates_ignored || []).length) gaps.push({ kind: "DUPLICATE_LINEAGE", ref: result.duplicates_ignored.join(","), note: "same-lineage copies counted once" });
  return gaps;
}

const pad = (n, w = 2) => String(n).padStart(w, "0");
const utc = (ms) => new Date(ms).toISOString().replace(/\.000Z$/, "Z");
// setUTCFullYear avoids Date.UTC's mapping of years 0..99 to 1900..1999.
function utcMidnight(y, mIndex, d) { const t = new Date(0); t.setUTCFullYear(y, mIndex, d); t.setUTCHours(0, 0, 0, 0); return t.getTime(); }
const daysInMonth = (y, m) => new Date(utcMidnight(y, m, 0)).getUTCDate();
function validYMD(y, m, d) { return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m); }

/** Normalize a caller timestamp (ISO-8601 with zone) to an RFC3339 UTC "Z" string; null if invalid. */
export function toUtcZ(v) {
  if (typeof v !== "string") return null;
  const m = RFC3339_ANY.exec(v);
  if (!m) return null;
  const t = Date.parse(v.length === m[1].length + m[2].length && m[1].length === 16 ? v.slice(0, 16) + ":00" + m[2] : v);
  if (!Number.isFinite(t)) return null;
  const dm = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v);
  if (!validYMD(+dm[1], +dm[2], +dm[3]) || +dm[4] > 23 || +dm[5] > 59) return null;
  return utc(t);
}

/**
 * Convert a declared window bound to {ms, partial}. Accepts RFC3339 with zone, YYYY, YYYY-MM, YYYY-MM-DD.
 * Returns null when the bound is absent or not parseable.
 */
function bound(v) {
  if (typeof v === "number" && Number.isFinite(v)) return null;
  if (typeof v !== "string") return null;
  let m;
  if ((m = /^(\d{4})$/.exec(v))) return { y: +m[1], mo: 1, d: 1, unit: "year" };
  if ((m = /^(\d{4})-(\d{2})$/.exec(v))) { if (+m[2] < 1 || +m[2] > 12) return null; return { y: +m[1], mo: +m[2], d: 1, unit: "month" }; }
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v))) { if (!validYMD(+m[1], +m[2], +m[3])) return null; return { y: +m[1], mo: +m[2], d: +m[3], unit: "day" }; }
  const z = toUtcZ(v);
  return z === null ? null : { exact: z, unit: "instant" };
}
const startMs = (b) => (b.exact !== undefined ? Date.parse(b.exact) : utcMidnight(b.y, b.mo - 1, b.d));
function endExclusiveMs(b) {
  if (b.exact !== undefined) return Date.parse(b.exact);
  if (b.unit === "year") return utcMidnight(b.y + 1, 0, 1);
  if (b.unit === "month") return utcMidnight(b.y, b.mo, 1);
  return utcMidnight(b.y, b.mo - 1, b.d + 1);
}

/**
 * temporal_window {start, end, basis}: RFC3339 UTC or null. Declared partial dates are widened to the
 * half-open [start, end) interval that covers them (end bound inclusive at its declared precision),
 * and the declared values are recorded in basis. Unparseable bounds stay null.
 */
export function temporalWindow(w) {
  const none = { start: null, end: null, basis: null };
  if (!isObj(w)) return none;
  const s = bound(w.start), e = bound(w.end);
  let start = s ? utc(startMs(s)) : null;
  let end = e ? utc(endExclusiveMs(e)) : null;
  const parts = [];
  if (typeof w.basis === "string" && w.basis.trim()) parts.push(w.basis.trim().slice(0, 256));
  const decl = [];
  if (w.start !== undefined && w.start !== null) decl.push("start=" + String(w.start).slice(0, 64));
  if (w.end !== undefined && w.end !== null) decl.push("end=" + String(w.end).slice(0, 64));
  if (typeof w.precision === "string") decl.push("precision=" + w.precision.slice(0, 32));
  if (typeof w.unit === "string") decl.push("unit=" + w.unit.slice(0, 32));
  if (decl.length) parts.push("declared " + decl.join(" ") + "; partial dates widened to half-open [start, end)");
  if (start !== null && end !== null && !(Date.parse(start) < Date.parse(end))) { start = null; end = null; parts.push("declared window is empty or reversed; bounds left null"); }
  return { start, end, basis: parts.length ? parts.join("; ") : null };
}

const LAT = ["lat", "latitude"], LON = ["lon", "lng", "longitude"];
function coordsOf(o) {
  let lat = null, lon = null;
  for (const k of LAT) if (typeof o[k] === "number") { lat = o[k]; break; }
  for (const k of LON) if (typeof o[k] === "number") { lon = o[k]; break; }
  return lat === null && lon === null ? null : { lat, lon };
}
function hasFabricatedZero(v) {
  if (Array.isArray(v)) {
    if (v.length >= 2 && typeof v[0] === "number" && typeof v[1] === "number" && v[0] === 0 && v[1] === 0) return true;
    return v.some(hasFabricatedZero);
  }
  if (isObj(v)) {
    const c = coordsOf(v);
    if (c && c.lat === 0 && c.lon === 0) return true;
    return Object.values(v).some(hasFabricatedZero);
  }
  return false;
}
const hasUncertainty = (r) => ["uncertainty_km", "uncertainty", "uncertainty_m", "radius_km"].some((k) => (typeof r[k] === "number" && Number.isFinite(r[k]) && r[k] >= 0) || (typeof r[k] === "string" && r[k].trim())) || isObj(r.uncertainty);

/**
 * spatial_region: object or null. Only regions marked public are placed. Fabricated 0,0 coordinates are
 * never emitted (region becomes null). Placed coordinates require an uncertainty; without one the
 * coordinates are dropped and only public labels are kept.
 */
export function spatialRegion(r) {
  if (!isObj(r) || r.public !== true) return null;
  if (hasFabricatedZero(r)) return null;
  const out = { public: true };
  for (const k of ["label", "region_id"]) if (typeof r[k] === "string" && r[k].trim()) out[k] = r[k].slice(0, 256);
  const c = coordsOf(r);
  if (c) {
    const okPair = c.lat !== null && c.lon !== null && Number.isFinite(c.lat) && Number.isFinite(c.lon) && Math.abs(c.lat) <= 90 && Math.abs(c.lon) <= 180;
    if (okPair && hasUncertainty(r)) { out.lat = c.lat; out.lon = c.lon; }
    else if (Object.keys(out).length === 1) return null;
    else out.coordinates_omitted = okPair ? "placed coordinates without declared uncertainty are not emitted" : "incomplete or out-of-range coordinates are not emitted";
  }
  for (const k of ["uncertainty_km", "uncertainty_m"]) if (typeof r[k] === "number" && Number.isFinite(r[k]) && r[k] >= 0) out[k] = r[k];
  if (typeof r.uncertainty === "string" && r.uncertainty.trim()) out.uncertainty = r.uncertainty.slice(0, 256);
  else if (typeof r.uncertainty === "number" && Number.isFinite(r.uncertainty) && r.uncertainty >= 0) out.uncertainty = r.uncertainty;
  return Object.keys(out).length === 1 ? null : out;
}

function topScenarios(result, scenario) {
  if (!Array.isArray(result.posterior)) return [];
  const labels = new Map((scenario?.hypotheses || []).map((h) => [h.id, typeof h.label === "string" && h.label.trim() ? h.label : h.id]));
  return [...result.posterior].sort((a, b) => b.p - a.p || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((x) => {
    const o = { id: x.id, label: labels.get(x.id) ?? x.id, posterior: x.p };
    const g = (result.grid_ranges || []).find((q) => q.id === x.id);
    if (g) o.range = { min: g.min, max: g.max };
    o.feasible = x.p > 0;
    return o;
  });
}

const gapStrings = (result, kase) => evidenceGaps(result, kase).map((g) => g.kind + (g.ref ? ":" + g.ref : "") + " - " + g.note);

/** 4DMap pattern-chain hash: SHA-256(UTF8("4DM-PATTERN-AZCONSEQUENCE-V1") || 0x00 || JCS(core)). */
export async function computeEntryHash(entry) {
  const core = {};
  for (const k of REQUIRED) core[k] = entry[k];
  core.source_refs = Array.isArray(entry.source_refs) ? [...entry.source_refs] : [];
  return sha256Hex(PATTERN_DOMAIN + "\u0000" + canonicalize(core));
}

function resolveRecordedAt(recorded_at, receipt, now) {
  if (recorded_at !== undefined && recorded_at !== null) { const z = toUtcZ(recorded_at); return z === null ? { error: "recorded_at must be an ISO-8601 timestamp with a zone" } : { value: z }; }
  if (receipt && receipt.recorded_at) { const z = toUtcZ(receipt.recorded_at); if (z !== null) return { value: z }; }
  const n = typeof now === "function" ? now() : now;
  const d = n instanceof Date ? n : typeof n === "string" ? new Date(toUtcZ(n) ?? NaN) : typeof n === "number" ? new Date(n) : new Date();
  if (!Number.isFinite(d.getTime())) return { error: "clock did not provide a valid time" };
  return { value: utc(d.getTime()), defaulted: true };
}

/**
 * Build a 4DMap "4dm.pattern_chain.azconsequence.v1" envelope for one scored case.
 * Returns {exported:false, reason:BLOCKED, details} when the privacy gate fails, or
 * {exported:true, entry} with a hash-linked scenario-link-only envelope.
 * seq is a string integer ("0" at genesis); prev is the previous entry h (64 zeros at genesis).
 * recorded_at: caller ISO timestamp with zone (normalized to UTC Z); defaults to the receipt's
 * recorded_at, else the export clock (UTC Z). Never null on an emitted entry.
 */
export async function buildPatternEntry({ kase, result, receipt, prev = GENESIS_HASH, prev_hash, seq = "0", recorded_at = null, now = null, scenario = null }) {
  const gate = privacyGate(kase);
  if (!gate.eligible) return { exported: false, reason: BLOCKED, chain: CHAIN, case_id: isObj(kase) ? kase.case_id ?? null : null, details: gate.reasons };
  if (!result || typeof result !== "object") return { exported: false, reason: "NO_RESULT", chain: CHAIN };
  if (!receipt || typeof receipt.receipt_hash !== "string") return { exported: false, reason: "NO_RECEIPT", chain: CHAIN, details: ["export requires the case's lattice receipt"] };
  if (receipt.case_id !== kase.case_id) return { exported: false, reason: "RECEIPT_CASE_MISMATCH", chain: CHAIN };
  if (receipt.output_sha256 !== (await digestOf(result))) return { exported: false, reason: "RECEIPT_OUTPUT_MISMATCH", chain: CHAIN, details: ["receipt output digest does not match the supplied result"] };
  if (typeof kase.case_id !== "string" || !kase.case_id.trim()) return { exported: false, reason: "INVALID_CASE_ID", chain: CHAIN };
  if (!HEX64.test(receipt.receipt_hash)) return { exported: false, reason: "INVALID_RECEIPT_HASH", chain: CHAIN };
  const p = prev_hash ?? prev;
  if (typeof p !== "string" || !HEX64.test(p)) return { exported: false, reason: "INVALID_PREV", chain: CHAIN };
  const sq = typeof seq === "number" && Number.isInteger(seq) && seq >= 0 ? String(seq) : seq;
  if (typeof sq !== "string" || !SEQ.test(sq)) return { exported: false, reason: "INVALID_SEQ", chain: CHAIN };
  if ((sq === "0") !== (p === GENESIS_HASH) && sq === "0") return { exported: false, reason: "INVALID_PREV", chain: CHAIN, details: ['genesis seq "0" requires prev of 64 zeros'] };
  let refs;
  if (kase.source_refs !== undefined) {
    if (!Array.isArray(kase.source_refs) || kase.source_refs.some((x) => typeof x !== "string" || !HEX64.test(x))) return { exported: false, reason: "INVALID_SOURCE_REFS", chain: CHAIN, details: ["source_refs must be an array of 64 lowercase hex hashes"] };
    refs = [...kase.source_refs];
  }
  const rec = resolveRecordedAt(recorded_at, receipt, now);
  if (rec.error) return { exported: false, reason: "INVALID_RECORDED_AT", chain: CHAIN, details: [rec.error] };
  const body = {
    schema: PATTERN_SCHEMA,
    chain: CHAIN,
    link_kind: "scenario_link_only",
    baseline_promotion: false,
    personal: false,
    public_info: true,
    case_id: kase.case_id,
    receipt_hash: receipt.receipt_hash,
    prev: p,
    seq: sq,
    recorded_at: rec.value,
    temporal_window: temporalWindow(kase.temporal_window),
    spatial_region: spatialRegion(kase.spatial_region),
    top_scenarios: topScenarios(result, scenario ?? splitCase(kase).scenario),
    rank_unstable: result.rank_unstable === true,
    evidence_gaps: gapStrings(result, kase),
  };
  if (refs !== undefined) body.source_refs = refs;
  const entry = { ...body, h: await computeEntryHash(body) };
  return { exported: true, chain: CHAIN, schema: PATTERN_SCHEMA, entry, recorded_at_defaulted: rec.defaulted === true, policy: POLICY };
}

/** Verify a 4dm.pattern_chain.azconsequence.v1 chain: envelope shape, link order, hashes. Fails closed. */
export async function verifyPatternChain(entries, { expected_head = null } = {}) {
  const errors = [];
  if (!Array.isArray(entries)) return { valid: false, errors: ["pattern chain must be an array"] };
  let prev = GENESIS_HASH;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]; const at = "entry[" + i + "]";
    if (!isObj(e)) { errors.push(at + ": not an object"); break; }
    for (const k of Object.keys(e)) if (!ALLOWED.has(k)) errors.push(at + ": unsupported envelope key " + JSON.stringify(k));
    for (const k of REQUIRED) if (!Object.hasOwn(e, k)) errors.push(at + ": missing " + k);
    if (e.schema !== PATTERN_SCHEMA) errors.push(at + ": schema");
    if (e.chain !== CHAIN) errors.push(at + ": chain");
    if (e.link_kind !== "scenario_link_only" || e.baseline_promotion !== false) errors.push(at + ": must be scenario_link_only without baseline promotion");
    if (e.personal !== false || e.public_info !== true) errors.push(at + ": must be personal:false and public_info:true");
    if (typeof e.case_id !== "string" || !e.case_id.trim()) errors.push(at + ": case_id");
    if (typeof e.receipt_hash !== "string" || !HEX64.test(e.receipt_hash)) errors.push(at + ": receipt_hash");
    if (e.seq !== String(i)) errors.push(at + ": seq " + JSON.stringify(e.seq) + " expected " + JSON.stringify(String(i)));
    if (e.prev !== prev) errors.push(at + ": prev");
    if (typeof e.recorded_at !== "string" || !RFC3339_UTC.test(e.recorded_at) || !Number.isFinite(Date.parse(e.recorded_at))) errors.push(at + ": recorded_at must be RFC3339 UTC");
    const w = e.temporal_window;
    if (!isObj(w) || Object.keys(w).sort().join() !== "basis,end,start") errors.push(at + ": temporal_window needs start, end, basis");
    else {
      for (const k of ["start", "end"]) if (w[k] !== null && !(typeof w[k] === "string" && RFC3339_UTC.test(w[k]))) errors.push(at + ": temporal_window." + k);
      if (w.basis !== null && typeof w.basis !== "string") errors.push(at + ": temporal_window.basis");
    }
    if (e.spatial_region !== null && !isObj(e.spatial_region)) errors.push(at + ": spatial_region");
    else if (e.spatial_region !== null && hasFabricatedZero(e.spatial_region)) errors.push(at + ": fabricated 0,0 coordinates");
    if (!Array.isArray(e.top_scenarios) || e.top_scenarios.some((s) => !isObj(s) || typeof s.id !== "string" || typeof s.label !== "string" || typeof s.posterior !== "number" || Object.keys(s).some((k) => !["id", "label", "posterior", "range", "feasible"].includes(k)))) errors.push(at + ": top_scenarios");
    if (typeof e.rank_unstable !== "boolean") errors.push(at + ": rank_unstable");
    if (!Array.isArray(e.evidence_gaps) || e.evidence_gaps.some((g) => typeof g !== "string")) errors.push(at + ": evidence_gaps must be strings");
    if (e.source_refs !== undefined && (!Array.isArray(e.source_refs) || e.source_refs.some((x) => typeof x !== "string" || !HEX64.test(x)))) errors.push(at + ": source_refs");
    let h; try { h = await computeEntryHash(e); } catch (err) { errors.push(at + ": " + err.message); break; }
    if (typeof e.h !== "string" || !HEX64.test(e.h)) errors.push(at + ": h missing or not 64 lowercase hex");
    else if (h !== e.h) errors.push(at + ": h mismatch (tampered)");
    prev = h;
  }
  const head = entries.length ? prev : GENESIS_HASH;
  if (expected_head !== null && head !== expected_head) errors.push("head mismatch");
  return { valid: errors.length === 0, length: entries.length, head, schema: PATTERN_SCHEMA, errors };
}

// AZConsequence hash-chain lattice. Portable ES module (Node 22+, browsers, Workers).
// Uses WebCrypto SHA-256 and an RFC 8785 (JCS) style canonical JSON serializer.
// Receipts are hash-linked and tamper-evident. A hash verifies bytes, never factual truth.
export const POLICY = "Peace -> Clarity -> Service";
export const RECEIPT_SCHEMA = "azc.receipt.v1";
export const GENESIS_HASH = "0".repeat(64);
const DOMAIN = "AZC:standalone:receipt:v1\u0000";
export const KINDS = Object.freeze(["CASE_RUN", "EVIDENCE_UPDATE", "CORRECTION", "EXPORT_4DMAP"]);
const ID = /^[a-z][a-z0-9_-]{0,63}$/;
const RECEIPT_KEYS = ["schema_version", "seq", "prev_hash", "case_id", "case_revision", "kind", "operation", "supersedes_seq", "reason", "input_sha256", "output_sha256", "recorded_at", "canonicalization", "hash_algorithm", "policy", "confidence_kind", "causal_conclusion", "receipt_hash"].sort().join(",");
const fail = (s) => { throw new TypeError(s); };

export function canonicalize(value) {
  return ser(value, new Set());
}
function ser(v, seen) {
  if (v === null) return "null";
  const t = typeof v;
  if (t === "boolean") return v ? "true" : "false";
  if (t === "string") { assertUnicode(v); return JSON.stringify(v); }
  if (t === "number") { if (!Number.isFinite(v)) fail("canonicalize: non-finite number"); return JSON.stringify(v); }
  if (t !== "object") fail("canonicalize: unsupported type " + t);
  if (seen.has(v)) fail("canonicalize: circular reference");
  seen.add(v);
  let out;
  if (Array.isArray(v)) {
    out = "[" + v.map((x) => ser(x === undefined ? null : x, seen)).join(",") + "]";
  } else {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) fail("canonicalize: unsupported object");
    const keys = Object.keys(v).sort();
    const parts = [];
    for (const k of keys) {
      const x = v[k];
      if (x === undefined || typeof x === "function" || typeof x === "symbol") continue;
      assertUnicode(k);
      parts.push(JSON.stringify(k) + ":" + ser(x, seen));
    }
    out = "{" + parts.join(",") + "}";
  }
  seen.delete(v);
  return out;
}
function assertUnicode(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) fail("canonicalize: lone surrogate");
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) fail("canonicalize: lone surrogate");
  }
}
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  return hex(await globalThis.crypto.subtle.digest("SHA-256", data));
}
export const digestOf = (value) => sha256Hex(canonicalize(value));
const bodyOf = (r) => { const { receipt_hash, ...body } = r; return body; };
export const computeReceiptHash = (receipt) => sha256Hex(DOMAIN + canonicalize(bodyOf(receipt)));

/** Append-only hash-linked lattice. Past links are never rewritten; corrections add new links. */
export class Lattice {
  constructor(receipts = []) { this.receipts = receipts.map((r) => structuredClone(r)); }
  get length() { return this.receipts.length; }
  head() { return this.receipts.length ? this.receipts[this.receipts.length - 1].receipt_hash : GENESIS_HASH; }
  toJSON() { return this.receipts.map((r) => structuredClone(r)); }
  caseLinks(caseId) { return this.receipts.filter((r) => r.case_id === caseId); }
  /**
   * kind: CASE_RUN | EVIDENCE_UPDATE | CORRECTION | EXPORT_4DMAP
   * recorded_at: optional ISO timestamp with zone supplied by the caller; null if absent (no clock invented).
   */
  async append({ case_id, kind = "CASE_RUN", operation = "score_scenarios", input, output, recorded_at = null, supersedes_seq = null, reason = null }) {
    if (typeof case_id !== "string" || !ID.test(case_id)) fail("lattice: case_id");
    if (!KINDS.includes(kind)) fail("lattice: kind");
    const prior = this.caseLinks(case_id);
    if (kind === "CASE_RUN" && prior.length) fail("lattice: case already has a run; append EVIDENCE_UPDATE or CORRECTION");
    if (kind !== "CASE_RUN" && !prior.length) fail("lattice: " + kind + " requires a prior run for this case");
    if (supersedes_seq !== null) {
      if (!Number.isInteger(supersedes_seq) || !this.receipts.some((r) => r.seq === supersedes_seq && r.case_id === case_id)) fail("lattice: supersedes_seq");
    } else if (kind !== "CASE_RUN") {
      supersedes_seq = prior[prior.length - 1].seq;
    }
    if (recorded_at !== null && !(typeof recorded_at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(recorded_at) && Number.isFinite(Date.parse(recorded_at)))) fail("lattice: recorded_at must be ISO-8601 with zone");
    const body = {
      schema_version: RECEIPT_SCHEMA,
      seq: this.receipts.length + 1,
      prev_hash: this.head(),
      case_id,
      case_revision: prior.length + 1,
      kind,
      operation,
      supersedes_seq,
      reason: reason === null ? null : String(reason).slice(0, 512),
      input_sha256: await digestOf(input ?? null),
      output_sha256: await digestOf(output ?? null),
      recorded_at,
      canonicalization: "RFC8785-JCS",
      hash_algorithm: "SHA-256",
      policy: POLICY,
      confidence_kind: "MODEL_CONDITIONAL_UNCALIBRATED",
      causal_conclusion: "ABSTAINED",
    };
    const receipt = { ...body, receipt_hash: await computeReceiptHash(body) };
    this.receipts.push(receipt);
    return structuredClone(receipt);
  }
}

/**
 * Verify a chain. Fails closed on any tamper, reorder, deletion, insertion, or fork.
 * expected_head (optional) pins the tip so tail truncation is detected.
 */
export async function verifyChain(chain, { expected_head = null, expected_length = null } = {}) {
  const errors = [];
  const receipts = Array.isArray(chain) ? chain : chain && Array.isArray(chain.receipts) ? chain.receipts : null;
  if (!receipts) return { valid: false, length: 0, head: null, errors: ["chain must be an array of receipts"] };
  let prev = GENESIS_HASH;
  const seenHashes = new Set();
  const caseRev = new Map();
  const seqIndex = new Map();
  for (let i = 0; i < receipts.length; i++) {
    const r = receipts[i];
    const at = "receipt[" + i + "]";
    if (!r || typeof r !== "object" || Array.isArray(r)) { errors.push(at + ": not an object"); break; }
    if (Object.getOwnPropertyNames(r).sort().join(",") !== RECEIPT_KEYS) errors.push(at + ": receipt key set is not exactly the azc.receipt.v1 key set");
    if (r.seq !== i + 1) errors.push(at + ": seq " + JSON.stringify(r.seq) + " expected " + (i + 1) + " (reorder, deletion, or insertion)");
    if (r.prev_hash !== prev) errors.push(at + ": prev_hash does not link to previous receipt");
    if (r.schema_version !== RECEIPT_SCHEMA) errors.push(at + ": schema_version");
    if (r.policy !== POLICY) errors.push(at + ": policy");
    if (r.causal_conclusion !== "ABSTAINED") errors.push(at + ": causal_conclusion");
    if (!KINDS.includes(r.kind)) errors.push(at + ": kind");
    let h;
    try { h = await computeReceiptHash(r); } catch (e) { errors.push(at + ": " + e.message); break; }
    if (h !== r.receipt_hash) errors.push(at + ": receipt_hash mismatch (tampered)");
    if (seenHashes.has(r.receipt_hash)) errors.push(at + ": duplicate receipt (fork/replay)");
    seenHashes.add(r.receipt_hash);
    const rev = (caseRev.get(r.case_id) || 0) + 1;
    if (r.case_revision !== rev) errors.push(at + ": case_revision " + JSON.stringify(r.case_revision) + " expected " + rev);
    if (rev === 1 && r.kind !== "CASE_RUN") errors.push(at + ": first link for a case must be CASE_RUN");
    if (rev > 1 && r.kind === "CASE_RUN") errors.push(at + ": repeated CASE_RUN for same case");
    if (r.supersedes_seq !== null && r.supersedes_seq !== undefined) {
      const s = seqIndex.get(r.supersedes_seq);
      if (!s || s.case_id !== r.case_id || r.supersedes_seq >= r.seq) errors.push(at + ": supersedes_seq does not point to an earlier link of this case");
    }
    caseRev.set(r.case_id, rev);
    seqIndex.set(r.seq, r);
    prev = typeof r.receipt_hash === "string" ? r.receipt_hash : prev;
  }
  const head = receipts.length ? receipts[receipts.length - 1]?.receipt_hash ?? null : GENESIS_HASH;
  if (expected_head !== null && head !== expected_head) errors.push("head mismatch (tail truncation or replacement)");
  if (expected_length !== null && receipts.length !== expected_length) errors.push("length mismatch");
  return { valid: errors.length === 0, length: receipts.length, head, errors, integrity_note: "A valid chain verifies byte integrity and link order only; it does not attest factual truth." };
}

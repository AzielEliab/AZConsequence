// AZConsequence strict validator.
// 1) Strict raw-JSON parsing with duplicate-key rejection (JSON.parse silently keeps the last key).
// 2) Strict unknown-field rejection on azc.scenarios.v1 inputs.
// 3) Delegates cross-field semantics to the reference kernel validate().
import { validate as coreValidate } from "./core.mjs";

export const MAX_JSON_BYTES = 262144;
const TOP = ["schema_version", "case_id", "observation", "partition_asserted", "conditional_independence_asserted", "hypotheses", "evidence_groups", "sensitivity_grid"];
const HYP = ["id", "prior", "other"];
const GROUP = ["id", "lineage_id", "availability", "likelihoods"];
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

export class ValidationError extends TypeError {
  constructor(message, code = "INVALID", path = "") { super(message); this.code = code; this.path = path; }
}

/** Parse JSON text, rejecting duplicate object keys at any depth (keys compared after escape decoding). */
export function parseStrictJson(text) {
  if (typeof text !== "string") throw new ValidationError("JSON text must be a string", "JSON_TYPE");
  if (new TextEncoder().encode(text).length > MAX_JSON_BYTES) throw new ValidationError("input JSON exceeds 256 KiB", "TOO_LARGE");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let i = 0;
  const err = (m) => { throw new ValidationError("JSON: " + m + " at offset " + i, "JSON_SYNTAX"); };
  const ws = () => { while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++; };
  function str() {
    if (text[i] !== '"') err("expected string");
    let out = ""; i++;
    while (true) {
      if (i >= text.length) err("unterminated string");
      const c = text[i];
      if (c === '"') { i++; return out; }
      if (c === "\\") {
        const e = text[i + 1];
        const map = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (e === "u") {
          const h = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(h)) err("bad unicode escape");
          out += String.fromCharCode(parseInt(h, 16)); i += 6; continue;
        }
        if (!Object.hasOwn(map, e ?? "")) err("bad escape");
        out += map[e]; i += 2; continue;
      }
      if (c.charCodeAt(0) < 0x20) err("control character in string");
      out += c; i++;
    }
  }
  function value(depth, path) {
    if (depth > 64) err("nesting too deep");
    ws();
    const c = text[i];
    if (c === "{") {
      i++; const obj = {}; const keys = new Set(); ws();
      if (text[i] === "}") { i++; return obj; }
      while (true) {
        ws();
        const k = str();
        if (keys.has(k)) throw new ValidationError("duplicate JSON key " + JSON.stringify(k) + " at " + (path || "/"), "DUPLICATE_KEY", path);
        keys.add(k);
        ws(); if (text[i] !== ":") err("expected ':'"); i++;
        const v = value(depth + 1, path + "/" + k.replace(/~/g, "~0").replace(/\//g, "~1"));
        Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return obj; }
        err("expected ',' or '}'");
      }
    }
    if (c === "[") {
      i++; const arr = []; ws();
      if (text[i] === "]") { i++; return arr; }
      let n = 0;
      while (true) {
        arr.push(value(depth + 1, path + "/" + n++)); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return arr; }
        err("expected ',' or ']'");
      }
    }
    if (c === '"') return str();
    for (const [lit, val] of [["true", true], ["false", false], ["null", null]]) {
      if (text.startsWith(lit, i)) { i += lit.length; return val; }
    }
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
    if (m) { i += m[0].length; const n = Number(m[0]); if (!Number.isFinite(n)) err("number out of range"); return n; }
    err("unexpected token");
  }
  const result = value(0, "");
  ws();
  if (i !== text.length) err("trailing content");
  return result;
}

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/**
 * Reject reserved key names (__proto__, constructor, prototype) at any depth and any object whose
 * prototype is neither Object.prototype nor null, so inherited properties can never satisfy validation.
 */
export function shapeErrors(value, path = "", errors = [], seen = new Set(), depth = 0) {
  if (value === null || typeof value !== "object" || depth > 64 || seen.has(value)) return errors;
  seen.add(value);
  if (Array.isArray(value)) { value.forEach((x, n) => shapeErrors(x, path + "/" + n, errors, seen, depth + 1)); return errors; }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) errors.push({ code: "NON_PLAIN_OBJECT", path, message: "object prototype is neither Object.prototype nor null" });
  for (const k of Object.getOwnPropertyNames(value)) {
    if (RESERVED.has(k)) errors.push({ code: "RESERVED_KEY", path: path + "/" + k, message: "reserved key " + JSON.stringify(k) + " is not allowed" });
    shapeErrors(Object.getOwnPropertyDescriptor(value, k)?.value, path + "/" + k.replace(/~/g, "~0").replace(/\//g, "~1"), errors, seen, depth + 1);
  }
  return errors;
}
function unknown(obj, allowed, path, errors) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) errors.push({ code: "UNKNOWN_FIELD", path: path + "/" + k, message: "unknown field " + JSON.stringify(k) + (RESERVED.has(k) ? " (reserved name)" : "") });
  }
}

/** Collect strict unknown-field errors for azc.scenarios.v1 shape. */
export function unknownFieldErrors(input) {
  const errors = [];
  if (!isObj(input)) return errors;
  unknown(input, TOP, "", errors);
  if (Array.isArray(input.hypotheses)) input.hypotheses.forEach((h, n) => { if (isObj(h)) unknown(h, HYP, "/hypotheses/" + n, errors); });
  if (Array.isArray(input.evidence_groups)) input.evidence_groups.forEach((g, n) => {
    if (!isObj(g)) return;
    unknown(g, GROUP, "/evidence_groups/" + n, errors);
    if (isObj(g.likelihoods)) {
      const ids = Array.isArray(input.hypotheses) ? input.hypotheses.filter(isObj).map((h) => h.id) : [];
      for (const k of Object.keys(g.likelihoods)) if (!ids.includes(k)) errors.push({ code: "UNKNOWN_FIELD", path: "/evidence_groups/" + n + "/likelihoods/" + k, message: "likelihood key " + JSON.stringify(k) + " is not a declared hypothesis" });
    }
  });
  return errors;
}

/**
 * Validate an azc.scenarios.v1 case. Accepts an object or raw JSON text.
 * Raw text gets duplicate-key rejection; objects get unknown-field rejection and kernel checks.
 * Returns {valid, errors, normalized?} and never throws for invalid input.
 */
export function validateCase(input) {
  let obj = input;
  if (typeof input === "string") {
    try { obj = parseStrictJson(input); } catch (e) { return { valid: false, errors: [{ code: e.code || "JSON_SYNTAX", path: e.path || "", message: e.message }] }; }
  }
  const errors = [...shapeErrors(obj), ...unknownFieldErrors(obj)];
  if (errors.length) return { valid: false, errors };
  try {
    const n = coreValidate(obj);
    return { valid: true, errors: [], normalized: { case_id: obj.case_id, hypotheses: obj.hypotheses.length, evidence_groups: obj.evidence_groups.length, families_used: n.groups.map((g) => g.lineage_id), unavailable: n.missing, sensitivity_grid: n.grid } };
  } catch (e) {
    return { valid: false, errors: [{ code: "KERNEL_REJECTED", path: "", message: e.message }] };
  }
}

/** Strict parse + validate + return object, or throw. Used before scoring raw input. */
export function parseCase(input) {
  const r = validateCase(input);
  if (!r.valid) { const e = new ValidationError(r.errors.map((x) => x.message + (x.path ? " (" + x.path + ")" : "")).join("; "), r.errors[0].code); e.errors = r.errors; throw e; }
  return typeof input === "string" ? parseStrictJson(input) : input;
}

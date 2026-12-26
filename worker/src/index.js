// AZConsequence Cloudflare Worker: serves the standalone workbench UI, the same
// portable engine API, and a download link with branch/fork download counters.
// Not deployed by this repository. Deployment waits for AuditBot review and Aziel Eliab approval.
import { dispatch, scoreAndRecord, exportPattern, OPS } from "../../src/ops.mjs";
import { Lattice, verifyChain } from "../../src/lattice.mjs";
import { verifyPatternChain } from "../../src/pattern-chain.mjs";
import { parseStrictJson, MAX_JSON_BYTES } from "../../src/validator.mjs";

const PROJECT = "azconsequence";
const OWNER = "AzielEliab";
const REPO = "AZConsequence";
const VERSION = "0.2.0";
const ARCHIVE = "https://github.com/" + OWNER + "/" + REPO + "/archive/";
const UI_FILES = { "/": "index.html", "/index.html": "index.html", "/styles.css": "styles.css", "/app.js": "app.js", "/sigil.svg": "sigil.svg", "/og.png": "og.png", "/llms.txt": "llms.txt" };
const TYPES = { html: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", svg: "image/svg+xml", png: "image/png", txt: "text/plain; charset=utf-8" };
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

// Bound per-isolate in-memory state so unauthenticated POSTs cannot grow it without limit.
export const MAX_MEMORY_ENTRIES = 256;
export const SCORE_KINDS = Object.freeze(["CASE_RUN", "EVIDENCE_UPDATE", "CORRECTION"]);
const isJsonContentType = (v) => typeof v === "string" && /^application\/json\s*(;.*)?$/i.test(v.trim());
// Per-isolate fallback counter used only when the DOWNLOADS KV binding is absent.
const memory = new Map();
// Page views are kept apart from the download-key map so the 256 download-key cap never blocks view counting.
let memoryViews = 0;
const VIEWS_KEY = PROJECT + ":views";
let memoryCounterOverflow = 0;
/** Number of download keys currently held by the per-isolate fallback counter (bounded by MAX_MEMORY_ENTRIES; views excluded). */
export const memoryCounterSize = () => memory.size;
/** Number of fallback-counter writes refused because the in-memory cap was reached. */
export const memoryCounterRefused = () => memoryCounterOverflow;
const memLattice = new Lattice();
const memPattern = [];

// Security headers applied to every Worker response (UI, assets, API, redirects, errors).
export const HSTS = "max-age=31536000; includeSubDomains";
export const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=()";
export const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const BASE_SEC = { "Strict-Transport-Security": HSTS, "X-Frame-Options": "DENY", "Permissions-Policy": PERMISSIONS_POLICY, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
const SEC = { ...BASE_SEC, "Content-Security-Policy": CSP };
// JSON and plain-text routes get the restrictive API CSP.
const SEC_API = { ...BASE_SEC, "Content-Security-Policy": API_CSP };
const json = (body, status = 200) => new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": TYPES.json = "application/json; charset=utf-8", "Cache-Control": "no-store", ...SEC_API } });

function store(env) {
  if (env && env.DOWNLOADS && typeof env.DOWNLOADS.get === "function") return { kind: "kv", get: (k) => env.DOWNLOADS.get(k), put: (k, v) => env.DOWNLOADS.put(k, v), list: async () => { const keys = []; let cursor; do { const p = await env.DOWNLOADS.list(cursor ? { cursor } : {}); keys.push(...(p.keys || []).map((k) => k.name)); cursor = p.list_complete ? undefined : p.cursor; } while (cursor); return keys; } };
  return { kind: "memory", get: async (k) => (k === VIEWS_KEY ? (memoryViews ? String(memoryViews) : null) : (memory.get(k) ?? null)), put: async (k, v) => {
    if (k === VIEWS_KEY) { memoryViews = parseInt(v, 10) || 0; return true; }
    // Cap the fallback counter so varying owner/repo/branch/fork cannot grow isolate memory without limit.
    // Existing keys keep counting; new keys beyond the cap are not stored (the download still redirects).
    if (!memory.has(k) && memory.size >= MAX_MEMORY_ENTRIES) { memoryCounterOverflow += 1; return false; }
    memory.set(k, v);
    return true;
  }, list: async () => [...memory.keys()] };
}
/** Increment a counter. Returns the new count, or null when the write was refused by the in-memory cap. */
async function bump(s, key) { const n = (parseInt((await s.get(key)) || "0", 10) || 0) + 1; const stored = await s.put(key, String(n)); return stored === false ? null : n; }

// Strict download-dimension validation: bounded length, safe charset, no prototype-pollution keys.
export const MAX_DIM_LENGTH = 100;
const DIM_KEYS = ["owner", "repo", "branch", "fork", "project"];
const POLLUTION_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const SAFE_BRANCH = /^[A-Za-z0-9._\/-]+$/;
const isPollution = (v) => typeof v === "string" && POLLUTION_KEYS.has(v.toLowerCase());
// Any name inherited from Object.prototype (valueOf, toString, hasOwnProperty, __defineGetter__, ...) is reserved,
// so dimension values can never collide with object internals in stats aggregation.
const isReservedName = (v) => typeof v === "string" && (isPollution(v) || v in Object.prototype);
const hasReservedSegment = (v) => typeof v === "string" && (isReservedName(v) || v.split("/").some(isReservedName));
function badDim(field, value) {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_DIM_LENGTH) return field + " must be 1-" + MAX_DIM_LENGTH + " characters";
  if (hasReservedSegment(value)) return field + " uses a reserved key";
  return null;
}
/**
 * Validate owner/repo/branch/fork/project query inputs for download routes.
 * Absent parameters are fine (defaults apply). Present parameters must be well-formed or the request is rejected with 400.
 */
export function validateDims(params) {
  for (const key of params.keys()) {
    if (isReservedName(key) || isReservedName(key.replace(/^.*\[|\]$/g, ""))) return { ok: false, field: key, message: "reserved parameter name" };
  }
  for (const field of DIM_KEYS) {
    if (!params.has(field)) continue;
    if (params.getAll(field).length > 1) return { ok: false, field, message: field + " must be given at most once" };
    const v = params.get(field);
    const bad = badDim(field, v);
    if (bad) return { ok: false, field, message: bad };
    if (field === "owner" && !SAFE_SEGMENT.test(v)) return { ok: false, field, message: "owner may only contain A-Z a-z 0-9 . _ -" };
    if (field === "repo") {
      const parts = v.split("/");
      if (parts.length > 2 || !parts.every((p) => SAFE_SEGMENT.test(p)) || v.includes("..")) return { ok: false, field, message: "repo must be NAME or OWNER/NAME using A-Z a-z 0-9 . _ -" };
    }
    if (field === "branch" && (!SAFE_BRANCH.test(v) || v.includes("..") || v.startsWith("/") || v.endsWith("/") || v.includes("//"))) return { ok: false, field, message: "branch may only contain A-Z a-z 0-9 . _ / - without .., //, or leading/trailing /" };
    if (field === "fork" && !["0", "1", "true", "false"].includes(v)) return { ok: false, field, message: "fork must be 0, 1, true or false" };
    if (field === "project" && v !== PROJECT) return { ok: false, field, message: "project must be " + PROJECT };
  }
  if (params.has("owner") && params.has("repo") && params.get("repo").includes("/")) return { ok: false, field: "repo", message: "repo must not use OWNER/NAME form when owner is also given" };
  return { ok: true };
}

const branchIdent = (v, fb) => (typeof v === "string" && /^[A-Za-z0-9._\/-]{1,100}$/.test(v) && !v.includes("..") && !v.startsWith("/") ? v : fb);
const ident = (v, fb) => (typeof v === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(v) ? v : fb);
/** Resolve owner/repo/branch/fork dimensions. A different owner or repo is counted as a fork. */
export function parseDims(params) {
  let owner = ident(params.get("owner"), OWNER);
  let repo = params.get("repo") || REPO;
  if (typeof repo === "string" && repo.includes("/")) { const [o, r] = repo.split("/").filter(Boolean); owner = ident(o, owner); repo = r; }
  repo = ident(repo, REPO);
  const branch = branchIdent(params.get("branch"), "main");
  let fork = ["1", "true"].includes(String(params.get("fork"))) ? "1" : "0";
  if ((owner + "/" + repo).toLowerCase() !== (OWNER + "/" + REPO).toLowerCase()) fork = "1";
  return { owner, repo, branch, fork };
}
export const counterKey = (d) => [PROJECT, d.owner, d.repo, d.branch, d.fork].join("|");

async function stats(env) {
  const s = store(env);
  // Null-prototype maps so dimension names can never read or write Object.prototype members.
  const by_branch = Object.create(null), by_repo = Object.create(null), by_fork = Object.assign(Object.create(null), { "0": 0, "1": 0 }), breakdown = [];
  const add = (map, key, n) => { map[key] = (Object.hasOwn(map, key) ? map[key] : 0) + n; };
  let downloads = 0;
  for (const k of await s.list()) {
    const parts = k.split("|");
    if (parts.length !== 5 || parts[0] !== PROJECT) continue;
    const n = parseInt((await s.get(k)) || "0", 10) || 0;
    if (n <= 0) continue;
    const [, owner, repo, branch, fork] = parts;
    downloads += n;
    add(by_branch, branch, n);
    add(by_repo, owner + "/" + repo, n);
    add(by_fork, fork === "1" ? "1" : "0", n);
    breakdown.push({ owner, repo, branch, fork: fork === "1" ? "1" : "0", count: n });
  }
  return { project: PROJECT, downloads, views: parseInt((await s.get(PROJECT + ":views")) || "0", 10) || 0, by_branch, by_repo, by_fork, breakdown, counter_store: s.kind, key_layout: "project|owner|repo|branch|fork", note: "Counts are summed across branches and forks. Forks are identified by GitHub owner/repo." };
}

function downloadTarget(d) {
  return ARCHIVE + "refs/heads/" + encodeURIComponent(d.branch) + ".zip";
}

async function asset(env, url, name) {
  if (env && env.ASSETS && typeof env.ASSETS.fetch === "function") return env.ASSETS.fetch(new Request(new URL("/" + name, url.origin), { method: "GET" }));
  return new Response("asset binding missing", { status: 500, headers: SEC_API });
}
async function fixture(env, url, name) {
  if (env && env.ASSETS) {
    const r = await env.ASSETS.fetch(new Request(new URL("/fixtures/" + name, url.origin), { method: "GET" }));
    return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...SEC_API } });
  }
  return new Response("not found", { status: 404, headers: SEC_API });
}

async function readBody(request) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_JSON_BYTES) throw new TypeError("request too large");
  return text ? parseStrictJson(text) : {};
}

async function api(request, env, url) {
  const p = url.pathname, m = request.method;
  if (p === "/api/health" && m === "GET") return json({ ...(await dispatch("health")), worker: "azconsequence", version: VERSION, deployed_claim: false, live: false, signed: false });
  if (p === "/api/stats" && m === "GET") return json({ ...(await stats(env)), live: false, signed: false, deployed_claim: false });
  if (p === "/api/download" && (m === "GET" || m === "HEAD")) {
    const v = validateDims(url.searchParams);
    if (!v.ok) return json({ error: "INVALID_DOWNLOAD_DIMS", field: v.field, message: v.message }, 400);
    const d = parseDims(url.searchParams);
    const n = m === "GET" ? await bump(store(env), counterKey(d)) : null;
    const headers = { Location: downloadTarget(d), "Cache-Control": "no-store", "X-AZConsequence-Dims": counterKey(d), ...SEC_API };
    if (m === "GET" && n === null) {
      // Not counted because the in-memory fallback is full: do not report a count that was never stored.
      headers["X-AZConsequence-Download-Capped"] = "1";
    } else {
      headers["X-AZConsequence-Download-Count"] = n === null ? "" : String(n);
    }
    return new Response(null, { status: 302, headers });
  }
  if (!p.startsWith("/api/")) return null;
  try {
    if (m === "POST" && !isJsonContentType(request.headers.get("content-type"))) return json({ error: "UNSUPPORTED_MEDIA_TYPE", message: "POST requires Content-Type: application/json" }, 415);
    const body = m === "POST" ? await readBody(request) : {};
    if (p === "/api/presets" && m === "GET") {
      const out = [];
      for (const name of ["hvac.synthetic.json", "public-history.example.json", "personal.example.json"]) { const r = await fixture(env, url, name); if (r.ok) out.push({ name, case: JSON.parse(await r.text()) }); }
      return json(out);
    }
    if (p === "/api/lattice" && m === "GET") return json({ receipts: memLattice.toJSON(), verification: await verifyChain(memLattice.toJSON()), storage: "per-isolate memory" });
    if (p === "/api/lattice/verify" && m === "POST") return json(await verifyChain(body && body.receipts ? body.receipts : memLattice.toJSON()));
    if (p === "/api/pattern-chain" && m === "GET") return json({ entries: memPattern, verification: await verifyPatternChain(memPattern), storage: "per-isolate memory" });
    if (p === "/api/score" && m === "POST") {
      if (body && body.kind !== undefined && body.kind !== null && !SCORE_KINDS.includes(body.kind)) return json({ error: "INVALID_KIND", message: "kind on /api/score must be one of " + SCORE_KINDS.join(", ") }, 400);
      if (memLattice.length >= MAX_MEMORY_ENTRIES) return json({ error: "LATTICE_FULL", message: "in-memory lattice is capped at " + MAX_MEMORY_ENTRIES + " receipts", lattice_length: memLattice.length }, 429);
      const r = await scoreAndRecord(memLattice, body.case ?? body, { kind: body.kind ?? null, reason: body.reason ?? null }); return json({ result: r.result, receipt: r.receipt, lattice_length: memLattice.length }); }
    if (p === "/api/export-4dmap" && m === "POST") {
      if (memPattern.length >= MAX_MEMORY_ENTRIES) return json({ error: "PATTERN_CHAIN_FULL", message: "in-memory pattern chain is capped at " + MAX_MEMORY_ENTRIES + " entries" }, 429);
      if (memLattice.length + 2 > MAX_MEMORY_ENTRIES) return json({ error: "LATTICE_FULL", message: "in-memory lattice is capped at " + MAX_MEMORY_ENTRIES + " receipts" }, 429);
      return json(await exportPattern(memLattice, memPattern, body.case ?? body));
    }
    const om = /^\/api\/op\/([a-z_]+)$/.exec(p);
    if (om && m === "POST") { if (!OPS.includes(om[1])) return json({ error: "unknown op" }, 404); return json(await dispatch(om[1], body)); }
  } catch (e) {
    return json({ error: "INVALID", message: e.message, code: e.code ?? null }, 400);
  }
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { Allow: "GET, HEAD, POST, OPTIONS", ...SEC_API } });
    const a = await api(request, env, url);
    if (a) return a;
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405, headers: SEC_API });
    if (url.pathname === "/download" || url.pathname === "/api/download/") {
      const r = await api(request, env, new URL("/api/download" + url.search, url.origin));
      return r || new Response("method not allowed", { status: 405, headers: SEC_API });
    }
    if (url.pathname.startsWith("/fixtures/")) {
      const name = url.pathname.slice("/fixtures/".length);
      if (!/^[a-z0-9.-]+\.json$/.test(name)) return new Response("not found", { status: 404, headers: SEC_API });
      return fixture(env, url, name);
    }
    if (url.pathname.startsWith("/src/") && /^\/src\/[a-z-]+\.mjs$/.test(url.pathname)) {
      const r = await asset(env, url, url.pathname.slice(1));
      return new Response(r.body, { status: r.status, headers: { "Content-Type": TYPES.js, ...SEC } });
    }
    const name = UI_FILES[url.pathname];
    if (!name) return new Response("not found", { status: 404, headers: SEC_API });
    if (url.pathname === "/" && request.method === "GET") { try { await bump(store(env), PROJECT + ":views"); } catch {} }
    const r = await asset(env, url, name);
    const ext = name.split(".").pop();
    return new Response(r.body, { status: r.status, headers: { "Content-Type": TYPES[ext] || "application/octet-stream", "Cache-Control": ext === "png" ? "public, max-age=3600" : "no-store", ...(ext === "txt" ? SEC_API : SEC) } });
  },
};

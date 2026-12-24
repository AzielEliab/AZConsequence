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
const UI_FILES = { "/": "index.html", "/index.html": "index.html", "/styles.css": "styles.css", "/app.js": "app.js", "/sigil.svg": "sigil.svg" };
const TYPES = { html: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", svg: "image/svg+xml" };
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

// Bound per-isolate in-memory state so unauthenticated POSTs cannot grow it without limit.
export const MAX_MEMORY_ENTRIES = 256;
export const SCORE_KINDS = Object.freeze(["CASE_RUN", "EVIDENCE_UPDATE", "CORRECTION"]);
const isJsonContentType = (v) => typeof v === "string" && /^application\/json\s*(;.*)?$/i.test(v.trim());
// Per-isolate fallback counter used only when the DOWNLOADS KV binding is absent.
const memory = new Map();
const memLattice = new Lattice();
const memPattern = [];

const SEC = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": CSP };
const json = (body, status = 200) => new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": TYPES.json = "application/json; charset=utf-8", "Cache-Control": "no-store", ...SEC } });

function store(env) {
  if (env && env.DOWNLOADS && typeof env.DOWNLOADS.get === "function") return { kind: "kv", get: (k) => env.DOWNLOADS.get(k), put: (k, v) => env.DOWNLOADS.put(k, v), list: async () => { const keys = []; let cursor; do { const p = await env.DOWNLOADS.list(cursor ? { cursor } : {}); keys.push(...(p.keys || []).map((k) => k.name)); cursor = p.list_complete ? undefined : p.cursor; } while (cursor); return keys; } };
  return { kind: "memory", get: async (k) => memory.get(k) ?? null, put: async (k, v) => { memory.set(k, v); }, list: async () => [...memory.keys()] };
}
async function bump(s, key) { const n = (parseInt((await s.get(key)) || "0", 10) || 0) + 1; await s.put(key, String(n)); return n; }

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
  const by_branch = {}, by_repo = {}, by_fork = { "0": 0, "1": 0 }, breakdown = [];
  let downloads = 0;
  for (const k of await s.list()) {
    const parts = k.split("|");
    if (parts.length !== 5 || parts[0] !== PROJECT) continue;
    const n = parseInt((await s.get(k)) || "0", 10) || 0;
    if (n <= 0) continue;
    const [, owner, repo, branch, fork] = parts;
    downloads += n;
    by_branch[branch] = (by_branch[branch] || 0) + n;
    by_repo[owner + "/" + repo] = (by_repo[owner + "/" + repo] || 0) + n;
    by_fork[fork === "1" ? "1" : "0"] += n;
    breakdown.push({ owner, repo, branch, fork: fork === "1" ? "1" : "0", count: n });
  }
  return { project: PROJECT, downloads, views: parseInt((await s.get(PROJECT + ":views")) || "0", 10) || 0, by_branch, by_repo, by_fork, breakdown, counter_store: s.kind, key_layout: "project|owner|repo|branch|fork", note: "Counts are summed across branches and forks. Forks are identified by GitHub owner/repo." };
}

function downloadTarget(d) {
  return ARCHIVE + "refs/heads/" + encodeURIComponent(d.branch) + ".zip";
}

async function asset(env, url, name) {
  if (env && env.ASSETS && typeof env.ASSETS.fetch === "function") return env.ASSETS.fetch(new Request(new URL("/" + name, url.origin), { method: "GET" }));
  return new Response("asset binding missing", { status: 500 });
}
async function fixture(env, url, name) {
  if (env && env.ASSETS) return env.ASSETS.fetch(new Request(new URL("/fixtures/" + name, url.origin), { method: "GET" }));
  return new Response("not found", { status: 404 });
}

async function readBody(request) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_JSON_BYTES) throw new TypeError("request too large");
  return text ? parseStrictJson(text) : {};
}

async function api(request, env, url) {
  const p = url.pathname, m = request.method;
  if (p === "/api/health" && m === "GET") return json({ ...(await dispatch("health")), worker: "azconsequence-download-tracker", version: VERSION, deployed_claim: false, live: false, signed: false });
  if (p === "/api/stats" && m === "GET") return json({ ...(await stats(env)), live: false, signed: false, deployed_claim: false });
  if (p === "/api/download" && (m === "GET" || m === "HEAD")) {
    const d = parseDims(url.searchParams);
    const n = m === "GET" ? await bump(store(env), counterKey(d)) : null;
    return new Response(null, { status: 302, headers: { Location: downloadTarget(d), "Cache-Control": "no-store", "X-AZConsequence-Download-Count": n === null ? "" : String(n), "X-AZConsequence-Dims": counterKey(d), ...SEC } });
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
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { Allow: "GET, HEAD, POST, OPTIONS" } });
    const a = await api(request, env, url);
    if (a) return a;
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 });
    if (url.pathname === "/download" || url.pathname === "/api/download/") return api(request, env, new URL("/api/download" + url.search, url.origin));
    if (url.pathname.startsWith("/fixtures/")) {
      const name = url.pathname.slice("/fixtures/".length);
      if (!/^[a-z0-9.-]+\.json$/.test(name)) return new Response("not found", { status: 404 });
      return fixture(env, url, name);
    }
    if (url.pathname.startsWith("/src/") && /^\/src\/[a-z-]+\.mjs$/.test(url.pathname)) {
      const r = await asset(env, url, url.pathname.slice(1));
      return new Response(r.body, { status: r.status, headers: { "Content-Type": TYPES.js, ...SEC } });
    }
    const name = UI_FILES[url.pathname];
    if (!name) return new Response("not found", { status: 404, headers: SEC });
    if (url.pathname === "/" && request.method === "GET") { try { await bump(store(env), PROJECT + ":views"); } catch {} }
    const r = await asset(env, url, name);
    const ext = name.split(".").pop();
    return new Response(r.body, { status: r.status, headers: { "Content-Type": TYPES[ext] || "application/octet-stream", "Cache-Control": "no-store", ...SEC } });
  },
};

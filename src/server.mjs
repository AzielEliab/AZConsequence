#!/usr/bin/env node
// AZConsequence local UI server. Binds to 127.0.0.1 only. No outbound network, no providers.
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize, extname } from "node:path";
import { Lattice, verifyChain } from "./lattice.mjs";
import { dispatch, scoreAndRecord, exportPattern, OPS } from "./ops.mjs";
import { parseStrictJson, MAX_JSON_BYTES } from "./validator.mjs";
import { verifyPatternChain } from "./pattern-chain.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml" };
// Bound shared in-memory state so unauthenticated POSTs cannot grow it without limit.
export const MAX_MEMORY_ENTRIES = 256;
export const SCORE_KINDS = Object.freeze(["CASE_RUN", "EVIDENCE_UPDATE", "CORRECTION"]);
const isJsonContentType = (v) => typeof v === "string" && /^application\/json\s*(;.*)?$/i.test(v.trim());
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

export function createWorkbench() {
  const lattice = new Lattice();
  const pattern = [];
  const presets = () => ["hvac.synthetic.json", "public-history.example.json", "personal.example.json"].map((f) => ({ name: f, case: JSON.parse(readFileSync(join(ROOT, "fixtures", f), "utf8")) }));

  async function api(method, path, bodyText) {
    let body = {};
    if (bodyText) body = parseStrictJson(bodyText);
    if (method === "GET" && path === "/api/health") return [200, await dispatch("health")];
    if (method === "GET" && path === "/api/presets") return [200, presets()];
    if (method === "GET" && path === "/api/lattice") return [200, { receipts: lattice.toJSON(), verification: await verifyChain(lattice.toJSON()) }];
    if (method === "POST" && path === "/api/lattice/verify") return [200, await verifyChain(body && body.receipts ? body.receipts : lattice.toJSON())];
    if (method === "GET" && path === "/api/pattern-chain") return [200, { entries: pattern, verification: await verifyPatternChain(pattern) }];
    if (method === "POST" && path === "/api/score") {
      if (body && body.kind !== undefined && body.kind !== null && !SCORE_KINDS.includes(body.kind)) return [400, { error: "INVALID_KIND", message: "kind on /api/score must be one of " + SCORE_KINDS.join(", ") }];
      if (lattice.length >= MAX_MEMORY_ENTRIES) return [429, { error: "LATTICE_FULL", message: "in-memory lattice is capped at " + MAX_MEMORY_ENTRIES + " receipts", lattice_length: lattice.length }];
      const r = await scoreAndRecord(lattice, body.case ?? body, { kind: body.kind ?? null, reason: body.reason ?? null });
      return [200, { result: r.result, receipt: r.receipt, lattice_length: lattice.length }];
    }
    if (method === "POST" && path === "/api/export-4dmap") {
      if (pattern.length >= MAX_MEMORY_ENTRIES) return [429, { error: "PATTERN_CHAIN_FULL", message: "in-memory pattern chain is capped at " + MAX_MEMORY_ENTRIES + " entries" }];
      if (lattice.length + 2 > MAX_MEMORY_ENTRIES) return [429, { error: "LATTICE_FULL", message: "in-memory lattice is capped at " + MAX_MEMORY_ENTRIES + " receipts" }];
      const r = await exportPattern(lattice, pattern, body.case ?? body);
      return [200, r];
    }
    const m = /^\/api\/op\/([a-z_]+)$/.exec(path);
    if (method === "POST" && m) {
      if (!OPS.includes(m[1])) return [404, { error: "unknown op" }];
      return [200, await dispatch(m[1], body)];
    }
    return [404, { error: "not found" }];
  }

  return createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (status, type, data) => { res.writeHead(status, { "Content-Type": type, "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }); res.end(data); };
    try {
      if (url.pathname.startsWith("/api/")) {
        if (req.method === "POST" && !isJsonContentType(req.headers["content-type"])) { send(415, TYPES[".json"], JSON.stringify({ error: "UNSUPPORTED_MEDIA_TYPE", message: "POST requires Content-Type: application/json" })); return; }
        let text = "";
        for await (const chunk of req) { text += chunk; if (text.length > MAX_JSON_BYTES) { send(413, TYPES[".json"], JSON.stringify({ error: "too large" })); return; } }
        const [status, obj] = await api(req.method, url.pathname, text);
        send(status, TYPES[".json"], JSON.stringify(obj, null, 2));
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") { send(405, "text/plain", "method not allowed"); return; }
      let p = decodeURIComponent(url.pathname);
      if (p === "/") p = "/ui/index.html";
      else if (/^\/(styles\.css|app\.js|sigil\.svg)$/.test(p)) p = "/ui" + p;
      const rel = normalize(p).replace(/^[/\\]+/, "");
      const file = join(ROOT, rel);
      if (!(rel.startsWith("ui/") || rel.startsWith("src/") || rel.startsWith("fixtures/")) || !file.startsWith(ROOT) || !existsSync(file) || !statSync(file).isFile()) { send(404, "text/plain", "not found"); return; }
      send(200, TYPES[extname(file)] || "application/octet-stream", readFileSync(file));
    } catch (e) {
      send(400, TYPES[".json"], JSON.stringify({ error: "INVALID", message: e.message, code: e.code ?? null }));
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT || 8477);
  createWorkbench().listen(port, "127.0.0.1", () => process.stdout.write("AZConsequence workbench: http://127.0.0.1:" + port + "/\n"));
}

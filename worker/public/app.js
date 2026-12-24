// AZConsequence workbench UI. Vanilla JS, no build step, no external CDNs.
// Uses the local server / Worker API when present; otherwise runs the same ES modules in the browser.
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, children = []) => { const n = document.createElement(tag); for (const [k, v] of Object.entries(props)) { if (k === "text") n.textContent = v; else if (k === "class") n.className = v; else n.setAttribute(k, v); } for (const c of children) n.append(c); return n; };
const short = (h) => (typeof h === "string" ? h.slice(0, 12) + "…" : "");
const pct = (p) => (p * 100).toFixed(2) + "%";

let backend = null;
async function initBackend() {
  try { const r = await fetch("/api/health", { headers: { Accept: "application/json" } }); if (r.ok && (r.headers.get("content-type") || "").includes("json")) { backend = serverBackend(); return "server"; } } catch {}
  backend = await browserBackend();
  return "browser";
}
function serverBackend() {
  const call = async (path, body) => {
    const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.message || j.error || ("HTTP " + r.status));
    return j;
  };
  return {
    presets: () => call("/api/presets"),
    validate: (text) => call("/api/op/validate_case", text),
    score: (text) => call("/api/score", text),
    gaps: (text) => call("/api/op/trace_gaps", text),
    report: (text) => call("/api/op/report_preview", text),
    lattice: () => call("/api/lattice"),
    verify: () => call("/api/lattice/verify", {}),
    export4d: (text) => call("/api/export-4dmap", text),
    pattern: () => call("/api/pattern-chain"),
  };
}
async function browserBackend() {
  const base = new URL("../src/", import.meta.url);
  const [{ Lattice, verifyChain }, ops, pc, v] = await Promise.all([import(new URL("lattice.mjs", base)), import(new URL("ops.mjs", base)), import(new URL("pattern-chain.mjs", base)), import(new URL("validator.mjs", base))]);
  const lattice = new Lattice(); const pattern = [];
  const presetNames = ["hvac.synthetic.json", "public-history.example.json", "personal.example.json"];
  return {
    presets: async () => Promise.all(presetNames.map(async (name) => ({ name, case: await (await fetch(new URL("../fixtures/" + name, import.meta.url))).json() }))),
    validate: async (text) => ops.validate_case(text),
    score: async (text) => { const r = await ops.scoreAndRecord(lattice, text); return { result: r.result, receipt: r.receipt }; },
    gaps: async (text) => ops.trace_gaps(text),
    report: async (text) => ops.report_preview(text),
    lattice: async () => ({ receipts: lattice.toJSON(), verification: await verifyChain(lattice.toJSON()) }),
    verify: async () => verifyChain(lattice.toJSON()),
    export4d: async (text) => ops.exportPattern(lattice, pattern, text),
    pattern: async () => ({ entries: pattern, verification: await pc.verifyPatternChain(pattern) }),
    _v: v,
  };
}

let presets = [];
let current = null; // last scored parsed case (raw text)
function status(msg, kind = "") { const s = $("editor-status"); s.textContent = msg; s.className = "status " + kind; }
const text = () => $("editor").value;

function renderResult(result) {
  const bars = $("bars"); bars.replaceChildren();
  const banner = $("banner");
  if (result.rank_unstable) { banner.textContent = "⚠ Rank instability: the top-ranked scenario changes across the declared sensitivity grid. Do not treat the leading weight as a final answer."; banner.classList.remove("hidden"); }
  else banner.classList.add("hidden");
  if (!result.posterior) { bars.append(el("p", { class: "banner", text: "MODEL_MISMATCH: all scenarios were assigned zero joint likelihood. The engine abstains." })); }
  else for (const h of result.posterior) {
    const range = result.grid_ranges?.find((g) => g.id === h.id);
    const track = el("div", { class: "track" }, [el("div", { class: "fill", style: "width:" + (h.p * 100) + "%" })]);
    if (range) track.append(el("div", { class: "range", style: "left:" + (range.min * 100) + "%;width:" + Math.max(0.5, (range.max - range.min) * 100) + "%", title: "sensitivity grid range" }));
    bars.append(el("div", { class: "bar" }, [el("div", { class: "lbl" }, [el("span", { text: h.id }), el("span", { text: pct(h.p) + (range ? "  (grid " + pct(range.min) + "–" + pct(range.max) + ")" : "") })]), track]));
  }
  const meta = $("meta"); meta.replaceChildren();
  for (const [k, v] of [["status", result.status], ["confidence_kind", result.confidence_kind], ["causal_conclusion", result.causal_conclusion], ["families_used", (result.families_used || []).join(", ") || "—"], ["duplicates_ignored", (result.duplicates_ignored || []).join(", ") || "—"], ["unavailable", (result.unavailable || []).join(", ") || "—"], ["rank_unstable", String(result.rank_unstable ?? "n/a")]]) meta.append(el("dt", { text: k }), el("dd", { text: v }));
  $("raw").textContent = JSON.stringify(result, null, 2);
}
function renderGaps(g) {
  const ul = $("gaplist"); ul.replaceChildren();
  if (!g.gaps.length) ul.append(el("li", { class: "muted", text: "No gaps flagged by the tracer." }));
  for (const x of g.gaps) ul.append(el("li", {}, [el("strong", { text: x.kind + (x.ref ? " · " + x.ref : "") }), el("span", { text: " — " + x.note })]));
  for (const x of g.next_tests) ul.append(el("li", { class: "muted", text: "Next question (" + x.target + "): " + x.suggestion }));
}
async function renderLattice() {
  const { receipts } = await backend.lattice();
  const tb = $("chain").querySelector("tbody"); tb.replaceChildren();
  for (const r of receipts) tb.append(el("tr", {}, [r.seq, r.case_id, r.case_revision, r.kind, r.supersedes_seq ?? "—", short(r.prev_hash), short(r.input_sha256), short(r.output_sha256), short(r.receipt_hash), r.policy].map((x) => el("td", { text: String(x), title: String(x) }))));
  if (!receipts.length) tb.append(el("tr", {}, [el("td", { colspan: "10", class: "muted", text: "No receipts yet." })]));
}
async function renderPattern() { const { entries } = await backend.pattern(); $("pattern-entries").textContent = JSON.stringify(entries, null, 2); }
function renderExport(r) {
  const box = $("export-result"); box.replaceChildren();
  if (!r.exported) {
    box.append(el("div", { class: "blocked" }, [el("strong", { text: "BLOCKED (fail-closed): " + r.reason }), el("p", { text: "This consequence is personal, non-public, or its visibility is missing/ambiguous, so nothing is sent to the 4DMap pattern chain." }), el("ul", {}, (r.details || []).map((d) => el("li", { text: d })))]));
  } else {
    box.append(el("div", { class: "ok" }, [el("strong", { text: "Exported as scenario link only (baseline_promotion: false)" }), el("pre", { text: JSON.stringify(r.entry, null, 2) })]));
  }
}
async function guard(fn) { try { await fn(); } catch (e) { status("INVALID: " + e.message, "err"); } }

async function main() {
  const mode = await initBackend();
  presets = await backend.presets();
  const load = () => { const p = presets.find((x) => x.name === $("preset").value) || presets[0]; $("editor").value = JSON.stringify(p.case, null, 2); status("Loaded " + p.name + " (" + mode + " engine)."); };
  $("load").addEventListener("click", load);
  $("preset").addEventListener("change", load);
  load();
  $("validate").addEventListener("click", () => guard(async () => { const r = await backend.validate(text()); status(r.valid ? "Valid azc.scenarios.v1 case. 4DMap eligible: " + r.pattern_chain_eligible : "Invalid: " + r.errors.map((e) => e.message + (e.path ? " " + e.path : "")).join("; "), r.valid ? "ok" : "err"); }));
  $("score").addEventListener("click", () => guard(async () => { const r = await backend.score(text()); current = text(); renderResult(r.result); status("Scored. Receipt seq " + r.receipt.seq + " (" + r.receipt.kind + ") hash-linked: " + short(r.receipt.receipt_hash), "ok"); await renderLattice(); try { renderGaps(await backend.gaps(text())); } catch {} }));
  $("gaps").addEventListener("click", () => guard(async () => { renderGaps(await backend.gaps(text())); status("Gap trace complete.", "ok"); }));
  $("report").addEventListener("click", () => guard(async () => { const r = await backend.report(text()); $("raw").textContent = JSON.stringify(r, null, 2); $("raw").parentElement.open = true; status("Report preview (writes nothing).", "ok"); }));
  $("verify").addEventListener("click", () => guard(async () => { const v = await backend.verify(); const s = $("verify-status"); s.textContent = v.valid ? "Chain valid: " + v.length + " hash-linked receipts, head " + short(v.head) : "Chain INVALID: " + v.errors.join("; "); s.className = "status " + (v.valid ? "ok" : "err"); await renderLattice(); }));
  $("export").addEventListener("click", () => guard(async () => { renderExport(await backend.export4d(text())); await renderPattern(); await renderLattice(); }));
  await renderLattice(); await renderPattern();
}
main().catch((e) => status("UI failed to start: " + e.message, "err"));

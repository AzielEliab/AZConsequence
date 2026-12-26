# AZConsequence

AZConsequence by Aziel Eliab — retrospective causal reconstruction and investigative audit engine (Peace -> Clarity -> Service).

**Download:** [GitHub source archive (main)](https://github.com/AzielEliab/AZConsequence/archive/refs/heads/main.zip)

## What it is

Start with an observed consequence. AZConsequence scores competing scenario explanations conditional on a caller-declared partition, priors and likelihoods, shows which evidence is missing, and reports when the ranking is unstable. Every result carries `confidence_kind: "MODEL_CONDITIONAL_UNCALIBRATED"` and `causal_conclusion: "ABSTAINED"`: it never establishes a cause, never claims calibrated probabilities, and is standalone local software (not a live deployment, not registered in Aziel Runtime).

Lamb Lens order: **Peace -> Clarity -> Service**.

## Quick start (Node 22+, no npm dependencies)

```sh
node --test tests/*.test.mjs
node src/cli.mjs fixtures/hvac.synthetic.json     # reference-compatible scoring output
npm start                                          # local workbench at http://127.0.0.1:8477/
```

## CLI

| Command | Purpose |
|---|---|
| `node src/cli.mjs <case.json>` or `score <case.json>` | strict validation + scenario scoring |
| `score <case.json> --lattice chain.json [--kind EVIDENCE_UPDATE\|CORRECTION] [--reason ...]` | score and append a hash-linked receipt |
| `validate <case.json>` | strict validation report (duplicate keys, unknown fields, kernel rules) |
| `trace-gaps <case.json>` | missing evidence, rank instability, duplicate lineages, next questions |
| `verify-chain <chain.json> [--expected-head HEX]` | verify the hash-chain lattice; fails closed |
| `export-4dmap <case.json> [--lattice f] [--pattern-chain f]` | public-info 4DMap pattern-chain export (exit 3 when blocked) |

## Strict input validation

`src/validator.mjs` closes the gap named in the engineering handoff: raw JSON is parsed with **duplicate-key rejection** at every depth (keys compared after escape decoding), and `azc.scenarios.v1` inputs are rejected for **unknown fields** (top level, hypotheses, evidence groups, and likelihood keys that are not declared hypotheses). The reference kernel math in `src/core.mjs` is unchanged.

A case may carry optional bridge extension fields `visibility`, `temporal_window` and `spatial_region`; they are separated before strict validation and scoring.

## Hash-chain lattice (`src/lattice.mjs`)

- RFC 8785 (JCS) style canonical JSON: UTF-16 key ordering, ECMAScript number and string serialization; NaN, Infinity and lone surrogates are rejected.
- Each receipt: `seq`, `prev_hash`, `case_id`, `case_revision`, `kind` (`CASE_RUN`, `EVIDENCE_UPDATE`, `CORRECTION`, `EXPORT_4DMAP`), `supersedes_seq`, `input_sha256`, `output_sha256`, `receipt_hash = SHA-256("AZC:standalone:receipt:v1\0" || JCS(body))`, `policy: "Peace -> Clarity -> Service"`, `causal_conclusion: "ABSTAINED"`.
- Receipts are hash-linked and tamper-evident. `verifyChain()` fails closed on tamper, reorder, deletion, insertion, replay/fork, and (when an expected head or length is pinned) tail truncation.
- New evidence or a correction appends a new versioned link that supersedes an earlier link of the same case; past links are never rewritten.
- `recorded_at` is only stored when the caller supplies an ISO-8601 timestamp with a zone; no clock or timestamp authority is invented.
- A valid chain verifies bytes and link order, not factual truth.

## Public-info 4DMap pattern chain (`src/pattern-chain.mjs`)

Fail-closed privacy gate: a consequence is exported only when `visibility.personal === false && visibility.public_info === true` and no personal-data flag is set. Missing, non-boolean or ambiguous values block the export with `exported: false, reason: "PERSONAL_OR_NON_PUBLIC_BLOCKED"`.

Eligible cases emit a hash-linked entry with `chain: "azconsequence"`, `link_kind: "scenario_link_only"`, `baseline_promotion: false`, `case_id`, `receipt_hash`, `temporal_window`, `spatial_region` (only when marked public), `top_scenarios`, `rank_unstable` and `evidence_gaps`. This repository produces the entries; importing them into 4DMap is a separate integration step.

## Operations (`src/ops.mjs`)

`health`, `describe_domain`, `validate_case`, `score_scenarios`, `trace_gaps`, `compare_models`, `report_preview`, `verify_export`. These are candidate operations for a future Aziel Runtime `azconsequence` slug; they are not registered.

## Workbench UI (`ui/`)

Local-first vanilla HTML/CSS/JS (no build step, no external CDNs) with the everblooming sigil, About Aziel section and `#AZConsequence` launch tags. It includes a case editor with presets (HVAC synthetic fixture, public historical non-personal example, personal example), posterior bars with sensitivity-grid ranges, a rank-instability banner, the gap tracer, the lattice viewer with one-click verification, and the 4DMap pattern-chain preview showing fail-closed blocking for personal cases.

## Cloudflare Worker (`worker/`)

Serves the workbench UI and the engine API, `/api/health`, `/api/stats`, and `/api/download` (redirect to the GitHub archive) with download counters keyed `project|owner|repo|branch|fork`, summed across branches and forks. Uses the `DOWNLOADS` KV binding when present and a per-isolate in-memory counter otherwise. **Not deployed**: deployment waits for AuditBot review and Aziel Eliab approval. Run `npm run sync:worker` after changing UI, engine or fixtures.

## Capability status (honest)

| Capability | Status |
|---|---|
| Reference scenario kernel (15 reference tests) | IMPLEMENTED / TESTED |
| Strict duplicate-key and unknown-field rejection | IMPLEMENTED / TESTED |
| Hash-chain lattice and verification | IMPLEMENTED / TESTED |
| Public-info 4DMap pattern-chain export gate | IMPLEMENTED / TESTED (export only) |
| Workbench UI and local server | IMPLEMENTED / TESTED |
| Cloudflare Worker | IMPLEMENTED / TESTED locally, NOT DEPLOYED |
| Aziel Runtime registration | DESIGNED, not done |
| Source retrieval, evidence authentication, causal identification, calibration, scientific domain models | NOT IMPLEMENTED |

## Reference material

The engineering handoff is kept verbatim in [`docs/GROK_HANDOFF.md`](docs/GROK_HANDOFF.md). License: Apache-2.0. Forks are always allowed.

## 4DMap ingest envelope alignment (`4dm.pattern_chain.azconsequence.v1`)

Exported public-info pattern-chain entries use the envelope that `AzielEliab/4dmap` (draft PR #18) validates on ingest. The privacy gate is unchanged and still fails closed with `exported: false, reason: "PERSONAL_OR_NON_PUBLIC_BLOCKED"`.

| Field | Value |
| --- | --- |
| `schema` | `"4dm.pattern_chain.azconsequence.v1"` |
| `chain` | `"azconsequence"` |
| `link_kind` | `"scenario_link_only"` |
| `baseline_promotion` | `false` |
| `personal` / `public_info` | `false` / `true` |
| `case_id` | non-empty string |
| `receipt_hash` | 64 lowercase hex (the case's lattice receipt) |
| `prev` | previous entry `h`; 64 zeros at genesis |
| `seq` | string integer from `"0"` |
| `recorded_at` | RFC3339 UTC with `Z` (caller `--recorded-at` or receipt time normalized to UTC; otherwise the export clock). Never null |
| `temporal_window` | `{start, end, basis}`; RFC3339 UTC or null. Declared partial dates (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`) are widened to the half-open `[start, end)` interval and the declared values are kept in `basis` |
| `spatial_region` | public object or `null`; fabricated `0,0` coordinates are never emitted; placed coordinates need a declared uncertainty |
| `top_scenarios` | `[{id, label, posterior, range?, feasible?}]`, highest weight first |
| `rank_unstable` | boolean |
| `evidence_gaps` | array of strings |
| `source_refs` | optional array of 64-hex card or receipt hashes (Plane C scenario references only) |
| `h` | optional `SHA-256("4DM-PATTERN-AZCONSEQUENCE-V1" \|\| 0x00 \|\| JCS(core))`, the same hash 4DMap computes |

`score_scenarios` and `report_preview` also report the separate diagnostic fields `feasible_state`, `observation_coverage`, `model_posterior`, `calibration_status`, `sensitivity_interval`, `identification_status` and `unresolved_alternatives`; they are never collapsed into one score. Operations and Worker health/status outputs carry `live: false` and `signed: false`. The direct CLI scoring output stays byte-for-byte identical to the reference result.

## Integration Status Update

- `AzielEliab/aziel-runtime#429` is merged, and the `azconsequence` engine is live on https://aziel-runtime.vibelock.workers.dev through the FragGate door.
- `AzielEliab/4dmap#18` is merged; 4DMap ingests the `4dm.pattern_chain.azconsequence.v1` non-personal public-info pattern chain.
- The standalone AZConsequence Worker (`worker/`, configured as `azconsequence` for `azconsequence.vibelock.workers.dev`) remains `deployed: false`, pending `DOWNLOADS` KV setup and AuditBot deploy clearance. The Worker serves `/llms.txt` and a `1200×630` `/og.png` share card, sends HSTS, `X-Frame-Options: DENY` and `Permissions-Policy` on every response, validates download `owner`/`repo`/`branch`/`fork`/`project` inputs strictly (HTTP 400 on malformed or reserved keys), and caps the in-memory fallback download counter at 256 keys when KV is unset.

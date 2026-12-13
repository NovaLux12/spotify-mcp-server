# Overnight handover — 11 Dec 2026

Written for whoever resumes this, including me after a context loss. Nothing here
needs the Spotify quota except the one thing clearly marked.

## State

| | |
|---|---|
| branch | `feat/v4-m1-discover` (pushed) |
| PR | #1702 — v4 M1 catalog + `discover` |
| PR #1699 | merged (M0 baseline harness) |
| `main` | clean at `7d11112` |
| account | throttled until ~**21:15 GMT, 11 Dec** (`retry after 74213 s` measured at 00:40Z) |

## What changed overnight (this branch)

**Two real defects, both found by the M1 measurement and both fixed here.**

1. **A throttled call was scored as a wrong answer.** The M1 run recorded 59
   `timeout: tools/call` failures across 22 of 40 rows while the account sat
   under a 20-hour `Retry-After`, and the report read as a 30-point design
   regression. It was a bad hour.
   - `scripts/lib/eval-score.mjs`: `looksThrottled()` recognises both shapes —
     a caught 429 (`rate-limited … retry after …`) and the harness's own
     `timeout: tools/call`, which is what a slept-out `Retry-After` looks like
     at the 120-second bound.
   - A throttled row now reports `correct: null` and its own `throttled` column,
     and is excluded from every rate. A **wrong choice** on a throttled intent is
     still scored wrong: throttling excuses missing data, not the wrong tool.
   - `scripts/agent-eval.mjs`: a preflight probes **four endpoint groups**
     (`search`, `get_saved_counts`, `get_user_playlists`, `get_devices`) and
     refuses to start on a throttled account (exit 3). One probe is not enough —
     measured: `search` answered in 0.6 s while `/me/playlists` sat under 20 h.
     It also aborts after 3 consecutive throttled intents rather than spending
     ten minutes producing unmeasured rows.

2. **The read-only surface was hiding whole read modules.** The gate is per
   MODULE (`readOnlySafe`), not per tool annotation — a distinction the source
   comment already made and which I initially got wrong in the finding.
   Measured: `SPOTIFY_MCP_READONLY=1` registered **223 tools against 562**, and
   the entire `following` module was missing because its flag was never revisited
   after Spotify removed `follow_artists` / `unfollow_artists` in Feb 2026. All
   three remaining tools are GETs.
   - `src/tools/annotations.ts`: `following` row gains `readOnlySafe: true`.
     Read-only surface is now **226** and the three follow reads are back.
   - Also added two OVERRIDES rows (`following_analytics`, `toolset_report`)
     so their *annotations* say read-only too. That is correctness for a host
     reading hints; it is **not** what decides visibility, and the comment says
     so, because claiming otherwise is the mistake the file documents at length.
   - `export_listening_history` deliberately stays a write and stays hidden: it
     writes a file to `output_dir`.

**New tests:** `tests/annotations-read-overrides.test.ts` (6),
`tests/readonly-surface.test.ts` (3, spawns the server and lists the surface
twice), plus 4 in `tests/agent-eval.test.ts` for throttling.

**Corrected write-up:** `docs-internal/eval/BASELINE.md` now says the M1
comparison is unquotable, why, and which single finding survives it (below).

## The finding that matters for M2

**The model called `discover` zero times in forty intents.** Not a throttling
artefact — a timeout still records the call it was attempting, and no row
contains one. With 132 tools visible, the model went straight to `search`.

That is §5.1's risk inverted: `discover` did not add turns, because nothing made
it necessary. **A catalog cannot be measured while the surface it summarises is
still registered.** M2 must register the primitives *instead of* the legacy
surface, or the front door stays strictly dominated and unmeasurable.

## Next, in order

1. **Merge or review #1702** — CI was green before these extra commits; re-check.
2. **After ~21:15 GMT**, re-run the measurement:
   ```bash
   export SPOTIFY_CLIENT_ID=... EVAL_BASE_URL=... EVAL_MODEL=... EVAL_API_KEY=...
   node scripts/agent-eval.mjs --out=memory/agent-eval-m1b.json
   ```
   The preflight will refuse if the account is still throttled, which is the
   point of it. Expect ~15 min. Compare against `BASELINE.md` (67.5% / 1.73
   turns / 66.7% traps), quoting the `n` beside each figure.
3. **M2**: six primitives registered *instead of* the v3 surface behind a flag,
   routed through `dispatchRegisteredTool`. Only then does `discover` become
   measurable. Read §3.1–3.5 and §4.3 of `docs-internal/v4-plan.md` first; the
   plan's own §12 records seven defects to avoid re-introducing.
4. `AGENTS.md` §3's command table should gain a `npm run eval` row. The file is
   write-protected in an unattended session, so it is left for a attended pass.

## What is not done

- No M2 code. The primitives do not exist yet.
- The catalogue indexes the session's **live registry**, not every manifest
  module. Describing trimmed-away capabilities without loading them needs each
  module to export its own list (§4.2 step 1, ~71 files) — M2 work.
- `discover` has no commit path; execution stays on `call_tool` until M2 settles
  the primitive shape.

# Baseline — v3 surface, measured 2026-12-10

The number `docs-internal/v4-plan.md` §8 asks for: what an agent actually does
when it is handed the default 131-tool surface. **v4 ships only if correctness is
at least this and mean turns is lower.**

| | |
|---|---|
| surface | 131 tools, 151,341 B of `tools/list` JSON, 32,373 chars of description |
| corpus | `intents.json` — 40 intents, 6 ambiguity traps |
| chooser | `deepseek-v4.1-flash`, temperature 0, one call per turn |
| run | 40 of 40 scored, 0 errored |
| build | v3.1.1 at `dd85269` |

## The baseline

| metric | value | n |
|---|---:|---:|
| **correct** (choice + args + data) | **67.5%** | 40 |
| correct tool family | 75.0% | 36 |
| required args present | 100.0% | 27 |
| call returned data | 88.9% | 27 |
| **mean turns / task** | **1.73** | 40 |
| **ambiguity traps correct** | **66.7%** | 6 |
| cost | 32,373 chars/turn × 69 turns = **2,233,737 chars** | |

By phase: search 80.0% / 1.30 turns · read 70.0% / 1.70 · report 37.5% / 2.13 ·
playback 100% / 1.83 · write 50.0% / 1.83.

`report` is the weak quarter of the surface. `playback` is perfect — the player
tools have unambiguous names and the model never hesitated.

## What these numbers do not say

Read this before quoting the table.

**One row was rate-limited, not wrong.** `trap-clean-up-duplicates` called
`clean_all_playlists` correctly and Spotify answered 429 with
`Retry-After: 85447`. It is scored a miss because no data came back, which is
honest about the user experience and wrong about the tool boundary. Treat that
row as unmeasured.

**Five calls were refused by the harness, not by the server.** A classified
write is only executed with `dry_run: true`, and a write whose schema declares
no `dry_run` is never executed. Three of those refusals name tools that are
READS with no `readOnlyHint` — see the finding below — so three intents were
scored on a refusal rather than on an answer.

**Four intents were lost to preparation.** `read-playlist-contents`,
`read-audiobook-progress`, `report-overlapping-playlists` and
`write-add-to-playlist` each looked up the id they needed and then ran out of
turns before answering. That is a real ergonomic failure (a name needs a lookup
before an id-tool can be used, and the surface gives no shortcut), and it is
exactly the cost v4's `discover` is meant to remove. It is also the one place
where a turn ceiling of 3 may be flattering v3: a longer ceiling would have
scored some of these as correct at 4–5 turns. The three-turn ceiling is
deliberate and stated here so the number is not read as a clean loss.

## Finding: three read tools are advertised as writes

The harness refuses to execute anything `classifyTool` calls MUTATING unless its
schema declares `dry_run`. Applying that rule produced refusals for tools that
are reads:

| tool | annotations on the wire | is it a read? |
|---|---|---|
| `following_analytics` | `{"destructiveHint":false}` | yes — reads followed artists and their genres |
| `toolset_report` | `{"destructiveHint":false}` | yes — a local registry report |
| `export_listening_history` | `{"destructiveHint":false}` | reads Spotify, **writes a local file** — defensible as a write |
| `call_tool` | `{"destructiveHint":true}` | a dispatcher, correctly a write |

None of them carries `readOnlyHint`, and the classification is name-driven and
fail-closed, so all four are treated as writes. The consequence is visible
without any inference: with `SPOTIFY_MCP_READONLY=1` and
`SPOTIFY_MCP_TOOLSETS=all`, the surface is **223 tools instead of 562**, and
`following_analytics` and `export_listening_history` are among the ones hidden.
`toolset_report` survives.

A read-only user therefore loses `following_analytics`, which is a read by name
and by handler.

Verified, and *not* a hole: `call_tool` stays registered in read-only mode, but
dispatching to a hidden write is refused —

```
call_tool{name:"create_playlist", arguments:{name:"probe", dry_run:true}}
→ isError: create_playlist is not an available tool; call a tool advertised by tools/list instead.
```

So the dispatcher cannot reach around read-only; it is only the annotations that
misdescribe the three reads. The fix is a decision for the annotation table's
owners (`src/tools/annotations.ts`, fail-closed by design), not a drive-by edit.

## Reproducing

```bash
export EVAL_BASE_URL=... EVAL_API_KEY=... EVAL_MODEL=...
npm run build && npm run eval        # ~15 minutes, writes memory/agent-eval.{json,md}
```

Both files are gitignored. This document is the durable record.

Measurements drift with the model. Re-run against the same model before
comparing a v4 surface to this table; a different model is a different
measurement, not a regression.

---

# M1 attempt — `discover` (2026-12-10)

The same corpus, same model, with `SPOTIFY_MCP_V4_DISCOVER=1` and
`--discover-prep` (which treats `discover` as legitimate preparation, so a
discover-then-call flow is scored on the call it chose and the extra turn is
still counted).

## It measured a throttled account, not the design

| metric | M0 baseline | M1 run |
|---|---:|---:|
| correct | 67.5% | 37.5% |
| tool family | 75.0% | 71.1% |
| call returned data | 88.9% | **48.1%** |
| mean turns | 1.73 | 2.27 |
| traps | 66.7% | 50.0% |

**These two columns are not comparable and the second one should not be quoted.**
The run recorded **59 `timeout: tools/call` failures across 22 of the 40 rows** —
every one at the harness's 120-second bound. The account was being throttled
mid-run: the server waits out Spotify's `Retry-After` (the earlier M0 run saw
`Retry-After: 85447`), and a wait that long is indistinguishable from a hang at
a 120-second deadline. The API answered a probe in 0.5 s again afterwards.

That is why "call returned data" halves. A tool that hangs is scored as a miss,
correctly — a user gets nothing — but the cause is the account's quota, not the
tool boundary. Rescoring the same transcripts would be inventing a result; the
honest reading is that this run measured a bad hour.

## The one finding that survives it

**The model called `discover` zero times in forty intents.**

That is not a throttling artefact: a timeout still records the call it was
attempting, and no row contains a `discover` call. With 132 tools registered and
a prompt that neither forbids nor encourages the front door, the model went
straight to `search`, `get_now_playing`, `whats_new` and the rest — the tools it
could already see.

This is §5.1's risk realised in the opposite direction from the one the plan
anticipated. The worry was that `discover` would *add* turns. It added none,
because nothing made it necessary. **A catalog cannot be measured while the
surface it summarises is still registered**: M1 ships `discover` alongside all
131 v3 tools, so the right answer is always "call the tool directly" and
`discover` is strictly dominated.

The measurement that would mean something is M2's: register the primitives
*instead of* the legacy surface, so `discover` is the only way in. §3.6's claim
is about a surface where the alternative does not exist.

## What this does not tell you

- Whether `discover` picks the right capability. Its own ranking was measured
  separately: `tests/catalog.test.ts` requires all six ambiguity traps to rank
  their expected answer first against the real registry.
- Whether the front door costs or saves turns. That question is still open, and
  it is open *by construction* until M2 ships the primitives-only surface.


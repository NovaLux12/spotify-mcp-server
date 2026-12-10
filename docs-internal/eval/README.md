# M0 — the agent-ergonomics baseline harness

This directory holds the corpus for the measurement `docs-internal/v4-plan.md`
M0 requires before any v4 primitive is written. The harness itself lives in
`scripts/` (`scripts/agent-eval.mjs` and `scripts/lib/eval-*.mjs`) so it is
covered by `npm run lint:scripts` and `npm test` like every other harness in
this repo.

## Why this exists

The numbers this produced are in `BASELINE.md`; v4 has to beat them.

v4 proposes replacing 131 default tools with six primitives. The obvious
objection is that fewer tools means more turns: an agent that has to call
`discover` first, then `read`, pays two round trips where v3 paid one. Without
a baseline, "v4 is better" is unfalsifiable in both directions — a win on tidy
intents can hide a loss on exactly the ambiguous intents v3 handled badly.

So this measures, per intent:

| metric | what it means |
|---|---|
| `correct` | the chosen tool is in the accepted set **and** carried its required args **and** returned data |
| `choice` | just the tool family |
| `args` | just the required arguments |
| `result` | just "did the call come back with data" |
| `turns` | tool calls issued before the agent stopped |
| `cost` | description chars per turn × total turns |

Splitting `correct` into three is deliberate. A right tool that 401s is a real
failure of the run but says nothing about the tool boundary, and reporting one
as the other is how a gate in this repo once passed over an expired token.

## Running it

```bash
# offline, deterministic: exercises the harness, measures nothing
node scripts/agent-eval.mjs --chooser=replay --fixture=tests/fixtures/eval/replay.json --only=search-artist-tracks,trap-whats-new,trap-find-that-album --out=/tmp/eval-replay.json

# against a real model (OpenAI-compatible endpoint)
export EVAL_BASE_URL=https://api.example.com/v1
export EVAL_API_KEY=...
export EVAL_MODEL=some-model
export EVAL_HEADERS='{"x-some-vendor-session":"id"}'   # only if the endpoint needs one
node scripts/agent-eval.mjs
```

It needs a built server (`npm run build`) and a valid token
(`npm run auth`), because the intents are answered by really calling the tools.
The server runs **hermetically**: `connect()` copies the token into a throwaway
`HOME` and pins every local store inside it, so a run cannot write to the
developer's real `~/.spotify-mcp`.

Useful flags: `--limit=N`, `--only=id1,id2`, `--corpus=PATH`, `--out=PATH`,
`--verbose`, `--pause-ms=N` (default 250, keeps a dev app inside its quota).

Outputs: `memory/agent-eval.json` (full transcripts) and a markdown summary
beside it. Both are gitignored.

## It cannot mutate the account

Every tool is classified with `classifyTool` from `scripts/live-gauntlet-core.mjs`
— the same fail-closed rule the live sweep uses, where "the registry did not say
read-only" means write. A classified write is executed only with
`dry_run: true` injected into its arguments. A write whose schema declares no
`dry_run` is **refused** and recorded as a refusal; it is never called, and
there is no override. That is why the playback intents can run unattended:
`play`/`pause`/`skip_next`/`set_volume` all declare `dry_run`, so they preview.

Refusals are counted separately in the report, so a reader can tell "the model
chose a mutation path that cannot be rehearsed" from "the model chose badly".

## The corpus

40 intents across five phases, including the six ambiguity traps M0 names:
`what's new`, `my top stuff`, `what am I into`, `find that album`,
`clean up the duplicates`, `queue some podcasts`.

Every name in an `accept` list must be registered on the surface the run uses.
`scripts/lib/eval-corpus.mjs` fails the run otherwise, so a corpus that has
drifted from the registry is a loud error rather than forty silently
unanswerable intents. `tests/agent-eval.test.ts` asserts that against the live
default surface obtained by running the census, so the drift is caught by
`npm test` too.

An `accept` list holds more than one name on purpose. The point of the
measurement is that several tools answer one question; a corpus with one
accepted answer per intent would be measuring whether the model guessed the
corpus author's preference.

## Adding an intent

1. Write the user's words — the phrasing an agent actually sees, not a
   description of the tool.
2. List every tool whose documented job is that question. Not the one you would
   pick; the ones a competent agent could defensibly pick.
3. Set `args_required` to the arguments without which the tool cannot answer at
   all (not "the ones you would pass").
4. If asking the user is a legitimate outcome, set `clarify_ok: true`.
5. Run `npm test -- tests/agent-eval.test.ts`; the corpus validator is the
   review.

Do not add an intent whose answer you have not checked against the live surface.
The validator catches unregistered names; it cannot catch a plausible tool that
is simply the wrong one.

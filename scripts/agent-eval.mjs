#!/usr/bin/env node
// M0 baseline harness for docs-internal/v4-plan.md.
//
// Measures what an agent actually does when handed this server's tool list:
// which tool it picks for a realistic intent, how many turns it takes, and how
// much description text the surface charges it on every turn. The v4 plan
// forbids writing a primitive before this exists, because a six-tool surface
// that chooses better on tidy intents and worse on ambiguous ones is not an
// improvement, and without a baseline nobody can tell.
//
// Usage
//   node scripts/agent-eval.mjs --chooser=model            # needs EVAL_* env
//   node scripts/agent-eval.mjs --chooser=replay --fixture=tests/fixtures/eval/replay.json
//   node scripts/agent-eval.mjs --only=trap-whats-new --verbose
//   node scripts/agent-eval.mjs --discover-prep     # v4 M1: registers `discover`
//                                                    # and treats it as preparation
//
// Model chooser environment
//   EVAL_BASE_URL   e.g. https://api.example.com/v1   (OpenAI-compatible)
//   EVAL_API_KEY    bearer token, optional for a local stub
//   EVAL_MODEL      model id
//   EVAL_HEADERS    optional JSON object of extra request headers, for an
//                   endpoint that requires one beside the bearer token
//
// Outputs
//   --out=PATH      full JSON (default memory/agent-eval.json, gitignored)
//   --md=PATH       markdown summary (default beside --out)
//
// Safety, and why it is not a flag
//   The harness talks to a HERMETIC server: `connect()` from
//   scripts/lib/mcp-client.mjs copies the token into a throwaway HOME and pins
//   every local store inside it (scripts/hermetic-home.mjs), so a run cannot
//   write to the developer's real store.
//
//   It also cannot mutate the account. Every tool is classified with
//   `classifyTool` from live-gauntlet-core — the same fail-closed derivation the
//   live sweep uses, where "no readOnlyHint" means write — and a classified
//   write is EXECUTED ONLY with `dry_run: true` injected into its arguments. A
//   write whose schema has no `dry_run` property is REFUSED and recorded as a
//   refusal; it is never called with real arguments. There is no override,
//   because a harness that can be talked into mutating is a harness whose
//   numbers cannot be trusted.
//
// Why a refusal is scored as incorrect rather than excluded
//   The agent chose a mutation path that cannot be rehearsed. That is a real
//   fact about the intent, and dropping it from the denominator would flatter
//   the run in exactly the case the plan cares about. Refusals are also counted
//   separately and named in the summary, so a reader can tell "the model chose
//   badly" from "we declined to execute a write".
//
// Exit codes
//   0  the run completed and every intent was scored
//   1  preconditions or corpus validation failed (nothing was measured)
//   2  the run completed but some intents errored; the baseline is not usable
//      until they are re-run

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { connect } from './lib/mcp-client.mjs';
import { validateCorpus, acceptedNames, maxTurnsOf, PHASES } from './lib/eval-corpus.mjs';
import { scoreIntent, summarize, looksThrottled } from './lib/eval-score.mjs';
import { modelChooser, replayChooser, systemPrompt } from './lib/eval-chooser.mjs';
import { classifyTool, declaresDryRun } from './live-gauntlet-core.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_CORPUS = join(ROOT, 'docs-internal', 'eval', 'intents.json');

/** How much of a tool result is fed back to the chooser, in characters. */
const RESULT_CHARS = 4_000;

/** argv as a flag map plus positionals. `--k=v` and `--k` both work. */
function parseArgs(argv) {
  const flags = new Map();
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq === -1) flags.set(body, 'true');
    else flags.set(body.slice(0, eq), body.slice(eq + 1));
  }
  return flags;
}

const flags = parseArgs(process.argv.slice(2));
const flag = (name, fallback) => (flags.has(name) ? flags.get(name) : fallback);
const verbose = flags.has('verbose');

const corpusPath = resolve(flag('corpus', DEFAULT_CORPUS));
const outPath = resolve(flag('out', join(ROOT, 'memory', 'agent-eval.json')));
const mdPath = flags.has('md') ? resolve(flag('md')) : outPath.replace(/\.json$/, '.md');
const pauseMs = Number(flag('pause-ms', '250'));
const allowErrors = flags.has('allow-errors');
const discoverPrep = flags.has('discover-prep');
const onlyIds = flags.has('only') ? String(flag('only')).split(',').map((s) => s.trim()) : null;
const limit = flags.has('limit') ? Number(flag('limit')) : null;

/** Sleep, so a 40-intent run does not walk into a dev app's quota. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Threshold: abort after this many consecutive throttled intents. */
const THROTTLE_ABORT_AFTER = 3;

/**
 * Probe the account before measuring.
 *
 * A run takes ~70 live calls. If the account is already sitting under a
 * `Retry-After` of hours, every one of those calls hangs to the 120-second
 * bound and the run produces forty unmeasured rows and ten minutes of noise.
 * One cheap read answers the question, and a run that starts on a throttled
 * account is refused before it spends anything.
 *
 * Returns `{ ok, detail }` rather than throwing, so the caller decides how to
 * report it.
 */
async function preflightQuota(client) {
  // Probing ONE endpoint is not enough, and that is measured rather than
  // assumed: on 2026-12-11 `search` answered in 0.6 s while `/me/playlists` sat
  // under a 20-hour Retry-After. Spotify throttles per endpoint group, so a
  // single green probe would pass a run that then loses every playlist and
  // library row. The corpus issues calls into all of these buckets, so all of
  // them have to be answerable before the run is worth starting.
  const probes = [
    ['search', { query: 'test', limit: 1 }],
    ['get_saved_counts', {}],
    ['get_user_playlists', {}],
    ['get_devices', {}],
  ];
  const blocked = [];
  for (const [tool, args] of probes) {
    try {
      const result = await client.callTool(tool, args);
      if (result?.isError !== true) continue;
      const text = client.textOf(result);
      if (looksThrottled(text) || /^timeout/i.test(text)) blocked.push(`${tool}: ${text.slice(0, 100)}`);
    } catch (err) {
      const message = String(err?.message ?? err);
      if (looksThrottled(message) || /^timeout/i.test(message)) blocked.push(`${tool}: ${message.slice(0, 100)}`);
    }
  }
  if (blocked.length === 0) return { ok: true, detail: '' };
  return {
    ok: false,
    detail: `throttled buckets: ${blocked.join(' | ')}`,
  };
}

// ---------------------------------------------------------------- chooser

function buildChooser() {
  const kind = flag('chooser', 'model');
  if (kind === 'replay') {
    const fixturePath = flag('fixture');
    if (!fixturePath) {
      console.error('agent-eval: --chooser=replay needs --fixture=PATH');
      process.exit(1);
    }
    let fixture;
    try {
      fixture = JSON.parse(readFileSync(resolve(fixturePath), 'utf8'));
    } catch (err) {
      console.error(`agent-eval: could not read fixture ${fixturePath}: ${err.message}`);
      process.exit(1);
    }
    // Clone, because replayChooser consumes the lists it is given.
    return { kind, choose: replayChooser(structuredClone(fixture)) };
  }
  if (kind !== 'model') {
    console.error(`agent-eval: unknown --chooser=${kind} (model|replay)`);
    process.exit(1);
  }
  const baseUrl = process.env.EVAL_BASE_URL;
  const model = process.env.EVAL_MODEL;
  if (!baseUrl || !model) {
    console.error(
      'agent-eval: the model chooser needs EVAL_BASE_URL and EVAL_MODEL (and EVAL_API_KEY unless the endpoint is unauthenticated).\n' +
        '            Set them, or use --chooser=replay --fixture=... to exercise the harness offline.',
    );
    process.exit(1);
  }
  return {
    kind,
    model,
    choose: modelChooser({
      baseUrl,
      apiKey: process.env.EVAL_API_KEY,
      model,
      headers: evalHeaders(),
    }),
  };
}

/**
 * `EVAL_HEADERS` as a JSON object of request headers.
 *
 * Some OpenAI-compatible endpoints need a header beside the bearer token —
 * OpenCode Go answers 400 `MissingSessionID` without `x-opencode-session` — and
 * that is a provider detail, not a property of this harness. A malformed value
 * is fatal rather than ignored: silently dropping a header the endpoint
 * requires turns a configuration mistake into forty identical 400s.
 */
function evalHeaders() {
  const raw = process.env.EVAL_HEADERS;
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error(`agent-eval: EVAL_HEADERS is not valid JSON: ${err.message}`);
    process.exit(1);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error('agent-eval: EVAL_HEADERS must be a JSON object of header names to values');
    process.exit(1);
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') {
      console.error(`agent-eval: EVAL_HEADERS["${key}"] is not a string`);
      process.exit(1);
    }
  }
  return /** @type {Record<string,string>} */ (parsed);
}

// ---------------------------------------------------------------- driving

/**
 * Run one intent to completion (or to its turn ceiling).
 *
 * The transcript records every step, including refused calls, so a later reader
 * can reconstruct what happened without the model's own account of it.
 */
async function driveIntent({ client, intent, tools, toolIndex, choose }) {
  const transcript = [];
  const messages = [
    { role: 'system', content: systemPrompt() },
    { role: 'user', content: intent.intent },
  ];
  const ceiling = maxTurnsOf(intent);

  for (let turn = 1; turn <= ceiling; turn += 1) {
    const decision = await choose({ intent, tools, messages, turn });

    if (decision.kind === 'answer') {
      transcript.push({ kind: 'answer', text: String(decision.text ?? '') });
      break;
    }

    // One turn may carry several calls: the model chose to parallelise, which
    // is a legitimate thing for an agent to do and was previously a
    // ChooserError that lost the whole intent. Each call is gated and recorded
    // separately — a parallel turn is not one step, it is N, and the score must
    // say so.
    const calls = decision.kind === 'tool' ? (decision.calls ?? [decision]) : [];
    const callIds = [];

    for (const [index, call] of calls.entries()) {
      const name = call.name;
      const tool = toolIndex.get(name);

      if (!tool) {
        // The chooser named something it was not offered. Recorded, and not
        // retried: a hallucinated name must not be rewarded with another go.
        transcript.push({
          kind: 'tool',
          name,
          args: call.args ?? {},
          isError: true,
          errorText: 'not registered on this surface',
          unregistered: true,
        });
        continue;
      }

      const verdict = classifyTool(tool);
      let args = { ...(call.args ?? {}) };

      if (verdict.class === 'MUTATING') {
        if (!declaresDryRun(tool)) {
          transcript.push({
            kind: 'tool',
            name,
            args,
            isError: true,
            refused: true,
            errorText: `refused: \`${name}\` is a write and its schema declares no dry_run`,
          });
          // Stop the whole intent: the agent will not be steered around a
          // refusal, and executing a later call could mutate on the strength of
          // a step we just declined.
          return transcript;
        }
        args = { ...args, dry_run: true };
      }

      const callId = `call_${turn}_${index}`;
      let result;
      let isError = false;
      let errorText = '';
      try {
        result = await client.callTool(name, args);
        isError = result?.isError === true;
        if (isError) errorText = client.textOf(result).slice(0, 400);
      } catch (err) {
        isError = true;
        errorText = String(err?.message ?? err).slice(0, 400);
      }

      transcript.push({ kind: 'tool', name, args, isError, errorText });
      callIds.push({
        id: callId,
        name,
        args,
        text: isError ? `ERROR: ${errorText}` : client.textOf(result).slice(0, RESULT_CHARS),
      });

      if (pauseMs > 0) await sleep(pauseMs);
    }

    // The chooser sees a bounded result, and only its text: feeding
    // structuredContent back would let a surface with richer payloads look
    // better per turn for a reason that is not about the tool boundary.
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: callIds.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.args) },
      })),
    });
    for (const c of callIds) {
      messages.push({ role: 'tool', tool_call_id: c.id, content: c.text });
    }
  }

  return transcript;
}

// ---------------------------------------------------------------- reporting

function pct(rate) {
  return rate.rate === null ? 'n/a' : `${(rate.rate * 100).toFixed(1)}%`;
}

function meanText(m) {
  return m.mean === null ? 'n/a' : m.mean.toFixed(2);
}

function renderMarkdown({ summary, rows, chooser, corpus, surface, model, errored }) {
  const lines = [];
  lines.push('# Agent eval — v3 surface baseline');
  lines.push('');
  lines.push(`- corpus: \`${corpus}\` (${summary.intents} intents)`);
  lines.push(`- surface: ${surface.toolCount} tools, ${surface.payloadBytes} B of \`tools/list\` JSON, ${surface.payloadChars} chars of description`);
  lines.push(`- chooser: ${chooser}${model ? ` (\`${model}\`)` : ''}`);
  lines.push(`- scored: ${rows.length - errored} of ${rows.length}; errored: ${errored}`);
  lines.push('');
  lines.push('| metric | value | n |');
  lines.push('|---|---:|---:|');
  lines.push(`| correct (choice + args + result) | ${pct(summary.correct)} | ${summary.correct.n} |`);
  lines.push(`| correct tool family | ${pct(summary.choice)} | ${summary.choice.n} |`);
  lines.push(`| required args present | ${pct(summary.args)} | ${summary.args.n} |`);
  lines.push(`| call returned data | ${pct(summary.result)} | ${summary.result.n} |`);
  lines.push(`| mean turns / task | ${meanText(summary.turns)} | ${summary.turns.n} |`);
  lines.push(`| ambiguity traps correct | ${pct(summary.traps.correct)} | ${summary.traps.correct.n} |`);
  lines.push('');
  lines.push('## Cost');
  lines.push('');
  lines.push(`- ${surface.payloadChars} chars of tool description are handed to the agent on every turn.`);
  lines.push(
    `- ${summary.cost.totalTurns} turns across the corpus × ${surface.payloadChars} chars = ` +
      `**${summary.cost.totalPayloadChars.toLocaleString('en-GB')} chars** of tool list read in one pass.`,
  );
  lines.push('');
  lines.push('## By phase');
  lines.push('');
  lines.push('| phase | intents | correct | mean turns |');
  lines.push('|---|---:|---:|---:|');
  for (const phase of PHASES) {
    const slice = summary.byPhase[phase];
    if (!slice) continue;
    lines.push(`| ${phase} | ${slice.intents} | ${pct(slice.correct)} | ${meanText(slice.turns)} |`);
  }
  lines.push('');
  lines.push('## Every intent');
  lines.push('');
  lines.push('| intent | phase | chosen | correct | turns | detail |');
  lines.push('|---|---|---|:---:|---:|---|');
  for (const row of rows) {
    const mark = row.correct === true ? 'yes' : row.correct === false ? 'no' : 'n/a';
    lines.push(
      `| \`${row.id}\`${row.trap ? ' **trap**' : ''} | ${row.phase} | ${row.chosen ? `\`${row.chosen}\`` : '—'} | ${mark} | ${row.turns} | ${row.detail.replace(/\|/g, '\\|')} |`,
    );
  }
  lines.push('');
  lines.push('A trap row is one of the six deliberate ambiguity cases from the v4 plan. v4 ships only if');
  lines.push('correctness is at least this and mean turns is lower.');
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- main

async function main() {
  let doc;
  try {
    doc = JSON.parse(readFileSync(corpusPath, 'utf8'));
  } catch (err) {
    console.error(`agent-eval: could not read corpus ${corpusPath}: ${err.message}`);
    return 1;
  }

  const chooser = buildChooser();

  const client = await connect({
    label: 'agent-eval',
    name: 'agent-eval',
    cwd: ROOT,
    // `connect()` strips inherited SPOTIFY_MCP_* by design, so the flag has to
    // be layered onto the sandbox explicitly rather than exported by the caller.
    env: discoverPrep ? { SPOTIFY_MCP_V4_DISCOVER: '1' } : undefined,
  });
  const listing = await client.rpc('tools/list', {});
  const tools = listing?.tools ?? [];
  const toolIndex = new Map(tools.map((t) => [t.name, t]));

  const surface = {
    toolCount: tools.length,
    payloadBytes: Buffer.byteLength(JSON.stringify(tools), 'utf8'),
    payloadChars: tools.reduce((sum, t) => sum + (t.description ?? '').length, 0),
  };

  const { problems, intents: allIntents } = validateCorpus(doc, toolIndex.keys());
  if (problems.length > 0) {
    client.close();
    console.error(`agent-eval: the corpus does not describe this surface (${problems.length} problem(s)):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    return 1;
  }

  // Refuse to spend ten minutes measuring a throttled account. The probe is one
  // cheap read; a run that starts under a multi-hour Retry-After produces forty
  // unmeasured rows and a number nobody should quote.
  const quota = await preflightQuota(client);
  if (quota.detail) console.log(`agent-eval: ${quota.detail}`);
  if (!quota.ok) {
    client.close();
    console.error('agent-eval: refusing to run against a throttled account — re-run when it has quota.');
    return 3;
  }

  let intents = allIntents;
  if (discoverPrep) {
    // M1 measurement: `discover` is a legitimate first step — the front door
    // the plan says must not cost more turns than it saves. Treating it as
    // preparation means a discover-then-call flow is scored on the call it
    // chose, while the extra turn it spent is still counted. A run WITHOUT
    // this flag is the same corpus with discover invisible, which is why the
    // two runs are comparable.
    if (!toolIndex.has('discover')) {
      client.close();
      console.error(
        'agent-eval: --discover-prep needs the surface to register `discover`. ' +
          'Start the server with SPOTIFY_MCP_V4_DISCOVER=1 (export it before running).',
      );
      return 1;
    }
    intents = intents.map((intent) => ({
      ...intent,
      may_call_first: [...new Set([...(intent.may_call_first ?? []), 'discover'])],
    }));
  }
  if (onlyIds) intents = intents.filter((i) => onlyIds.includes(i.id));
  if (limit !== null && Number.isFinite(limit)) intents = intents.slice(0, limit);
  if (intents.length === 0) {
    client.close();
    console.error('agent-eval: no intents selected — refusing to report a run over nothing');
    return 1;
  }

  console.log(
    `agent-eval: ${intents.length} intent(s) against ${surface.toolCount} tools ` +
      `(${surface.payloadBytes} B payload, ${surface.payloadChars} description chars), chooser=${chooser.kind}`,
  );

  const rows = [];
  let errored = 0;
  let consecutiveThrottled = 0;
  let aborted = false;

  for (const intent of intents) {
    let row;
    try {
      const transcript = await driveIntent({ client, intent, tools, toolIndex, choose: chooser.choose });
      row = { ...scoreIntent({ intent, transcript }), transcript };
      if (verbose) console.log(`  ${row.id}: ${row.detail}`);

      // Throttling is measured, not fatal — until it is systemic. If the account
      // is parked under a multi-hour Retry-After, continuing spends ten minutes
      // per row to produce rows that carry no evidence, and the report then
      // looks like a design regression. Stop, keep what was measured, and say
      // precisely why the rest is missing.
      consecutiveThrottled = row.throttled === true ? consecutiveThrottled + 1 : 0;
      if (consecutiveThrottled >= THROTTLE_ABORT_AFTER) {
        aborted = true;
        console.error(
          `  ${row.id}: ${consecutiveThrottled} consecutive throttled intents — aborting the run ` +
            'rather than producing unmeasured rows. Re-run when the account has quota.',
        );
        rows.push(row);
        break;
      }
    } catch (err) {
      // A chooser that fails is a fact about the run, not about the surface.
      // The row is kept, marked, and excluded from correctness — and the run
      // exits 2, so a baseline can never be recorded from it by accident.
      errored += 1;
      row = {
        id: intent.id,
        phase: intent.phase,
        trap: intent.trap === true,
        chosen: null,
        accepted: null,
        argsOk: null,
        resultOk: null,
        clarified: false,
        correct: null,
        turns: 0,
        maxTurns: maxTurnsOf(intent),
        exhausted: false,
        missingArgs: [],
        detail: `chooser error: ${String(err?.message ?? err).slice(0, 300)}`,
        errored: true,
        transcript: [],
      };
      console.error(`  ${row.id}: ${row.detail}`);
    }
    rows.push(row);
  }

  client.close();

  const scored = rows.filter((r) => r.errored !== true);
  const summary = summarize(scored, surface);
  const refused = scored.filter((r) => r.transcript?.some((s) => s.refused)).length;

  const report = {
    generated_at: new Date().toISOString(),
    corpus: corpusPath.replace(`${ROOT}/`, ''),
    chooser: chooser.kind,
    model: chooser.model ?? null,
    surface,
    corpus_tool_coverage: acceptedNames(intents).length,
    refused,
    errored,
    aborted_for_throttling: aborted,
    summary,
    rows,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(mdPath, renderMarkdown({ summary, rows, chooser: chooser.kind, corpus: report.corpus, surface, model: chooser.model, errored }));

  console.log('');
  console.log(`correct       ${pct(summary.correct)} (n=${summary.correct.n})`);
  console.log(`tool family   ${pct(summary.choice)} (n=${summary.choice.n})`);
  console.log(`required args ${pct(summary.args)} (n=${summary.args.n})`);
  console.log(`returned data ${pct(summary.result)} (n=${summary.result.n})`);
  console.log(`mean turns    ${meanText(summary.turns)} (n=${summary.turns.n})`);
  console.log(`trap rate     ${pct(summary.traps.correct)} (n=${summary.traps.correct.n})`);
  console.log(`cost          ${surface.payloadChars} chars/turn × ${summary.cost.totalTurns} turns = ${summary.cost.totalPayloadChars} chars`);
  if (summary.throttled > 0) console.log(`throttled     ${summary.throttled} row(s) unmeasured — excluded from every rate above`);
  if (aborted) console.log(`aborted       run stopped after ${THROTTLE_ABORT_AFTER} consecutive throttled intents`);
  if (refused > 0) console.log(`refused       ${refused} write(s) with no dry_run — never executed`);
  if (errored > 0) console.log(`errored       ${errored} intent(s) — rerun before recording this as a baseline`);
  console.log(`\nwrote ${outPath}\nwrote ${mdPath}`);

  if (aborted) return 3;
  if (errored > 0 && !allowErrors) return 2;
  return 0;
}

const code = await main().catch((err) => {
  console.error(`agent-eval: failed — ${err?.stack ?? err}`);
  return 1;
});
process.exit(code);

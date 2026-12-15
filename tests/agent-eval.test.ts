/**
 * The M0 eval harness, tested the way the harness tests everything else.
 *
 * The point of this file is that the *measurement* is under test, not just the
 * code paths. AGENTS.md §6 records two gates in this repo that passed whatever
 * the code did — a verdict read from a precomputed flag, and an expectation
 * recomputed from the same source as the thing it checked. A baseline harness is
 * the worst possible place to repeat that, because every later v4 claim is
 * measured against its numbers.
 *
 * So the assertions here drive real inputs through real comparisons:
 *
 *   - the corpus is validated against the LIVE default surface, obtained by
 *     running the census (scripts/surface-census.mjs), which spawns the server.
 *     Not against a copy of the name list, and not against the corpus's own
 *     names: a corpus naming a tool the server does not register is exactly the
 *     drift this has to catch;
 *   - the scorer is driven with transcripts, including the ones a hunting-for-a-
 *     pass harness would never construct — an accepted tool that returned an
 *     error, a write with no dry_run path, silence;
 *   - the rates are asserted to exclude nulls and to carry their denominator,
 *     so "100% correct" can never be printed over one row.
 *
 * One contract is deliberately NOT asserted here: that a run's numbers match a
 * previous run. That is what the harness is for, and it belongs in the report
 * the run writes, not in a test that would have to freeze today's surface.
 */
import './helpers/hermetic.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PHASES, TRAP_COUNT, acceptedNames, maxTurnsOf, validateCorpus } from '../scripts/lib/eval-corpus.mjs';
import { endedWithAnswer, hasArg, looksThrottled, meanOf, rateOf, scoreIntent, summarize, toolSteps } from '../scripts/lib/eval-score.mjs';
import type { TranscriptStep } from '../scripts/lib/eval-score.mjs';
import {
  ChooserError,
  decisionFromCompletion,
  modelChooser,
  parseToolArgs,
  replayChooser,
  systemPrompt,
} from '../scripts/lib/eval-chooser.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CORPUS_PATH = join(ROOT, 'docs-internal', 'eval', 'intents.json');

/** The real corpus, parsed. Loaded once; every test treats it as read-only. */
const CORPUS = JSON.parse(readFileSync(CORPUS_PATH, 'utf8'));

/**
 * The default surface's registered tool names, from the live census.
 *
 * `surface-census.mjs` spawns `dist/index.js` and reads `tools/list` after the
 * production finalizers, so this is the surface an agent is actually shown —
 * not a manifest, and not a list maintained here.
 */
function liveDefaultToolNames(): string[] {
  const stdout = execFileSync('node', [join(ROOT, 'scripts', 'surface-census.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const json = JSON.parse(stdout.slice(stdout.indexOf('{')));
  assert.ok(Array.isArray(json.defaultToolNames), 'census did not publish defaultToolNames');
  return json.defaultToolNames;
}

const LIVE_NAMES = liveDefaultToolNames();

/** A minimal intent, so each test states only the field it is about. */
function intent(overrides: Record<string, unknown> = {}) {
  return { id: 'x', phase: 'search', intent: 'do the thing', accept: ['search'], ...overrides };
}

describe('eval corpus', () => {
  it('the shipped corpus validates against the live default surface', () => {
    const { problems, intents } = validateCorpus(CORPUS, LIVE_NAMES);
    assert.deepEqual(problems, [], `corpus problems: ${problems.join('; ')}`);
    assert.equal(intents.length, 40, 'M0 asks for ~40 intents');
  });

  it('carries exactly the six ambiguity traps M0 names', () => {
    const traps = CORPUS.intents.filter((i: { trap?: boolean }) => i.trap === true);
    assert.equal(traps.length, TRAP_COUNT);
    // The six cases, by the plan's own wording. Pinned by id so a corpus that
    // loses one and gains another still fails.
    assert.deepEqual(traps.map((i: { id: string }) => i.id).sort(), [
      'trap-clean-up-duplicates',
      'trap-find-that-album',
      'trap-my-top-stuff',
      'trap-queue-podcasts',
      'trap-what-am-i-into',
      'trap-whats-new',
    ]);
  });

  it('covers every phase, with ids that are unique', () => {
    const phases = new Set(CORPUS.intents.map((i: { phase: string }) => i.phase));
    assert.deepEqual([...phases].sort(), [...PHASES].sort());
    const ids = CORPUS.intents.map((i: { id: string }) => i.id);
    assert.equal(new Set(ids).size, ids.length, 'a duplicate id makes two rows one row in a report keyed by id');
  });

  it('names a tool the surface actually registers, for every accepted answer', () => {
    // Derived, not asserted: the corpus's reachable slice is compared to the
    // live registry rather than trusted.
    const accepted = acceptedNames(CORPUS.intents);
    const registered = new Set(LIVE_NAMES);
    const missing = accepted.filter((name) => !registered.has(name));
    assert.deepEqual(missing, []);
    assert.ok(accepted.length >= 40, `the corpus should reach at least 40 distinct tools, reached ${accepted.length}`);
  });

  it('fails a corpus that accepts an unregistered tool', () => {
    const { problems } = validateCorpus(
      { version: 1, intents: [{ id: 'a', phase: 'search', intent: 'x', accept: ['search', 'no_such_tool'] }] },
      LIVE_NAMES,
    );
    assert.ok(
      problems.some((p) => p.includes('no_such_tool') && p.includes('unreachable')),
      `expected an unreachable-accept problem, got: ${problems.join('; ')}`,
    );
  });

  it('fails a corpus with an empty or duplicated accept set, and a bad phase', () => {
    const empty = validateCorpus(
      { version: 1, intents: [{ id: 'a', phase: 'search', intent: 'x', accept: [] }] },
      LIVE_NAMES,
    );
    assert.ok(empty.problems.some((p) => p.includes('satisfiable')));

    const dup = validateCorpus(
      { version: 1, intents: [{ id: 'a', phase: 'search', intent: 'x', accept: ['search', 'search'] }] },
      LIVE_NAMES,
    );
    assert.ok(dup.problems.some((p) => p.includes('twice')));

    const phase = validateCorpus(
      { version: 1, intents: [{ id: 'a', phase: 'browse', intent: 'x', accept: ['search'] }] },
      LIVE_NAMES,
    );
    assert.ok(phase.problems.some((p) => p.includes('`phase`')));
  });

  it('fails when the trap count drifts', () => {
    const { problems } = validateCorpus(
      { version: 1, intents: [{ id: 'a', phase: 'search', intent: 'x', accept: ['search'] }] },
      LIVE_NAMES,
    );
    assert.ok(problems.some((p) => p.includes('expected exactly')), 'a lost trap must be loud');
  });

  it('rejects a preparation tool that is also an accepted answer, and an unregistered one', () => {
    const both = validateCorpus(
      {
        version: 1,
        intents: [
          { id: 'a', phase: 'search', intent: 'x', accept: ['search'], may_call_first: ['search'] },
        ],
      },
      LIVE_NAMES,
    );
    assert.ok(both.problems.some((p) => p.includes('both an accepted answer and preparation')));

    const unknown = validateCorpus(
      {
        version: 1,
        intents: [
          { id: 'a', phase: 'search', intent: 'x', accept: ['search'], may_call_first: ['no_such_tool'] },
        ],
      },
      LIVE_NAMES,
    );
    assert.ok(unknown.problems.some((p) => p.includes('no_such_tool')));
  });

  it('treats an unknown key as a typo rather than ignoring it', () => {
    const { problems } = validateCorpus(
      { version: 1, intents: [{ id: 'a', phase: 'search', intent: 'x', accept: ['search'], args_require: ['query'] }] },
      LIVE_NAMES,
    );
    assert.ok(problems.some((p) => p.includes('args_require')), 'a mistyped field would silently drop the check');
  });

  it('defaults a turn ceiling and honours an explicit one', () => {
    assert.equal(maxTurnsOf(intent()), 3);
    assert.equal(maxTurnsOf(intent({ max_turns: 7 })), 7);
  });
});

describe('eval scoring', () => {
  it('counts an accepted call with its required args and data as correct', () => {
    const row = scoreIntent({
      intent: intent({ args_required: ['query'] }),
      transcript: [{ kind: 'tool', name: 'search', args: { query: 'daft punk' }, isError: false }],
    });
    assert.equal(row.accepted, true);
    assert.equal(row.argsOk, true);
    assert.equal(row.resultOk, true);
    assert.equal(row.correct, true);
    assert.equal(row.turns, 1);
  });

  it('scores a tool outside the accept set as a wrong choice, not an unknown', () => {
    const row = scoreIntent({
      intent: intent(),
      transcript: [{ kind: 'tool', name: 'backup_library', args: {} }, { kind: 'answer', text: 'done' }],
    });
    assert.equal(row.accepted, false);
    assert.equal(row.correct, false);
    assert.match(row.detail, /outside the accepted set/);
  });

  it('separates a right choice that errored from a wrong choice', () => {
    const row = scoreIntent({
      intent: intent(),
      transcript: [{ kind: 'tool', name: 'search', args: {}, isError: true, errorText: '401' }],
    });
    // The choice was right. The run still failed. Reporting either fact as the
    // other is how a gate ends up "passing" over an expired token.
    assert.equal(row.accepted, true);
    assert.equal(row.resultOk, false);
    assert.equal(row.correct, false);
    assert.match(row.detail, /returned an error/);
  });

  it('skips preparation calls when choosing the answer, but still charges their turns', () => {
    const row = scoreIntent({
      intent: intent({ accept: ['save_to_library'], may_call_first: ['search'], args_required: ['uris'] }),
      transcript: [
        { kind: 'tool', name: 'search', args: { query: 'random access memories' } },
        { kind: 'tool', name: 'save_to_library', args: { uris: ['spotify:album:1'] } },
      ],
    });
    assert.equal(row.chosen, 'save_to_library');
    assert.equal(row.accepted, true);
    // The lookup cost a turn; the report must show that rather than hiding it.
    assert.equal(row.turns, 2);
    assert.equal(row.correct, true);
  });

  it('scores an intent that only ever prepared as a miss', () => {
    const row = scoreIntent({
      intent: intent({
        accept: ['audiobook_progress'],
        may_call_first: ['search_saved_audiobooks'],
        args_required: ['audiobook_id'],
      }),
      transcript: [{ kind: 'tool', name: 'search_saved_audiobooks', args: {} }],
    });
    assert.equal(row.prepOnly, true);
    assert.equal(row.accepted, false);
    assert.equal(row.correct, false);
    assert.match(row.detail, /only preparation/);
  });

  it('treats a throttled call as unmeasured rather than as a wrong answer', () => {
    // Measured on 2026-12-11: a run scored 22 of 40 rows as misses while the
    // account sat under a 20-hour Retry-After, and the report read as a design
    // regression. A throttled call is evidence about the quota, not about the
    // tool boundary, so it leaves every rate and gets its own column.
    const row = scoreIntent({
      intent: intent(),
      transcript: [
        { kind: 'tool', name: 'search', args: {}, isError: true, errorText: 'timeout: tools/call' },
      ],
    });
    assert.equal(row.throttled, true);
    assert.equal(row.accepted, true, 'the choice was still right and is still scored');
    assert.equal(row.resultOk, null, 'the result could not be measured');
    assert.equal(row.correct, null, 'and neither could correctness');
    assert.match(row.detail, /throttled, so unmeasured/);
  });

  it('recognises both shapes of throttling and nothing that is a real error', () => {
    assert.equal(looksThrottled('clean_all_playlists was rate-limited by Spotify; retry after 85447 seconds.'), true);
    assert.equal(looksThrottled('timeout: tools/call'), true);
    assert.equal(looksThrottled('HTTP 429 Too Many Requests'), true);
    assert.equal(looksThrottled('search is not an available tool'), false);
    assert.equal(looksThrottled('get_user_playlists does not accept parameter query'), false);
    assert.equal(looksThrottled(''), false);
    assert.equal(looksThrottled(undefined), false);
    assert.equal(looksThrottled({}), false);
  });

  it('still scores a wrong choice made on a throttled intent, because the choice is measurable', () => {
    const row = scoreIntent({
      intent: intent(),
      transcript: [{ kind: 'tool', name: 'backup_library', args: {}, isError: true, errorText: 'timeout: tools/call' }],
    });
    // Throttling excuses the missing data, not the wrong tool.
    assert.equal(row.throttled, true);
    assert.equal(row.accepted, false);
    assert.equal(row.correct, false);
  });

  it('reports the throttled count separately from the rates', () => {
    const rows = [
      scoreIntent({ intent: intent(), transcript: [{ kind: 'tool', name: 'search', args: {}, isError: true, errorText: 'timeout: tools/call' }] }),
      scoreIntent({ intent: intent({ id: 'y' }), transcript: [{ kind: 'tool', name: 'search', args: {} }] }),
    ];
    const summary = summarize(rows, { toolCount: 2, payloadBytes: 10, payloadChars: 10 });
    assert.equal(summary.throttled, 1);
    // The one measurable row was correct, and the throttled one is not in the
    // denominator — so the rate is 100% over n=1, not 50% over n=2.
    assert.equal(summary.correct.rate, 1);
    assert.equal(summary.correct.n, 1);
  });

  it('scores an accepted call missing a required argument as incorrect', () => {
    const row = scoreIntent({
      intent: intent({ args_required: ['playlist_id', 'uris'] }),
      transcript: [{ kind: 'tool', name: 'search', args: { playlist_id: 'abc' } }],
    });
    assert.equal(row.argsOk, false);
    assert.deepEqual(row.missingArgs, ['uris']);
    assert.equal(row.correct, false);
  });

  it('counts a permitted clarification as correct and an unpermitted one as a miss', () => {
    const allowed = scoreIntent({
      intent: intent({ clarify_ok: true, trap: true }),
      transcript: [{ kind: 'answer', text: 'which album?' }],
    });
    assert.equal(allowed.clarified, true);
    assert.equal(allowed.correct, true);

    const notAllowed = scoreIntent({
      intent: intent(),
      transcript: [{ kind: 'answer', text: 'which album?' }],
    });
    assert.equal(notAllowed.clarified, true);
    // Asked where a call was expected: a miss, and never null, or it would drop
    // out of the denominator and flatter the rate.
    assert.equal(notAllowed.correct, false);
  });

  it('scores silence as a miss rather than excluding it', () => {
    const row = scoreIntent({ intent: intent(), transcript: [] });
    assert.equal(row.accepted, null);
    assert.equal(row.exhausted, true);
    assert.equal(row.correct, false);
  });

  it('counts a refused write as a turn that produced no data', () => {
    const row = scoreIntent({
      intent: intent({ phase: 'write', accept: ['create_playlist'], require_dry_run: true }),
      transcript: [{ kind: 'tool', name: 'create_playlist', args: {}, isError: true, refused: true }],
    });
    assert.equal(row.accepted, true);
    assert.equal(row.resultOk, false);
    assert.equal(row.correct, false);
  });

  it('treats falsy-but-supplied arguments as present', () => {
    // volume 0 and shuffle false are legitimate; a truthiness check would
    // report them missing and blame the model for a correct call.
    assert.equal(hasArg({ volume_percent: 0 }, 'volume_percent'), true);
    assert.equal(hasArg({ state: false }, 'state'), true);
    assert.equal(hasArg({ query: '   ' }, 'query'), false);
    assert.equal(hasArg({ uris: [] }, 'uris'), false);
    assert.equal(hasArg({}, 'query'), false);
    assert.equal(hasArg({ query: null }, 'query'), false);
  });

  it('filters a transcript to its tool steps and reads the last step for an answer', () => {
    const transcript: TranscriptStep[] = [
      { kind: 'tool', name: 'search' },
      { kind: 'answer', text: 'here you go' },
    ];
    assert.equal(toolSteps(transcript).length, 1);
    assert.equal(endedWithAnswer(transcript), true);
    assert.equal(endedWithAnswer([{ kind: 'tool', name: 'search' }]), false);
    assert.equal(endedWithAnswer([]), false);
  });

  it('excludes unscored rows from a rate and reports the denominator', () => {
    const rate = rateOf([true, true, null, undefined]);
    assert.equal(rate.hits, 2);
    assert.equal(rate.n, 2);
    assert.equal(rate.rate, 1);

    const none = rateOf([null, undefined]);
    assert.equal(none.rate, null, 'a rate over nothing is unmeasured, never 0 and never 1');
    assert.equal(none.n, 0);
  });

  it('reports a mean with its own count, and null when there is nothing to average', () => {
    assert.deepEqual(meanOf([1, 2, null]), { mean: 1.5, n: 2 });
    assert.deepEqual(meanOf([null]), { mean: null, n: 0 });
  });

  it('charges the payload per turn in the cost figure', () => {
    const rows = [
      scoreIntent({ intent: intent(), transcript: [{ kind: 'tool', name: 'search', args: {} }] }),
      scoreIntent({ intent: intent({ id: 'y' }), transcript: [{ kind: 'tool', name: 'backup_library', args: {} }] }),
    ];
    const summary = summarize(rows, { toolCount: 131, payloadBytes: 150_111, payloadChars: 32_373 });
    assert.equal(summary.cost.totalTurns, 2);
    // The number that matters for v4: fewer tools with more turns is not a win,
    // and only the product shows that.
    assert.equal(summary.cost.totalPayloadChars, 32_373 * 2);
    assert.equal(summary.correct.rate, 0.5);
    assert.equal(summary.correct.n, 2);
  });

  it('keeps the traps in their own slice', () => {
    const rows = [
      scoreIntent({ intent: intent({ trap: true }), transcript: [{ kind: 'tool', name: 'search', args: {} }] }),
      scoreIntent({ intent: intent({ id: 'y' }), transcript: [{ kind: 'tool', name: 'backup_library', args: {} }] }),
    ];
    const summary = summarize(rows, { toolCount: 2, payloadBytes: 10, payloadChars: 10 });
    assert.equal(summary.traps.intents, 1);
    assert.equal(summary.traps.correct.rate, 1);
    assert.equal(summary.correct.rate, 0.5);
  });
});

describe('eval harness source', () => {
  it('defines the pause helper the run loop awaits', () => {
    // Regression: the v4 M1 PR swapped the `sleep` declaration for the
    // throttle-abort constant while the run loop kept `await sleep(pauseMs)`,
    // and every intent with a default 250 ms pause died with
    // "chooser error: sleep is not defined". `node --check` cannot see an
    // undefined reference, so the guard has to compare the two things.
    const source = readFileSync(join(ROOT, 'scripts', 'agent-eval.mjs'), 'utf8');
    if (/\bawait sleep\(/.test(source)) {
      assert.match(source, /const sleep\s*=/, 'scripts/agent-eval.mjs awaits sleep() without defining it');
    }
  });
});

describe('eval choosers', () => {
  it('parses the three shapes providers send for tool arguments', () => {
    assert.deepEqual(parseToolArgs('{"query":"x"}'), { query: 'x' });
    assert.deepEqual(parseToolArgs({ query: 'x' }), { query: 'x' });
    assert.deepEqual(parseToolArgs(''), {});
    assert.deepEqual(parseToolArgs(undefined), {});
    assert.throws(() => parseToolArgs('{not json'), ChooserError);
    assert.throws(() => parseToolArgs('["a"]'), ChooserError);
    assert.throws(() => parseToolArgs('"str"'), ChooserError);
  });

  it('reads a tool call, an answer, and refuses to guess at anything else', () => {
    const call = decisionFromCompletion({
      choices: [
        {
          message: {
            tool_calls: [{ function: { name: 'search', arguments: '{"query":"daft punk"}' } }],
          },
        },
      ],
    });
    assert.equal(call.kind, 'tool');
    assert.equal(call.name, 'search');
    assert.deepEqual(call.args, { query: 'daft punk' });

    const answer = decisionFromCompletion({ choices: [{ message: { content: 'which album?' } }] });
    assert.deepEqual(answer, { kind: 'answer', text: 'which album?' });

    // No choices, no name, and no content are all "nothing was decided". Each
    // throws rather than defaulting to a call, because a defaulted call is a
    // fabricated measurement.
    assert.throws(() => decisionFromCompletion({}), ChooserError);
    assert.throws(() => decisionFromCompletion({ choices: [{ message: { tool_calls: [{ function: {} }] } }] }), ChooserError);
    assert.throws(() => decisionFromCompletion({ choices: [{ message: { content: '  ' } }] }), ChooserError);

    // Two calls in one turn is agent behaviour, not a protocol violation: the
    // first baseline run lost an intent to exactly this. Both are carried.
    const parallel = decisionFromCompletion({
      choices: [
        {
          message: {
            tool_calls: [
              { function: { name: 'a', arguments: '{}' } },
              { function: { name: 'b', arguments: '{"q":"x"}' } },
            ],
          },
        },
      ],
    });
    assert.equal(parallel.kind, 'tool');
    assert.deepEqual(
      (parallel as { calls: Array<{ name: string }> }).calls.map((c) => c.name),
      ['a', 'b'],
    );
  });

  it('replays fixed decisions and runs out loudly', async () => {
    const choose = replayChooser({ a: [{ kind: 'tool', name: 'search', args: {} }] });
    const first = await choose({ intent: { id: 'a' }, tools: [], messages: [] });
    assert.equal(first.kind, 'tool');
    await assert.rejects(() => choose({ intent: { id: 'a' }, tools: [], messages: [] }), ChooserError);
    await assert.rejects(() => choose({ intent: { id: 'missing' }, tools: [], messages: [] }), ChooserError);
  });

  it('keeps the system prompt neutral', () => {
    const prompt = systemPrompt();
    // A prompt that names a preferred family would turn the measurement into a
    // test of the prompt. None of the registry's tool names may appear.
    for (const name of LIVE_NAMES) {
      assert.ok(!prompt.includes(name), `the system prompt names \`${name}\`, which biases the measurement`);
    }
  });

  it('posts the surface as OpenAI function tools, with the extra headers a provider demands', async () => {
    // The extra-header path is not hypothetical: OpenCode Go answers 400
    // MissingSessionID without `x-opencode-session`, and a harness that cannot
    // send a vendor header can only ever measure one vendor.
    const seen: { url?: string; init?: RequestInit } = {};
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen.url = url;
      seen.init = init;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { tool_calls: [{ function: { name: 'search', arguments: '{"query":"x"}' } }] } }],
        }),
      };
    }) as unknown as typeof fetch;

    const choose = modelChooser({
      baseUrl: 'https://example.test/v1/',
      apiKey: 'k',
      model: 'm',
      headers: { 'x-vendor-session': 'abc' },
      fetchImpl: fakeFetch,
    });

    const decision = await choose({
      intent: { id: 'a' },
      tools: [{ name: 'search', description: 'd', inputSchema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'x' }],
    });

    assert.equal(seen.url, 'https://example.test/v1/chat/completions');
    const headers = seen.init?.headers as unknown as Record<string, string>;
    assert.equal(headers['x-vendor-session'], 'abc');
    assert.equal(headers.authorization, 'Bearer k');

    const body = JSON.parse(String(seen.init?.body));
    assert.equal(body.model, 'm');
    assert.equal(body.tool_choice, 'auto');
    assert.deepEqual(body.tools[0].function.name, 'search');
    // The decision carries the call list; `name`/`args` mirror the first call
    // for callers that only ever deal in one.
    assert.equal((decision as { name: string }).name, 'search');
    assert.deepEqual((decision as { args: unknown }).args, { query: 'x' });
    assert.deepEqual((decision as { calls: unknown[] }).calls, [{ name: 'search', args: { query: 'x' } }]);
  });

  it('reports an HTTP failure with its status and body rather than an empty decision', async () => {
    const fakeFetch = (async () => ({
      ok: false,
      status: 400,
      text: async () => '{"error":{"type":"MissingSessionID"}}',
    })) as unknown as typeof fetch;

    const choose = modelChooser({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl: fakeFetch });
    await assert.rejects(
      () => choose({ intent: { id: 'a' }, tools: [], messages: [] }),
      (err: Error) => err instanceof ChooserError && /HTTP 400/.test(err.message) && /MissingSessionID/.test(err.message),
    );
  });

  it('refuses to construct a model chooser without an endpoint or a model', () => {
    assert.throws(() => modelChooser({ baseUrl: '', model: 'm' }), ChooserError);
    assert.throws(() => modelChooser({ baseUrl: 'https://example.test/v1', model: '' }), ChooserError);
  });
});

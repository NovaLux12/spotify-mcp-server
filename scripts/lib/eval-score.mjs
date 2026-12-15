// Scoring for the M0 baseline harness. Pure functions, no I/O.
//
// The house rule this file exists to enforce is AGENTS.md §6's: a value that
// could not be read is NEVER coerced into a plausible one. So every metric here
// is one of true / false / **null**, and null means "the run could not tell".
// Averages exclude nulls and report their own denominator, which is why
// `meanTurns` carries a `n` beside it — a mean over a silently different set of
// rows each release is the failure mode this whole harness is meant to catch.
//
// Three distinct things are scored, and collapsing them is how a previous
// generation of gates in this repo came to pass whatever the code did:
//
//   choice   — did the agent pick a tool whose documented job is this question?
//   args     — did it pass the arguments that tool needs to answer at all?
//   result   — did the call actually come back with data rather than an error?
//
// `correct` is all three. A tool that was chosen correctly and then 401'd is a
// real failure of the run, but it is not evidence about the tool boundary, so
// the report keeps them separate and names both.

/** A tool call went through, whatever it returned. */
const STEP_TOOL = 'tool';
/** The agent stopped and said something instead of calling another tool. */
const STEP_ANSWER = 'answer';

/**
 * Does this error text mean Spotify was throttling us rather than answering?
 *
 * Two shapes, because the server surfaces them differently and only one of them
 * is loud:
 *
 *   1. The server caught the 429 and said so — `clean_all_playlists was
 *      rate-limited by Spotify; retry after 85447 seconds.`
 *   2. The server slept out `Retry-After` and the harness's own 120-second
 *      bound fired first — `timeout: tools/call`. Measured on 2026-12-11: a run
 *      recorded 59 of these across 22 of 40 rows while the account sat under a
 *      20-hour Retry-After, and every one scored as a miss.
 *
 * The second shape is the dangerous one. A timeout is indistinguishable from a
 * genuine hang at the harness, but it is *not* evidence about the tool
 * boundary — and scoring it as a wrong answer is how a throttled account reads
 * as a design regression. That is exactly the "a value that could not be read
 * was coerced into a plausible one" failure AGENTS.md §6 records, with the sign
 * flipped: a failure that could not be attributed was attributed to the thing
 * being measured.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function looksThrottled(text) {
  if (typeof text !== 'string') return false;
  return /rate[- ]limited|retry after|\b429\b|quota/i.test(text) || /^timeout: tools\/call$/.test(text.trim());
}

/**
 * Is an argument present and non-empty?
 *
 * `0` and `false` are legitimate values (volume 0, shuffle off) and must count
 * as supplied; `''`, `null` and `undefined` must not.
 *
 * @param {Record<string, unknown>} args
 * @param {string} key
 * @returns {boolean}
 */
export function hasArg(args, key) {
  if (args === null || typeof args !== 'object') return false;
  if (!Object.hasOwn(args, key)) return false;
  const value = args[key];
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * The tool steps in a transcript, in order.
 *
 * @param {object[]} transcript
 * @returns {object[]}
 */
export function toolSteps(transcript) {
  return (transcript ?? []).filter((step) => step?.kind === STEP_TOOL);
}

/**
 * Did the agent ask the user something rather than act?
 *
 * Only the LAST step counts: an agent that called a tool and then explained
 * itself has not clarified anything, it has executed a guess.
 *
 * @param {object[]} transcript
 * @returns {boolean}
 */
export function endedWithAnswer(transcript) {
  const steps = transcript ?? [];
  if (steps.length === 0) return false;
  return steps[steps.length - 1]?.kind === STEP_ANSWER;
}

/**
 * Score one intent against its transcript.
 *
 * ## Why `may_call_first` exists
 *
 * The first live run produced three misses that were the corpus's fault, not the
 * model's. "which track has ISRC X" was answered `find_tool` then `call_tool`;
 * "how far through my audiobook" was answered `search_saved_audiobooks` first,
 * because the agent had to FIND the id before it could ask for progress; "save
 * this album" was answered `search` first, for the URI. Every one of those is a
 * legitimate lookup-then-act flow, and scoring the lookup as the wrong answer
 * punishes the agent for the surface making it take two steps.
 *
 * So an intent may declare `may_call_first`: tools that are legitimate
 * preparation. They are skipped when choosing which call to score, and they
 * still count as turns — the cost of the extra step is real and the report must
 * show it. An intent that only ever manages its preparation is a miss, not an
 * unknown: the answer never arrived.
 *
 * @param {object} input
 * @param {object} input.intent       Validated intent.
 * @param {object[]} input.transcript Steps, in order.
 * @returns {{
 *   id: string, phase: string, trap: boolean,
 *   chosen: string|null, accepted: boolean|null,
 *   argsOk: boolean|null, resultOk: boolean|null,
 *   clarified: boolean, correct: boolean|null,
 *   turns: number, maxTurns: number, exhausted: boolean, prepOnly: boolean,
 *   missingArgs: string[], detail: string
 * }}
 */
export function scoreIntent({ intent, transcript }) {
  const steps = transcript ?? [];
  const calls = toolSteps(steps);
  const accept = intent.accept ?? [];
  const prep = new Set(intent.may_call_first ?? []);

  // The call that is scored: the first one that is not preparation.
  const answerCall = calls.find((call) => !prep.has(call.name)) ?? null;
  const prepOnly = calls.length > 0 && answerCall === null;

  // The choice is only scored when a call was made that is meant to be an
  // answer. `clarify_ok` intents legitimately end with a question, and an
  // intent that produced nothing at all is `exhausted` — reporting either as a
  // wrong choice would be inventing an answer the agent never gave.
  let accepted = null;
  if (answerCall) accepted = accept.includes(answerCall.name);
  else if (prepOnly) accepted = false; // it prepared and never answered: a miss

  const missingArgs = [];
  if (accepted === true && Array.isArray(intent.args_required)) {
    for (const key of intent.args_required) {
      if (!hasArg(answerCall.args ?? {}, key)) missingArgs.push(key);
    }
  }
  const argsOk = accepted === true ? missingArgs.length === 0 : null;

  const resultOk = accepted === true ? answerCall.isError !== true : null;

  // A call that was throttled is UNMEASURED, not wrong. It is excluded from
  // `resultOk` and from `correct`, and reported in its own column, so a bad
  // hour cannot be read as a design regression.
  const throttled = calls.some((call) => call.isError === true && looksThrottled(call.errorText));
  const measuredResult = throttled ? null : resultOk;

  const clarified = accepted === null && endedWithAnswer(steps);
  const clarifyCounts = clarified && intent.clarify_ok === true;

  let correct;
  if (throttled && accepted !== false) {
    // The call was right (or at least not proven wrong) and the answer never
    // came back. Unmeasured: not in the numerator, not in the denominator.
    correct = null;
  } else if (accepted === true) correct = argsOk === true && resultOk === true;
  else if (accepted === false) correct = false;
  // accepted === null: the agent neither called an accepted tool nor asked a
  // permitted question. A permitted clarification is a hit; silence is a miss,
  // scored false rather than null. Null would drop the row from its rate and
  // inflate the run's correctness by exactly the intents where the agent
  // produced nothing — which is the "exclude the inconvenient rows" failure
  // AGENTS.md §6 records, in the one place it would be least visible.
  else correct = clarifyCounts;

  const detail = (() => {
    if (prepOnly) {
      const names = [...new Set(calls.map((c) => c.name))].join(', ');
      return `only preparation (${names}) — never reached an answering tool`;
    }
    if (throttled && accepted !== false) {
      const why = calls.find((c) => c.isError === true)?.errorText ?? '';
      return `throttled, so unmeasured — ${why.slice(0, 90)}`;
    }
    if (answerCall && accepted === false) {
      return `chose \`${answerCall.name}\`, outside the accepted set (${accept.join(', ')})`;
    }
    if (answerCall && accepted === true && resultOk === false) {
      return `accepted choice \`${answerCall.name}\` returned an error`;
    }
    if (answerCall && accepted === true && missingArgs.length > 0) {
      return `accepted choice \`${answerCall.name}\` without ${missingArgs.join(', ')}`;
    }
    if (clarifyCounts) return 'asked the user instead of guessing';
    if (clarified) return 'asked the user where a tool call was expected';
    if (answerCall) return `chose \`${answerCall.name}\``;
    return 'no tool called and no answer given';
  })();

  return {
    id: intent.id,
    phase: intent.phase,
    trap: intent.trap === true,
    chosen: answerCall ? answerCall.name : null,
    accepted,
    argsOk,
    resultOk: measuredResult,
    throttled,
    clarified,
    correct,
    turns: calls.length,
    maxTurns: intent.max_turns ?? 3,
    exhausted: calls.length === 0 && !clarified,
    prepOnly,
    missingArgs,
    detail,
  };
}

/**
 * Mean over the rows that HAVE a value, carrying its own denominator.
 *
 * @param {Array<number|null|undefined>} values
 * @returns {{ mean: number|null, n: number }}
 */
export function meanOf(values) {
  const usable = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (usable.length === 0) return { mean: null, n: 0 };
  const sum = usable.reduce((a, b) => a + b, 0);
  return { mean: sum / usable.length, n: usable.length };
}

/**
 * A rate, or null when nothing in the slice could be scored.
 *
 * Always reports `n` so a caller cannot print "100%" over one row without
 * saying so.
 *
 * @param {Array<boolean|null>} flags
 * @returns {{ rate: number|null, hits: number, n: number }}
 */
export function rateOf(flags) {
  const usable = flags.filter((f) => typeof f === 'boolean');
  if (usable.length === 0) return { rate: null, hits: 0, n: 0 };
  const hits = usable.filter(Boolean).length;
  return { rate: hits / usable.length, hits, n: usable.length };
}

/**
 * Aggregate rows into the baseline figures M0 asks for.
 *
 * `payloadChars` is the tool-description payload the agent is handed on every
 * turn; it is constant for a surface, so the run-level cost is
 * `payloadChars × total turns`. Reporting the per-turn figure alone would hide
 * exactly the regression v4 risk §5.1 names (fewer tools, more turns).
 *
 * @param {object[]} rows           Output of {@link scoreIntent}.
 * @param {object} surface
 * @param {number} surface.payloadBytes        Compact JSON of tools/list.
 * @param {number} surface.payloadChars        Sum of every description's length.
 * @param {number} surface.toolCount
 * @returns {object}
 */
export function summarize(rows, surface) {
  const all = rows ?? [];
  const byPhase = {};
  for (const phase of ['search', 'read', 'report', 'playback', 'write']) {
    const slice = all.filter((r) => r.phase === phase);
    if (slice.length === 0) continue;
    byPhase[phase] = {
      intents: slice.length,
      correct: rateOf(slice.map((r) => r.correct)),
      turns: meanOf(slice.map((r) => r.turns)),
    };
  }

  const traps = all.filter((r) => r.trap);
  const totalTurns = all.reduce((sum, r) => sum + (r.turns ?? 0), 0);

  return {
    intents: all.length,
    correct: rateOf(all.map((r) => r.correct)),
    choice: rateOf(all.map((r) => r.accepted)),
    args: rateOf(all.map((r) => r.argsOk)),
    result: rateOf(all.map((r) => r.resultOk)),
    turns: meanOf(all.map((r) => r.turns)),
    exhausted: all.filter((r) => r.exhausted).length,
    clarified: all.filter((r) => r.clarified).length,
    // Rows whose answer never came back because the account was throttled.
    // Reported separately and excluded from every rate, so a bad hour cannot be
    // read as a design regression.
    throttled: all.filter((r) => r.throttled === true).length,
    traps: {
      intents: traps.length,
      correct: rateOf(traps.map((r) => r.correct)),
      turns: meanOf(traps.map((r) => r.turns)),
    },
    byPhase,
    cost: {
      toolCount: surface.toolCount,
      payloadBytes: surface.payloadBytes,
      payloadChars: surface.payloadChars,
      totalTurns,
      totalPayloadChars: surface.payloadChars * totalTurns,
    },
  };
}

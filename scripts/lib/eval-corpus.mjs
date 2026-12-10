// The eval corpus: load it, and prove it describes the surface it claims to.
//
// M0 of docs-internal/v4-plan.md. The corpus is the thing every later v4 claim
// is measured against, so a corpus that has quietly stopped matching the
// registry is worse than no corpus: it produces a correctness number for
// intents that can no longer be answered, and the number is the only thing
// anybody reads.
//
// So validation is not "load the JSON and trust it". Two rules are enforced
// against the live registry, and both are fatal:
//
//   1. Every `accept` name MUST be a tool the run's surface registers. An
//      accepted answer that is not on the surface is unreachable, and scoring
//      it as a miss blames the model for a corpus defect.
//   2. Every intent MUST have a non-empty accept set. An empty set can never
//      be satisfied, and a run of forty never-satisfiable intents reports 0%
//      correctness as though that were a fact about the server.
//
// Validation takes the registry by argument rather than connecting itself, so a
// test can drive it with a fixture list and a real caller passes tools/list.

/** Phases, in report order. Anything else is a corpus typo, not a new phase. */
export const PHASES = Object.freeze(['search', 'read', 'report', 'playback', 'write']);

/** The six deliberate ambiguity traps declared by M0. */
export const TRAP_COUNT = 6;

/** Fields an intent may carry. An unknown key is a typo, and is reported. */
const INTENT_KEYS = new Set([
  'id',
  'phase',
  'intent',
  'accept',
  'may_call_first',
  'args_required',
  'trap',
  'clarify_ok',
  'require_dry_run',
  'max_turns',
]);

/** Fields a corpus document may carry. */
const DOC_KEYS = new Set(['version', 'surface', 'measured_against', 'notes', 'intents']);

/** Default turn ceiling when an intent does not state one. */
export const DEFAULT_MAX_TURNS = 3;

/**
 * Validate a parsed corpus document against a registry's tool names.
 *
 * Pure: no filesystem, no network, no process exit. Returns the list of
 * problems rather than throwing, because a caller running forty intents wants
 * all of them at once and a test wants to assert on the message.
 *
 * @param {unknown} doc          Parsed JSON.
 * @param {Iterable<string>} names  Tool names the surface registers.
 * @returns {{ problems: string[], intents: object[] }}
 */
export function validateCorpus(doc, names) {
  const problems = [];
  const registered = new Set(names);

  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return { problems: ['corpus: the document is not an object'], intents: [] };
  }
  const corpus = /** @type {Record<string, unknown>} */ (doc);

  for (const key of Object.keys(corpus)) {
    if (!DOC_KEYS.has(key)) problems.push(`corpus: unknown top-level key \`${key}\``);
  }
  if (corpus.version !== 1) {
    problems.push(`corpus: version must be 1, got ${JSON.stringify(corpus.version)}`);
  }
  if (!Array.isArray(corpus.intents)) {
    problems.push('corpus: `intents` must be an array');
    return { problems, intents: [] };
  }

  const intents = /** @type {object[]} */ (corpus.intents);
  if (intents.length === 0) problems.push('corpus: `intents` is empty');

  const seen = new Set();
  let traps = 0;

  intents.forEach((raw, index) => {
    const at = `intents[${index}]`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      problems.push(`${at}: not an object`);
      return;
    }
    const intent = /** @type {Record<string, unknown>} */ (raw);

    for (const key of Object.keys(intent)) {
      if (!INTENT_KEYS.has(key)) problems.push(`${at}: unknown key \`${key}\``);
    }

    const id = intent.id;
    if (typeof id !== 'string' || id.trim() === '') {
      problems.push(`${at}: \`id\` must be a non-empty string`);
    } else if (seen.has(id)) {
      problems.push(`${at}: duplicate id \`${id}\` — a duplicate id makes two rows one row in a report keyed by id`);
    } else {
      seen.add(id);
    }

    const label = typeof id === 'string' && id ? `intent \`${id}\`` : at;

    if (typeof intent.intent !== 'string' || intent.intent.trim() === '') {
      problems.push(`${label}: \`intent\` must be a non-empty string — this is the text the chooser is given`);
    }

    if (!PHASES.includes(/** @type {string} */ (intent.phase))) {
      problems.push(`${label}: \`phase\` must be one of ${PHASES.join(', ')}, got ${JSON.stringify(intent.phase)}`);
    }

    const accept = intent.accept;
    if (!Array.isArray(accept) || accept.length === 0) {
      problems.push(`${label}: \`accept\` must be a non-empty array — an unsatisfiable intent measures nothing`);
    } else {
      const local = new Set();
      for (const name of accept) {
        if (typeof name !== 'string' || name.trim() === '') {
          problems.push(`${label}: \`accept\` contains a non-string entry ${JSON.stringify(name)}`);
          continue;
        }
        if (local.has(name)) problems.push(`${label}: \`accept\` names \`${name}\` twice`);
        local.add(name);
        if (!registered.has(name)) {
          problems.push(`${label}: \`accept\` names \`${name}\`, which the surface does not register — the correct answer is unreachable`);
        }
      }
    }

    // Preparation tools: legitimate lookups the agent must make before it can
    // answer. They are held to the same registry rule as `accept` (an
    // unregistered name can never be called), and they may not also be an
    // accepted answer — a tool that is both would make the choice ambiguous to
    // score, which is the defect this corpus exists to measure rather than
    // reproduce.
    const prep = intent.may_call_first;
    if (prep !== undefined) {
      if (!Array.isArray(prep)) {
        problems.push(`${label}: \`may_call_first\` must be an array when present`);
      } else {
        const accepted = Array.isArray(accept) ? new Set(accept) : new Set();
        for (const name of prep) {
          if (typeof name !== 'string' || name.trim() === '') {
            problems.push(`${label}: \`may_call_first\` contains a non-string entry ${JSON.stringify(name)}`);
          } else if (!registered.has(name)) {
            problems.push(`${label}: \`may_call_first\` names \`${name}\`, which the surface does not register`);
          } else if (accepted.has(name)) {
            problems.push(`${label}: \`${name}\` is both an accepted answer and preparation — the choice cannot be scored`);
          }
        }
      }
    }

    const required = intent.args_required;
    if (required !== undefined) {
      if (!Array.isArray(required)) {
        problems.push(`${label}: \`args_required\` must be an array when present`);
      } else {
        for (const arg of required) {
          if (typeof arg !== 'string' || arg.trim() === '') {
            problems.push(`${label}: \`args_required\` contains a non-string entry ${JSON.stringify(arg)}`);
          }
        }
      }
    }

    if (intent.max_turns !== undefined) {
      const n = intent.max_turns;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
        problems.push(`${label}: \`max_turns\` must be a positive integer when present`);
      }
    }

    if (intent.trap === true) traps += 1;
    if (intent.require_dry_run === true && intent.phase !== 'write') {
      problems.push(`${label}: \`require_dry_run\` is set on a \`${intent.phase}\` intent — only writes are gated this way`);
    }
  });

  if (traps !== TRAP_COUNT) {
    problems.push(
      `corpus: expected exactly ${TRAP_COUNT} intents marked \`trap\`, found ${traps} — the traps are the six ` +
        'ambiguity cases M0 names, and a run that quietly loses one stops testing the thing v4 is most likely to break',
    );
  }

  return { problems, intents };
}

/**
 * Every name any intent accepts, in first-seen order.
 *
 * Used by the runner to size the "does the corpus reach the surface" question
 * and to report which slice of the registry the measurement actually covers.
 *
 * @param {object[]} intents
 * @returns {string[]}
 */
export function acceptedNames(intents) {
  const out = [];
  const seen = new Set();
  for (const intent of intents) {
    for (const name of intent.accept ?? []) {
      if (seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/**
 * The turn ceiling for one intent.
 *
 * @param {object} intent
 * @returns {number}
 */
export function maxTurnsOf(intent) {
  return typeof intent.max_turns === 'number' ? intent.max_turns : DEFAULT_MAX_TURNS;
}

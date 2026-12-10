// Choosers: the part of the eval that decides what the agent would do next.
//
// Split into two implementations on purpose.
//
//   `modelChooser`  — a real chat-completions call with the surface's tools
//                     advertised. This is the only one that measures anything
//                     about agent ergonomics, because the cost being measured
//                     (description text, ambiguity, turns) is a property of a
//                     language model reading a tool list.
//   `replayChooser` — reads decisions from a fixture. Deterministic, no
//                     network. This exists so the harness itself is under test:
//                     a scorer that has only ever been shown a passing run has
//                     not been shown to work, and a live model run in CI would
//                     be neither reproducible nor free.
//
// Both satisfy the same contract, so the runner does not know which it has:
//
//   choose({ intent, tools, messages }) → { kind: 'tool', name, args }
//                                       | { kind: 'answer', text }
//
// A chooser MUST NOT decide whether a call is safe; that is the runner's job.
// A chooser that could suppress a tool call would be able to make the surface
// look better than it is, which is the one thing this harness exists to prevent.

/** Raised when a model reply cannot be turned into a decision. */
export class ChooserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ChooserError';
  }
}

/**
 * Normalise a tool-call argument blob into an object.
 *
 * Providers disagree here: OpenAI-compatible endpoints send a JSON *string*,
 * some send an object, and some send `''` for a call with no arguments. All
 * three mean the same thing and none of them should reach the runner raw.
 *
 * @param {unknown} raw
 * @returns {Record<string, unknown>}
 */
export function parseToolArgs(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return /** @type {Record<string, unknown>} */ (raw);
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ChooserError(`tool arguments parsed to ${Array.isArray(parsed) ? 'an array' : typeof parsed}, not an object`);
      }
      return /** @type {Record<string, unknown>} */ (parsed);
    } catch (err) {
      if (err instanceof ChooserError) throw err;
      throw new ChooserError(`tool arguments were not valid JSON: ${String(raw).slice(0, 200)}`);
    }
  }
  throw new ChooserError(`tool arguments had unusable type ${typeof raw}`);
}

/**
 * Turn one chat-completions response body into a decision.
 *
 * Exported separately from the HTTP call so a test can feed it a recorded body
 * without a socket in the way.
 *
 * A `tool` decision always carries `calls`, plural, even for the common case of
 * one. The first live baseline run errored a whole intent because the model
 * parallelised two lookups, and the harness treated that as a protocol
 * violation rather than as the agent behaviour it is. The runner executes and
 * scores every call in the array; `name`/`args` on the first entry are kept for
 * callers (and fixtures) that only ever deal in single calls.
 *
 * @param {unknown} body
 * @returns {{ kind: 'tool', calls: Array<{name: string, args: Record<string, unknown>}>, name: string, args: Record<string, unknown> } | { kind: 'answer', text: string }}
 */
export function decisionFromCompletion(body) {
  const choice = body?.choices?.[0];
  if (!choice) {
    throw new ChooserError('completion had no choices[0] — nothing was decided');
  }
  const message = choice.message ?? {};
  const raw = Array.isArray(message.tool_calls) ? message.tool_calls : [];

  if (raw.length > 0) {
    const calls = raw.map((call, index) => {
      const name = call?.function?.name;
      if (typeof name !== 'string' || name.trim() === '') {
        throw new ChooserError(`tool call ${index} had no function name`);
      }
      return { name, args: parseToolArgs(call.function.arguments) };
    });
    return { kind: 'tool', calls, name: calls[0].name, args: calls[0].args };
  }

  const text = typeof message.content === 'string' ? message.content : '';
  if (text.trim() === '') {
    throw new ChooserError('completion had neither a tool call nor any content');
  }
  return { kind: 'answer', text };
}

/**
 * A chooser backed by an OpenAI-compatible chat-completions endpoint.
 *
 * `fetchImpl` is injectable so a test can assert the request shape without a
 * socket, and so the runner can be run against a local stub.
 *
 * @param {object} options
 * @param {string} options.baseUrl   e.g. https://api.example.com/v1
 * @param {string} options.apiKey
 * @param {string} options.model
 * @param {number} [options.temperature]  Default 0: the measurement is about the
 *   surface, and sampling noise on top of it only makes the baseline harder to
 *   compare against.
 * @param {number} [options.maxTokens]
 * @param {Record<string,string>} [options.headers]  Extra request headers. Providers
 *   differ on what they demand beyond a bearer token (OpenCode Go, for instance,
 *   refuses a call without `x-opencode-session`), and hard-coding one vendor's
 *   header here would make the harness usable against exactly one endpoint.
 * @param {typeof fetch} [options.fetchImpl]
 * @param {(msg: string) => void} [options.onRetry]
 * @returns {(input: { intent: object, tools: object[], messages: object[] }) => Promise<object>}
 */
export function modelChooser({
  baseUrl,
  apiKey,
  model,
  temperature = 0,
  maxTokens = 900,
  headers = {},
  fetchImpl = globalThis.fetch,
  onRetry = () => {},
}) {
  if (!baseUrl) throw new ChooserError('modelChooser: baseUrl is required');
  if (!model) throw new ChooserError('modelChooser: model is required');

  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;

  return async function choose({ tools, messages }) {
    const payload = {
      model,
      temperature,
      max_tokens: maxTokens,
      messages,
      tools: tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description ?? '',
          parameters: tool.inputSchema ?? { type: 'object', properties: {} },
        },
      })),
      tool_choice: 'auto',
    };

    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          ...headers,
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      throw new ChooserError(`could not reach ${endpoint}: ${err?.message ?? String(err)}`);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new ChooserError(`${endpoint} returned HTTP ${response.status}: ${text.slice(0, 300)}`);
    }

    const body = await response.json().catch((err) => {
      throw new ChooserError(`completion body was not JSON: ${err?.message ?? String(err)}`);
    });
    void onRetry;
    return decisionFromCompletion(body);
  };
}

/**
 * A chooser that replays fixed decisions.
 *
 * The fixture is `{ "<intent id>": [ decision, decision, ... ] }` — one entry
 * per turn. Running off the end of an entry's list is an error rather than a
 * silent stop: a fixture that has too few turns would otherwise be reported as
 * a model that gave up, which is a fabricated measurement.
 *
 * @param {Record<string, object[]>} fixture
 * @returns {(input: { intent: object, turn: number }) => Promise<object>}
 */
export function replayChooser(fixture) {
  if (fixture === null || typeof fixture !== 'object') {
    throw new ChooserError('replayChooser: fixture must be an object keyed by intent id');
  }
  return async function choose({ intent }) {
    const decisions = fixture[intent.id];
    if (!Array.isArray(decisions)) {
      throw new ChooserError(`replay fixture has no entry for intent \`${intent.id}\``);
    }
    if (decisions.length === 0) {
      throw new ChooserError(`replay fixture for \`${intent.id}\` is empty`);
    }
    const decision = decisions.shift();
    if (decision?.kind !== 'tool' && decision?.kind !== 'answer') {
      throw new ChooserError(`replay decision for \`${intent.id}\` has unusable kind ${JSON.stringify(decision?.kind)}`);
    }
    return decision;
  };
}

/**
 * The system prompt every chooser is given.
 *
 * Deliberately short and neutral: it must not teach the agent which tool family
 * to prefer, or the measurement becomes a test of this paragraph.
 *
 * @param {object[]} intents
 * @returns {string}
 */
export function systemPrompt() {
  return [
    'You are a Spotify assistant with access to the tools below.',
    'Answer the user by calling exactly one tool, or, if the request genuinely cannot be acted on as written, reply with the question you need to ask.',
    'Never explain what you are about to do: either call the tool or ask the question.',
  ].join(' ');
}

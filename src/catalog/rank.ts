/**
 * Catalog ranking (v4 M1) — deterministic, no model, no network.
 *
 * §3.6 of the plan says `discover` must return EXECUTABLE results, and the
 * ranking is what makes the result worth executing. Two design choices do the
 * work here:
 *
 * **Curated examples outrank prose.** A description says what a tool IS; an
 * example says what someone WANTED. For "what am I into", the phrases that
 * matter belong to whichever capability has been told that this is a thing
 * people ask, which is why `EXAMPLES` scores above the summary and the name.
 *
 * **Nothing is scored by fuzzy similarity.** There is no embedding, no model,
 * no dependency: the ranking is token overlap with fixed weights, so the same
 * query always produces the same order and a test can assert it. §9 of the
 * plan asks whether `discover` needs embeddings; the answer that survives M1 is
 * "measure first", and this is the thing to measure.
 *
 * The weights are not tuned to a benchmark. They encode one opinion: a word the
 * caller used that appears in this capability's own example is worth more than
 * the same word appearing in its name, because names are spelled for humans
 * browsing a list and examples are spelled for people asking for something.
 */

import type { Capability } from './types.js';

/** Words that carry no discriminating signal in a Spotify request. */
const STOPWORDS = new Set([
  'a', 'am', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'by', 'can', 'do', 'does', 'for', 'from',
  'get', 'give', 'has', 'have', 'how', 'i', 'in', 'is', 'it', 'its', 'me', 'my', 'of', 'on',
  'or', 'please', 'show', 'some', 'that', 'the', 'their', 'them', 'there', 'these', 'this',
  'to', 'up', 'us', 'was', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with',
  'you', 'your',
]);

/** Weight per field. Exported so a test can assert the ordering it implies. */
export const WEIGHTS = Object.freeze({
  /** The intent, normalised, appears verbatim in a curated example. */
  examplePhrase: 12,
  /** The token appears in a curated example. */
  example: 4,
  /** The token is one of the tool name's own tokens. */
  nameToken: 3,
  /** The token is a substring of the tool name (length >= 4, so 'play' hits 'playback'). */
  namePart: 2,
  /** The token appears in the summary. */
  summary: 1.5,
});

/** Split text into comparable tokens, singularised so 'playlists' meets 'playlist'. */
export function tokenise(text: string): string[] {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token))
    .map(singularise);
}

/**
 * A deliberately small singulariser.
 *
 * Only the plural forms that actually occur in this vocabulary ('playlists',
 * 'tracks', 'episodes', 'artists', 'genres', 'devices') are collapsed. A real
 * stemmer is a dependency and a source of surprises; a four-line rule is
 * inspectable, and a wrong collapse here costs one ranking position, not a
 * wrong answer.
 */
export function singularise(token: string): string {
  if (token.length > 3 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && /(?:s|x|z|ch|sh)es$/.test(token)) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

/** One scored candidate. */
export interface RankedCapability {
  capability: Capability;
  score: number;
  /** The evidence, in the caller's words, for the `why` field. */
  why: string;
}

/**
 * Score one capability against an intent.
 *
 * Returns `null` when nothing matched, so a caller can drop it: a catalog entry
 * with score 0 is not a weak match, it is not a match, and returning the whole
 * catalog ordered by nothing is how `discover` becomes the extra round trip
 * the plan warns about.
 */
export function scoreCapability(intent: string, capability: Capability): RankedCapability | null {
  const normalisedIntent = String(intent ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (normalisedIntent === '') return null;

  const tokens = [...new Set(tokenise(normalisedIntent))];
  if (tokens.length === 0) return null;

  let score = 0;
  const evidence: string[] = [];

  // The strongest signal: the caller asked for exactly a phrase this capability
  // has been told answers. Checked against the whole phrase, not the tokens,
  // so "what's new" and "what is new" stay distinct asks.
  for (const example of capability.examples) {
    const normalisedExample = example.toLowerCase().replace(/\s+/g, ' ').trim();
    if (normalisedExample === normalisedIntent) {
      score += WEIGHTS.examplePhrase;
      evidence.push(`example: "${example}"`);
      break;
    }
  }

  const exampleTokens = new Set(capability.examples.flatMap((example) => tokenise(example)));
  const nameTokens = new Set(tokenise(capability.tool.replace(/_/g, ' ')));
  const summaryTokens = new Set(tokenise(capability.summary));

  for (const token of tokens) {
    if (exampleTokens.has(token)) {
      score += WEIGHTS.example;
      evidence.push(`"${token}" in an example`);
      continue;
    }
    if (nameTokens.has(token)) {
      score += WEIGHTS.nameToken;
      evidence.push(`"${token}" in the name`);
      continue;
    }
    if (token.length >= 4 && capability.tool.toLowerCase().includes(token)) {
      score += WEIGHTS.namePart;
      evidence.push(`"${token}" in the name`);
      continue;
    }
    if (summaryTokens.has(token)) {
      score += WEIGHTS.summary;
      evidence.push(`"${token}" in the summary`);
    }
  }

  if (score === 0) return null;
  // De-duplicate the evidence lines; a token can hit more than one example.
  const why = [...new Set(evidence)].slice(0, 3).join('; ');
  return { capability, score, why };
}

/**
 * Rank the whole catalog against an intent.
 *
 * Ties break on the shorter tool name, then alphabetically. That is not
 * arbitrary: a shorter name is usually the more general capability, and a
 * stable order is what makes a ranking test possible.
 */
export function rankCapabilities(intent: string, capabilities: Capability[], limit = 5): RankedCapability[] {
  const scored: RankedCapability[] = [];
  for (const capability of capabilities) {
    const hit = scoreCapability(intent, capability);
    if (hit) scored.push(hit);
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.capability.tool.length !== b.capability.tool.length) {
      return a.capability.tool.length - b.capability.tool.length;
    }
    return a.capability.tool.localeCompare(b.capability.tool);
  });
  return scored.slice(0, Math.max(1, limit));
}

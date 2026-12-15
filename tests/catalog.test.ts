/**
 * The catalog and `discover` (v4 M1).
 *
 * Two halves, tested differently on purpose.
 *
 * The **pure half** — descriptors, tokenising, scoring, arg inference — is
 * driven with fixtures, so each rule is asserted against an input a test owns.
 *
 * The **integration half** spawns the real server with `SPOTIFY_MCP_V4_DISCOVER`
 * and calls `discover` for the six ambiguity traps from the v4 plan. That is
 * the only assertion that can catch the failure this milestone exists to
 * prevent: a ranking that looks right in a unit test and puts the wrong tool
 * first on a real registry. No Spotify traffic is involved — `discover` reads
 * the local registry and issues no request.
 *
 * The red-proof pattern from AGENTS.md §6 applies here too: the trap assertion
 * is written against the real catalog, so deleting an example from
 * `descriptors.ts` makes it fail rather than making it quietly weaker.
 */
import './helpers/hermetic.js';

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import {
  COST_OVERRIDES,
  EXAMPLES,
  costFor,
  examplesFor,
  firstSentence,
  stripDecisionGuide,
  summarise,
} from '../src/catalog/descriptors.js';
import { singularise, tokenise, rankCapabilities, scoreCapability, WEIGHTS } from '../src/catalog/rank.js';
import { buildCatalog, capabilityFrom, coverageNote, primitiveFor } from '../src/catalog/index.js';
import { asMatch, discoverEnabled, inferArgs, needsFor } from '../src/tools/discover.js';
import { hermeticServerEnv, StdioJsonRpcChild } from './helpers/stdio-child.js';
import { armFileDeadline } from './helpers/file-deadline.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Every child this file spawns, so the whole-file deadline can reap them.
 *
 * `tests/file-deadline.test.ts` fails any test file that spawns a child without
 * arming this: a child whose tree still holds an inherited stdio write end
 * keeps the loop undrainable, and the run is then killed by `timeout-minutes`
 * with nothing in the log. Two children are spawned below (flag on and flag
 * off), so both are registered rather than the first one only.
 */
const spawned: StdioJsonRpcChild[] = [];

armFileDeadline({
  label: 'tests/catalog.test.ts',
  budgetMs: 3 * 60_000,
  children: () => spawned,
});

/** Spawn a server from source with a hermetic env, tracking it for the deadline. */
function spawnServer(env: Record<string, string>, label: string): StdioJsonRpcChild {
  const child = StdioJsonRpcChild.spawn({
    label,
    command: 'node',
    args: ['--import', 'tsx/esm', 'src/index.ts'],
    cwd: ROOT,
    env: hermeticServerEnv(env, label).env,
  });
  spawned.push(child);
  return child;
}

/** A capability with the fields a ranking reads, and nothing else. */
function capability(overrides: Partial<Parameters<typeof capabilityFrom>[0]> & Record<string, unknown> = {}) {
  return capabilityFrom({
    name: 'search',
    description: 'Search Spotify for tracks. Decision guide: use search_deep for more.',
    inputSchema: z.object({ query: z.string().describe('what to search for'), limit: z.number().default(20) }),
    ...overrides,
  });
}

describe('descriptors', () => {
  it('cuts a decision guide off a description and keeps the sentence before it', () => {
    const text = 'Search the catalog. Decision guide: use search_deep for more results.';
    assert.equal(stripDecisionGuide(text), 'Search the catalog.');
  });

  it('keeps a sentence whose own words contain "prefer", because only a sentence START is a marker', () => {
    const text = 'Returns tracks you prefer. Prefer search_deep when paging.';
    assert.equal(stripDecisionGuide(text), 'Returns tracks you prefer.');
  });

  it('returns an empty summary when a description is nothing but a decision guide', () => {
    // Never returns the guide it just refused to include: the whole point is
    // that this text is what v4 exists to stop paying for.
    assert.equal(stripDecisionGuide('Decision guide: use the other one.'), '');
  });

  it('caps a summary on a word boundary rather than mid-word', () => {
    const long = `${'word '.repeat(40)}end.`;
    const sentence = firstSentence(long);
    assert.ok(sentence.length <= 121, `summary was ${sentence.length} chars`);
    assert.ok(!/\bwor…$/.test(sentence), 'must not cut mid-word');
  });

  it('prefers a curated summary over the description', () => {
    const derived = summarise('anything_else', 'Raw first sentence here. Second one.');
    assert.equal(derived, 'Raw first sentence here.');
    assert.match(summarise('whats_new', 'Decision guide: nope.'), /Releases and episodes/);
  });

  it('gives every curated example a non-empty string, and every example a string key', () => {
    for (const [tool, examples] of Object.entries(EXAMPLES)) {
      assert.equal(typeof tool, 'string');
      assert.ok(examples.length > 0, `${tool} has no examples`);
      for (const example of examples) assert.ok(example.trim().length > 0, `${tool} has a blank example`);
    }
  });

  it('reserves a fan-out cost only for tools that declare one', () => {
    // A cost figure that claims 1 for a tool issuing 12 would make the number an
    // agent reads a lie on exactly the tools where cost matters.
    assert.ok((COST_OVERRIDES.whats_new ?? 0) > 1);
    assert.equal(costFor('search'), 1);
    assert.equal(examplesFor('search').length > 0, true);
  });
});

describe('ranking', () => {
  it('singularises only the plural forms this vocabulary uses', () => {
    assert.equal(singularise('playlists'), 'playlist');
    assert.equal(singularise('tracks'), 'track');
    assert.equal(singularise('genres'), 'genre');
    assert.equal(singularise('bodies'), 'body');
    assert.equal(singularise('glass'), 'glass');
    assert.equal(singularise('bus'), 'bus');
  });

  it('drops stopwords and one-character tokens', () => {
    assert.deepEqual(tokenise('what is in my playlist'), ['playlist']);
    assert.deepEqual(tokenise('a I x'), []);
  });

  it('scores a curated example above the same word in a name', () => {
    const withExample = capability({ name: 'whats_new', description: 'New releases.' });
    const without = capability({ name: 'new_thing', description: 'New releases.' });
    const a = scoreCapability("what's new", { ...withExample, examples: ["what's new"] });
    const b = scoreCapability("what's new", { ...without, examples: [] });
    assert.ok(a && b);
    assert.ok(a.score > b.score, 'an example phrase must outrank a name token');

    // The exact-phrase weight is the one that does it, not the field order.
    assert.ok(a.score >= WEIGHTS.examplePhrase);
  });

  it('returns null when nothing matched, so an empty query cannot rank the catalog', () => {
    const cap = capability();
    assert.equal(scoreCapability('zzzz qqqq', cap), null);
    assert.equal(scoreCapability('', cap), null);
    assert.equal(scoreCapability('   ', cap), null);
  });

  it('breaks ties on the shorter name, then alphabetically', () => {
    const long = { ...capability({ name: 'search' }), examples: [] };
    const short = { ...capability({ name: 'find' }), examples: [] };
    const ranked = rankCapabilities('playlist', [
      { ...long, tool: 'search_saved_playlists_forever' },
      { ...short, tool: 'find' },
    ].map((entry) => ({ ...entry, examples: ['playlist'] })));
    assert.equal(ranked.length, 2);
    assert.equal(ranked[0].capability.tool, 'find');
  });

  it('honours the limit and never returns more', () => {
    const caps = ['a_playlist', 'b_playlist', 'c_playlist'].map((name) => ({
      ...capability({ name }),
      examples: ['playlist'],
    }));
    assert.equal(rankCapabilities('playlist', caps, 2).length, 2);
  });
});

describe('capability derivation', () => {
  it('reads required arguments from the FINAL input schema, not the raw shape', () => {
    // The bug this guards: the registry holds a zod object, and reading
    // `required` off it directly reports `[]` for a tool that requires `query`,
    // so `needs` came back empty and the agent learned nothing.
    const cap = capability();
    assert.deepEqual(cap.required, ['query']);
  });

  it('carries a schema default but does not demand an argument that has one', () => {
    const cap = capability({
      inputSchema: z.object({ name: z.string(), public: z.boolean().default(false) }),
    });
    assert.deepEqual(cap.defaults, { public: false });
    assert.deepEqual(cap.required, ['name']);
  });

  it('never carries response_format, but always carries a declared dry_run', () => {
    const cap = capability({
      inputSchema: z.object({
        name: z.string(),
        dry_run: z.boolean().default(true),
        response_format: z.enum(['concise', 'json']).default('concise'),
      }),
    });
    assert.equal('response_format' in cap.defaults, false);
    assert.equal(cap.defaults.dry_run, true);
  });

  it('takes read-only from the annotation classifier, never from the name', () => {
    // `call_tool` is named like a dispatcher and is annotated as a write; a
    // name-based rule would call it a read and offer it in read-only mode.
    assert.equal(capabilityFrom({ name: 'search', description: '' }).readOnly, true);
    assert.equal(capabilityFrom({ name: 'call_tool', description: '' }).readOnly, false);
  });

  it('maps a primitive provisionally, and never calls a write a read primitive', () => {
    assert.equal(primitiveFor('search_deep', true), 'search');
    assert.equal(primitiveFor('library_genre_report', true), 'report');
    assert.equal(primitiveFor('get_saved_tracks', true), 'read');
    assert.equal(primitiveFor('play', false), 'playback');
    assert.equal(primitiveFor('create_playlist', false), 'write');
    assert.equal(primitiveFor('add_to_queue', false), 'playback');
    assert.equal(primitiveFor('set_volume', false), 'playback');
  });

  it('files the noun-first shaped reads under report, not write', () => {
    // v4 §1.3: the four shaped-read suffixes are always a read. Before the
    // annotation fix these had readOnlyHint undefined, so the provisional
    // mapping sent 30+ report-family tools to `write` and discover's
    // primitive=report filter missed them.
    assert.equal(primitiveFor('album_duration_report', true), 'report');
    assert.equal(primitiveFor('saved_shows_publisher_census', true), 'report');
    assert.equal(primitiveFor('snapshot_integrity_report', true), 'report');
    assert.equal(primitiveFor('volume_report', true), 'report');
  });

  it('drops nameless and duplicate rows instead of cataloguing them', () => {
    const catalog = buildCatalog([
      { name: 'search', description: 'a' },
      { name: 'search', description: 'b' },
      { name: '', description: 'c' },
    ]);
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0].tool, 'search');
  });

  it('counts coverage honestly when the registry is unreadable', () => {
    assert.match(coverageNote([], 0), /could not be read/);
    assert.match(coverageNote([capability()], 1), /all 1 tools|all 1 registered/i);
  });
});

describe('discover: arguments', () => {
  it('lifts a quoted phrase into query when the schema has one', () => {
    const cap = capability();
    assert.deepEqual(inferArgs("find me 'Daft Punk' tracks", cap), { query: 'Daft Punk', limit: 20 });
  });

  it('lifts a name after the word "called"', () => {
    const cap = capability({
      name: 'create_playlist',
      description: '',
      inputSchema: z.object({ name: z.string() }),
    });
    assert.deepEqual(inferArgs('make a playlist called Sunday Morning', cap), { name: 'Sunday Morning' });
  });

  it('invents nothing when the intent carries no value for a required argument', () => {
    const cap = capability();
    assert.deepEqual(inferArgs('find me some music', cap), { limit: 20 });
    assert.deepEqual(needsFor(cap, { limit: 20 }), ['query']);
  });

  it('reports what is still missing, so a half-specified intent is visible in one response', () => {
    const cap = capability({
      name: 'add_to_playlist',
      description: '',
      inputSchema: z.object({ playlist_id: z.string(), uris: z.array(z.string()) }),
    });
    const match = asMatch(cap, 'add this to my playlist', 'test');
    assert.deepEqual(match.needs, ['playlist_id', 'uris']);
    assert.equal(match.read_only, false);
    assert.equal(match.cost.requests, 1);
  });

  it('is off unless the flag is truthy', () => {
    // The literal name is used here on purpose: `tests/env-var-truth.test.ts`
    // requires the source to READ the variable it advertises, and a test that
    // went through the constant would not prove the read exists.
    assert.equal(discoverEnabled({}), false);
    assert.equal(discoverEnabled({ SPOTIFY_MCP_V4_DISCOVER: '0' }), false);
    assert.equal(discoverEnabled({ SPOTIFY_MCP_V4_DISCOVER: 'off' }), false);
    assert.equal(discoverEnabled({ SPOTIFY_MCP_V4_DISCOVER: '1' }), true);
    assert.equal(discoverEnabled({ SPOTIFY_MCP_V4_DISCOVER: 'true' }), true);
  });
});

describe('discover over the real registry', () => {
  /**
   * One spawned server for the whole block, started from SOURCE with the
   * hermetic environment `tool.surface.test.ts` uses, so `discover` is exercised
   * against the registry a real session builds — and so the test needs neither a
   * Spotify token nor a network. `discover` reads the local registry and issues
   * no request.
   */
  const child = spawnServer({ SPOTIFY_MCP_V4_DISCOVER: '1' }, 'catalog-test');

  after(async () => {
    await child.dispose();
  });

  /** Ranked tool names for an intent, from the live catalog. */
  async function discoverTools(intent: string, limit = 3): Promise<string[]> {
    const response = await child.request('tools/call', { name: 'discover', arguments: { intent, limit } });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const payload = response.result?.structuredContent as { matches?: Array<{ tool: string }> } | undefined;
    return (payload?.matches ?? []).map((match) => match.tool);
  }

  it('registers discover when the flag is on, and only then', async () => {
    await child.initialize('catalog-test');
    const names = await child.toolNames();
    assert.ok(names.includes('discover'), 'the flag was set, so discover must be registered');
  });

  it('puts the plan\'s six traps in first place, or ties them at the top', async () => {
    // The expected answer for each trap, as the v4 plan names it. A trap that
    // ranks below an unrelated tool is the failure this milestone exists to
    // prevent, so each expectation is asserted against the REAL ranking.
    const cases: Array<[string, string[]]> = [
      ["what's new", ['whats_new']],
      ["what's my top stuff", ['search_history_stats', 'history_search']],
      ['what am I into', ['library_genre_report', 'following_analytics', 'search_history_stats']],
      ['clean up the duplicates', ['find_duplicates_in_playlist', 'clean_all_playlists', 'remove_duplicate_playlist_items', 'find_duplicate_saved_tracks']],
      ['queue some podcasts', ['plan_podcast_session', 'start_podcast_session', 'add_to_queue', 'get_saved_episodes']],
      ['find that album', ['search', 'search_saved_albums', 'get_saved_albums']],
    ];
    for (const [intent, expected] of cases) {
      const top = await discoverTools(intent, 3);
      assert.ok(top.length > 0, `no matches at all for "${intent}"`);
      assert.ok(
        expected.includes(top[0]),
        `"${intent}" ranked ${top.join(', ')}; expected one of ${expected.join(', ')} first`,
      );
    }
  });

  it('returns arguments, not just a name, when the intent carries a value', async () => {
    const response = await child.request('tools/call', {
      name: 'discover',
      arguments: { intent: "find me 'Daft Punk'", limit: 1 },
    });
    const payload = response.result?.structuredContent as {
      matches?: Array<{ tool: string; args: Record<string, unknown>; needs: string[] }>;
    };
    const first = payload.matches?.[0];
    assert.ok(first, 'no match');
    assert.equal(first.tool, 'search');
    assert.equal(first.args.query, 'Daft Punk');
    assert.deepEqual(first.needs, [], 'a query was supplied, so nothing is missing');
  });

  it('costs nothing in a session that did not ask for it', async () => {
    const off = spawnServer({}, 'catalog-test-off');
    try {
      await off.initialize('catalog-test-off');
      const names = await off.toolNames();
      assert.equal(names.includes('discover'), false, 'discover must be absent when the flag is off');
    } finally {
      await off.dispose();
    }
  });
});

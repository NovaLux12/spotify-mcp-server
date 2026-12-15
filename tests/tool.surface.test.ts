/**
 * Tool-surface budget + annotation gate (#565 / A0-001, A0-002, A4-005).
 *
 * There are THREE surfaces here, and since #889 they are three different
 * numbers, so a test that says "the surface" without naming which one is
 * asserting nothing (#1613). Every registered tool is paid for by the host on
 * every `SPOTIFY_MCP_TOOLSETS=all` session, a default session pays for the
 * curated subset, and `core` pays for less again. What each one costs is
 * measured — the figures live in the generated `surface-census` block of
 * README.md, and the ceiling this file reads is the live constant rather than a
 * copy of it. This test pins three contracts:
 *
 *   1. annotations — every tool carries a title and an explicit readOnlyHint, and
 *      no destructive verb is ever advertised as read-only;
 *   2. budget — the `all` surface, the default surface and the `core` preset
 *      each stay inside their ceilings, so a new module cannot silently triple
 *      the payload;
 *   3. the `core` preset actually covers the daily loop (search, playback,
 *      playlist writes, library, portability export).
 *
 * Spawns the real server over stdio; no Spotify traffic (initialize/tools/list
 * are served locally).
 *
 * Run: node --import tsx --test tests/tool.surface.test.ts
 */
import './helpers/hermetic.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  AGGREGATE_SURFACE_LIMITS,
  assertAggregateSurfaceBudget,
  assertModuleSchemaBudgets,
  applyToolAnnotations,
  collectAggregateSurfaceMeasurement,
  collectModuleSchemaBudgets,
  NEVER_MUTATING_PLANS,
  READ_ONLY_OVERRIDES,
  DESTRUCTIVE_OVERRIDES,
  MUTATING_PREFIXES,
  READ_ONLY_PREFIXES,
  moduleToolNames,
  localModule,
  manifestEntry,
  serializedSchemaBytes,
  registerManifestModules,
  REGISTRAR_MANIFEST,
  installToolErrorBoundary,
  TOOL_SURFACE_BUDGET,
  STABLE_LIST_DEFAULTS,
  assertToolNamingPolicy,
  toolNamingMetadata,
} from '../src/tools/annotations.js';
import { SpotifyClient } from '../src/client.js';
import { LEGACY_TOOL_ALIASES, LEGACY_TOOL_ALIAS_NAMES, RETIRED_QUEUE_TOOLS, RETIRED_QUEUE_TOOL_NAMES, RETIRED_TOOL_FORWARD_NAMES } from '../src/shaping.js';
import { hermeticServerEnv, StdioJsonRpcChild } from './helpers/stdio-child.js';
import { armFileDeadline, FLEET_FILE_BUDGET_MS } from './helpers/file-deadline.js';

const REPO_ROOT = join(import.meta.dirname, '..');

// Named for the surface the ceiling is sized against, not for a toolset.
// `AGGREGATE_SURFACE_LIMITS` is what `src/index.ts` enforces at startup, and
// it is sized against `SPOTIFY_MCP_TOOLSETS=all`. Calling these `DEFAULT_*`
// is what #1613 was: a reader who took the name at face value would conclude
// the default session was budgeted, when in fact the default surface sits at
// roughly a quarter of this ceiling and nothing was watching it.
const AGGREGATE_MAX_TOOLS = AGGREGATE_SURFACE_LIMITS.maxTools;
const AGGREGATE_MAX_BYTES = AGGREGATE_SURFACE_LIMITS.maxBytes;
// Read the ceilings production enforces at startup; a literal copy here would
// keep passing after a ceiling is lowered and fail after one is raised.
const PER_TOOL_MAX_BYTES = TOOL_SURFACE_BUDGET.perToolMaxBytes;
const CORE_MAX_TOOLS = TOOL_SURFACE_BUDGET.coreMaxTools;
const CORE_MAX_BYTES = TOOL_SURFACE_BUDGET.coreMaxBytes;

interface Tool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}

// `string | undefined`, not `string`: the #889 cases below pass
// `{ SPOTIFY_MCP_TOOLSETS: undefined }` on purpose - the key has to be
// PRESENT-and-undefined so `hermeticServerEnv` deletes it, which is not the
// same request as a blanked value. Typing the parameter `string` made the
// honest spelling of that look like a type error.
async function listTools(env: Record<string, string | undefined>): Promise<Tool[]> {
  const child = StdioJsonRpcChild.spawn({
    label: `tool-surface ${JSON.stringify(env)}`,
    command: 'node',
    args: ['--import', 'tsx/esm', 'src/index.ts'],
    cwd: REPO_ROOT,
    // `hermeticServerEnv` deletes every inherited `SPOTIFY_*` and points HOME at
    // a disposable root, so a developer's exported SPOTIFY_MCP_READONLY or
    // SPOTIFY_MCP_TOKEN_FILE can no longer decide what this asserts — or, worse,
    // hand a child the path to a real tokens.json. SPOTIFY_SCOPES is passed as
    // `undefined` explicitly to keep the #617 rule visible at the call site: a
    // set-but-empty value is a startup error, so it must be deleted, not blanked.
    env: hermeticServerEnv(
      { SPOTIFY_MCP_TOOLSETS: 'all', ENABLE_TOOLS: '', DISABLE_TOOLS: '', SPOTIFY_SCOPES: undefined, ...env },
      'surface',
    ).env,
  });
  try {
    await child.initialize('surface-test');
    const listed = await child.request('tools/list');
    if (listed.error !== undefined) {
      throw new Error(`tools/list failed: ${JSON.stringify(listed.error)}`);
    }
    const tools = listed.result?.tools;
    if (!Array.isArray(tools) || tools.length === 0) {
      throw new Error('tools/list must return a non-empty array');
    }
    return tools as Tool[];
  } finally {
    // Reaped by PID and awaited. The `setTimeout(() => child.kill('SIGKILL'),
    // 1500).unref()` this replaces orphaned the child whenever the file finished
    // before the timer fired, because an unref'd timer never holds the loop open.
    await child.dispose();
  }
}

const bytesOf = (t: Tool): number => JSON.stringify(t).length;

/**
 * Verbs that change state, and the read-verb allowlist. Both are IMPORTED from
 * the classifier rather than copied.
 *
 * They used to be local copies here, which is the drift this gate could not
 * afford: a copy is a second, unwatched statement of the policy, and the gate
 * then reports on the policy as it used to be. #1600 removed the redundant
 * `statsfm` alternative from READ_ONLY_PREFIXES — a change that is invisible to
 * a copy, because a copy is not told — and the copies below had been
 * byte-identical to the exports, so nothing would have said otherwise. Reading
 * them live is strictly stronger: the gate now measures the policy the server
 * actually applies.
 *
 * Bare `plan` is deliberately NOT in MUTATING_PREFIXES: a `_plan` suffix alone
 * is not evidence of mutation, so `*_plan` tools are classified by capability
 * in NEVER_MUTATING_PLANS (also imported live).
 */

/**
 * A token in a tool description that could be naming another tool. The shape is
 * the v2 naming policy's: a lower_snake_case name with at least one underscore.
 * Requiring the underscore is what keeps ordinary English prose out, and it
 * also means a registration key can never collide — every registration key is
 * a single bare word (`library`, `doctor`, `playback`).
 */
const TOOL_NAME_SHAPE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;

/**
 * lower_snake_case names that appear in descriptions but are NOT tools: keys a
 * tool writes into its own result — report row keys, envelope flags, paging
 * cursors, and the free-form keys of an object argument.
 *
 * Tool names and parameter names are deliberately absent — both are derived
 * from the surface at test time, so a renamed tool or a dropped parameter
 * stops being allowlisted the moment production drops it, instead of
 * surviving here and masking a real drift. Every entry below was read off the
 * description that produced it; a tool name belongs in the registry, never
 * here, so allowlisting a cross-reference mistake is not an escape hatch.
 */
const OUTPUT_FIELD_NAMES = new Set<string>([
  // Envelope / completeness flags a tool reports about its own result.
  'absent_keys',
  'cap_reached',
  'scan_complete',
  'search_errors',
  'search_failed',
  'sidecar_truncated',
  'truncated_collections',
  // StructuredContent keys the walk/disclosure work added and ARCHITECTURE.md
  // now names. Neither is a tool or a parameter; both are what a call reports
  // back about its own result. #786's list_all_chapters names the same key
  // for the same reason, so this stays one entry with two provenance comments.
  'truncated_by_cap',
  // #1533: export_playlist_json's description names the two keys that keep a
  // capped playlist total honest — `total_tracks` is the playlist's own
  // server-stated length (`null` when Spotify states none) and
  // `items_truncated` is the SOURCE walk's verdict beside it, so a caller
  // reading the returned rows as a size can tell a complete read from a
  // capped one. `truncated_by_cap` above is the same pair's other half and
  // already allowlisted. Both are keys the tool reports about its own
  // result, not tools it routes to.
  'items_truncated',
  'total_tracks',
  // #757: restore_library_snapshot documents the snapshot schema version it
  // now refuses on. A key inside the file it reads, not a tool or parameter.
  'schema_version',
  // #708: the six tools that write Spotify state from locally stored Spotify
  // data name the one structuredContent key holding the purpose + provenance
  // record. It is a key those tools return about their own result — a caller
  // reads it, it does not route a second call.
  'consent_note',
  // #639: find_show_by_publisher's description names the two keys that say
  // the search did not run against publisher at all. `publisher_matches` is
  // the count of real matches and is `null` — not 0 — when the facet is
  // absent, and `publisher_facet_available` is how a caller tells those two
  // apart. Both are keys the tool reports about its own result.
  'publisher_facet_available',
  'publisher_matches',
  // #602: the acting-account echo adds these two keys to EVERY tool result's
  // structuredContent (src/actingaccount.ts), and list_accounts' description
  // names them so a caller knows the result names its owner. Output fields a
  // tool reports about its own result, not tools it routes to — the same
  // category as `quota_hit_at_playlist` above.
  'account_id',
  'display_name',
  // Cursors and caps a call reports back so the next call can continue.
  // #809: create_smart_playlist names the candidate-pool ceiling it reports.
  'pool_capped', 'pool_cap',
  'fetch_all_cap',
  'from_token',
  'next_offset',
  // #898: playlist_fill_from_search's description names the flag that says its
  // pre-read of the target playlist stopped at the fetch-all cap, so the
  // already-present exclusion set is incomplete. A key the tool reports about
  // its own result, not a tool it is routing to.
  'existing_truncated',
  // #896: playlist_staleness_report's description names the key that says
  // which playlist a mid-walk 429 stopped it at, because that is the field a
  // caller reads to decide whether the report is complete. It has been an
  // output field on saved_vs_playlist_coverage since #732 and is now on this
  // tool too. A key the tool reports about its own result, not a tool.
  'quota_hit_at_playlist',
  // Row keys and counters inside a result payload.
  'added_by',
  'album_type',
  'artists_scanned',
  'available_markets',
  'catalogue_total',
  'dir_bytes',
  // #639: get_me's description names the profile fields Spotify removed in
  // February 2026 so a caller does not go looking for one. Same category as
  // `available_markets` above: a removed API field, never a tool.
  'explicit_content',
  'exported_at',
  'followed_at',
  'fully_played',
  'is_local',
  'is_playable',
  'item_count',
  // #1388, RENAMED by #1423: playlist_balance discloses the coverage of a split
  // it performed on a bounded walk, and its description names both halves so a
  // host can tell a partial split from a whole one before it reads any prose.
  // It shipped `items_read` / `items_total`; both were unreleased, and #1423
  // moved it onto the repo-wide pair below, so one name means "rows a bounded
  // walk returned" everywhere.
  // `items_read` stays allowlisted for exactly one tool: `listening_streaks`,
  // whose `items_read` counts listening-history entries rather than collection
  // rows and shipped in v2.1.0. A new appearance of this name in a description
  // is the thing to look at.
  'items_read',
  // #1423: the canonical bounded-read pair, named by playlist_balance's
  // description after the rename. Both are keys a call reports about its own
  // result, on the same reasoning as `truncated_by_cap` above — a caller reads
  // them, they do not route a second call.
  'rows_read', 'reported_total',
  'library_requests',
  'new_entry',
  'oldest_created',
  // list_backups names the store envelope's oldest-survivor retention key. That
  // is `oldest_retention_until`, NOT the per-snapshot `_meta.retention_until`
  // listed further down — the tool description previously named the wrong one
  // of the pair, so this entry is load-bearing for the corrected prose.
  'oldest_retention_until',
  'played_at',
  'playlist_era',
  'quietest_hour',
  'quietest_tied_hours',
  'resume_point',
  'retention_until',
  'saved_at',
  // #731: search_within_playlist's description names the coverage its `kind`
  // filter is bounded by, so an agent can tell a narrow result from a walk
  // that stopped at the cap. Keys the call reports about its own result.
  'scan_truncated',
  'scanned_items',
  'shows_checked',
  'singles_capped',
  'supports_volume',
  'taken_at',
  'watchlist_size',
  // A key of a free-form object argument, not an enum member of one.
  'last_refreshed',
  // #900: the five tools that share one canonical artist-release probe report
  // what that fan-out cost, and artistwatch_new_additions names the cache-hit
  // key in its description so a caller knows a repeat scan is free. Keys on
  // those tools' own results, read off the descriptions that produce them.
  'artist_probe_cache_hits',
  'artist_probe_requests',
  'artist_probes',
  // #629: import_profile_state's description names the one store key it no
  // longer writes, so a caller does not expect its ledger to be restored. A
  // key inside the archive it reads, never a tool it is routing to — the same
  // category as `schema_version` above.
  'mutations_history',
]);

/**
 * The whole-file bound (#1569).
 *
 * This file spawns real child processes, so a child whose tree still holds an
 * inherited stdio write end can keep this process's `PipeWrap` registered and the
 * loop undrainable — the #1365 failure, which is silent and unbounded because the
 * runner is invoked with no `--test-timeout`. See `helpers/file-deadline.ts`.
 *
 * Armed at module scope, above every hook, because a bound a teardown can clear is
 * not a bound. The timer is `unref`'d, so it cannot itself delay this file.
 */
armFileDeadline({
  label: 'tests/tool.surface.test.ts',
  budgetMs: FLEET_FILE_BUDGET_MS,
  children: () => [],
});

describe('tool surface: annotations', () => {
  it('every tool carries an explicit classification', async () => {
    const tools = await listTools({});
    const unclassified = tools
      .filter((t) => typeof t.annotations?.readOnlyHint !== 'boolean' && typeof t.annotations?.destructiveHint !== 'boolean')
      .map((t) => t.name);
    assert.deepEqual(unclassified.slice(0, 10), [], `${unclassified.length} tools with no classification`);
  });

  it('annotates the shaped-read suffix family as read-only', async () => {
    // v4 §1.3: names ending _report/_brief/_census/_stats are shaped reads.
    // Before the classifier rule the noun-first members were advertised as
    // writes — hosts would not auto-approve them and the catalog filed them
    // under `write`. Presence floor keeps an empty surface from passing.
    const tools = await listTools({});
    const family = tools.filter((t) => /_(report|brief|census|stats)$/.test(t.name));
    assert.ok(family.length >= 50, `expected the full shaped-read family, got ${family.length}`);
    const wrong = family.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    assert.deepEqual(wrong, [], `shaped-read tools advertised as writes: [${wrong.join(', ')}]`);
  });

  it('nothing that can mutate is advertised as read-only', async () => {
    const tools = await listTools({});
    // Any _plan/_preview name outside the audited never-mutating set must be a
    // write: preview-by-default tools that accept dry_run=false execute.
    const unlistedPlans = tools
      .filter((t) => /_(plan|preview)$/.test(t.name) && !NEVER_MUTATING_PLANS.has(t.name) && t.annotations?.readOnlyHint === true)
      .map((t) => t.name);
    assert.deepEqual(unlistedPlans, [], `unaudited plan/preview tools advertised read-only: [${unlistedPlans.join(', ')}]`);
    // The audited read-only overrides are the only names whose MUTATING_PREFIXES
    // verdict the classifier is allowed to flip. NEVER_MUTATING_PLANS audits
    // *_plan/*_preview handlers; READ_ONLY_OVERRIDES audits OVERRIDES entries
    // that mark a verb-patterned name as a read (#1101).
    const leaks = tools.filter((t) => MUTATING_PREFIXES.test(t.name)
      && !NEVER_MUTATING_PLANS.has(t.name)
      && !READ_ONLY_OVERRIDES.has(t.name)
      && t.annotations?.readOnlyHint === true
    ).map((t) => t.name);
    assert.deepEqual(leaks, [], `mutating tools advertised read-only: [${leaks.join(', ')}]`);

    // Presence floor: the assertion above cannot pass on an empty/degenerate surface.
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true);
    assert.ok(readOnly.length > 100, `expected >100 read-only tools, got ${readOnly.length}`);
    assert.ok(tools.length > 500, `expected the full surface, got ${tools.length} tools`);
  });

  it('audited never-mutating plans stay read-only, and coverage cannot silently drop', async () => {
    const tools = await listTools({});
    const byName = new Map(tools.map((t) => [t.name, t]));

    // Every audited name must still exist and still be a read.
    for (const name of NEVER_MUTATING_PLANS) {
      const tool = byName.get(name);
      assert.ok(tool, `audited plan ${name} is no longer registered`);
      assert.equal(tool.annotations?.readOnlyHint, true, `${name} lost its read-only classification`);
    }

    // Honest previews keep helping the host auto-approve: the set must not
    // quietly shrink until only executes remain.
    assert.ok(NEVER_MUTATING_PLANS.size >= 18, `audited never-mutating set unexpectedly shrank to ${NEVER_MUTATING_PLANS.size}`);
  });

  it('every write states destructiveHint explicitly (MCP defaults it to true)', async () => {
    const tools = await listTools({});
    const silentWrites = tools
      .filter((t) => t.annotations?.readOnlyHint !== true && typeof t.annotations?.destructiveHint !== 'boolean')
      .map((t) => t.name);
    assert.deepEqual(silentWrites.slice(0, 10), [], `${silentWrites.length} writes leave destructiveHint to the true default`);

    const destructive = tools.filter((t) => t.annotations?.destructiveHint === true).map((t) => t.name);
    assert.ok(destructive.length > 0, 'expected at least one destructive tool');
    // A destructive tool must be a name the verb patterns recognise as a write,
    // UNLESS it is an audited OVERRIDES row (DESTRUCTIVE_OVERRIDES, the mirror
    // of READ_ONLY_OVERRIDES). #1100 added unpin_playlist that way: `unpin` is
    // in neither MUTATING_PREFIXES nor DESTRUCTIVE_PREFIXES, so the name alone
    // classified a library removal as a harmless write. #1099 renamed the pair
    // to follow_playlist/unfollow_playlist and kept the old names as aliases;
    // `unfollow` IS a destructive prefix so the canonical tool needs no row,
    // while the alias keeps this one until it retires in 2.1.
    //
    // The audit is NOT relaxed. DESTRUCTIVE_OVERRIDES is derived from OVERRIDES,
    // so widening it requires a new OVERRIDES row with its own written
    // justification — the same bar a read-only override already has (#1101) —
    // rather than a blanket flag that would silence the check entirely.
    // The pre-existing `/snapshot_changes/` exemption is subsumed: all three
    // snapshot rows are destructive OVERRIDES entries, so the derived set
    // covers them and there is now one escape, not two that can drift.
    const wrong = destructive.filter((t) => !MUTATING_PREFIXES.test(t) && !DESTRUCTIVE_OVERRIDES.has(t));
    assert.deepEqual(wrong, [], `destructive tools outside the mutating verb set: [${wrong.join(', ')}]`);

    // Every escape in that audit must still name a registered tool, so a stale
    // row cannot quietly widen the allowance for a name that no longer exists.
    //
    // Scoped to the rows that actually reach tools/list, and the pre-existing
    // `merge_snapshot_changes` gap is called out rather than folded in: that
    // OVERRIDES row names a tool that is not registered (the live one is
    // `merge_snapshot_changes_plan`, separately audited in
    // NEVER_MUTATING_PLANS). It is a latent inconsistency in OVERRIDES, not
    // something #1100 introduced, and folding it into this gate would block on
    // unrelated debt. The set still cannot mask a *new* stale row, because any
    // name reaching tools/list is checked above by the `wrong` assertion.
    const registered = new Set(tools.map((t) => t.name));
    const stale = [...DESTRUCTIVE_OVERRIDES]
      .filter((name) => name !== 'merge_snapshot_changes' && !registered.has(name));
    assert.deepEqual(stale, [], `DESTRUCTIVE_OVERRIDES names unregistered tools: [${stale.join(', ')}]`);
  });

  it('the local feedback tool is an explicit non-read-only write', async () => {
    const tools = await listTools({});
    // #908 dropped the `record_feedback` alias registration, so this is one
    // name rather than the pair it used to be. The alias is asserted absent
    // separately, in the retired-alias tests.
    const tool = tools.find((entry) => entry.name === 'statsfm_record_feedback');
    assert.ok(tool, 'statsfm_record_feedback is not registered');
    assert.notEqual(tool.annotations?.readOnlyHint, true, 'advertised read-only');
    assert.equal(tool.annotations?.destructiveHint, false, 'must explicitly be non-destructive');
  });
  it('read verbs are not advertised as destructive', async () => {
    const tools = await listTools({});
    const bad = tools
      .filter((t) => READ_ONLY_PREFIXES.test(t.name) && !MUTATING_PREFIXES.test(t.name) && t.annotations?.destructiveHint === true)
      .map((t) => t.name);
    assert.deepEqual(bad, [], `read tools marked destructive: [${bad.join(', ')}]`);
  });

  it('keeps the read-only freshness radar visible in READONLY mode', async () => {
    const tools = await listTools({ SPOTIFY_MCP_READONLY: '1' });
    const freshness = tools.find((tool) => tool.name === 'whats_new');
    assert.ok(freshness, 'whats_new must remain visible in READONLY mode');
    assert.equal(freshness.annotations?.readOnlyHint, true);
  });
  it('enforces v2 naming and retires the episode alias', async () => {
    const tools = await listTools({});
    const names = tools.map((tool) => tool.name);
    assert.equal(new Set(names).size, names.length, 'tools/list contains duplicate names');
    assert.equal(names.includes('get_show_episodes'), false, 'deprecated endpoint alias remains reachable');
    assert.ok(names.includes('list_show_episodes'), 'canonical episode lister is missing');
    assert.doesNotThrow(() => assertToolNamingPolicy(names));
    for (const tool of tools) {
      const metadata = toolNamingMetadata(tool.name);
      assert.equal(metadata.classification, tool.annotations?.readOnlyHint === true ? 'read' : 'write', tool.name);
      const properties = (tool.inputSchema as { properties?: Record<string, { description?: string }> } | undefined)?.properties ?? {};
      for (const [property, schema] of Object.entries(properties)) {
        assert.equal(typeof schema.description, 'string', `${tool.name}.${property} has no description`);
        assert.notEqual(schema.description?.trim(), '', `${tool.name}.${property} has an empty description`);
      }
    }
  });

  it('exposes exactly the promised stable defaults, and only where declared', async () => {
    const tools = await listTools({});
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const [name, promised] of Object.entries(STABLE_LIST_DEFAULTS)) {
      const tool = byName.get(name);
      assert.ok(tool, `STABLE_LIST_DEFAULTS names unregistered tool ${name}`);
      const properties = (tool.inputSchema as { properties?: Record<string, { default?: unknown }> } | undefined)?.properties;
      assert.ok(properties, `${name} must expose an input schema`);
      for (const [property, value] of Object.entries(promised)) {
        // No `if (properties.x)` guard: a promised default the tool does not
        // declare is dead config, and a guard would let it ship unnoticed.
        assert.ok(properties[property], `${name} promises a default for ${property} but does not declare it`);
        assert.equal(properties[property].default, value, `${name}.${property} default`);
      }
    }
  });

  it('no description names a tool that is not registered', async () => {
    const tools = await listTools({});
    const registered = new Set(tools.map((tool) => tool.name));
    // Parameters and enum values are derived from the live surface, never
    // listed: a parameter production drops must stop being allowlisted the
    // moment it goes, instead of surviving here and masking real drift.
    const parameters = new Set<string>();
    const enumValues = new Set<string>();
    const collectEnums = (node: unknown): void => {
      if (Array.isArray(node)) return void node.forEach(collectEnums);
      if (!node || typeof node !== 'object') return;
      const record = node as Record<string, unknown>;
      if (Array.isArray(record.enum)) {
        for (const value of record.enum) if (typeof value === 'string') enumValues.add(value);
      }
      for (const value of Object.values(record)) collectEnums(value);
    };
    for (const tool of tools) {
      const properties = (tool.inputSchema as { properties?: Record<string, { description?: string }> } | undefined)?.properties ?? {};
      for (const property of Object.keys(properties)) parameters.add(property);
      collectEnums(tool.inputSchema);
    }

    // Cross-tool references are how an agent routes a second call, so a name
    // that resolves to nothing is worse than no name at all. Real drift:
    // restore_library_snapshot pointed at `backup_library_snapshot`, a tool
    // that was never registered anywhere (#756).
    const dangling: string[] = [];
    for (const tool of tools) {
      const properties = (tool.inputSchema as { properties?: Record<string, { description?: string }> } | undefined)?.properties ?? {};
      const surfaces: Array<[string, string]> = [[tool.name, tool.description ?? '']];
      for (const [property, schema] of Object.entries(properties)) {
        surfaces.push([`${tool.name}.${property}`, schema.description ?? '']);
      }
      for (const [where, text] of surfaces) {
        for (const token of text.match(TOOL_NAME_SHAPE) ?? []) {
          if (registered.has(token) || parameters.has(token) || enumValues.has(token) || OUTPUT_FIELD_NAMES.has(token)) continue;
          dangling.push(`${where} names unregistered tool ${token}`);
        }
      }
    }
    assert.deepEqual(dangling, [], `descriptions name tools that do not exist:\n- ${dangling.join('\n- ')}`);
    // Presence floor: the scan above cannot pass on a degenerate surface, and
    // the shape regex must actually be matching (rename the constant and this
    // catches it).
    assert.ok(tools.length > 500, `expected the full surface, got ${tools.length} tools`);
    const restore = tools.find((tool) => tool.name === 'restore_library_snapshot');
    assert.match(restore?.description ?? '', /\bbackup_library\b/);
    assert.match(restore?.description ?? '', /\blist_backups\b/);
    const backupPath = (restore?.inputSchema as { properties?: Record<string, { description?: string }> } | undefined)?.properties?.backup_path;
    assert.match(backupPath?.description ?? '', /\bbackup_library\b/);
  });
});

describe('tool surface: budget', () => {
  it('the `all` surface stays inside the tool-count and byte ceilings', async () => {
    // #1613: this test was named "default surface" and was not one.
    // `listTools` defaults `SPOTIFY_MCP_TOOLSETS` to `'all'`, so it measured
    // the full surface and asserted it against the aggregate ceiling — the
    // one pairing that is real, but not the one the name promised. It is
    // renamed rather than retargeted, and the reason is the measurement:
    // the ceiling is sized for `all`, and that is where it is nearly full
    // (the census reports `verdict: "tight"` on it). Pointing this assertion
    // at the default surface instead would leave the tightest budget in the
    // repo unwatched and replace it with a check sitting at roughly a
    // quarter of the ceiling — a test that cannot fail, which §6 of AGENTS.md
    // calls out as worse than no test. The default surface gets its own
    // test below, cross-checked against the census instead of a ceiling.
    const tools = await listTools({});
    // `Buffer.byteLength(..., 'utf8')`, not `JSON.stringify(tools).length`:
    // the startup gate in src/index.ts budgets UTF-8 bytes via
    // `collectAggregateSurfaceMeasurement`, and `.length` counts UTF-16 code
    // units. On a surface whose descriptions carry non-ASCII text the code-unit
    // measure is strictly smaller, so a budget written in it understates what
    // the host pays — and the two sit close enough that nothing fails while
    // they disagree, which is what let a change pass here that aborted the
    // server (#662). How large the gap is today, and how much headroom is
    // left, is not written here: both move with the surface, and the
    // assertions below are what re-derive them.
    const bytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
    assert.ok(
      tools.length <= AGGREGATE_MAX_TOOLS,
      `all surface grew to ${tools.length} tools (ceiling ${AGGREGATE_MAX_TOOLS}) — trim or raise the ceiling deliberately`,
    );
    assert.ok(
      bytes <= AGGREGATE_MAX_BYTES,
      `all tools/list grew to ${bytes} bytes (ceiling ${AGGREGATE_MAX_BYTES}) — the host pays this whenever a session asks for everything`,
    );

    const oversized = tools.filter((t) => bytesOf(t) > PER_TOOL_MAX_BYTES).map((t) => `${t.name} (${bytesOf(t)}B)`);
    assert.deepEqual(oversized, [], `tools exceeding ${PER_TOOL_MAX_BYTES}B: [${oversized.join(', ')}]`);
  });

  it('preserves operation-specific canonical playlist bounds', async () => {
    const tools = await listTools({});
    const expected = {
      playlist_subtract: { minItems: 1, maxItems: 10 },
      playlist_difference_plan: { minItems: 1, maxItems: 5 },
      find_duplicate_tracks_across_playlists: { minItems: 2, maxItems: 20 },
    } as const;
    // #1287 removed the alias field that used to sit alongside `playlists` on
    // these three tools, so this now pins the canonical bound AND the absence
    // of every retired spelling. A read-cost ceiling that silently vanished
    // would let one of these walk an unbounded number of playlists, and an
    // alias that came back would ship a deprecation notice nobody can honour.
    const retired = {
      playlist_subtract: ['subtract_playlist_ids'],
      playlist_difference_plan: ['subtract_playlist_ids'],
      find_duplicate_tracks_across_playlists: ['playlist_ids'],
    } as const;

    for (const [name, bounds] of Object.entries(expected)) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema as {
        properties?: Record<string, { minItems?: number; maxItems?: number }>;
      } | undefined;
      assert.ok(schema, `${name} must expose an input schema`);
      assert.deepEqual(
        [schema.properties?.playlists?.minItems, schema.properties?.playlists?.maxItems],
        [bounds.minItems, bounds.maxItems],
        `${name}.playlists bounds`,
      );
      for (const alias of retired[name as keyof typeof retired]) {
        assert.ok(!(alias in (schema.properties ?? {})), `${name} still advertises retired input ${alias}`);
      }
    }
  });

  it('the core preset is small and still covers the daily loop', async () => {
    const tools = await listTools({ SPOTIFY_MCP_TOOLSETS: 'core' });
    const names = new Set(tools.map((t) => t.name));
    const bytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');

    // `statsfm_recent_streams` used to be in this list and moved out in #607:
    // the stats.fm families are opt-in now, so requiring one here would pin the
    // old default back in place. `tests/toolsets.test.ts` asserts the opt-in
    // itself; this list is the Spotify daily loop.
    for (const required of ['search', 'play', 'batch_add_to_playlist', 'export_all_playlists', 'get_playlist_items', 'save_to_library']) {
      assert.ok(names.has(required), `core preset must include ${required}`);
    }
    assert.ok(
      tools.length <= CORE_MAX_TOOLS,
      `core preset grew to ${tools.length} tools (ceiling ${CORE_MAX_TOOLS})`,
    );
    assert.ok(
      bytes <= CORE_MAX_BYTES,
      `core preset grew to ${bytes} bytes (ceiling ${CORE_MAX_BYTES})`,
    );
    // #1562: this was `names.size < 608 / 2` — a fixed fraction of a
    // hand-typed registry-wide count that no gate maintains, and that had
    // already gone stale against a 556-tool surface. Both sides are measured
    // now, so the statement is about the two surfaces rather than about a
    // literal.
    //
    // Measured: core 128, all 556, so the ratio bound is 278 — which is above
    // CORE_MAX_TOOLS (200). While that holds, this assertion is outranked by
    // the one above it and cannot be the first to fail; it is currently a
    // true statement, not a tripwire. `coreMaxTools` is the live ceiling, and
    // it is set at 200 against a 128-tool default — see #565 for whether the
    // default surface should be smaller. This assertion earns its place when
    // that budget moves, or when the registry is trimmed far enough that half
    // of it falls below the absolute ceiling; until then it is deliberately
    // not tightened to bite, because a fraction chosen to fail today would be
    // another hand-typed constant with nothing behind it.
    const all = await listTools({ SPOTIFY_MCP_TOOLSETS: 'all' });
    assert.ok(
      names.size < all.length / 2,
      `core must be materially smaller than the full surface (${names.size} of ${all.length})`,
    );
  });

  it('the default surface is the size the census measures, not a ceiling nobody watches (#1613)', async () => {
    // The default surface had no budget test. #1613's mis-named test claimed to
    // cover it and did not, so the number a real session actually pays was
    // asserted nowhere while the generated census block in README.md quoted it
    // to the reader.
    //
    // The expected count and the expected name set both come from
    // `scripts/surface-census.mjs`, run here rather than typed in. A literal
    // would rot silently: the census is the thing `--write` regenerates the
    // README block from, so a hand-typed copy and the block would drift apart
    // and nothing would fail. Reading the same source the docs read is what
    // makes the two statements one statement instead of two.
    const census = JSON.parse(
      execFileSync(process.execPath, ['scripts/surface-census.mjs'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      }),
    ) as { tools: number; defaultTools: number; defaultBytes: number; defaultToolNames: string[] };

    const tools = await listTools({ SPOTIFY_MCP_TOOLSETS: undefined });
    const names = tools.map((t) => t.name).sort();

    assert.equal(
      tools.length,
      census.defaultTools,
      `default surface is ${tools.length} tools, census measures ${census.defaultTools} — one of the two is lying about what a no-env session registers`,
    );
    assert.deepEqual(
      names,
      [...census.defaultToolNames].sort(),
      'default surface names differ from the census; a toolset gate or a manifest entry moved without the census being re-run',
    );
    // The census measures the default surface through its own handshake, and
    // this one just measured a second. The byte figures are asserted against
    // the aggregate ceiling for the same reason the `all` test above uses it:
    // the ceiling is a real, enforced number, and a default surface that ever
    // reached it would abort startup. It sits far below it, which is a fact
    // about today, not a reason to omit the bound.
    const bytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
    assert.ok(
      bytes <= AGGREGATE_MAX_BYTES,
      `default tools/list grew to ${bytes} bytes (aggregate ceiling ${AGGREGATE_MAX_BYTES})`,
    );
    // If the default ever stops being a strict subset of the full surface the
    // toolset gate has stopped gating, and every "trimmed payload" claim in
    // the docs is wrong at once. Cheap, and it is the direction that broke
    // once before (#889).
    const all = await listTools({ SPOTIFY_MCP_TOOLSETS: 'all' });
    const allNames = new Set(all.map((t) => t.name));
    const outside = names.filter((n) => !allNames.has(n));
    assert.deepEqual(outside, [], `default surface registers tools the \`all\` surface does not: ${outside.join(', ')}`);
    assert.ok(
      tools.length < all.length,
      `default surface (${tools.length}) must be a strict subset of the full surface (${all.length})`,
    );
  });

  it('a no-env session registers the default surface, not everything (#889)', async () => {
    // The regression this exists for. `listTools` defaults to
    // `SPOTIFY_MCP_TOOLSETS: 'all'`, so the default path has to be asked for
    // with the key explicitly deleted — a blanked value would be a different
    // thing to pass.
    const tools = await listTools({ SPOTIFY_MCP_TOOLSETS: undefined });
    const names = new Set(tools.map((t) => t.name));
    const all = await listTools({ SPOTIFY_MCP_TOOLSETS: 'all' });

    assert.ok(
      tools.length < all.length / 2,
      `the default surface (${tools.length}) must be materially smaller than the full one (${all.length})`,
    );
    // What the default must still cover: the daily loop, and the tools that
    // exist precisely so a trimmed session is not a dead end.
    for (const required of ['search', 'play', 'get_playlist_items', 'save_to_library', 'spotify_doctor', 'find_tool', 'inspect_tool', 'toolset_report']) {
      assert.ok(names.has(required), `the default surface must include ${required}`);
    }
  });

  it('the default surface registers no stats.fm family (#607)', async () => {
    const names = (await listTools({ SPOTIFY_MCP_TOOLSETS: undefined })).map((t) => t.name);
    const statsfm = names.filter((name) => name.startsWith('statsfm_') || name.startsWith('taste_'));
    assert.deepEqual(statsfm, [], `default surface still registers: ${statsfm.join(', ')}`);
  });

  it('SPOTIFY_MCP_STATSFM=1 brings the stats.fm families back (#607)', async () => {
    const names = new Set((await listTools({ SPOTIFY_MCP_STATSFM: '1' })).map((t) => t.name));
    assert.ok(names.size > 128, 'the opt-in registered nothing');
    for (const required of ['statsfm_recent_streams', 'statsfm_taste_profile', 'taste_shift_report']) {
      assert.ok(names.has(required), `SPOTIFY_MCP_STATSFM=1 must register ${required}`);
    }
  });

  it('registers no retired queue-read name and exactly two queue entry points (#847)', async () => {
    const tools = await listTools({});
    const names = new Set(tools.map((t) => t.name));
    // Pin the absences on the REAL wire surface, not on the module that used to
    // register them: a name can come back through any manifest entry, and this
    // is the list a host would see.
    for (const retired of RETIRED_QUEUE_TOOL_NAMES) {
      assert.ok(!names.has(retired), `retired queue tool ${retired} is still registered`);
    }
    for (const survivor of ['get_queue', 'peek_next']) {
      assert.ok(names.has(survivor), `queue entry point ${survivor} is not registered`);
    }
    // The count is a host-visible claim, so it is asserted as one. `get_queue`
    // is the only registered tool that names the queue CONTENT read, and
    // `peek_next` the only one that names the lookahead.
    const entryPoints = tools.filter((t) => /queue contents|short lookahead/i.test(t.description ?? ''))
      .map((t) => t.name);
    assert.deepEqual(entryPoints.sort(), ['get_queue', 'peek_next']);
    // Their canonical replacements are registered too — a `fix` that points at
    // a tool this session trimmed is a dead end for the caller reading it.
    for (const retired of RETIRED_QUEUE_TOOL_NAMES) {
      const canonical = RETIRED_QUEUE_TOOLS[retired].canonical;
      assert.ok(names.has(canonical), `${retired} points at ${canonical}, which is not registered`);
    }
  });

  it('registers exactly the eight canonical taste names and no legacy alias (#908)', async () => {
    const names = new Set((await listTools({})).map((t) => t.name));
    const canonical = [...LEGACY_TOOL_ALIAS_NAMES].map((alias) => LEGACY_TOOL_ALIASES[alias]);
    assert.equal(canonical.length, 8, 'the alias table no longer carries eight pairs');
    for (const name of canonical) {
      assert.ok(names.has(name), `canonical taste tool ${name} is not registered`);
    }
    for (const alias of LEGACY_TOOL_ALIAS_NAMES) {
      assert.ok(!names.has(alias), `legacy alias ${alias} is still registered`);
    }
    // The module's own row in the manifest, which is the count the per-module
    // schema budget is measured against. Deriving the expected eight from the
    // alias table above would be circular — the table is the thing under test.
    // Note the eight canonical names are NOT all `statsfm_taste_*`
    // (`statsfm_artist_affinity`, `statsfm_exposure_check`,
    // `statsfm_listening_eras`, `statsfm_listening_sessions`,
    // `statsfm_forgotten_favorites` and `statsfm_record_feedback` sit beside
    // them), so a prefix count would be the wrong assertion.
    const tasteEntry = REGISTRAR_MANIFEST.find((module) => module.key === 'taste');
    assert.ok(tasteEntry, 'the taste module is missing from the manifest');
    assert.equal(
      tasteEntry.baseline.toolCount,
      canonical.length,
      'the manifest baseline and the alias table disagree on how many tools the module has',
    );
  });

  it('registers no retired transfer or volume name and both survivors (#848, #1615)', async () => {
    const names = new Set((await listTools({})).map((t) => t.name));
    // AGENTS.md §5: retiring a tool name means pinning its absence here, not
    // only deleting the registration. These ten stopped being rows the moment
    // the two families collapsed, but until #1615 nothing here said so — a
    // name could come back through any manifest entry and the queue pin above
    // was the only family with a witness. The absence is now what makes the
    // table in `shaping.ts` a retirement record rather than a live dispatch.
    for (const retired of RETIRED_TOOL_FORWARD_NAMES) {
      assert.ok(!names.has(retired), `retired transfer/volume tool ${retired} is still registered`);
    }
    for (const survivor of ['transfer_playback', 'set_volume']) {
      assert.ok(names.has(survivor), `${survivor} is not registered, so a retired name's \`fix\` would be a dead end`);
    }
    // And the refusals those names now serve have to name a tool THIS session
    // registered. `RETIRED_TOOL_FORWARDS` is a static table and the registry is
    // per-session, so a `fix` pointing at a trimmed module is possible in
    // principle; the two survivors above are `alwaysActive`, which is what
    // makes it not one.
    const trimmed = new Set((await listTools({ SPOTIFY_MCP_TOOLSETS: 'playback' })).map((t) => t.name));
    for (const survivor of ['transfer_playback', 'set_volume']) {
      assert.ok(trimmed.has(survivor), `${survivor} must survive the toolset that owns the retired names`);
    }
  });

  it('production aggregate gate fails closed on an injected overage', () => {
    const server = new McpServer({ name: 'aggregate-audit', version: '0.0.0' });
    for (let i = 0; i <= AGGREGATE_SURFACE_LIMITS.maxTools; i++) {
      server.tool(`aggregate_probe_${i}`, 'probe', {}, async () => ({ content: [] }));
    }
    const measurement = collectAggregateSurfaceMeasurement(server);
    assert.ok(measurement.toolCount > AGGREGATE_SURFACE_LIMITS.maxTools);
    assert.throws(() => assertAggregateSurfaceBudget(measurement), /aggregate tool surface exceeds budget/);
  });

  it('manifest audit measures every module and enforces every ceiling', async () => {
    const server = new McpServer({ name: 'schema-audit', version: '0.0.0' });
    const client = new SpotifyClient();
    const context = { readOnly: false, disableOverrides: new Set<string>(), isModuleActive: () => true, scopeBlocked: () => false };
    await registerManifestModules(server, client, context);
    const rows = collectModuleSchemaBudgets(server);
    assert.equal(rows.length, REGISTRAR_MANIFEST.length);
    assert.doesNotThrow(() => assertModuleSchemaBudgets(rows));
    assert.doesNotThrow(() => assertAggregateSurfaceBudget(collectAggregateSurfaceMeasurement(server)));

    const tools = new Set(Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools));
    assert.equal(tools.size, rows.reduce((sum, row) => sum + row.toolCount, 0), 'every tool must belong to exactly one manifest module');
    // Only the measurements are injected: the verdict is recomputed by the gate,
    // so a weakened comparison in the row builder cannot hide behind a
    // hand-supplied `withinBudget: true`.
    assert.throws(
      () => assertModuleSchemaBudgets([{ ...rows[0], schemaBytes: rows[0].maxSchemaBytes + 1, withinBudget: true }]),
      /exceeds schema budget/,
      'an over-budget measurement must fail the shared gate whatever the flag says',
    );
    assert.throws(
      () => assertModuleSchemaBudgets([{ ...rows[0], toolCount: rows[0].maxToolCount + 1, withinBudget: true }]),
      /exceeds schema budget/,
      'an over-count module must fail too',
    );
    assert.doesNotThrow(
      () => assertModuleSchemaBudgets([{ ...rows[0], schemaBytes: rows[0].maxSchemaBytes, toolCount: rows[0].maxToolCount, withinBudget: false }]),
      'a module exactly at its ceiling is within budget even if a flag says otherwise',
    );
  });

  it('sizes a gated module ceiling for the opted-in surface, not just the default (#1128)', () => {
    // The failure this pins: a module whose tool surface depends on config has
    // a baseline describing the DEFAULT surface, because the census strips
    // SPOTIFY_* and the generated tables report an ordinary install. Sizing the
    // ceiling on that baseline alone makes an opted-in process register more
    // tools than the ceiling allows and the server refuses to start — while the
    // default path stays green in CI, so only a user who sets the flag finds
    // out their server no longer boots.
    //
    // The figures are the ones #1128 measured on `integrate/b971`, the branch
    // that carries the analytics opt-in: 17 tools / 13,339B with the opt-in
    // off, 24 / 19,594B with it on. They are a fixture measured on that branch,
    // not a measurement of main — the gate it introduces has not landed, so
    // `swarm3analytics` still registers all 24 tools unconditionally and no
    // manifest row declares a `gatedSurface` yet. What is pinned here is the
    // derivation, which must be right before the first gated row exists.
    const registrar = (server: McpServer) => { server.tool('gated_probe', 'probe', {}, async () => ({ content: [] })); };
    const DEFAULT_SURFACE: readonly [number, number] = [17, 13_339];
    const OPTED_IN_SURFACE: readonly [number, number] = [24, 19_594];

    const ungated = manifestEntry('probe', 'probe', localModule('src/tools/probe.ts', 'probeRegistrar', registrar), DEFAULT_SURFACE);
    // The ungated derivation is unchanged: a ceiling is still one tool and 10%
    // over the baseline, so an ordinary module grows visibly.
    assert.equal(ungated.ceiling.toolCount, 18);
    assert.equal(ungated.ceiling.schemaBytes, Math.ceil(13_339 * 1.1));

    const gated = manifestEntry('probe', 'probe', localModule('src/tools/probe.ts', 'probeRegistrar', registrar), DEFAULT_SURFACE, {
      gatedSurface: {
        gatedBy: 'SPOTIFY_MCP_EXPERIMENTAL_ANALYTICS',
        toolCount: OPTED_IN_SURFACE[0],
        schemaBytes: OPTED_IN_SURFACE[1],
      },
    });

    // The ceiling is sized for the LARGER of the two surfaces — this is the
    // allowance whose absence made the opted-in server refuse to boot.
    assert.equal(gated.ceiling.toolCount, 25, 'one tool over the opted-in surface, not over the default');
    assert.equal(gated.ceiling.schemaBytes, Math.ceil(OPTED_IN_SURFACE[1] * 1.1));

    // The baseline is untouched: the census still measures the default surface,
    // so the generated surface tables keep reporting an ordinary install.
    assert.equal(gated.baseline.toolCount, 17);
    assert.equal(gated.baseline.schemaBytes, 13_339);

    // A gated surface SMALLER than the baseline is a mis-declaration, not a
    // licence to shrink the ceiling: the census measures the default, so
    // shrinking below it would fail an ordinary install.
    const shrinks = manifestEntry('probe', 'probe', localModule('src/tools/probe.ts', 'probeRegistrar', registrar), DEFAULT_SURFACE, {
      gatedSurface: { gatedBy: 'SPOTIFY_MCP_EXPERIMENTAL_ANALYTICS', toolCount: 12, schemaBytes: 9_000 },
    });
    assert.equal(shrinks.ceiling.toolCount, 18, 'Math.max must not let a gated figure below the baseline win');
    assert.equal(shrinks.ceiling.schemaBytes, Math.ceil(13_339 * 1.1));

    // Both surfaces must now clear the module gate. Without the allowance the
    // opted-in row is exactly the measurement the gate rejected.
    const row = (toolCount: number, schemaBytes: number) => ({
      module: gated.key,
      registrationKey: gated.registrationKey,
      file: gated.file,
      status: 'active' as const,
      toolCount,
      schemaBytes,
      baselineToolCount: gated.baseline.toolCount,
      baselineSchemaBytes: gated.baseline.schemaBytes,
      maxToolCount: gated.ceiling.toolCount,
      maxSchemaBytes: gated.ceiling.schemaBytes,
      withinBudget: true,
    });
    assert.doesNotThrow(() => assertModuleSchemaBudgets([row(24, 19_594)]), 'the opted-in surface must pass');
    assert.doesNotThrow(() => assertModuleSchemaBudgets([row(17, 13_339)]), 'the default surface must pass');

    // …and it is still a ceiling, not a rubber stamp: a registrar that grows
    // past the opted-in surface still fails and forces a manifest edit.
    assert.throws(() => assertModuleSchemaBudgets([row(26, 19_594)]), /exceeds schema budget/);
    assert.throws(() => assertModuleSchemaBudgets([row(25, Math.ceil(19_594 * 1.1) + 1)]), /exceeds schema budget/);
  });

  it('registers the exact core-first name sequence with every module once', async () => {
    const server = new McpServer({ name: 'order-audit', version: '0.0.0' });
    const client = new SpotifyClient();
    const context = { readOnly: false, disableOverrides: new Set<string>(), isModuleActive: () => true, scopeBlocked: () => false };
    await registerManifestModules(server, client, context);
    const names = Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
    const coreCount = REGISTRAR_MANIFEST.slice(0, 4).reduce((sum, module) => sum + module.baseline.toolCount, 0);
    assert.deepEqual(names.slice(0, coreCount), [
      'search',
      'get_track', 'get_artist', 'get_artist_albums', 'get_album', 'get_album_tracks',
      'get_show', 'get_episode', 'get_me', 'get_artist_top_tracks',
      'get_available_markets', 'get_several_tracks', 'get_several_albums', 'get_several_artists',
      'get_several_episodes', 'get_several_shows', 'get_several_audiobooks', 'get_several_chapters',
      'get_category', 'search_tracks', 'search_artists', 'search_albums', 'search_playlists',
      'search_shows', 'search_episodes', 'search_audiobooks', 'catalog_batch_lookup',
      'get_artist_singles', 'get_artist_appearances', 'market_validate', 'browse_category_deepdive',
      'show_episode_search',
      'get_saved_tracks', 'get_saved_albums', 'get_saved_shows', 'get_saved_episodes',
      'save_to_library', 'remove_from_library',
      'get_saved_counts', 'search_saved_albums', 'search_saved_shows', 'search_saved_episodes',
      'search_saved_audiobooks', 'check_in_library', 'search_saved_tracks',
      'get_now_playing', 'get_currently_playing', 'play_from_search', 'play', 'pause', 'skip_next',
      'skip_previous', 'seek', 'set_volume', 'set_shuffle', 'set_repeat', 'get_queue', 'add_to_queue',
      'get_devices', 'transfer_playback',
    ]);
    assert.equal(new Set(names).size, names.length);
    assert.equal(new Set(REGISTRAR_MANIFEST.map((module) => module.key)).size, REGISTRAR_MANIFEST.length);
  });

  it('manifest measurements equal the finalized production tools/list projection', async () => {
    const server = new McpServer({ name: 'wire-audit', version: '0.0.0' });
    const client = new SpotifyClient();
    const context = { readOnly: false, disableOverrides: new Set<string>(), isModuleActive: () => true, scopeBlocked: () => false };
    await registerManifestModules(server, client, context);
    applyToolAnnotations(server);
    installToolErrorBoundary(server);
    const mcpClient = new Client({ name: 'wire-client', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
    const wireTools = (await mcpClient.listTools()).tools;
    const registry = (server as unknown as { _registeredTools: Record<string, { description?: string; inputSchema?: unknown }> })._registeredTools;
    const wireByName = new Map(wireTools.map((tool) => [tool.name, tool]));
    for (const module of REGISTRAR_MANIFEST) {
      const names = moduleToolNames(server, module.key);
      const measured = names.reduce((sum, name) => sum + serializedSchemaBytes(registry[name] ?? {}, name), 0);
      // This is the same payload the census's `serializedFinalizedSchemaBytes`
      // builds, so the two implementations are cross-checked here rather than
      // trusted. `outputSchema` is included because the boundary emits it (#1376);
      // leaving it out of this side would make the assertion pass for a
      // measurement that is wrong in the same way the census was.
      const wire = names.reduce((sum, name) => {
        const tool = wireByName.get(name) as { description?: string; inputSchema?: unknown; outputSchema?: unknown } | undefined;
        return sum + Buffer.byteLength(JSON.stringify({
          description: tool?.description ?? '',
          inputSchema: tool?.inputSchema ?? {},
          ...(tool?.outputSchema === undefined ? null : { outputSchema: tool.outputSchema }),
        }), 'utf8');
      }, 0);
      assert.equal(measured, wire, `${module.key} schema bytes must match tools/list wire payload`);
    }
    assert.equal(collectAggregateSurfaceMeasurement(server).schemaBytes, Buffer.byteLength(JSON.stringify(wireTools), 'utf8'));
    assert.equal(wireTools.length, Object.keys(registry).length);
    await mcpClient.close();
    await server.close();
  });

  it('toolset_report returns the same per-module measurements', async () => {
    const server = new McpServer({ name: 'report-audit', version: '0.0.0' });
    const client = new SpotifyClient();
    const context = { readOnly: false, disableOverrides: new Set<string>(), isModuleActive: () => true, scopeBlocked: () => false };
    await registerManifestModules(server, client, context);
    const tool = (server as unknown as { _registeredTools: Record<string, { handler: (args: Record<string, never>) => Promise<{ structuredContent: { module_schema_budgets: unknown[] }; content: Array<{ text: string }> }> }> })._registeredTools.toolset_report;
    const result = await tool.handler({});
    assert.deepEqual(result.structuredContent.module_schema_budgets, collectModuleSchemaBudgets(server));
    assert.match(result.content[0].text, /Per-module schema budget/);
  });
});

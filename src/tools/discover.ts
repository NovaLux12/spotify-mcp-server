/**
 * `discover` — the catalog front door (v4 M1).
 *
 * Replaces the find-then-inspect-then-call chain with one call that returns
 * things you can run. The plan's hard rule (§3.6): **executable results, not
 * names**. If `discover` returns a list of names, the agent needs another
 * round trip and v4 is slower than the surface it replaces — the project's
 * central failure mode.
 *
 * So a match is `{tool, args, needs, why, cost, read_only}`:
 *
 * - `args` carries every value that could be filled in without inventing one
 *   (schema defaults, plus a query lifted from the caller's own words);
 * - `needs` names the required arguments the caller still has to supply, so a
 *   half-specified intent is visible in one response instead of after a failed
 *   call;
 * - `why` is the evidence the ranking used, in the caller's words.
 *
 * ## Gated, and off by default
 *
 * `SPOTIFY_MCP_V4_DISCOVER` must be truthy for the tool to register. M1 is
 * additive: the v3 surface is unchanged, and a session that does not ask for
 * `discover` cannot pay for it.
 *
 * ## What it does not do yet
 *
 * It indexes this session's LIVE registry, not every module in the manifest.
 * §3.6 wants capabilities from trimmed-away modules described without loading
 * them, which needs each module to export its own capability list (§4.2 step
 * one). Until then `discover` describes what the session registered and says
 * so, rather than implying the trimmed surface is the whole product.
 *
 * Execution stays on `call_tool` in M1: `discover` answers "what should I call
 * and with what", and the caller runs it. Adding a commit path here would put
 * two dispatch routes in the tree before M2 has settled the primitive shape.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { SpotifyClient } from '../client.js';
import { truthyEnv } from '../config.js';
import { DiscoveryResponseFormat, shapeDiscoveryResult } from '../shaping.js';
import { buildCatalog, coverageNote } from '../catalog/index.js';
import { rankCapabilities } from '../catalog/rank.js';
import type { Capability, DiscoverMatch } from '../catalog/types.js';
import { toolRegistry } from './swarm3_meta.js';

/** The env switch M1 ships behind. */
export const DISCOVER_FLAG = 'SPOTIFY_MCP_V4_DISCOVER';

/**
 * Is the catalog front door enabled for this process?
 *
 * The variable is read by its literal name, not through {@link DISCOVER_FLAG}.
 * `tests/env-var-truth.test.ts` scans the sources for `process.env.SPOTIFY_MCP_*`
 * reads, and a lookup through a constant is invisible to it — the variable
 * would then be "advertised but read by no code", which is the exact drift that
 * test exists to catch. The constant stays for the manifest and the docs.
 */
export function discoverEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return truthyEnv(env.SPOTIFY_MCP_V4_DISCOVER);
}

/** Quoted spans a caller used, so a real value is never invented from prose. */
const QUOTED = /["'“”‘’]([^"'“”‘’]{1,80})["'“”‘’]/g;

/**
 * Lift the arguments the caller has already given us.
 *
 * Two conventions, both narrow on purpose: a quoted phrase becomes `query`
 * when the schema has one (a search tool asked "find me 'Daft Punk'"), and a
 * phrase after the word "called" becomes `name` when the schema has one (a
 * create tool asked for something "called Sunday Morning"). Anything else is
 * left to `needs`. An arg synthesised from a guess is worse than a missing one:
 * the call succeeds and does the wrong thing.
 */
export function inferArgs(intent: string, capability: Capability): Record<string, unknown> {
  const args: Record<string, unknown> = { ...capability.defaults };
  const text = String(intent ?? '');

  const quoted = [...text.matchAll(QUOTED)].map((match) => match[1].trim()).filter(Boolean);
  const hasProperty = (key: string) => key in capability.defaults || capability.required.includes(key);

  if (quoted.length > 0 && hasProperty('query') && args.query === undefined) {
    args.query = quoted[0];
  }
  if (quoted.length > 0 && hasProperty('name') && args.name === undefined) {
    args.name = quoted[0];
  }
  const called = text.match(/\bcalled\s+(.+)$/i);
  if (called && hasProperty('name') && args.name === undefined) {
    args.name = called[1].trim().replace(/[.?!]+$/, '');
  }
  return args;
}

/** The required arguments still missing from an inferred arg set. */
export function needsFor(capability: Capability, args: Record<string, unknown>): string[] {
  return capability.required.filter((key) => args[key] === undefined);
}

/**
 * Present one capability as a match.
 *
 * `why` is passed in rather than computed: the ranking knows the evidence, and
 * recomputing a reason here would be a second opinion that could disagree with
 * the order the caller sees.
 */
export function asMatch(capability: Capability, intent: string, why: string): DiscoverMatch {
  const args = inferArgs(intent, capability);
  return {
    tool: capability.tool,
    args,
    needs: needsFor(capability, args),
    why,
    cost: capability.cost,
    read_only: capability.readOnly,
  };
}

/** Build the catalog for this server, excluding the front door itself. */
export function currentCatalog(server: McpServer): { capabilities: Capability[]; registered: number } {
  const rows = toolRegistry(server);
  // `discover` must not rank itself: it is how you reach capabilities, not one
  // of them, and a result that says "call discover" is a loop.
  const capabilities = buildCatalog(rows).filter((capability) => capability.tool !== 'discover');
  return { capabilities, registered: rows.length };
}

/** Render matches as prose, for the non-JSON response format. */
export function renderMatches(matches: DiscoverMatch[], note: string): string {
  if (matches.length === 0) {
    return `${note} Nothing matched. Try naming the object ("playlist", "episode") or the verb ("save", "queue").`;
  }
  const lines = matches.map((match, index) => {
    const args = Object.keys(match.args).length > 0 ? ` args=${JSON.stringify(match.args)}` : ' args={}';
    const needs = match.needs.length > 0 ? ` needs=${match.needs.join(',')}` : '';
    const write = match.read_only ? '' : ' (write)';
    return `${index + 1}. ${match.tool}${args}${needs} — ${match.why}; ~${match.cost.requests} request(s)${write}`;
  });
  return `${note}\n\n${lines.join('\n')}`;
}

/**
 * Register `discover`.
 *
 * Registration is conditional on the flag: this function is called by the
 * manifest like any other registrar, and a disabled front door registers
 * nothing at all rather than registering a tool that refuses.
 */
export function registerDiscoverTools(server: McpServer, _client: SpotifyClient): void {
  if (!discoverEnabled()) return;

  server.tool(
    'discover',
    'Find the capability that answers a request, and the arguments to call it with. Returns callable results with the requests each is expected to cost.',
    {
      intent: z
        .string()
        .min(2)
        .optional()
        .describe('What the user wants, in their words. Omit when naming a capability exactly.'),
      capability: z
        .string()
        .min(1)
        .optional()
        .describe('Exact capability (tool) name, for a caller that already knows which one it wants'),
      primitive: z
        .enum(['search', 'read', 'write', 'playback', 'report'])
        .optional()
        .describe('Restrict matches to one v4 primitive family'),
      limit: z.number().int().min(1).max(20).optional().describe('Max matches (default 5)'),
      response_format: DiscoveryResponseFormat,
    },
    async (args) => {
      const { capabilities, registered } = currentCatalog(server);
      const note = coverageNote(capabilities, registered);

      // Exact lookup: the caller named the capability. Return it whole, with
      // its schema, because they are about to shape a call by hand.
      if (args.capability) {
        const hit = capabilities.find((capability) => capability.tool === args.capability);
        if (!hit) {
          const near = capabilities
            .filter((capability) => capability.tool.includes(args.capability!.toLowerCase()))
            .slice(0, 5)
            .map((capability) => capability.tool);
          const text = `No capability named "${args.capability}".${near.length ? ` Close: ${near.join(', ')}` : ''}`;
          return shapeDiscoveryResult(args.response_format, text, {
            query: args.capability,
            total_indexed: capabilities.length,
            matched: 0,
            matches: [],
            error: 'unknown_capability',
          });
        }
        const match = asMatch(hit, '', 'named exactly');
        const text = `${hit.tool} — ${hit.summary}\nrequired: ${hit.required.join(', ') || '(none)'}\nexamples: ${
          hit.examples.join(' | ') || '(none)'
        }`;
        return shapeDiscoveryResult(args.response_format, text, {
          query: args.capability,
          total_indexed: capabilities.length,
          matched: 1,
          matches: [{ ...match, summary: hit.summary, required: hit.required, examples: hit.examples }],
        });
      }

      const intent = (args.intent ?? '').trim();
      if (intent === '') {
        return shapeDiscoveryResult(
          args.response_format,
          'Give either `intent` (what the user wants) or `capability` (an exact tool name).',
          { query: '', total_indexed: capabilities.length, matched: 0, matches: [], error: 'missing_intent' },
        );
      }

      const pool = args.primitive
        ? capabilities.filter((capability) => capability.primitive === args.primitive)
        : capabilities;
      const ranked = rankCapabilities(intent, pool, args.limit ?? 5);
      const matches = ranked.map((row) => asMatch(row.capability, intent, row.why));

      const text = renderMatches(matches, `${note} Matched ${matches.length} for "${intent}".`);
      return shapeDiscoveryResult(args.response_format, text, {
        query: intent,
        total_indexed: capabilities.length,
        matched: matches.length,
        matches,
      });
    },
  );
}

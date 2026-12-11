/**
 * The capability catalog (v4 M1).
 *
 * Built from the live registry rather than from a second hand-written list,
 * for the reason the plan gives in §2.1: `REGISTRAR_MANIFEST` already names
 * every module and every module already registers its own tools. A parallel
 * catalog file would be a second thing to forget to update, and the one that
 * drifted would be the one an agent searched.
 *
 * ## What is derived and what is curated
 *
 * | field | source |
 * |---|---|
 * | `tool`, `defaults`, `required` | the registry's own `inputSchema` |
 * | `summary` | curated ({@link summarise}), else the description's first sentence with the decision guide cut off |
 * | `examples` | curated ({@link examplesFor}); none derived, because a described example is not a typed one |
 * | `readOnly` | `classifyToolAnnotations`, the same fail-closed classifier the server applies |
 * | `primitive` | provisional mapping, replaced in M2 |
 *
 * ## Scope: the live registry, not every module
 *
 * §3.6 asks `discover` to describe capabilities from modules the session did
 * not load. That needs the catalog to be built from the manifest instead of the
 * registry, which means instantiating nothing while still knowing each module's
 * tools — the module would have to export its own capability list (the plan's
 * §4.2 step 1, 71 file edits). M1 indexes what this session actually
 * registered, and the gap is named in the module's own description rather than
 * left for an agent to discover by asking for something that was trimmed away.
 */

import { classifyToolAnnotations } from '../tools/annotations.js';
import { finalInputSchema } from '../shaping.js';
import { costFor, examplesFor, summarise } from './descriptors.js';
import type { Capability, Primitive } from './types.js';

/** The one field of a registered tool this module reads. */
export interface RegistryRow {
  name: string;
  description: string;
  inputSchema?: unknown;
}

/**
 * Which v4 primitive a capability will belong to.
 *
 * Provisional, and deliberately so: the plan settles this mapping by
 * measurement in M2 (§9 question 2), and a guess written down here is a guess
 * the ordering can be argued with. `readOnly` decides between the read-side
 * primitives, because the annotation classifier is the only thing in the tree
 * that knows what a tool does rather than what it is called.
 */
export function primitiveFor(name: string, readOnly: boolean): Primitive {
  if (!readOnly) {
    // The verb must be a whole name segment. Without the trailing boundary,
    // `create_playlist` matches the `play` alternative and is filed as playback,
    // which is the kind of plausible-but-wrong classification that reads fine in
    // a report and misleads a reader choosing what to call.
    if (/(?:^|_)(?:play|pause|skip|seek|shuffle|repeat|volume|queue|transfer|scene|wind_down)(?:_|$)/.test(name)) {
      return 'playback';
    }
    return 'write';
  }
  if (name.startsWith('search')) return 'search';
  if (/(?:_report|_brief|_census|_stats|_analytics|_timeline|_heatmap|_recap)$/.test(name)) return 'report';
  return 'read';
}

/** The `properties` object of a tool's JSON schema, defensively. */
function propertiesOf(schema: unknown): Record<string, unknown> {
  const properties = (schema as { properties?: unknown } | undefined)?.properties;
  if (!properties || typeof properties !== 'object') return {};
  return properties as Record<string, unknown>;
}

/** The `required` array of a tool's JSON schema, defensively. */
function requiredOf(schema: unknown): string[] {
  const required = (schema as { required?: unknown } | undefined)?.required;
  if (!Array.isArray(required)) return [];
  return required.filter((key): key is string => typeof key === 'string');
}

/**
 * Build one capability from a registry row.
 *
 * Exported so a test can build a catalog from a fixture without a server.
 */
export function capabilityFrom(row: RegistryRow): Capability {
  const annotations = classifyToolAnnotations(row.name);
  const readOnly = annotations.readOnlyHint === true;
  // The registry holds the tool's RAW zod shape. `finalInputSchema` is the same
  // projection the tools/list boundary and the budget measurement use, so the
  // catalog reads the schema a host actually receives rather than a second
  // interpretation of it — reading the raw shape yielded `required: []` for
  // `search`, which requires `query`.
  const jsonSchema = finalInputSchema(row.inputSchema);
  const properties = propertiesOf(jsonSchema);

  const defaults: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(properties)) {
    // `response_format` is a presentation knob, not an argument to the
    // capability: carrying it in every match would pad the result an agent has
    // to read without changing what the call does. `dry_run` stays — a default
    // of `true` on a write is the single most valuable value in this object.
    if (key === 'response_format') continue;
    const declared = (property as { default?: unknown } | undefined)?.default;
    if (declared !== undefined) defaults[key] = declared;
  }

  // A required argument with a declared default is not something the caller
  // must supply: the schema will fill it. Reporting it in `needs` would send an
  // agent looking for a value it does not have to invent.
  const required = requiredOf(jsonSchema).filter((key) => defaults[key] === undefined);

  return {
    id: row.name,
    tool: row.name,
    primitive: primitiveFor(row.name, readOnly),
    summary: summarise(row.name, row.description),
    defaults,
    required,
    examples: examplesFor(row.name),
    cost: { requests: costFor(row.name) },
    readOnly,
  };
}

/**
 * Build the whole catalog from the registry's rows.
 *
 * Rows with no name are dropped rather than catalogued under `''`: an entry an
 * agent cannot call is worse than a gap, because it ranks.
 */
export function buildCatalog(rows: RegistryRow[]): Capability[] {
  const seen = new Set<string>();
  const out: Capability[] = [];
  for (const row of rows) {
    const name = String(row?.name ?? '');
    if (name === '' || seen.has(name)) continue;
    seen.add(name);
    out.push(capabilityFrom(row));
  }
  return out.sort((a, b) => a.tool.localeCompare(b.tool));
}

/**
 * A short, honest sentence about what the catalog covers.
 *
 * The scope limit (this session's registry) is stated here rather than in the
 * tool description, because it changes per session and a description cannot.
 */
export function coverageNote(capabilities: Capability[], registeredTotal: number): string {
  if (registeredTotal === 0) return 'The tool registry could not be read.';
  if (capabilities.length === registeredTotal) {
    return `Indexed all ${registeredTotal} tools registered in this session.`;
  }
  return `Indexed ${capabilities.length} of ${registeredTotal} registered tools.`;
}

export type { Capability, Primitive } from './types.js';

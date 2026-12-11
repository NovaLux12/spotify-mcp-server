/**
 * The capability catalog's types (v4 M1).
 *
 * One `Capability` is one thing the server can do, described well enough that
 * an agent can pick it and call it in a single step. Today the catalog is built
 * from the live registry — one entry per registered tool — because that is the
 * only complete, non-duplicated description of the surface that exists. v4 M2
 * turns these same entries into the six primitives; nothing here has to be
 * rewritten for that, which is the point of deriving rather than hand-writing
 * a second list of every thing the server can do.
 *
 * ## Why `tool` rather than `handler`
 *
 * A catalog entry does NOT hold a callable. A handler reference would force
 * every module to be loaded before the catalog could be built, which is exactly
 * the laziness `lazyModule` exists to preserve (§2.2 of the plan). Entries name
 * the tool; execution goes through `dispatchRegisteredTool`, so there is one
 * dispatch path and one error vocabulary.
 */

/** The six v4 primitives. Provisional on an entry until M2 maps it. */
export type Primitive = 'search' | 'read' | 'write' | 'playback' | 'report' | 'discover';

/** A default argument value declared by a tool's own input schema. */
export type SchemaDefaults = Record<string, unknown>;

/**
 * One capability, as `discover` sees it.
 *
 * Every field is either derived from the registry or curated in
 * `descriptors.ts`; nothing is inferred from a tool's *name* alone where a
 * description exists, because a name is a spelling and a description is a
 * promise.
 */
export interface Capability {
  /** Stable id. Today this is the registered tool name; v4 renames are aliased. */
  id: string;
  /** The tool this entry executes. Same as {@link id} until the M3 rename. */
  tool: string;
  /** Where the capability will live in v4. Provisional; see {@link Primitive}. */
  primitive: Primitive;
  /** One sentence, no decision guide. What the capability does, not when to use it. */
  summary: string;
  /** Arguments the tool declares a default for, taken from its input schema. */
  defaults: SchemaDefaults;
  /** Required argument names with no default — what a caller must supply. */
  required: string[];
  /** Natural-language intents this capability answers, used for ranking. */
  examples: string[];
  /** Requests this capability is expected to issue. 1 unless curated otherwise. */
  cost: { requests: number };
  /** From the registry's own `readOnlyHint`, never from the name. */
  readOnly: boolean;
}

/** One ranked result, shaped for an agent to act on rather than to read. */
export interface DiscoverMatch {
  tool: string;
  /** Whatever could be filled in without inventing a value. */
  args: Record<string, unknown>;
  /** Required arguments the caller still has to supply. */
  needs: string[];
  why: string;
  cost: { requests: number };
  read_only: boolean;
  /** Set when a curated alias or a legacy spelling would also work. */
  also_known_as?: string[];
}

/** The whole `discover` response payload. */
export interface DiscoverResult {
  query: string;
  total_indexed: number;
  matched: number;
  matches: DiscoverMatch[];
}

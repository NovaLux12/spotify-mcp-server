/**
 * Types for `scripts/lib/eval-corpus.mjs`.
 *
 * Hand-maintained alongside the `.mjs` it describes — update this file whenever
 * that module's exports change. `tsconfig.json` includes `src` and `tests` but
 * not `scripts`, so this declaration is the only thing putting the module under
 * the compiler when a test imports it.
 */

export declare const PHASES: readonly ['search', 'read', 'report', 'playback', 'write'];

/** The six deliberate ambiguity traps M0 names. A corpus with any other count fails validation. */
export declare const TRAP_COUNT: number;

/** Turn ceiling used when an intent does not state one. */
export declare const DEFAULT_MAX_TURNS: number;

/** One corpus intent, as far as the harness reads it. */
export interface EvalIntent {
  id: string;
  phase: string;
  /** The user's words. This is the only text the chooser is given. */
  intent: string;
  /** Registered tool names any one of which is a correct answer. Never empty. */
  accept: string[];
  /** Tools that are legitimate preparation (id/URI lookups). Skipped when
   *  choosing which call to score; still counted as turns. Disjoint from `accept`. */
  may_call_first?: string[];
  /** Arguments a correct call must carry, checked only on an accepted choice. */
  args_required?: string[];
  trap?: boolean;
  /** Asking the user is a correct outcome for this intent. */
  clarify_ok?: boolean;
  require_dry_run?: boolean;
  max_turns?: number;
}

export declare function validateCorpus(
  doc: unknown,
  names: Iterable<string>,
): { problems: string[]; intents: EvalIntent[] };

export declare function acceptedNames(intents: EvalIntent[]): string[];

export declare function maxTurnsOf(intent: EvalIntent): number;

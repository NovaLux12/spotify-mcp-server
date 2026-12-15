/**
 * Types for `scripts/lib/eval-score.mjs`.
 *
 * Hand-maintained alongside the `.mjs` it describes. Every optional metric is
 * `| null` rather than absent: null means "the run could not tell", and the
 * summarisers exclude it from their own denominator and report `n` beside every
 * figure so a rate is never printed over a set the reader cannot see.
 */

import type { EvalIntent } from './eval-corpus.mjs';

/** One step of a transcript. */
export interface TranscriptStep {
  kind: 'tool' | 'answer';
  name?: string;
  args?: Record<string, unknown>;
  isError?: boolean;
  errorText?: string;
  /** The chooser named a tool the surface does not register. */
  unregistered?: boolean;
  /** The harness declined to execute the call. Only ever a write. */
  refused?: boolean;
  text?: string;
}

export interface ScoreRow {
  id: string;
  phase: string;
  trap: boolean;
  chosen: string | null;
  /** Was the first call inside the intent's accept set? */
  accepted: boolean | null;
  argsOk: boolean | null;
  resultOk: boolean | null;
  clarified: boolean;
  correct: boolean | null;
  turns: number;
  maxTurns: number;
  exhausted: boolean;
  /** Only preparation tools were called; the answer never arrived. Scored a miss. */
  prepOnly: boolean;
  missingArgs: string[];
  detail: string;
}

export interface Rate {
  rate: number | null;
  hits: number;
  n: number;
}

export interface Mean {
  mean: number | null;
  n: number;
}

export interface Surface {
  toolCount: number;
  payloadBytes: number;
  payloadChars: number;
}

export interface Summary {
  intents: number;
  correct: Rate;
  choice: Rate;
  args: Rate;
  result: Rate;
  turns: Mean;
  exhausted: number;
  clarified: number;
  traps: { intents: number; correct: Rate; turns: Mean };
  byPhase: Record<string, { intents: number; correct: Rate; turns: Mean }>;
  cost: {
    toolCount: number;
    payloadBytes: number;
    payloadChars: number;
    totalTurns: number;
    totalPayloadChars: number;
  };
}

export declare function hasArg(args: Record<string, unknown>, key: string): boolean;
export declare function toolSteps(transcript: TranscriptStep[]): TranscriptStep[];
export declare function endedWithAnswer(transcript: TranscriptStep[]): boolean;

export declare function scoreIntent(input: {
  intent: EvalIntent;
  transcript: TranscriptStep[];
}): ScoreRow;

export declare function meanOf(values: Array<number | null | undefined>): Mean;
export declare function rateOf(flags: Array<boolean | null | undefined>): Rate;
export declare function summarize(rows: ScoreRow[], surface: Surface): Summary;

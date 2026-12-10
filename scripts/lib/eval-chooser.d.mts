/**
 * Types for `scripts/lib/eval-chooser.mjs`.
 *
 * Hand-maintained alongside the `.mjs` it describes. `Decision` is the whole
 * contract between the runner and either chooser: a chooser decides, it never
 * suppresses. Which calls are safe to execute is the runner's question only.
 */

/** A decision a chooser may return. */
export type Decision =
  | {
      kind: 'tool';
      /** One or more calls in this turn; an agent may parallelise. */
      calls?: Array<{ name: string; args: Record<string, unknown> }>;
      name?: string;
      args?: Record<string, unknown>;
    }
  | { kind: 'answer'; text: string };

/** The input both choosers receive. */
export interface ChooseInput {
  intent: unknown;
  /** The surface, as `tools/list` returned it. */
  tools: object[];
  /** Conversation so far, in OpenAI chat-completions shape. */
  messages: object[];
  turn?: number;
}

export type Chooser = (input: ChooseInput) => Promise<Decision>;

export declare class ChooserError extends Error {}

export declare function parseToolArgs(raw: unknown): Record<string, unknown>;

export declare function decisionFromCompletion(body: unknown): Decision;

export declare function modelChooser(options: {
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  /** Extra request headers; some providers require one beside the bearer token. */
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  onRetry?: (message: string) => void;
}): Chooser;

export declare function replayChooser(fixture: Record<string, Decision[]>): Chooser;

export declare function systemPrompt(): string;

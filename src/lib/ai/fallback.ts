import "server-only";

import { logServerWarning } from "@/lib/log";

import { beginThinking } from "./activity";
import type { AiConfig } from "./config";
import { AiError, type AiErrorKind } from "./errors";
import type { AIProvider, CompletionRequest, JsonCompletionRequest } from "./provider";
import type { FallbackStatus } from "./provider-options";

// A backup AI provider (jobauto fork). When the provider in Settings fails
// for a reason that passes (a rate limit, an outage, a broken answer), it's
// asked again after RETRY_SECONDS, up to RETRIES times. If it still fails,
// the backup answers, and then answers everything for BACKUP_SECONDS, so the
// next requests don't wait through the retries too; then the provider goes
// first again. A failure that waiting can't fix (out of credit, a request
// too long for it, a timeout after a long wait) goes to the backup at once.
// A wrong key or model, a cancel, or text that isn't a posting is never
// handed on: those are for people to fix, and a paid backup shouldn't
// quietly cover for them. The busy pill names whoever is at work
// (activity.ts).

/** Times the provider is asked again before the backup takes over. */
export const RETRIES = 3;
/** The wait before each of those. */
export const RETRY_SECONDS = 10;
/** How long the backup then answers everything. */
export const BACKUP_SECONDS = 90;

const SWITCHABLE: ReadonlySet<AiErrorKind> = new Set(["unreachable", "credit", "rate-limited", "busy", "timeout", "too-long", "invalid-output", "cut-off", "provider"]);
/** Failures that may pass if the provider is asked again a little later. */
const RETRYABLE: ReadonlySet<AiErrorKind> = new Set(["unreachable", "rate-limited", "busy", "invalid-output", "cut-off", "provider"]);

/** Whether another provider may help with this failure. */
export function canHandOn(error: unknown, signal?: AbortSignal): error is AiError {
  return error instanceof AiError && SWITCHABLE.has(error.kind) && !signal?.aborted;
}

type State = { key: string; until: number | null; reason: string | null };

// Kept on globalThis: the server's actions, routes and jobs may each load
// this module, and they should share one state.
const SLOT = Symbol.for("jobauto.ai-fallback");
const store = globalThis as typeof globalThis & { [SLOT]?: State };

/** Which pair the state is for: another provider or model starts it again. */
export function fallbackKey(primary: AiConfig, backup: AiConfig): string {
  return [primary.provider, primary.baseUrl, primary.model, backup.provider, backup.baseUrl, backup.model].join(" ");
}

function stateFor(key: string): State {
  const current = store[SLOT];
  if (current?.key === key) return current;
  const fresh: State = { key, until: null, reason: null };
  store[SLOT] = fresh;
  return fresh;
}

/** What Settings shows about the fallback for this pair, right now. */
export function fallbackStatus(key: string, now = Date.now()): FallbackStatus {
  const state = store[SLOT];
  if (state?.key !== key || state.until === null || now >= state.until) return { until: null, reason: null };
  return { until: new Date(state.until).toISOString(), reason: state.reason };
}

/** Forgets the state, for tests. */
export function resetFallback(): void {
  delete store[SLOT];
}

/** Waits `ms`, or stops with "Cancelled." when the request is. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(AiError.of("cancelled"));
    const stop = () => {
      clearTimeout(timer);
      reject(AiError.of("cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

type AnyRequest<T> = CompletionRequest | JsonCompletionRequest<T>;

/** One provider's answer to either kind of request. */
const ask = <T>(provider: AIProvider, request: AnyRequest<T>): Promise<string | T> =>
  (provider.complete as (request: AnyRequest<T>) => Promise<string | T>).call(provider, request);

export type FallbackOptions = {
  now?: () => number;
  /** How to wait between retries; tests pass one that doesn't. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * The provider in Settings with a backup behind it. It reads as the
 * provider (its kind and model); listing models and the connection test are
 * the provider's own. Each answer's tokens are counted by whichever answered.
 */
export class FallbackProvider implements AIProvider {
  private readonly now: () => number;
  private readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    readonly primary: AIProvider,
    readonly backup: AIProvider,
    private readonly key: string,
    options: FallbackOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.wait = options.wait ?? pause;
  }

  get kind() {
    return this.primary.kind;
  }

  get model() {
    return this.primary.model;
  }

  complete(request: CompletionRequest): Promise<string>;
  complete<T>(request: JsonCompletionRequest<T>): Promise<T>;
  async complete<T>(request: AnyRequest<T>): Promise<string | T> {
    const state = stateFor(this.key);
    if (state.until !== null && this.now() >= state.until) {
      // The backup's turn is over: the provider goes first again.
      state.until = null;
      state.reason = null;
    }
    const backupsTurn = state.until !== null;
    const thinking = beginThinking(backupsTurn ? this.backup.kind : this.primary.kind);
    try {
      if (backupsTurn) {
        try {
          return await ask(this.backup, request);
        } catch (error) {
          // The backup failing too: the provider may be back.
          if (!canHandOn(error, request.signal)) throw error;
          this.note(`the backup ${this.backup.kind} failed (${error.kind}); asking ${this.primary.kind}`);
          thinking.switchTo(this.primary.kind);
          const answer = await ask(this.primary, request);
          this.recovered(state);
          return answer;
        }
      }

      for (let retry = 1; ; retry++) {
        try {
          const answer = await ask(this.primary, request);
          this.recovered(state);
          return answer;
        } catch (error) {
          if (!canHandOn(error, request.signal)) throw error;
          state.reason = error.message;
          if (RETRYABLE.has(error.kind) && retry <= RETRIES) {
            this.note(`${this.primary.kind} failed (${error.kind}); asking it again in ${RETRY_SECONDS} s (retry ${retry} of ${RETRIES})`);
            await this.wait(RETRY_SECONDS * 1000, request.signal);
            continue;
          }
          // A request too long for the provider says nothing about the next one.
          if (error.kind !== "too-long") state.until = this.now() + BACKUP_SECONDS * 1000;
          this.note(
            `${this.primary.kind} failed (${error.kind}${RETRYABLE.has(error.kind) ? `, after ${RETRIES} retries` : ""}); asking the backup ${this.backup.kind}` +
              (state.until !== null ? `, which answers everything for ${BACKUP_SECONDS} s` : ""),
          );
          thinking.switchTo(this.backup.kind);
          return await ask(this.backup, request);
        }
      }
    } finally {
      thinking.end();
    }
  }

  listModels(signal?: AbortSignal): Promise<string[]> {
    return this.primary.listModels(signal);
  }

  test(signal?: AbortSignal): Promise<{ model: string; latencyMs: number }> {
    return this.primary.test(signal);
  }

  private recovered(state: State): void {
    state.until = null;
    state.reason = null;
  }

  private note(message: string): void {
    logServerWarning("AI fallback", message);
  }
}

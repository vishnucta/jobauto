import "server-only";

import { logServerWarning } from "@/lib/log";

import type { AiConfig } from "./config";
import { AiError, type AiErrorKind } from "./errors";
import type { AIProvider, CompletionRequest, JsonCompletionRequest } from "./provider";
import type { FallbackStatus } from "./provider-options";

// A backup AI provider (jobauto fork). When the provider in Settings fails
// for a reason another provider can fix (a rate limit, an outage, a timeout,
// a request too long for it), the same request goes to the backup, so the
// task still finishes. The backup then answers everything for a few minutes,
// so each request doesn't wait for the failure first (a rate limit lasts a
// while); then the provider goes first again. A wrong key or model, a cancel,
// or text that isn't a posting is never handed on: those are for people to
// fix, and a paid backup shouldn't quietly cover for them.

/** Failures of the provider in a row before the backup answers everything. */
export const SWITCH_AFTER_FAILURES = 1;
/** How long the backup then answers everything. */
export const BACKUP_MINUTES = 3;

const SWITCHABLE: ReadonlySet<AiErrorKind> = new Set(["unreachable", "credit", "rate-limited", "busy", "timeout", "too-long", "invalid-output", "cut-off", "provider"]);

/** Whether another provider may help with this failure. */
export function canHandOn(error: unknown, signal?: AbortSignal): error is AiError {
  return error instanceof AiError && SWITCHABLE.has(error.kind) && !signal?.aborted;
}

type State = { key: string; failures: number; until: number | null; reason: string | null };

// Kept on globalThis: the server's actions, routes and jobs may each load
// this module, and they should share one count.
const SLOT = Symbol.for("jobauto.ai-fallback");
const store = globalThis as typeof globalThis & { [SLOT]?: State };

/** Which pair the count is for: another provider or model starts it again. */
export function fallbackKey(primary: AiConfig, backup: AiConfig): string {
  return [primary.provider, primary.baseUrl, primary.model, backup.provider, backup.baseUrl, backup.model].join(" ");
}

function stateFor(key: string): State {
  const current = store[SLOT];
  if (current?.key === key) return current;
  const fresh: State = { key, failures: 0, until: null, reason: null };
  store[SLOT] = fresh;
  return fresh;
}

/** What Settings shows about the fallback for this pair, right now. */
export function fallbackStatus(key: string, now = Date.now()): FallbackStatus {
  const state = store[SLOT];
  if (state?.key !== key) return { failures: 0, until: null, reason: null };
  const active = state.until !== null && now < state.until;
  return { failures: state.failures, until: active ? new Date(state.until!).toISOString() : null, reason: state.reason };
}

/** Forgets the count, for tests. */
export function resetFallback(): void {
  delete store[SLOT];
}

type AnyRequest<T> = CompletionRequest | JsonCompletionRequest<T>;

/** One provider's answer to either kind of request. */
const ask = <T>(provider: AIProvider, request: AnyRequest<T>): Promise<string | T> =>
  (provider.complete as (request: AnyRequest<T>) => Promise<string | T>).call(provider, request);

/**
 * The provider in Settings with a backup behind it. It reads as the
 * provider (its kind and model); listing models and the connection test are
 * the provider's own. Each answer's tokens are counted by whichever answered.
 */
export class FallbackProvider implements AIProvider {
  constructor(
    readonly primary: AIProvider,
    readonly backup: AIProvider,
    private readonly key: string,
    private readonly now: () => number = Date.now,
  ) {}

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
    const now = this.now();
    if (state.until !== null && now < state.until) {
      // The backup's turn; the provider still gets a request it can't answer.
      try {
        return await ask(this.backup, request);
      } catch (error) {
        if (!canHandOn(error, request.signal)) throw error;
        this.note(`the backup ${this.backup.kind} failed too (${error.kind}); asking ${this.primary.kind}`);
        const answer = await ask(this.primary, request);
        this.recovered(state);
        return answer;
      }
    }
    if (state.until !== null) {
      // The break is over: the provider gets the next request, with a clean count.
      state.until = null;
      state.failures = 0;
    }
    try {
      const answer = await ask(this.primary, request);
      this.recovered(state);
      return answer;
    } catch (error) {
      if (!canHandOn(error, request.signal)) throw error;
      state.failures += 1;
      state.reason = error.message;
      if (state.failures >= SWITCH_AFTER_FAILURES) state.until = now + BACKUP_MINUTES * 60_000;
      this.note(
        `${this.primary.kind} failed (${error.kind}, ${state.failures} in a row); asking the backup ${this.backup.kind}` +
          (state.until !== null ? `, which answers everything for ${BACKUP_MINUTES} minutes` : ""),
      );
      return ask(this.backup, request);
    }
  }

  listModels(signal?: AbortSignal): Promise<string[]> {
    return this.primary.listModels(signal);
  }

  test(signal?: AbortSignal): Promise<{ model: string; latencyMs: number }> {
    return this.primary.test(signal);
  }

  private recovered(state: State): void {
    state.failures = 0;
    state.until = null;
    state.reason = null;
  }

  private note(message: string): void {
    logServerWarning("AI fallback", message);
  }
}

import "server-only";

import type { AIProvider, CompletionRequest, JsonCompletionRequest } from "./provider";
import { thinkingName, type AiActivity, type ThinkingKind } from "./provider-options";

// Which AI provider is working right now (jobauto fork), for the "Groq is
// thinking…" pill on every page (components/ai-thinking.tsx, through
// /api/ai/activity). Every AI call registers while it runs; a call that
// moves to the backup says so, and the pill follows at once. Dossier runs as
// one process for one person, so this lives in memory.

type Call = { provider: ThinkingKind; changedAt: number };
type Listener = (activity: AiActivity | null) => void;
type State = { next: number; calls: Map<number, Call>; listeners: Set<Listener>; tick: number };

// On globalThis: actions, routes and jobs may each load this module.
const SLOT = Symbol.for("jobauto.ai-activity");
const store = globalThis as typeof globalThis & { [SLOT]?: State };
const state = (): State => (store[SLOT] ??= { next: 1, calls: new Map(), listeners: new Set(), tick: 0 });

/** Who is thinking: the call that changed last, so a switch to the backup shows at once. */
export function currentActivity(): AiActivity | null {
  let latest: Call | null = null;
  for (const call of state().calls.values()) if (!latest || call.changedAt >= latest.changedAt) latest = call;
  return latest && { provider: latest.provider, name: thinkingName(latest.provider) };
}

/** Calls `listener` after every change; returns how to stop. */
export function subscribeActivity(listener: Listener): () => void {
  const { listeners } = state();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function changed(): void {
  const activity = currentActivity();
  for (const listener of state().listeners) listener(activity);
}

export type Thinking = {
  /** The call moved to another provider, e.g. the backup. */
  switchTo: (provider: ThinkingKind) => void;
  /** The call ended, answered or not. */
  end: () => void;
};

/** Registers a call to `provider` until `end()`. */
export function beginThinking(provider: ThinkingKind): Thinking {
  const current = state();
  const id = current.next++;
  // A counter, not the clock: two changes in one millisecond keep their order.
  current.calls.set(id, { provider, changedAt: ++current.tick });
  changed();
  return {
    switchTo(next) {
      const call = current.calls.get(id);
      if (!call || call.provider === next) return;
      call.provider = next;
      call.changedAt = ++current.tick;
      changed();
    },
    end() {
      if (current.calls.delete(id)) changed();
    },
  };
}

/** Forgets every call and listener, for tests. */
export function resetActivity(): void {
  delete store[SLOT];
}

type AnyRequest<T> = CompletionRequest | JsonCompletionRequest<T>;

/** A provider without a backup, registering each answer it works on. */
export class ThinkingProvider implements AIProvider {
  constructor(readonly inner: AIProvider) {}

  get kind() {
    return this.inner.kind;
  }

  get model() {
    return this.inner.model;
  }

  complete(request: CompletionRequest): Promise<string>;
  complete<T>(request: JsonCompletionRequest<T>): Promise<T>;
  async complete<T>(request: AnyRequest<T>): Promise<string | T> {
    const thinking = beginThinking(this.inner.kind);
    try {
      return await (this.inner.complete as (request: AnyRequest<T>) => Promise<string | T>).call(this.inner, request);
    } finally {
      thinking.end();
    }
  }

  listModels(signal?: AbortSignal): Promise<string[]> {
    return this.inner.listModels(signal);
  }

  test(signal?: AbortSignal): Promise<{ model: string; latencyMs: number }> {
    return this.inner.test(signal);
  }
}

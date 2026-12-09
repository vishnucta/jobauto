import { beforeEach, describe, expect, it, vi } from "vitest";

import { currentActivity, resetActivity, subscribeActivity } from "./activity";
import { AiError } from "./errors";
import { BACKUP_SECONDS, canHandOn, FallbackProvider, fallbackStatus, pause, resetFallback, RETRIES, RETRY_SECONDS } from "./fallback";
import type { AIProvider } from "./provider";
import type { AiActivity } from "./provider-options";

vi.mock("@/lib/log", () => ({ logServerWarning: vi.fn(), logServerError: vi.fn() }));

type Fake = AIProvider & { complete: ReturnType<typeof vi.fn> };

function fake(kind: string, answer: () => Promise<string>): Fake {
  return {
    kind: kind as AIProvider["kind"],
    model: `${kind.toLowerCase()}-model`,
    complete: vi.fn(answer),
    listModels: vi.fn(async () => [`${kind.toLowerCase()}-model`]),
    test: vi.fn(async () => ({ model: `${kind.toLowerCase()}-model`, latencyMs: 10 })),
  } as Fake;
}

const request = { task: "extract-posting", system: "s", messages: [{ role: "user" as const, content: "hi" }] } as Parameters<AIProvider["complete"]>[0];
const KEY = "GROQ groq-model ANTHROPIC claude";
const SECOND = 1000;

let now = 1_000_000;
let waits: number[] = [];
const options = {
  now: () => now,
  // Waiting moves the clock instead of taking time.
  wait: async (ms: number) => {
    waits.push(ms);
    now += ms;
  },
};

const failing = (kind: Parameters<typeof AiError.of>[0]) => async () => Promise.reject(AiError.of(kind));

beforeEach(() => {
  resetFallback();
  resetActivity();
  now = 1_000_000;
  waits = [];
});

describe("FallbackProvider", () => {
  it("answers from the provider while it works, and never asks the backup", async () => {
    const primary = fake("GROQ", async () => "from groq");
    const backup = fake("ANTHROPIC", async () => "from claude");
    const ai = new FallbackProvider(primary, backup, KEY, options);
    expect(await ai.complete(request)).toBe("from groq");
    expect(backup.complete).not.toHaveBeenCalled();
    expect(waits).toEqual([]);
    expect(ai.kind).toBe("GROQ");
    expect(ai.model).toBe("groq-model");
  });

  it(`asks the provider again ${RETRIES} times, ${RETRY_SECONDS} s apart, and stops once it answers`, async () => {
    let calls = 0;
    const primary = fake("GROQ", async () => (++calls < 3 ? Promise.reject(AiError.of("rate-limited")) : "from groq"));
    const backup = fake("ANTHROPIC", async () => "from claude");
    const ai = new FallbackProvider(primary, backup, KEY, options);
    expect(await ai.complete(request)).toBe("from groq");
    expect(primary.complete).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([RETRY_SECONDS * SECOND, RETRY_SECONDS * SECOND]);
    expect(backup.complete).not.toHaveBeenCalled();
    expect(fallbackStatus(KEY, now)).toEqual({ until: null, reason: null });
  });

  it(`after ${RETRIES} failed retries the backup answers, and then answers everything for ${BACKUP_SECONDS} s`, async () => {
    let groqUp = false;
    const primary = fake("GROQ", async () => (groqUp ? "from groq" : Promise.reject(AiError.of("rate-limited"))));
    const backup = fake("ANTHROPIC", async () => "from claude");
    const ai = new FallbackProvider(primary, backup, KEY, options);

    expect(await ai.complete(request)).toBe("from claude");
    expect(primary.complete).toHaveBeenCalledTimes(1 + RETRIES);
    expect(waits).toEqual(Array(RETRIES).fill(RETRY_SECONDS * SECOND));
    expect(fallbackStatus(KEY, now)).toEqual({ until: new Date(now + BACKUP_SECONDS * SECOND).toISOString(), reason: AiError.of("rate-limited").message });

    // During the backup's turn the provider isn't asked at all, even once it's back.
    groqUp = true;
    now += (BACKUP_SECONDS - 1) * SECOND;
    expect(await ai.complete(request)).toBe("from claude");
    expect(primary.complete).toHaveBeenCalledTimes(1 + RETRIES);

    // After it, the provider goes first again.
    now += 2 * SECOND;
    expect(fallbackStatus(KEY, now).until).toBeNull();
    expect(await ai.complete(request)).toBe("from groq");
    expect(fallbackStatus(KEY, now)).toEqual({ until: null, reason: null });
  });

  it.each(["unreachable", "busy", "invalid-output", "cut-off", "provider"] as const)("retries a %s failure before handing it on", async (kind) => {
    const primary = fake("GROQ", failing(kind));
    const ai = new FallbackProvider(primary, fake("ANTHROPIC", async () => "from claude"), KEY, options);
    expect(await ai.complete(request)).toBe("from claude");
    expect(primary.complete).toHaveBeenCalledTimes(1 + RETRIES);
  });

  it.each(["credit", "timeout"] as const)("hands a %s failure to the backup at once, and the backup takes its turn", async (kind) => {
    const primary = fake("GROQ", failing(kind));
    const ai = new FallbackProvider(primary, fake("ANTHROPIC", async () => "from claude"), KEY, options);
    expect(await ai.complete(request)).toBe("from claude");
    expect(primary.complete).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
    expect(fallbackStatus(KEY, now).until).not.toBeNull();
  });

  it("hands a request too long for the provider to the backup at once, without a turn for the backup", async () => {
    const primary = fake("GROQ", failing("too-long"));
    const ai = new FallbackProvider(primary, fake("ANTHROPIC", async () => "from claude"), KEY, options);
    expect(await ai.complete(request)).toBe("from claude");
    expect(primary.complete).toHaveBeenCalledTimes(1);
    expect(fallbackStatus(KEY, now).until).toBeNull();
  });

  it("never hands on a wrong key, an unknown model, a setup problem or a cancel", async () => {
    for (const error of [AiError.of("auth"), AiError.unknownModel("x"), AiError.config("No model"), AiError.of("cancelled"), AiError.of("not-posting")]) {
      const primary = fake("GROQ", async () => Promise.reject(error));
      const backup = fake("ANTHROPIC", async () => "from claude");
      const ai = new FallbackProvider(primary, backup, KEY, options);
      await expect(ai.complete(request)).rejects.toBe(error);
      expect(primary.complete).toHaveBeenCalledTimes(1);
      expect(backup.complete).not.toHaveBeenCalled();
    }
  });

  it("doesn't retry or hand on a request that was cancelled, whatever the error says", async () => {
    const controller = new AbortController();
    controller.abort();
    const primary = fake("GROQ", failing("rate-limited"));
    const backup = fake("ANTHROPIC", async () => "from claude");
    const ai = new FallbackProvider(primary, backup, KEY, options);
    await expect(ai.complete({ ...request, signal: controller.signal })).rejects.toMatchObject({ kind: "rate-limited" });
    expect(primary.complete).toHaveBeenCalledTimes(1);
    expect(backup.complete).not.toHaveBeenCalled();
  });

  it("stops waiting between retries when the request is cancelled", async () => {
    const controller = new AbortController();
    const primary = fake("GROQ", failing("busy"));
    const backup = fake("ANTHROPIC", async () => "from claude");
    let waiting = false;
    const ai = new FallbackProvider(primary, backup, KEY, {
      now: () => now,
      wait: (ms, signal) => {
        waiting = true;
        return pause(ms, signal);
      },
    });
    const answer = ai.complete({ ...request, signal: controller.signal });
    await vi.waitFor(() => expect(waiting).toBe(true));
    controller.abort();
    await expect(answer).rejects.toMatchObject({ kind: "cancelled" });
    expect(backup.complete).not.toHaveBeenCalled();
  });

  it("lets other errors through as they are", async () => {
    const bug = new TypeError("bug");
    const backup = fake("ANTHROPIC", async () => "from claude");
    const ai = new FallbackProvider(fake("GROQ", async () => Promise.reject(bug)), backup, KEY, options);
    await expect(ai.complete(request)).rejects.toBe(bug);
    expect(backup.complete).not.toHaveBeenCalled();
  });

  it("asks the provider when the backup fails during its turn", async () => {
    let groqUp = false;
    const primary = fake("GROQ", async () => (groqUp ? "from groq" : Promise.reject(AiError.of("credit"))));
    const backup = fake("ANTHROPIC", async () => Promise.reject(AiError.of("busy")));
    const ai = new FallbackProvider(primary, backup, KEY, options);
    await expect(ai.complete(request)).rejects.toMatchObject({ kind: "busy" });
    expect(fallbackStatus(KEY, now).until).not.toBeNull();
    groqUp = true;
    expect(await ai.complete(request)).toBe("from groq");
    expect(fallbackStatus(KEY, now)).toEqual({ until: null, reason: null });
  });

  it("keeps the backup's turn for its own pair of providers", async () => {
    const ai = new FallbackProvider(fake("GROQ", failing("credit")), fake("ANTHROPIC", async () => "ok"), KEY, options);
    await ai.complete(request);
    expect(fallbackStatus(KEY, now).until).not.toBeNull();
    expect(fallbackStatus("NVIDIA x GEMINI y", now)).toEqual({ until: null, reason: null });
    const other = new FallbackProvider(fake("NVIDIA", async () => "ok"), fake("GEMINI", async () => "ok"), "NVIDIA x GEMINI y", options);
    expect(await other.complete(request)).toBe("ok");
    expect(fallbackStatus(KEY, now)).toEqual({ until: null, reason: null });
  });

  it("lists models and tests the connection with the provider only", async () => {
    const primary = fake("GROQ", async () => "x");
    const backup = fake("ANTHROPIC", async () => "y");
    const ai = new FallbackProvider(primary, backup, KEY, options);
    expect(await ai.listModels()).toEqual(["groq-model"]);
    expect((await ai.test()).model).toBe("groq-model");
    expect(backup.listModels).not.toHaveBeenCalled();
    expect(backup.test).not.toHaveBeenCalled();
  });
});

describe("who is thinking", () => {
  it("names the provider at work, whichever it is, then the backup the moment it takes over, then no one", async () => {
    const seen: (string | null)[] = [];
    const stop = subscribeActivity((activity: AiActivity | null) => seen.push(activity?.name ?? null));
    const ai = new FallbackProvider(fake("NVIDIA", failing("busy")), fake("GEMINI", async () => "from gemini"), "NVIDIA x GEMINI y", options);
    expect(await ai.complete(request)).toBe("from gemini");
    stop();
    expect(seen).toEqual(["NVIDIA", "Gemini", null]);
    expect(currentActivity()).toBeNull();
  });

  it("calls Anthropic's models Claude, and starts with the backup during its turn", async () => {
    const seen: (string | null)[] = [];
    const ai = new FallbackProvider(fake("GROQ", failing("credit")), fake("ANTHROPIC", async () => "from claude"), KEY, options);
    await ai.complete(request);
    const stop = subscribeActivity((activity) => seen.push(activity?.name ?? null));
    await ai.complete(request);
    stop();
    expect(seen).toEqual(["Claude", null]);
  });

  it("stays on the provider while it waits to retry", async () => {
    const seen: (string | null)[] = [];
    let calls = 0;
    const ai = new FallbackProvider(
      fake("GROQ", async () => (++calls < 2 ? Promise.reject(AiError.of("rate-limited")) : "from groq")),
      fake("ANTHROPIC", async () => "from claude"),
      KEY,
      {
        ...options,
        wait: async (ms) => {
          seen.push(`waiting: ${currentActivity()?.name}`);
          await options.wait(ms);
        },
      },
    );
    const stop = subscribeActivity((activity) => seen.push(activity?.name ?? null));
    await ai.complete(request);
    stop();
    expect(seen).toEqual(["Groq", "waiting: Groq", null]);
  });

  it("ends even when the call fails", async () => {
    const ai = new FallbackProvider(fake("GROQ", failing("auth")), fake("ANTHROPIC", async () => "x"), KEY, options);
    await expect(ai.complete(request)).rejects.toMatchObject({ kind: "auth" });
    expect(currentActivity()).toBeNull();
  });
});

describe("pause", () => {
  it("stops with Cancelled when the request is cancelled", async () => {
    const controller = new AbortController();
    const waiting = pause(60_000, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ kind: "cancelled" });
  });
});

describe("canHandOn", () => {
  it("is only for AI errors another provider can fix", () => {
    expect(canHandOn(AiError.of("rate-limited"))).toBe(true);
    expect(canHandOn(AiError.of("auth"))).toBe(false);
    expect(canHandOn(new Error("x"))).toBe(false);
  });
});

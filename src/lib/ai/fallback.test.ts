import { beforeEach, describe, expect, it, vi } from "vitest";

import { AiError } from "./errors";
import { BACKUP_MINUTES, canHandOn, FallbackProvider, fallbackStatus, resetFallback, SWITCH_AFTER_FAILURES } from "./fallback";
import type { AIProvider } from "./provider";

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
const MINUTE = 60_000;

let now = 1_000_000;
const clock = () => now;

beforeEach(() => {
  resetFallback();
  now = 1_000_000;
});

describe("FallbackProvider", () => {
  it("answers from the provider while it works, and never asks the backup", async () => {
    const primary = fake("GROQ", async () => "from groq");
    const backup = fake("ANTHROPIC", async () => "from claude");
    const ai = new FallbackProvider(primary, backup, KEY, clock);
    expect(await ai.complete(request)).toBe("from groq");
    expect(backup.complete).not.toHaveBeenCalled();
    expect(ai.kind).toBe("GROQ");
    expect(ai.model).toBe("groq-model");
  });

  it("hands a rate-limited request to the backup, and counts the failure", async () => {
    const primary = fake("GROQ", async () => Promise.reject(AiError.of("rate-limited")));
    const backup = fake("ANTHROPIC", async () => "from claude");
    const ai = new FallbackProvider(primary, backup, KEY, clock);
    expect(await ai.complete(request)).toBe("from claude");
    expect(backup.complete).toHaveBeenCalledWith(request);
    expect(fallbackStatus(KEY, now)).toEqual({ failures: 1, until: null, reason: AiError.of("rate-limited").message });
  });

  it.each(["unreachable", "credit", "busy", "timeout", "too-long", "invalid-output", "cut-off", "provider"] as const)("hands on a %s failure", async (kind) => {
    const backup = fake("ANTHROPIC", async () => "from claude");
    const ai = new FallbackProvider(fake("GROQ", async () => Promise.reject(AiError.of(kind))), backup, KEY, clock);
    expect(await ai.complete(request)).toBe("from claude");
  });

  it("never hands on a wrong key, an unknown model, a setup problem or a cancel", async () => {
    for (const error of [AiError.of("auth"), AiError.unknownModel("x"), AiError.config("No model"), AiError.of("cancelled"), AiError.of("not-posting")]) {
      const backup = fake("ANTHROPIC", async () => "from claude");
      const ai = new FallbackProvider(fake("GROQ", async () => Promise.reject(error)), backup, KEY, clock);
      await expect(ai.complete(request)).rejects.toBe(error);
      expect(backup.complete).not.toHaveBeenCalled();
    }
  });

  it("doesn't hand on a request that was cancelled, whatever the error says", async () => {
    const controller = new AbortController();
    controller.abort();
    const backup = fake("ANTHROPIC", async () => "from claude");
    const ai = new FallbackProvider(fake("GROQ", async () => Promise.reject(AiError.of("timeout"))), backup, KEY, clock);
    await expect(ai.complete({ ...request, signal: controller.signal })).rejects.toMatchObject({ kind: "timeout" });
    expect(backup.complete).not.toHaveBeenCalled();
  });

  it("lets other errors through as they are", async () => {
    const bug = new TypeError("bug");
    const backup = fake("ANTHROPIC", async () => "from claude");
    const ai = new FallbackProvider(fake("GROQ", async () => Promise.reject(bug)), backup, KEY, clock);
    await expect(ai.complete(request)).rejects.toBe(bug);
    expect(backup.complete).not.toHaveBeenCalled();
  });

  it("switches after 3 failures in a row, for 3 minutes", () => {
    expect(SWITCH_AFTER_FAILURES).toBe(3);
    expect(BACKUP_MINUTES).toBe(3);
  });

  it(`after ${SWITCH_AFTER_FAILURES} failures in a row, the backup answers everything for ${BACKUP_MINUTES} minutes, then the provider is tried again`, async () => {
    let groqUp = false;
    const primary = fake("GROQ", async () => (groqUp ? "from groq" : Promise.reject(AiError.of("busy"))));
    const backup = fake("ANTHROPIC", async () => "from claude");
    const ai = new FallbackProvider(primary, backup, KEY, clock);

    for (let i = 0; i < SWITCH_AFTER_FAILURES; i++) expect(await ai.complete(request)).toBe("from claude");
    expect(primary.complete).toHaveBeenCalledTimes(SWITCH_AFTER_FAILURES);
    const status = fallbackStatus(KEY, now);
    expect(status.failures).toBe(SWITCH_AFTER_FAILURES);
    expect(status.until).toBe(new Date(now + BACKUP_MINUTES * MINUTE).toISOString());

    // During the break the provider isn't asked at all, even once it's back.
    groqUp = true;
    now += (BACKUP_MINUTES - 1) * MINUTE;
    expect(await ai.complete(request)).toBe("from claude");
    expect(primary.complete).toHaveBeenCalledTimes(SWITCH_AFTER_FAILURES);

    // After it, the provider answers again, and the count starts over.
    now += 2 * MINUTE;
    expect(fallbackStatus(KEY, now).until).toBeNull();
    expect(await ai.complete(request)).toBe("from groq");
    expect(fallbackStatus(KEY, now)).toEqual({ failures: 0, until: null, reason: null });
  });

  it("an answer from the provider after the break clears the status", async () => {
    let fail = true;
    const ai = new FallbackProvider(
      fake("GROQ", async () => (fail ? Promise.reject(AiError.of("busy")) : "from groq")),
      fake("ANTHROPIC", async () => "from claude"),
      KEY,
      clock,
    );
    for (let i = 0; i < SWITCH_AFTER_FAILURES; i++) expect(await ai.complete(request)).toBe("from claude");
    expect(fallbackStatus(KEY, now).until).not.toBeNull();
    fail = false;
    now += (BACKUP_MINUTES + 1) * MINUTE;
    expect(await ai.complete(request)).toBe("from groq");
    expect(fallbackStatus(KEY, now)).toEqual({ failures: 0, until: null, reason: null });
  });

  it("an answer from the provider before the third failure resets the count", async () => {
    let fail = true;
    const primary = fake("GROQ", async () => (fail ? Promise.reject(AiError.of("busy")) : "from groq"));
    const ai = new FallbackProvider(primary, fake("ANTHROPIC", async () => "from claude"), KEY, clock);
    await ai.complete(request);
    await ai.complete(request);
    fail = false;
    expect(await ai.complete(request)).toBe("from groq");
    fail = true;
    await ai.complete(request);
    expect(fallbackStatus(KEY, now)).toMatchObject({ failures: 1, until: null });
    expect(primary.complete).toHaveBeenCalledTimes(4);
  });

  it("asks the provider when the backup fails during the break", async () => {
    let groqUp = false;
    const primary = fake("GROQ", async () => (groqUp ? "from groq" : Promise.reject(AiError.of("rate-limited"))));
    const backup = fake("ANTHROPIC", async () => Promise.reject(AiError.of("credit")));
    const ai = new FallbackProvider(primary, backup, KEY, clock);
    for (let i = 0; i < SWITCH_AFTER_FAILURES; i++) await expect(ai.complete(request)).rejects.toMatchObject({ kind: "credit" });
    expect(fallbackStatus(KEY, now).until).not.toBeNull();
    groqUp = true;
    expect(await ai.complete(request)).toBe("from groq");
    expect(fallbackStatus(KEY, now)).toEqual({ failures: 0, until: null, reason: null });
  });

  it("starts the count again for another pair of providers", async () => {
    const ai = new FallbackProvider(fake("GROQ", async () => Promise.reject(AiError.of("busy"))), fake("ANTHROPIC", async () => "ok"), KEY, clock);
    await ai.complete(request);
    expect(fallbackStatus(KEY, now).failures).toBe(1);
    expect(fallbackStatus("NVIDIA x ANTHROPIC y", now)).toEqual({ failures: 0, until: null, reason: null });
    const other = new FallbackProvider(fake("NVIDIA", async () => "ok"), fake("ANTHROPIC", async () => "ok"), "NVIDIA x ANTHROPIC y", clock);
    await other.complete(request);
    expect(fallbackStatus(KEY, now).failures).toBe(0);
  });

  it("lists models and tests the connection with the provider only", async () => {
    const primary = fake("GROQ", async () => "x");
    const backup = fake("ANTHROPIC", async () => "y");
    const ai = new FallbackProvider(primary, backup, KEY, clock);
    expect(await ai.listModels()).toEqual(["groq-model"]);
    expect((await ai.test()).model).toBe("groq-model");
    expect(backup.listModels).not.toHaveBeenCalled();
    expect(backup.test).not.toHaveBeenCalled();
  });
});

describe("canHandOn", () => {
  it("is only for AI errors another provider can fix", () => {
    expect(canHandOn(AiError.of("rate-limited"))).toBe(true);
    expect(canHandOn(AiError.of("auth"))).toBe(false);
    expect(canHandOn(new Error("x"))).toBe(false);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

import { beginThinking, currentActivity, resetActivity, subscribeActivity, ThinkingProvider } from "./activity";
import type { AIProvider } from "./provider";
import { thinkingName } from "./provider-options";

beforeEach(() => resetActivity());

describe("who is thinking", () => {
  it("is the call that changed last, and no one once all have ended", () => {
    const groq = beginThinking("GROQ");
    const nvidia = beginThinking("NVIDIA");
    expect(currentActivity()).toEqual({ provider: "NVIDIA", name: "NVIDIA" });
    groq.switchTo("ANTHROPIC");
    expect(currentActivity()).toEqual({ provider: "ANTHROPIC", name: "Claude" });
    groq.end();
    expect(currentActivity()?.name).toBe("NVIDIA");
    nvidia.end();
    nvidia.end();
    expect(currentActivity()).toBeNull();
  });

  it("tells listeners about each change, and stops when asked", () => {
    const listener = vi.fn();
    const stop = subscribeActivity(listener);
    const call = beginThinking("GROQ");
    call.switchTo("GROQ");
    call.end();
    stop();
    beginThinking("GROQ");
    expect(listener.mock.calls).toEqual([[{ provider: "GROQ", name: "Groq" }], [null]]);
  });

  it("names every provider by what Settings calls it, Anthropic as Claude", () => {
    expect(thinkingName("ANTHROPIC")).toBe("Claude");
    expect(thinkingName("GROQ")).toBe("Groq");
    expect(thinkingName("GEMINI")).toBe("Gemini");
    expect(thinkingName("LOCAL")).toBe("Your local model");
  });
});

describe("ThinkingProvider", () => {
  it("registers while the provider works, also when it fails", async () => {
    let during: string | undefined;
    const inner = {
      kind: "MISTRAL",
      model: "m",
      complete: vi.fn(async () => {
        during = currentActivity()?.name;
        throw new Error("down");
      }),
      listModels: vi.fn(),
      test: vi.fn(),
    } as unknown as AIProvider;
    const ai = new ThinkingProvider(inner);
    await expect(ai.complete({ task: "extract-posting", system: "s", messages: [] } as never)).rejects.toThrow("down");
    expect(during).toBe("Mistral");
    expect(currentActivity()).toBeNull();
    expect(ai.kind).toBe("MISTRAL");
  });
});

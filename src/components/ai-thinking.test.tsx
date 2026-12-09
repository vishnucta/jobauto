import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AiThinking } from "./ai-thinking";

class FakeSource {
  static last: FakeSource | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeSource.last = this;
  }
  send(data: unknown) {
    act(() => this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) })));
  }
  close() {
    this.closed = true;
  }
}

beforeEach(() => vi.stubGlobal("EventSource", FakeSource));
afterEach(() => vi.unstubAllGlobals());

describe("AiThinking", () => {
  it("names whoever is thinking, follows a switch to the backup, and goes away when done", () => {
    const { unmount } = render(<AiThinking />);
    const source = FakeSource.last!;
    expect(source.url).toBe("/api/ai/activity");
    expect(screen.queryByText(/is thinking/)).not.toBeInTheDocument();

    source.send({ provider: "GROQ", name: "Groq" });
    expect(screen.getByRole("status")).toHaveTextContent("Groq is thinking");

    source.send({ provider: "ANTHROPIC", name: "Claude" });
    expect(screen.getByRole("status")).toHaveTextContent("Claude is thinking");
    expect(screen.queryByText("Groq is thinking")).not.toBeInTheDocument();

    source.send(null);
    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(screen.queryByText(/is thinking/)).not.toBeInTheDocument();

    unmount();
    expect(source.closed).toBe(true);
  });
});

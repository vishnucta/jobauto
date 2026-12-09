import "server-only";

import type { UsageSink } from "@/lib/usage";

import type { ChatAnswer, ChatCall } from "../provider";
import { OpenAICompatibleProvider } from "./openai-compatible";

/**
 * Room for a model to think before it writes. DeepSeek's thinking counts
 * towards `max_tokens`: without room on top, a long think on a resume leaves
 * none for the answer, which then comes back cut off. A resume asks for
 * 4,096, so its limit is 32,768: V4 Flash and V4 Pro both used up 8,192 on
 * one and were cut off (jobauto fork). DeepSeek's V4 models take far more
 * output than that, and only what's written is billed, not the limit.
 */
export const DEEPSEEK_THINKING_TOKENS = 28_672;

/**
 * DeepSeek, through its OpenAI-compatible API, with room to think on top of
 * each answer. Through OpenAI-compatible, DeepSeek's API is told to answer
 * without thinking first instead (servers.ts); here its models think.
 */
export class DeepSeekProvider extends OpenAICompatibleProvider {
  constructor(baseURL: string, apiKey: string | null, model: string | null, timeoutMs: number, onUsage?: UsageSink) {
    super("DEEPSEEK", baseURL, apiKey, model, timeoutMs, onUsage);
  }

  protected override chat(call: ChatCall): Promise<ChatAnswer> {
    return super.chat({ ...call, maxTokens: call.maxTokens + DEEPSEEK_THINKING_TOKENS });
  }

  /** The room for thinking is made in chat(), on every request. */
  protected override thinkingRoom(): number {
    return 0;
  }

  /** The server's fields without `thinking`, which turns the thinking off. */
  protected override serverFields(): Record<string, unknown> {
    const fields = { ...super.serverFields() };
    delete fields.thinking;
    return fields;
  }
}

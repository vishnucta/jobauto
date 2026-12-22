import "server-only";

import { AiProvider } from "@/generated/prisma/enums";
import { recordUsage } from "@/lib/usage-data";

import { ThinkingProvider } from "./activity";
import { loadActiveBackupConfig, loadAiConfig, type AiConfig } from "./config";
import { AiError } from "./errors";
import { fallbackKey, FallbackProvider } from "./fallback";
import { logServerWarning } from "@/lib/log";
import { providerOption } from "./provider-options";
import type { AIProvider } from "./provider";
import { AnthropicProvider } from "./providers/anthropic";
import { DeepSeekProvider } from "./providers/deepseek";
import { LocalProvider } from "./providers/local";
import { LmStudioProvider } from "./providers/lmstudio";
import { MistralProvider } from "./providers/mistral";
import { OpenAICompatibleProvider } from "./providers/openai-compatible";
import { namedWhenUnreachable } from "./unreachable";

export { AiError } from "./errors";
export type { AIProvider,    } from "./provider";

/**
 * A provider for `config`, keeping each answer's tokens for the Usage screen.
 * A saved key that can't be read stops hosted providers with a clear message,
 * and one that can't be reached says which provider and address it is (E37-2).
 */
export function createProvider(config: AiConfig): AIProvider {
  return namedWhenUnreachable(providerFor(config), config.provider, config.baseUrl);
}

function providerFor(config: AiConfig): AIProvider {
  const { provider, baseUrl, model, apiKey, apiKeyProblem, timeoutMs, thinking } = config;
  if (apiKeyProblem && providerOption(provider).apiKey) throw AiError.config(apiKeyProblem);
  switch (provider) {
    case AiProvider.LOCAL:
      return new LocalProvider(baseUrl, model, timeoutMs, recordUsage, thinking);
    case AiProvider.OPENAI:
      return new OpenAICompatibleProvider("OPENAI", baseUrl, apiKey, model, timeoutMs, recordUsage, thinking);
    case AiProvider.ANTHROPIC:
      return new AnthropicProvider(baseUrl, apiKey, model, timeoutMs, recordUsage);
    case AiProvider.MISTRAL:
      return new MistralProvider(baseUrl, apiKey, model, timeoutMs, recordUsage);
    case AiProvider.GROQ:
      return new OpenAICompatibleProvider("GROQ", baseUrl, apiKey, model, timeoutMs, recordUsage);
    case AiProvider.DEEPSEEK:
      return new DeepSeekProvider(baseUrl, apiKey, model, timeoutMs, recordUsage);
    case AiProvider.GEMINI:
      return new OpenAICompatibleProvider("GEMINI", baseUrl, apiKey, model, timeoutMs, recordUsage);
    case AiProvider.NVIDIA:
      return new OpenAICompatibleProvider("NVIDIA", baseUrl, apiKey, model, timeoutMs, recordUsage);
    case AiProvider.LMSTUDIO:
      return new LmStudioProvider(baseUrl, apiKey, model, timeoutMs, recordUsage);
  }
}

/**
 * The provider configured in Settings, or by the DOSSIER_AI_* variables,
 * with the backup from Settings behind it if there is one and it's on (jobauto fork,
 * fallback.ts). A backup that can't be used (its key can't be read) is
 * left out, and the provider answers alone. Either way each call tells the
 * busy pill who is thinking (activity.ts).
 */
export async function getAiProvider(): Promise<AIProvider> {
  const config = await loadAiConfig();
  const primary = createProvider(config);
  const backupConfig = await loadActiveBackupConfig();
  // Alone, it still tells the busy pill when it's thinking.
  if (!backupConfig) return new ThinkingProvider(primary);
  let backup: AIProvider;
  try {
    backup = createProvider(backupConfig);
  } catch (error) {
    if (!(error instanceof AiError)) throw error;
    logServerWarning("AI fallback", `The backup ${backupConfig.provider} can't be used: ${error.message}`);
    return new ThinkingProvider(primary);
  }
  return new FallbackProvider(primary, backup, fallbackKey(config, backupConfig));
}

import type { AgentSessionConfig } from "@getpaseo/protocol/agent-types";

export function buildWorkspaceDraftAgentConfig(input: {
  provider: AgentSessionConfig["provider"];
  cwd: string;
  modeId?: string;
  model?: string;
  thinkingOptionId?: string;
  providerOptions?: Record<string, unknown>;
  systemPrompt?: string;
}): AgentSessionConfig {
  const hasProviderOptions =
    input.providerOptions !== undefined && Object.keys(input.providerOptions).length > 0;
  return {
    provider: input.provider,
    cwd: input.cwd,
    ...(input.modeId ? { modeId: input.modeId } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
    ...(hasProviderOptions ? { providerOptions: input.providerOptions } : {}),
    ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
  };
}

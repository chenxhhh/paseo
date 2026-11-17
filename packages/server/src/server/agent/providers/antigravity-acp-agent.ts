import path from "node:path";
import type { Logger } from "pino";

import type { AgentModelDefinition } from "../agent-sdk-types.js";
import {
  type ACPCatalogModelResolverContext,
  type SessionStateResponse,
  deriveSelectorOptions,
  findSelectConfigOption,
} from "./acp-agent.js";
import { toDiagnosticErrorMessage } from "./diagnostic-utils.js";
import { GenericACPAgentClient } from "./generic-acp-agent.js";

export interface AntigravityACPAgentClientOptions {
  logger: Logger;
  command: [string, ...string[]];
  env?: Record<string, string>;
  providerId?: string;
  label?: string;
}

const ANTIGRAVITY_BINARY_REGEX = /^agy(?:-acp)?(?:\.(?:exe|cmd|bat))?$/i;

export function isAntigravityACPProvider(providerId: string, command: readonly string[]): boolean {
  const normalizedId = providerId.trim().toLowerCase();
  if (normalizedId === "antigravity" || normalizedId === "agy" || normalizedId === "agy-acp") {
    return true;
  }
  const executable = command[0]?.trim();
  if (!executable) {
    return false;
  }
  const baseName = path.win32.basename(executable);
  return ANTIGRAVITY_BINARY_REGEX.test(baseName);
}

/**
 * `agy acp` returns both legacy pre-expanded `models.availableModels`
 * (e.g. `gemini-4-carbon-low`, `gemini-4-carbon-medium`, `gemini-4-carbon-high`)
 * and structured `configOptions` (`category: "model"` + per-model `category: "thought_level"`).
 * Strip the redundant legacy `models` block whenever `configOptions` exposes `category: "model"`
 * so catalog discovery, session state updates, and cursor resets share one canonical model namespace.
 */
export function transformAntigravitySessionResponse(
  response: SessionStateResponse,
): SessionStateResponse {
  const modelOption = findSelectConfigOption({
    configOptions: response.configOptions,
    category: "model",
  });
  if (!modelOption || !response.models) {
    return response;
  }
  const { models: _legacyModels, ...rest } = response;
  return rest;
}

/**
 * Probes each base model in a disposable catalog session so models with reasoning levels
 * (e.g. `gemini-4-*`, `claude-*`) keep their `thought_level` options while models without
 * effort controls (e.g. `gpt-oss-120b-medium`) omit `thinkingOptions`.
 */
export async function resolveAntigravityCatalogModels({
  connection,
  sessionId,
  models,
  configOptions,
  runRequest,
  transformConfigOptions,
  logger,
  provider,
}: ACPCatalogModelResolverContext): Promise<AgentModelDefinition[]> {
  if (models.length <= 1) {
    return models;
  }
  const modelOption = findSelectConfigOption({ configOptions, category: "model" });
  if (!modelOption) {
    return models;
  }

  const resolved: AgentModelDefinition[] = [];
  for (const model of models) {
    try {
      const response = await runRequest(() =>
        connection.setSessionConfigOption({
          sessionId,
          configId: modelOption.id,
          value: model.id,
        }),
      );
      const modelConfigOptions = transformConfigOptions(response.configOptions ?? []);
      const thinkingOptions = deriveSelectorOptions(modelConfigOptions, "thought_level");
      resolved.push({
        ...model,
        thinkingOptions: thinkingOptions.length > 0 ? thinkingOptions : undefined,
        defaultThinkingOptionId:
          thinkingOptions.find((option) => option.isDefault)?.id ?? undefined,
      });
    } catch (error) {
      const errorMessage = toDiagnosticErrorMessage(error);
      if (model.isDefault) {
        logger.warn(
          { modelId: model.id, error: errorMessage },
          `${provider} catalog probe could not refresh thinking options for current model "${model.id}"; keeping session options`,
        );
        resolved.push(model);
        continue;
      }
      logger.warn(
        { modelId: model.id, error: errorMessage },
        `${provider} catalog probe could not resolve thinking options for model "${model.id}"; omitting thinking options`,
      );
      resolved.push({
        ...model,
        thinkingOptions: undefined,
        defaultThinkingOptionId: undefined,
      });
    }
  }
  return resolved;
}

export class AntigravityACPAgentClient extends GenericACPAgentClient {
  constructor(options: AntigravityACPAgentClientOptions) {
    super({
      logger: options.logger,
      command: options.command,
      env: options.env,
      providerId: options.providerId,
      label: options.label,
      sessionResponseTransformer: transformAntigravitySessionResponse,
      catalogModelResolver: resolveAntigravityCatalogModels,
      recreateOnSessionLost: true,
    });
  }
}

import { PassThrough } from "node:stream";
import { Readable, Writable } from "node:stream";
import {
  AgentSideConnection,
  ClientSideConnection,
  PROTOCOL_VERSION,
  ndJsonStream,
  type Agent,
  type InitializeResponse,
  type SessionConfigOption,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { describe, expect, test, vi } from "vitest";

import { buildPaseoToolDisplay } from "@getpaseo/protocol/paseo-tool-presentation/index";
import { buildToolCallDisplayModel } from "@getpaseo/protocol/tool-call-display";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { asInternals } from "../../test-utils/class-mocks.js";
import type {
  AgentPermissionRequest,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent-sdk-types.js";
import { buildProviderRegistry } from "../provider-registry.js";
import {
  ACPAgentSession,
  DEFAULT_ACP_CAPABILITIES,
  type SessionStateResponse,
  type SpawnedACPProcess,
  buildACPClientCapabilities,
  normalizeACPFilePath,
  resolveACPToolName,
} from "./acp-agent.js";
import {
  buildACPFormElicitationResponse,
  parseACPFormElicitationRequest,
} from "./acp-elicitation.js";
import {
  AntigravityACPAgentClient,
  isAntigravityACPProvider,
  transformAntigravitySessionResponse,
} from "./antigravity-acp-agent.js";

function agyModelConfigOption(currentValue = "gemini-4-carbon"): SessionConfigOption {
  return {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue,
    options: [
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { value: "gemini-4-argon", name: "Gemini 4 Argon" },
      { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    ],
  };
}

function agyThoughtLevelConfigOption(currentValue = "medium"): SessionConfigOption {
  return {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue,
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  };
}

function agyLegacyModelsState() {
  return {
    currentModelId: "gemini-4-carbon-medium",
    availableModels: [
      { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
      { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
      { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
      { modelId: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)" },
      { modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    ],
  };
}

function createConnectedPair(
  session: ACPAgentSession,
  agentImpl: Partial<Agent>,
): {
  agentConnection: AgentSideConnection;
  clientConnection: ClientSideConnection;
  cleanup: () => void;
} {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();

  const clientStream = ndJsonStream(Writable.toWeb(clientToAgent), Readable.toWeb(agentToClient));
  const agentStream = ndJsonStream(Writable.toWeb(agentToClient), Readable.toWeb(clientToAgent));

  const clientConnection = new ClientSideConnection(() => session, clientStream);
  const agentConnection = new AgentSideConnection(
    () =>
      ({
        initialize: async () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: {},
        }),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "session-1" }),
        prompt: async () => ({ stopReason: "end_turn" }),
        cancel: async () => {},
        ...agentImpl,
      }) as Agent,
    agentStream,
  );

  return {
    agentConnection,
    clientConnection,
    cleanup: () => {
      clientToAgent.destroy();
      agentToClient.destroy();
    },
  };
}

function createTestSession(
  configOverrides: Partial<AgentSessionConfig> = {},
  sessionResponseTransformer?: (response: SessionStateResponse) => SessionStateResponse,
): ACPAgentSession {
  return new ACPAgentSession(
    {
      provider: "acp",
      cwd: "/tmp/agy-test",
      ...configOverrides,
    },
    {
      provider: "acp",
      logger: createTestLogger(),
      defaultCommand: ["agy", "acp"],
      defaultModes: [],
      capabilities: DEFAULT_ACP_CAPABILITIES,
      sessionResponseTransformer,
    },
  );
}

describe("ACP form elicitation -> Paseo QuestionFormCard", () => {
  test("maps agy ask_question single-select, multi-select with commas + custom write-in, and free-text questions round-trip over ACP wire", async () => {
    const session = createTestSession({
      featureValues: { auto_accept: true },
    });
    const { agentConnection, clientConnection, cleanup } = createConnectedPair(session, {});
    try {
      const internals = asInternals<{
        sessionId: string | null;
        connection: ClientSideConnection;
        activeForegroundTurnId: string | null;
      }>(session);
      internals.sessionId = "session-agy-1";
      internals.connection = clientConnection;
      internals.activeForegroundTurnId = "turn-1";

      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      const elicitationPromise = agentConnection.extMethod("elicitation/create", {
        sessionId: "session-agy-1",
        mode: "form",
        message: "The agent has 4 questions.",
        requestedSchema: {
          type: "object",
          properties: {
            q1: {
              type: "string",
              title: "当前第一步你希望以什么形式交付？",
              oneOf: [
                {
                  const: "opt_excalidraw",
                  title: "(Recommended) 先在 Excalidraw 中绘制新流程架构图",
                },
                {
                  const: "opt_markdown",
                  title: "直接输出详细的架构改造设计文档",
                },
              ],
            },
            q1_other: {
              type: "string",
              title: "Other",
              description: "Optional free-form answer to: 当前第一步你希望以什么形式交付？",
            },
            q2: {
              type: "array",
              title: "单游戏定制允许开放到什么实现形态？",
              items: {
                anyOf: [
                  {
                    const: "sandbox_code",
                    title: "受沙箱约束代码, 含只读状态投影与筛选器",
                  },
                  {
                    const: "json_declarative",
                    title: "仅限声明式 JSON 配置",
                  },
                ],
              },
            },
            q2_other: {
              type: "string",
              title: "Other",
              description: "Optional free-form answer",
            },
            q3: {
              type: "string",
              title: "退出条件怎么定？",
              oneOf: [
                { const: "max_rounds", title: "达到 3~5 轮上限退出" },
                { const: "until_budget", title: "持续返修直到耗尽预算" },
              ],
            },
            q3_other: {
              type: "string",
              title: "Other",
            },
            q4_other: {
              type: "string",
              title: "还有其他补充约束吗？",
            },
          },
        },
      });

      await vi.waitFor(() => {
        expect(session.getPendingPermissions()).toHaveLength(1);
      });

      // Even with auto_accept: true, elicitation questions MUST pause for user input.
      const pendingRequest: AgentPermissionRequest = session.getPendingPermissions()[0]!;
      expect(pendingRequest.kind).toBe("question");
      expect(pendingRequest.name).toBe("ask_question");
      expect(pendingRequest.input).toEqual({
        questions: [
          {
            header: "Q1",
            question: "当前第一步你希望以什么形式交付？",
            options: [
              { label: "(Recommended) 先在 Excalidraw 中绘制新流程架构图" },
              { label: "直接输出详细的架构改造设计文档" },
            ],
            multiSelect: false,
            allowOther: true,
          },
          {
            header: "Q2",
            question: "单游戏定制允许开放到什么实现形态？",
            options: [
              { label: "受沙箱约束代码, 含只读状态投影与筛选器" },
              { label: "仅限声明式 JSON 配置" },
            ],
            multiSelect: true,
            allowOther: true,
          },
          {
            header: "Q3",
            question: "退出条件怎么定？",
            options: [{ label: "达到 3~5 轮上限退出" }, { label: "持续返修直到耗尽预算" }],
            multiSelect: false,
            allowOther: true,
          },
          {
            header: "Q4",
            question: "还有其他补充约束吗？",
            options: [],
            multiSelect: false,
            allowOther: true,
          },
        ],
      });

      const permissionRequestedEvent = events.find(
        (event) => event.type === "permission_requested",
      );
      expect(permissionRequestedEvent).toMatchObject({
        type: "permission_requested",
        turnId: "turn-1",
      });

      await session.respondToPermission(pendingRequest.id, {
        behavior: "allow",
        updatedInput: {
          ...pendingRequest.input,
          answers: {
            Q1: "(Recommended) 先在 Excalidraw 中绘制新流程架构图",
            Q2: "受沙箱约束代码, 含只读状态投影与筛选器, 仅限声明式 JSON 配置, 额外支持录制回放",
            Q3: "连续 2 轮无增益且覆盖率达标即退出",
            Q4: "所有改动必须在 worktree 中验证",
          },
        },
      });

      await expect(elicitationPromise).resolves.toEqual({
        action: "accept",
        content: {
          q1: "opt_excalidraw",
          q2: ["sandbox_code", "json_declarative"],
          q2_other: "额外支持录制回放",
          q3_other: "连续 2 轮无增益且覆盖率达标即退出",
          q4_other: "所有改动必须在 worktree 中验证",
        },
      });
      expect(session.getPendingPermissions()).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("returns action 'decline' when user dismisses QuestionFormCard and 'cancel' on interrupt or elicitation/complete", async () => {
    const session = createTestSession();
    const { agentConnection, clientConnection, cleanup } = createConnectedPair(session, {});
    try {
      const internals = asInternals<{
        sessionId: string | null;
        connection: ClientSideConnection;
      }>(session);
      internals.sessionId = "session-agy-2";
      internals.connection = clientConnection;

      const dismissedPromise = agentConnection.extMethod("elicitation/create", {
        sessionId: "session-agy-2",
        mode: "form",
        message: "Pick one",
        requestedSchema: {
          type: "object",
          properties: {
            q1: {
              type: "string",
              title: "Pick one",
              oneOf: [{ const: "a", title: "Option A" }],
            },
            q1_other: { type: "string", title: "Other" },
          },
        },
      });

      await vi.waitFor(() => expect(session.getPendingPermissions()).toHaveLength(1));
      await session.respondToPermission(session.getPendingPermissions()[0]!.id, {
        behavior: "deny",
        message: "Dismissed by user",
      });
      await expect(dismissedPromise).resolves.toEqual({ action: "decline" });

      const completedPromise = agentConnection.extMethod("elicitation/create", {
        sessionId: "session-agy-2",
        elicitationId: "elic-99",
        mode: "form",
        message: "Pick another",
        requestedSchema: {
          type: "object",
          properties: {
            q1: {
              type: "string",
              title: "Pick another",
              enum: ["x", "y"],
            },
          },
        },
      });

      await vi.waitFor(() => expect(session.getPendingPermissions()).toHaveLength(1));
      await agentConnection.extNotification("elicitation/complete", {
        elicitationId: "elic-99",
      });
      await expect(completedPromise).resolves.toEqual({ action: "cancel" });
      expect(session.getPendingPermissions()).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("supports generic ACP boolean/number/integer elicitation fields and capability overrides", () => {
    expect(buildACPClientCapabilities(undefined, { elicitation: null })).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: true,
      elicitation: null,
    });

    const parsed = parseACPFormElicitationRequest({
      provider: "acp",
      requestId: "req-generic",
      params: {
        sessionId: "s-1",
        mode: "form",
        message: "Configure deployment",
        requestedSchema: {
          type: "object",
          required: ["dryRun", "replicas"],
          properties: {
            dryRun: { type: "boolean", title: "Dry Run" },
            replicas: { type: "integer", title: "Replicas" },
            notes: { type: "string", title: "Notes" },
          },
        },
      },
    });
    expect(parsed.kind).toBe("mapped");
    if (parsed.kind !== "mapped") {
      return;
    }

    expect(parsed.elicitation.request.input).toEqual({
      questions: [
        {
          header: "Dry Run",
          question: "Dry Run",
          options: [{ label: "Yes" }, { label: "No" }],
          multiSelect: false,
          allowOther: false,
        },
        {
          header: "Replicas",
          question: "Replicas",
          options: [],
          multiSelect: false,
          allowOther: true,
        },
        {
          header: "Notes",
          question: "Notes",
          options: [],
          multiSelect: false,
          allowOther: true,
          allowEmpty: true,
        },
      ],
    });

    const response = buildACPFormElicitationResponse(parsed.elicitation.fields, {
      behavior: "allow",
      updatedInput: {
        answers: {
          "Dry Run": "Yes",
          Replicas: "3",
          Notes: "",
        },
      },
    });
    expect(response).toEqual({
      action: "accept",
      content: {
        dryRun: true,
        replicas: 3,
      },
    });
  });
});

describe("AntigravityACPAgentClient models, configOptions, and registry wiring", () => {
  test("detects Antigravity ACP providers by providerId or agy executable path", () => {
    expect(isAntigravityACPProvider("antigravity", ["custom-wrapper"])).toBe(true);
    expect(isAntigravityACPProvider("agy", ["custom-wrapper"])).toBe(true);
    expect(isAntigravityACPProvider("agy-acp", ["custom-wrapper"])).toBe(true);
    expect(
      isAntigravityACPProvider("my-custom-acp", [
        "C:\\Users\\user\\AppData\\Local\\agy\\bin\\agy.exe",
        "acp",
      ]),
    ).toBe(true);
    expect(
      isAntigravityACPProvider("my-custom-acp", [
        "C:\\Users\\user\\AppData\\Local\\bin\\agy-acp.cmd",
      ]),
    ).toBe(true);
    expect(isAntigravityACPProvider("kimi", ["kimi", "acp"])).toBe(false);

    const registry = buildProviderRegistry(createTestLogger(), {
      providerOverrides: {
        antigravity: {
          extends: "acp",
          label: "Antigravity",
          command: ["C:/Users/user/AppData/Local/agy/bin/agy.exe", "acp"],
        },
      },
    });
    expect(registry.antigravity?.enabled).toBe(true);
  });

  test("strips redundant pre-expanded legacy models and probes per-model thought_level options", async () => {
    const setSessionConfigOption = vi.fn(async ({ value }: { value: string }) => ({
      configOptions:
        value === "gpt-oss-120b-medium"
          ? [agyModelConfigOption(value)]
          : [agyModelConfigOption(value), agyThoughtLevelConfigOption("medium")],
    }));

    class TestAntigravityClient extends AntigravityACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
          connection: {
            newSession: vi.fn().mockResolvedValue({
              sessionId: "probe-session",
              models: agyLegacyModelsState(),
              configOptions: [
                agyModelConfigOption("gemini-4-carbon"),
                agyThoughtLevelConfigOption("medium"),
              ],
            }),
            setSessionConfigOption,
          },
          initialize: { agentCapabilities: {} },
        } as unknown as SpawnedACPProcess;
      }

      protected override async closeProbe(): Promise<void> {}
    }

    const client = new TestAntigravityClient({
      logger: createTestLogger(),
      command: ["agy", "acp"],
      providerId: "antigravity",
      label: "Antigravity",
    });

    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/agy-catalog",
      force: false,
    });

    expect(catalog.models.map((m) => m.id)).toEqual([
      "gemini-4-carbon",
      "gemini-4-argon",
      "gpt-oss-120b-medium",
    ]);
    const carbon = catalog.models.find((m) => m.id === "gemini-4-carbon");
    const gptOss = catalog.models.find((m) => m.id === "gpt-oss-120b-medium");
    expect(carbon?.thinkingOptions?.map((o) => o.id)).toEqual(["low", "medium", "high"]);
    expect(carbon?.defaultThinkingOptionId).toBe("medium");
    expect(gptOss?.thinkingOptions).toBeUndefined();
    expect(gptOss?.defaultThinkingOptionId).toBeUndefined();
  });

  test("switches models via configOptions and migrates persisted compound model IDs without warnings", async () => {
    const setSessionConfigOption = vi.fn(
      async ({ configId, value }: { configId: string; value: string }) => {
        if (configId === "model") {
          return {
            configOptions:
              value === "gpt-oss-120b-medium"
                ? [agyModelConfigOption(value)]
                : [agyModelConfigOption(value), agyThoughtLevelConfigOption("medium")],
          };
        }
        return {
          configOptions: [
            agyModelConfigOption("gemini-4-argon"),
            agyThoughtLevelConfigOption(value),
          ],
        };
      },
    );

    const session = createTestSession({}, transformAntigravitySessionResponse);
    const internals = asInternals<{
      sessionId: string | null;
      connection: { setSessionConfigOption: typeof setSessionConfigOption };
      applySessionState: (response: SessionStateResponse) => void;
    }>(session);
    internals.sessionId = "session-1";
    internals.connection = { setSessionConfigOption };
    internals.applySessionState({
      sessionId: "session-1",
      models: agyLegacyModelsState(),
      configOptions: [
        agyModelConfigOption("gemini-4-carbon"),
        agyThoughtLevelConfigOption("medium"),
      ],
    });

    // Legacy persisted compound model ID ("gemini-4-argon-high") splits cleanly into model + thinking.
    await expect(session.setModel("gemini-4-argon-high")).resolves.toEqual({
      model: "gemini-4-argon",
    });
    expect(await session.getRuntimeInfo()).toMatchObject({
      model: "gemini-4-argon",
      thinkingOptionId: "high",
    });

    // Exact configOption ID ending in "-medium" ("gpt-oss-120b-medium") is selected directly without splitting.
    await expect(session.setModel("gpt-oss-120b-medium")).resolves.toEqual({
      model: "gpt-oss-120b-medium",
    });
  });
});

describe("Antigravity ACP systemPrompt forwarding, tool naming, and Windows path normalization", () => {
  test("forwards systemPrompt + daemonAppendSystemPrompt in session/new _meta when advertised by InitializeResponse", async () => {
    const newSessionSpy = vi.fn(async () => ({
      sessionId: "session-sp",
      configOptions: [agyModelConfigOption("gemini-4-carbon")],
    }));

    class TestSession extends ACPAgentSession {
      constructor(
        config: AgentSessionConfig,
        private readonly initResponse: InitializeResponse,
      ) {
        super(config, {
          provider: "acp",
          logger: createTestLogger(),
          defaultCommand: ["agy", "acp"],
          defaultModes: [],
          capabilities: DEFAULT_ACP_CAPABILITIES,
          sessionResponseTransformer: transformAntigravitySessionResponse,
        });
      }
    }

    const sessionWithMeta = new TestSession(
      {
        provider: "acp",
        cwd: "/tmp/sp",
        systemPrompt: "User custom role prompt.",
        daemonAppendSystemPrompt: "Paseo orchestration instructions.",
        pluginAppendSystemPrompt: ["Plugin section one.", "Plugin section two."],
      },
      { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} },
    );
    asInternals<{
      spawnProcess: () => Promise<SpawnedACPProcess>;
    }>(sessionWithMeta).spawnProcess = async () =>
      ({
        child: { kill: vi.fn(), exitCode: null, signalCode: null, once: vi.fn() },
        connection: {
          newSession: newSessionSpy,
          signal: new AbortController().signal,
        },
        initialize: {
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: {},
          _meta: {
            antigravity: {
              systemPrompt: { append: true },
              tier: true,
            },
          },
        },
      }) as unknown as SpawnedACPProcess;

    await sessionWithMeta.initializeNewSession();
    expect(newSessionSpy).toHaveBeenCalledWith({
      cwd: "/tmp/sp",
      mcpServers: [],
      _meta: {
        antigravity: {
          systemPrompt: {
            append:
              "User custom role prompt.\n\nPaseo orchestration instructions.\n\nPlugin section one.\n\nPlugin section two.",
          },
        },
      },
    });
    expect(sessionWithMeta.describePersistence()?.metadata).not.toHaveProperty(
      "daemonAppendSystemPrompt",
    );
    expect(sessionWithMeta.describePersistence()?.metadata).not.toHaveProperty(
      "pluginAppendSystemPrompt",
    );
  });

  test("maps kind:'other' tool names cleanly and normalizes Paseo MCP tools & Windows /C:/ locations", () => {
    expect(
      resolveACPToolName({
        toolCallId: "call-1",
        kind: "other",
        title: "Run ask_question",
      }),
    ).toBe("ask_question");

    const askDisplay = buildToolCallDisplayModel({
      name: resolveACPToolName({
        toolCallId: "call-1",
        kind: "other",
        title: "Run ask_question",
      }),
      status: "running",
      error: null,
      detail: { type: "unknown", input: null, output: null },
    });
    expect(askDisplay.displayName).toBe("Ask question");

    const paseoToolName = resolveACPToolName({
      toolCallId: "call-2",
      kind: "other",
      title: "Run mcp_paseo_list_workspaces",
    });
    expect(paseoToolName).toBe("mcp__paseo__list_workspaces");
    expect(
      buildPaseoToolDisplay({
        toolName: paseoToolName,
        detail: { type: "unknown", input: {}, output: null },
      }),
    ).not.toBeNull();

    expect(normalizeACPFilePath("/C:/Users/xinghanchen/.paseo/AGENTS.md")).toBe(
      "C:/Users/xinghanchen/.paseo/AGENTS.md",
    );
    expect(normalizeACPFilePath("/home/user/project/AGENTS.md")).toBe(
      "/home/user/project/AGENTS.md",
    );

    const session = createTestSession();
    const internals = asInternals<{
      translateSessionUpdate: (update: SessionUpdate) => AgentStreamEvent[];
    }>(session);
    const events = internals.translateSessionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "read-1",
      title: "Read AGENTS.md",
      kind: "read",
      status: "completed",
      locations: [{ path: "/C:/Users/xinghanchen/project/AGENTS.md" }],
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: "timeline",
        item: expect.objectContaining({
          type: "tool_call",
          name: "read",
          detail: expect.objectContaining({
            type: "read",
            filePath: "C:/Users/xinghanchen/project/AGENTS.md",
          }),
        }),
      }),
    ]);
  });
});

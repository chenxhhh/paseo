import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  InitializeResponse,
  LoadSessionResponse,
  PromptResponse,
  ResumeSessionResponse,
  SessionConfigOption,
} from "@agentclientprotocol/sdk";

import { ACPAgentClient, ACPAgentSession } from "./acp-agent.js";
import {
  isAntigravityACPSession,
  resolveAntigravityBrainDir,
  type AntigravityTranscriptStep,
} from "./acp-antigravity-autonomous.js";
import { AgentManager } from "../agent-manager.js";
import { respondToAgentPermission } from "../permission-response.js";
import type {
  AgentClient,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent-sdk-types.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { asInternals } from "../../test-utils/class-mocks.js";

interface FakeAntigravitySessionInternals {
  sessionId: string | null;
  agentCapabilities: InitializeResponse["agentCapabilities"] | null;
  connection: {
    prompt: (input: {
      sessionId: string;
      messageId?: string;
      prompt: Array<{ type: string; text?: string }>;
    }) => Promise<PromptResponse>;
    cancel: (input: { sessionId: string }) => Promise<void>;
    loadSession?: (input: {
      sessionId: string;
      cwd: string;
      mcpServers: unknown[];
    }) => Promise<LoadSessionResponse>;
    unstable_closeSession?: (input: { sessionId: string }) => Promise<Record<string, never>>;
    unstable_resumeSession?: (input: {
      sessionId: string;
      cwd: string;
      mcpServers: unknown[];
    }) => Promise<ResumeSessionResponse>;
    setSessionMode?: (input: { sessionId: string; modeId: string }) => Promise<void>;
    setSessionConfigOption?: (input: {
      sessionId: string;
      configId: string;
      value: string;
    }) => Promise<{ configOptions: SessionConfigOption[] }>;
    unstable_setSessionModel?: (input: { sessionId: string; modelId: string }) => Promise<void>;
    signal: AbortSignal;
  };
  configOptions: SessionConfigOption[];
  availableModes: Array<{ id: string; label: string; description?: string }>;
  availableModels: Array<{ modelId: string; name: string; description?: string | null }> | null;
  currentMode: string | null;
  currentModel: string | null;
  thinkingOptionId: string | null;
}

async function appendTranscriptSteps(
  brainDir: string,
  sessionId: string,
  steps: AntigravityTranscriptStep[],
  options: { compactOnly?: boolean } = {},
): Promise<void> {
  const logsDir = path.join(brainDir, sessionId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  const payload = steps.map((step) => `${JSON.stringify(step)}\n`).join("");
  await appendFile(path.join(logsDir, "transcript.jsonl"), payload, "utf8");
  if (!options.compactOnly) {
    await appendFile(path.join(logsDir, "transcript_full.jsonl"), payload, "utf8");
  }
}

function countCompletedTurns(events: AgentStreamEvent[]): number {
  return events.filter((event) => event.type === "turn_completed").length;
}

describe("Antigravity ACP autonomous turn bridge", () => {
  const logger = createTestLogger();
  let tempDir: string;
  let brainDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "paseo-agy-auto-"));
    brainDir = path.join(tempDir, "brain");
    await mkdir(brainDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  test("detects Antigravity ACP sessions via agentInfo, capability metadata, or agy binary", () => {
    expect(
      isAntigravityACPSession({
        provider: "acp",
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.5" },
          agentCapabilities: {},
        },
      }),
    ).toBe(true);

    expect(
      isAntigravityACPSession({
        provider: "acp",
        initialize: {
          protocolVersion: 1,
          agentCapabilities: { _meta: { antigravity: { tier: true } } },
        },
      }),
    ).toBe(true);

    expect(
      isAntigravityACPSession({
        provider: "acp",
        defaultCommand: ["C:/Users/dev/AppData/Local/agy/bin/agy.exe", "acp"],
      }),
    ).toBe(true);

    expect(
      isAntigravityACPSession({
        provider: "acp",
        runtimeCommand: {
          mode: "replace",
          argv: ["C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe", "acp"],
        },
      }),
    ).toBe(true);

    expect(
      isAntigravityACPSession({
        provider: "claude-acp",
        defaultCommand: ["claude-code-acp"],
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "Claude ACP", version: "1.0.0" },
          agentCapabilities: {},
        },
      }),
    ).toBe(false);

    expect(
      resolveAntigravityBrainDir({
        USERPROFILE: "C:/Users/tester",
      }),
    ).toBe(path.join("C:/Users/tester", ".gemini", "antigravity-cli", "brain"));
  });

  test("projects idle background task completion into a live AgentManager autonomous turn and prevents runtime reaping while background task is running", async () => {
    const sessionId = "d7f29a48-bd7f-48e5-87bc-b05eb08dff06";
    let sessionRef!: ACPAgentSession;

    class TestAntigravityClient implements AgentClient {
      readonly provider = "acp";
      readonly capabilities = new ACPAgentClient({
        provider: "acp",
        logger,
        defaultCommand: ["agy", "acp"],
      }).capabilities;

      async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        const session = new ACPAgentSession(config, {
          provider: "acp",
          logger,
          defaultCommand: ["agy.exe", "acp", "--dangerously-skip-permissions"],
          defaultModes: [],
          capabilities: this.capabilities,
          antigravityBrainDir: brainDir,
          antigravityAutonomousPollMs: 20,
        });
        const internals = asInternals<FakeAntigravitySessionInternals>(session);
        internals.sessionId = sessionId;
        internals.agentCapabilities = {
          loadSession: true,
          sessionCapabilities: { close: {}, resume: {}, load: {}, list: {} },
        };
        internals.connection = {
          signal: new AbortController().signal,
          cancel: async () => undefined,
          prompt: async ({ prompt }) => {
            const text = prompt.map((b) => b.text ?? "").join("");
            await appendTranscriptSteps(brainDir, sessionId, [
              {
                step_index: 0,
                source: "USER_EXPLICIT",
                type: "USER_INPUT",
                status: "DONE",
                content: text,
              },
              {
                step_index: 1,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                tool_calls: [
                  {
                    name: "run_command",
                    args: {
                      CommandLine: "pytest tests/browser/test_source_detector.py -q",
                      WaitMsBeforeAsync: 10000,
                      toolSummary: "Run browser verification",
                    },
                  },
                ],
              },
              {
                step_index: 2,
                source: "MODEL",
                type: "GENERIC",
                status: "RUNNING",
                content: `Created At: 2026-11-11T16:35:06+08:00\nTool is running as a background task with task id: ${sessionId}/task-2`,
              },
              {
                step_index: 3,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                content: "刚启动了最后一轮真实无头浏览器验收测试，跑完立即输出报告。",
              },
            ]);
            await session.sessionUpdate({
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: "刚启动了最后一轮真实无头浏览器验收测试，跑完立即输出报告。",
                },
              },
            });
            return { stopReason: "end_turn" };
          },
        };
        sessionRef = session;
        return session;
      }

      async resumeSession(): Promise<AgentSession> {
        throw new Error("not used");
      }

      async isAvailable(): Promise<boolean> {
        return true;
      }
    }

    const manager = new AgentManager({
      clients: { acp: new TestAntigravityClient() },
      logger,
    });

    const agent = await manager.createAgent({ provider: "acp", cwd: tempDir }, undefined, {
      workspaceId: undefined,
    });

    for await (const _event of manager.streamAgent(agent.id, "开始验收")) {
      // Drain initial foreground turn
    }

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    // Background task-2 is still running: runtime must NOT be reaped!
    await expect(sessionRef.canStopRuntime()).resolves.toBe(false);

    // Wait for autonomous turn lifecycle transitions without sending any user prompt!
    const states: string[] = [];
    const autonomousCompleted = new Promise<void>((resolve) => {
      const unsub = manager.subscribe(
        (event) => {
          if (event.type === "agent_state" && event.agent.id === agent.id) {
            states.push(event.agent.lifecycle);
            if (states.includes("running") && event.agent.lifecycle === "idle") {
              unsub();
              resolve();
            }
          }
        },
        { agentId: agent.id, replayState: false },
      );
    });

    // Background task-2 finishes while Paseo is completely idle
    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-2 content=Task id "${sessionId}/task-2" finished with result:\nCommand exited with code 0.\n\nCommand output:\n2 passed in 55.65s\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        input_tokens: 2638,
        cache_read_tokens: 235230,
        output_tokens: 512,
        thinking: "All browser verification tests passed.",
        content: "### 最终验收结论：通过\n\n全部 2 个无头浏览器端到端测试已通过。",
      },
    ]);

    await autonomousCompleted;

    expect(states).toContain("running");
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(manager.getTimeline(agent.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "reasoning",
          text: "All browser verification tests passed.",
        }),
        expect.objectContaining({
          type: "assistant_message",
          text: "### 最终验收结论：通过\n\n全部 2 个无头浏览器端到端测试已通过。",
        }),
      ]),
    );

    // Now that task-2 finished and autonomous turn settled, runtime can stop cleanly.
    await vi.waitFor(async () => {
      await expect(sessionRef.canStopRuntime()).resolves.toBe(true);
    });
    await sessionRef.close();
  });

  test("silently resets agy ACP cursor on autonomous completion via close+resume (preserving mode/model without mode_changed flicker) so next user prompt is neither duplicated nor swallowed", async () => {
    const sessionId = "5a8f0544-fc28-459c-8bef-730ca10b5538";
    const events: AgentStreamEvent[] = [];

    const session = new ACPAgentSession(
      { provider: "acp", cwd: tempDir },
      {
        provider: "acp",
        logger,
        defaultCommand: ["agy", "acp"],
        defaultModes: [],
        capabilities: new ACPAgentClient({
          provider: "acp",
          logger,
          defaultCommand: ["agy", "acp"],
        }).capabilities,
        antigravityBrainDir: brainDir,
        antigravityAutonomousPollMs: 20,
      },
    );
    session.subscribe((event) => events.push(event));

    // Simulate agy.exe acp's internal per-session cursor bug!
    let providerInternalCursor = -1;
    const allDiskSteps: AntigravityTranscriptStep[] = [];
    let closeCalls = 0;
    let resumeCalls = 0;
    const modeRestores: string[] = [];
    const modelRestores: string[] = [];

    const internals = asInternals<FakeAntigravitySessionInternals>(session);
    internals.sessionId = sessionId;
    internals.agentCapabilities = {
      loadSession: true,
      sessionCapabilities: { close: {}, resume: {}, load: {}, list: {} },
    };
    internals.availableModes = [
      { id: "default", label: "Default" },
      { id: "auto", label: "Auto" },
    ];
    internals.availableModels = [{ modelId: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro" }];
    internals.currentMode = "auto";
    internals.currentModel = "gemini-3.1-pro-high";

    internals.connection = {
      signal: new AbortController().signal,
      cancel: async () => undefined,
      unstable_closeSession: async () => {
        closeCalls += 1;
        return {};
      },
      unstable_resumeSession: async () => {
        resumeCalls += 1;
        // Fresh resume anchors agy's internal cursor to current transcript end,
        // while returning default mode and omitting models (which Paseo must preserve & restore).
        providerInternalCursor =
          allDiskSteps.length > 0 ? allDiskSteps[allDiskSteps.length - 1]!.step_index : -1;
        return {
          modes: {
            currentModeId: "default",
            availableModes: [
              { id: "default", name: "Default" },
              { id: "auto", name: "Auto" },
            ],
          },
        };
      },
      setSessionMode: async ({ modeId }) => {
        modeRestores.push(modeId);
      },
      unstable_setSessionModel: async ({ modelId }) => {
        modelRestores.push(modelId);
      },
      prompt: async ({ prompt }) => {
        const userText = prompt.map((b) => b.text ?? "").join("");
        const nextUserIndex = allDiskSteps.length;
        const userStep: AntigravityTranscriptStep = {
          step_index: nextUserIndex,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: userText,
        };
        allDiskSteps.push(userStep);
        await appendTranscriptSteps(brainDir, sessionId, [userStep]);

        // Reproduce exact agy.exe acp bug: if buffered MODEL steps exist behind
        // providerInternalCursor, flush them and prematurely end_turn WITHOUT running LLM!
        const staleSteps = allDiskSteps.filter(
          (s) => s.step_index > providerInternalCursor && s.step_index < nextUserIndex,
        );
        if (staleSteps.some((s) => s.type === "PLANNER_RESPONSE")) {
          for (const stale of staleSteps) {
            if (stale.type === "PLANNER_RESPONSE" && stale.content) {
              await session.sessionUpdate({
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: stale.content },
                },
              });
            }
          }
          providerInternalCursor = nextUserIndex;
          return { stopReason: "end_turn" };
        }

        const replyText = userText === "第一轮" ? "正在后台执行测试。" : "已成功合入主分支！";
        const modelStep: AntigravityTranscriptStep = {
          step_index: allDiskSteps.length,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: replyText,
        };
        allDiskSteps.push(modelStep);
        await appendTranscriptSteps(brainDir, sessionId, [modelStep]);
        providerInternalCursor = modelStep.step_index;

        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: replyText },
          },
        });
        return { stopReason: "end_turn" };
      },
    };

    // 1. Run Turn 1
    await session.startTurn("第一轮");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(1);
    });

    // 2. Append idle background wakeup steps (providerInternalCursor stays behind at 1!)
    const autoSteps: AntigravityTranscriptStep[] = [
      {
        step_index: 2,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>sender=${sessionId}/task-1 finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "后台测试已全部通过。",
      },
    ];
    allDiskSteps.push(...autoSteps);
    await appendTranscriptSteps(brainDir, sessionId, autoSteps);

    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(2);
      // Verify cursor sync already fired proactively right after autonomous completion!
      expect(closeCalls).toBe(1);
      expect(resumeCalls).toBe(1);
    });

    expect(modeRestores).toEqual(["auto"]);
    expect(modelRestores).toEqual(["gemini-3.1-pro-high"]);
    expect(events.filter((e) => e.type === "mode_changed")).toHaveLength(0);

    // 3. Send Turn 2 ("合过来") — dispatches immediately with cursor already aligned!
    await session.startTurn("合过来");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(3);
    });

    expect(closeCalls).toBe(1);
    expect(resumeCalls).toBe(1);

    const assistantTexts = events.flatMap((e) =>
      e.type === "timeline" && e.item.type === "assistant_message" ? [e.item.text] : [],
    );
    expect(assistantTexts).toEqual([
      "正在后台执行测试。",
      "后台测试已全部通过。",
      "已成功合入主分支！",
    ]);

    await session.close();
  });

  test("falls back to silent loadSession cursor sync when close/resume is unavailable and suppresses replayed history chunks", async () => {
    const sessionId = "load-fallback-session";
    const events: AgentStreamEvent[] = [];

    const session = new ACPAgentSession(
      { provider: "acp", cwd: tempDir },
      {
        provider: "acp",
        logger,
        defaultCommand: ["agy", "acp"],
        defaultModes: [],
        capabilities: new ACPAgentClient({
          provider: "acp",
          logger,
          defaultCommand: ["agy", "acp"],
        }).capabilities,
        antigravityBrainDir: brainDir,
        antigravityAutonomousPollMs: 20,
      },
    );
    session.subscribe((event) => events.push(event));

    let providerInternalCursor = -1;
    const allDiskSteps: AntigravityTranscriptStep[] = [];
    let loadCalls = 0;

    const internals = asInternals<FakeAntigravitySessionInternals>(session);
    internals.sessionId = sessionId;
    // Only loadSession is advertised (no close / resume)
    internals.agentCapabilities = {
      loadSession: true,
    };

    internals.connection = {
      signal: new AbortController().signal,
      cancel: async () => undefined,
      loadSession: async () => {
        loadCalls += 1;
        // Simulate session/load replaying full conversation over sessionUpdate!
        for (const step of allDiskSteps) {
          if (step.type === "USER_INPUT" && step.content) {
            await session.sessionUpdate({
              sessionId,
              update: {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: step.content },
              },
            });
          } else if (step.type === "PLANNER_RESPONSE" && step.content) {
            await session.sessionUpdate({
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: step.content },
              },
            });
          }
        }
        providerInternalCursor =
          allDiskSteps.length > 0 ? allDiskSteps[allDiskSteps.length - 1]!.step_index : -1;
        return {};
      },
      prompt: async ({ prompt }) => {
        const userText = prompt.map((b) => b.text ?? "").join("");
        const nextUserIndex = allDiskSteps.length;
        const userStep: AntigravityTranscriptStep = {
          step_index: nextUserIndex,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: userText,
        };
        allDiskSteps.push(userStep);
        await appendTranscriptSteps(brainDir, sessionId, [userStep]);

        const staleSteps = allDiskSteps.filter(
          (s) => s.step_index > providerInternalCursor && s.step_index < nextUserIndex,
        );
        if (staleSteps.some((s) => s.type === "PLANNER_RESPONSE")) {
          providerInternalCursor = nextUserIndex;
          return { stopReason: "end_turn" };
        }

        const reply = userText === "开始" ? "已启动后台任务。" : "结束了吗？已经全部完成！";
        const modelStep: AntigravityTranscriptStep = {
          step_index: allDiskSteps.length,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: reply,
        };
        allDiskSteps.push(modelStep);
        await appendTranscriptSteps(brainDir, sessionId, [modelStep]);
        providerInternalCursor = modelStep.step_index;
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply },
          },
        });
        return { stopReason: "end_turn" };
      },
    };

    await session.startTurn("开始");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(1);
    });

    const wakeupSteps: AntigravityTranscriptStep[] = [
      {
        step_index: 2,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "后台任务已完成。",
      },
    ];
    allDiskSteps.push(...wakeupSteps);
    await appendTranscriptSteps(brainDir, sessionId, wakeupSteps);

    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(2);
      expect(loadCalls).toBe(1);
    });

    await session.startTurn("结束了吗");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(3);
    });

    const assistantTexts = events.flatMap((e) =>
      e.type === "timeline" && e.item.type === "assistant_message" ? [e.item.text] : [],
    );
    expect(assistantTexts).toEqual([
      "已启动后台任务。",
      "后台任务已完成。",
      "结束了吗？已经全部完成！",
    ]);

    await session.close();
  });

  test("suppresses stale replay and auto-redispatches prompt when a background daemon prevents session/close", async () => {
    const sessionId = "daemon-catchup-session";
    const events: AgentStreamEvent[] = [];

    const session = new ACPAgentSession(
      { provider: "acp", cwd: tempDir },
      {
        provider: "acp",
        logger,
        defaultCommand: ["agy", "acp"],
        defaultModes: [],
        capabilities: new ACPAgentClient({
          provider: "acp",
          logger,
          defaultCommand: ["agy", "acp"],
        }).capabilities,
        antigravityBrainDir: brainDir,
        antigravityAutonomousPollMs: 20,
      },
    );
    session.subscribe((event) => events.push(event));

    let providerInternalCursor = -1;
    const allDiskSteps: AntigravityTranscriptStep[] = [];
    let closeCalls = 0;
    let promptCalls = 0;

    const internals = asInternals<FakeAntigravitySessionInternals>(session);
    internals.sessionId = sessionId;
    internals.agentCapabilities = {
      loadSession: true,
      sessionCapabilities: { close: {}, resume: {}, load: {}, list: {} },
    };

    internals.connection = {
      signal: new AbortController().signal,
      cancel: async () => undefined,
      unstable_closeSession: async () => {
        closeCalls += 1;
        return {};
      },
      unstable_resumeSession: async () => ({}),
      prompt: async ({ prompt }) => {
        promptCalls += 1;
        const userText = prompt.map((b) => b.text ?? "").join("");
        const userIndex = allDiskSteps.length;
        const userStep: AntigravityTranscriptStep = {
          step_index: userIndex,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: userText,
        };
        allDiskSteps.push(userStep);
        await appendTranscriptSteps(brainDir, sessionId, [userStep]);

        if (userText === "启动开发服与单测") {
          const fgSteps: AntigravityTranscriptStep[] = [
            {
              step_index: userIndex + 1,
              source: "MODEL",
              type: "GENERIC",
              status: "RUNNING",
              // Daemon task that stays running forever!
              content: `Tool is running as a background task with task id: ${sessionId}/task-daemon`,
            },
            {
              step_index: userIndex + 2,
              source: "MODEL",
              type: "GENERIC",
              status: "RUNNING",
              content: `Tool is running as a background task with task id: ${sessionId}/task-pytest`,
            },
            {
              step_index: userIndex + 3,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "开发服与单测均已启动。",
            },
          ];
          allDiskSteps.push(...fgSteps);
          await appendTranscriptSteps(brainDir, sessionId, fgSteps);
          providerInternalCursor = userIndex + 3;
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "开发服与单测均已启动。" },
            },
          });
          return { stopReason: "end_turn" };
        }

        // Buggy agy cursor flush when providerInternalCursor is behind!
        const staleSteps = allDiskSteps.filter(
          (s) => s.step_index > providerInternalCursor && s.step_index < userIndex,
        );
        if (staleSteps.some((s) => s.type === "PLANNER_RESPONSE")) {
          for (const stale of staleSteps) {
            if (stale.thinking) {
              await session.sessionUpdate({
                sessionId,
                update: {
                  sessionUpdate: "agent_thought_chunk",
                  content: { type: "text", text: stale.thinking },
                },
              });
            }
            if (stale.content && stale.type === "PLANNER_RESPONSE") {
              await session.sessionUpdate({
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: stale.content },
                },
              });
            }
          }
          providerInternalCursor = userIndex;
          return { stopReason: "end_turn" };
        }

        const answerStep: AntigravityTranscriptStep = {
          step_index: allDiskSteps.length,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "是的，单测已经全部跑完了，开发服仍在后台运行。",
        };
        allDiskSteps.push(answerStep);
        await appendTranscriptSteps(brainDir, sessionId, [answerStep]);
        providerInternalCursor = answerStep.step_index;
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "是的，单测已经全部跑完了，开发服仍在后台运行。",
            },
          },
        });
        return { stopReason: "end_turn" };
      },
    };

    await session.startTurn("启动开发服与单测");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(1);
    });

    // task-pytest finishes while task-daemon remains RUNNING
    const wakeupSteps: AntigravityTranscriptStep[] = [
      {
        step_index: allDiskSteps.length,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-pytest" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: allDiskSteps.length + 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "Pytest finished with 0 failures.",
        content: "单测已完成：100 passed。",
      },
    ];
    allDiskSteps.push(...wakeupSteps);
    await appendTranscriptSteps(brainDir, sessionId, wakeupSteps);

    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(2);
    });

    // Now user asks "跑完了吗" while task-daemon is STILL running:
    // closeSession MUST NOT be called (protects daemon), stale replay MUST be dropped,
    // and prompt MUST be auto-redispatched so the model answers "跑完了吗"!
    await session.startTurn("跑完了吗");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(3);
    });

    expect(closeCalls).toBe(0);
    expect(promptCalls).toBe(3); // 1 initial turn + 1 catchup flush + 1 real execution

    const userTexts = events.flatMap((e) =>
      e.type === "timeline" && e.item.type === "user_message" ? [e.item.text] : [],
    );
    expect(userTexts).toEqual(["启动开发服与单测", "跑完了吗"]);

    const assistantTexts = events.flatMap((e) =>
      e.type === "timeline" && e.item.type === "assistant_message" ? [e.item.text] : [],
    );
    expect(assistantTexts).toEqual([
      "开发服与单测均已启动。",
      "单测已完成：100 passed。",
      "是的，单测已经全部跑完了，开发服仍在后台运行。",
    ]);

    await session.close();
  });

  test("handles multi-hop chained background tasks and parallel sync+async tool calls inside autonomous turns (cfa0d131 steps 208-219)", async () => {
    const sessionId = "multi-hop-session";
    const events: AgentStreamEvent[] = [];

    const session = new ACPAgentSession(
      { provider: "acp", cwd: tempDir },
      {
        provider: "acp",
        logger,
        defaultCommand: ["agy", "acp"],
        defaultModes: [],
        capabilities: new ACPAgentClient({
          provider: "acp",
          logger,
          defaultCommand: ["agy", "acp"],
        }).capabilities,
        antigravityBrainDir: brainDir,
        antigravityAutonomousPollMs: 15,
      },
    );
    session.subscribe((event) => events.push(event));

    const internals = asInternals<FakeAntigravitySessionInternals>(session);
    internals.sessionId = sessionId;
    internals.connection = {
      signal: new AbortController().signal,
      cancel: async () => undefined,
      prompt: async () => {
        await appendTranscriptSteps(brainDir, sessionId, [
          {
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            content: "合并",
          },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "正在执行合并前回归测试。",
          },
        ]);
        return { stopReason: "end_turn" };
      },
    };

    await session.startTurn("合并");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(1);
    });

    // Autonomous Turn 1: task-0 finishes -> runs git merge (backgrounds as task-4) -> interim message
    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 2,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-0" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        input_tokens: 100,
        output_tokens: 50,
        thinking: "Fast-forwarding base branch.",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: "git merge --ff-only feat/branch",
              toolSummary: "Fast-forward merge",
            },
          },
        ],
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: `Tool is running as a background task with task id: ${sessionId}/task-4`,
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        input_tokens: 120,
        output_tokens: 30,
        content: "回归测试通过，正在快进合并。",
      },
    ]);

    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(2);
    });

    // Autonomous Turn 2: task-4 finishes -> parallel [run_command (backgrounds as task-8), archive_workspace (sync)]
    // -> task-8 SYSTEM_MESSAGE arrives before next planner -> edit_file -> final terminal PLANNER_RESPONSE!
    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 6,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-4" finished with result:\nCommand exited with code 0.\n\nCommand output:\nFast-forward\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 7,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        input_tokens: 200,
        cache_read_tokens: 1000,
        output_tokens: 80,
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: "pytest -q", toolSummary: "Verify merged code" },
          },
          {
            name: "mcp_paseo_archive_workspace",
            args: { toolSummary: "Archive temp workspace", workspaceId: "wks_temp" },
          },
        ],
      },
      {
        step_index: 8,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: `Tool is running as a background task with task id: ${sessionId}/task-8`,
      },
      {
        step_index: 9,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: `Created At: 2026-11-11T17:00:41+08:00\nCompleted At: 2026-11-11T17:01:19+08:00\n{"removedDirectory":true}`,
      },
    ]);

    // Turn 2 MUST still be open here (awaiting planner after tool calls!)
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(events.filter((e) => e.type === "turn_started")).toHaveLength(3);
    expect(events.filter((e) => e.type === "turn_completed")).toHaveLength(2);

    // Now task-8 finishes + planner runs edit_file + final summary!
    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 10,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-8" finished with result:\nCommand exited with code 0.\n\nCommand output:\n88 passed in 19.23s\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 11,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        input_tokens: 150,
        cache_read_tokens: 500,
        output_tokens: 40,
        tool_calls: [
          {
            name: "edit_file",
            args: {
              Path: "C:/repo/walkthrough.md",
              Target: "old-path",
              Replacement: "new-path",
            },
          },
        ],
      },
      {
        step_index: 12,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Made 1 replacement.",
      },
      {
        step_index: 13,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        input_tokens: 180,
        cache_read_tokens: 600,
        output_tokens: 90,
        content: "已无损合并并归档临时工作树，88 passed。",
      },
    ]);

    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(3);
    });

    const lastCompleted = events.filter(
      (e): e is Extract<AgentStreamEvent, { type: "turn_completed" }> =>
        e.type === "turn_completed",
    )[2]!;
    expect(lastCompleted.turnId).toMatch(/^autonomous-/);
    expect(lastCompleted.usage).toEqual({
      inputTokens: 200 + 150 + 180,
      cachedInputTokens: 1000 + 500 + 600,
      outputTokens: 80 + 40 + 90,
    });

    // Verify task-8 tool call was updated with final "88 passed" output and exitCode 0
    const verifyShellUpdates = events.flatMap((e) =>
      e.type === "timeline" &&
      e.item.type === "tool_call" &&
      e.item.metadata?.title === "Verify merged code" &&
      e.item.detail.type === "shell"
        ? [e.item]
        : [],
    );
    expect(verifyShellUpdates.at(-1)).toMatchObject({
      status: "completed",
      detail: {
        type: "shell",
        command: "pytest -q",
        exitCode: 0,
        output: expect.stringContaining("88 passed in 19.23s"),
      },
    });

    await session.close();
  });

  test("cancels an in-flight autonomous turn cleanly via AgentManager.cancelAgentRun (or foreground preemption) and waits for transcript_full when compact line is truncated", async () => {
    const sessionId = "cancel-and-truncate-session";
    let providerCancelCount = 0;
    let createdSession: ACPAgentSession | null = null;

    class CancelableAntigravityClient implements AgentClient {
      readonly provider = "acp";
      readonly capabilities = new ACPAgentClient({
        provider: "acp",
        logger,
        defaultCommand: ["agy", "acp"],
      }).capabilities;

      async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        const session = new ACPAgentSession(config, {
          provider: "acp",
          logger,
          defaultCommand: ["agy", "acp"],
          defaultModes: [],
          capabilities: this.capabilities,
          antigravityBrainDir: brainDir,
          antigravityAutonomousPollMs: 15,
        });
        createdSession = session;
        const internals = asInternals<FakeAntigravitySessionInternals>(session);
        internals.sessionId = sessionId;
        internals.connection = {
          signal: new AbortController().signal,
          cancel: async () => {
            providerCancelCount += 1;
          },
          prompt: async () => {
            await appendTranscriptSteps(brainDir, sessionId, [
              {
                step_index: 0,
                source: "USER_EXPLICIT",
                type: "USER_INPUT",
                status: "DONE",
                content: "hi",
              },
              {
                step_index: 1,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                content: "ok",
              },
            ]);
            return { stopReason: "end_turn" };
          },
        };
        return session;
      }

      async resumeSession(): Promise<AgentSession> {
        throw new Error("not used");
      }

      async isAvailable(): Promise<boolean> {
        return true;
      }
    }

    const manager = new AgentManager({
      clients: { acp: new CancelableAntigravityClient() },
      logger,
    });

    const agent = await manager.createAgent({ provider: "acp", cwd: tempDir }, undefined, {
      workspaceId: undefined,
    });
    for await (const _event of manager.streamAgent(agent.id, "hi")) {
      // drain
    }

    // Write compact truncated step first (while transcript_full.jsonl already exists from step 0-1)
    const logsDir = path.join(brainDir, sessionId, ".system_generated", "logs");
    const sysStep: AntigravityTranscriptStep = {
      step_index: 2,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: "<SYSTEM_MESSAGE>wakeup</SYSTEM_MESSAGE>",
    };
    const truncatedCompactStep: AntigravityTranscriptStep = {
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "FULL REPORT <truncated 500 bytes>",
      truncated_fields: ["content"],
      tool_calls: [
        { name: "run_command", args: { CommandLine: '"sleep 30"', toolSummary: '"Long cmd"' } },
      ],
    };
    await appendFile(
      path.join(logsDir, "transcript.jsonl"),
      `${JSON.stringify(sysStep)}\n${JSON.stringify(truncatedCompactStep)}\n`,
      "utf8",
    );
    await appendFile(
      path.join(logsDir, "transcript_full.jsonl"),
      `${JSON.stringify(sysStep)}\n`,
      "utf8",
    );

    // Flush full untruncated step 3 + partial unterminated line 4
    const fullStep3: AntigravityTranscriptStep = {
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "FULL REPORT WITHOUT TRUNCATION",
      tool_calls: [
        { name: "run_command", args: { CommandLine: "sleep 30", toolSummary: "Long cmd" } },
      ],
    };
    await appendFile(
      path.join(logsDir, "transcript_full.jsonl"),
      `${JSON.stringify(fullStep3)}\n{"step_index":4,"partial":`,
      "utf8",
    );

    await vi.waitFor(() => {
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");
      expect(manager.getTimeline(agent.id)).toContainEqual(
        expect.objectContaining({
          type: "assistant_message",
          text: "FULL REPORT WITHOUT TRUNCATION",
        }),
      );
    });

    // Cancel while autonomous turn is active and tool call is still running!
    const cancelResult = await manager.cancelAgentRun(agent.id);
    expect(cancelResult.status).toBe("settled");
    expect(providerCancelCount).toBe(1);
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(manager.getTimeline(agent.id)).toContainEqual(
      expect.objectContaining({
        type: "tool_call",
        status: "canceled",
      }),
    );

    // Terminate the partial line 4 cleanly and start a second autonomous turn to verify foreground preemption
    const step4Complete = `true,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","content":"<SYSTEM_MESSAGE>wakeup-2</SYSTEM_MESSAGE>"}\n`;
    await appendFile(path.join(logsDir, "transcript_full.jsonl"), step4Complete, "utf8");
    await appendFile(
      path.join(logsDir, "transcript.jsonl"),
      `{"step_index":4,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","content":"<SYSTEM_MESSAGE>wakeup-2</SYSTEM_MESSAGE>"}\n`,
      "utf8",
    );

    await vi.waitFor(() => {
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");
    });

    // Preempt directly via session.startTurn while autonomous turn is active
    await createdSession!.startTurn("preempt now");
    expect(providerCancelCount).toBe(2);

    await createdSession!.close();
  });

  test("surfaces autonomous ask_question wakeup as a QuestionFormCard permission and resumes agy with structured followUpPrompt on submit", async () => {
    const sessionId = "b46068ae-414c-43c9-a04e-cdacaaa7ce21";
    const dispatchedPrompts: string[] = [];
    let cancelCalls = 0;
    let closeCalls = 0;
    let resumeCalls = 0;
    let sessionRef!: ACPAgentSession;

    class TestAntigravityClient implements AgentClient {
      readonly provider = "antigravity";
      readonly capabilities = new ACPAgentClient({
        provider: "antigravity",
        logger,
        defaultCommand: ["agy", "acp"],
      }).capabilities;

      async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        const session = new ACPAgentSession(config, {
          provider: "antigravity",
          logger,
          defaultCommand: ["agy.exe", "acp", "--dangerously-skip-permissions"],
          defaultModes: [],
          capabilities: this.capabilities,
          antigravityBrainDir: brainDir,
          antigravityAutonomousPollMs: 20,
        });
        const internals = asInternals<FakeAntigravitySessionInternals>(session);
        internals.sessionId = sessionId;
        internals.agentCapabilities = {
          loadSession: true,
          sessionCapabilities: { close: {}, resume: {}, load: {}, list: {} },
        };
        internals.connection = {
          signal: new AbortController().signal,
          cancel: async () => {
            cancelCalls += 1;
          },
          unstable_closeSession: async () => {
            closeCalls += 1;
            return {};
          },
          unstable_resumeSession: async () => {
            resumeCalls += 1;
            return { configOptions: [] };
          },
          prompt: async ({ prompt }) => {
            const text = prompt.map((b) => b.text ?? "").join("");
            dispatchedPrompts.push(text);
            if (dispatchedPrompts.length === 1) {
              await appendTranscriptSteps(brainDir, sessionId, [
                {
                  step_index: 0,
                  source: "USER_EXPLICIT",
                  type: "USER_INPUT",
                  status: "DONE",
                  content: text,
                },
                {
                  step_index: 1,
                  source: "MODEL",
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  tool_calls: [
                    {
                      name: "run_command",
                      args: {
                        CommandLine: "pytest tests/unit",
                        WaitMsBeforeAsync: 5000,
                        toolSummary: "Run unit tests",
                      },
                    },
                  ],
                },
                {
                  step_index: 2,
                  source: "MODEL",
                  type: "GENERIC",
                  status: "RUNNING",
                  content: `Created At: 2026-11-12T23:20:45+08:00\nTool is running as a background task with task id: ${sessionId}/task-1`,
                },
                {
                  step_index: 3,
                  source: "MODEL",
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content:
                    "正在盘点本地未提交文件并运行 tests/unit 门禁检查，完成后为您汇总并整理。",
                },
              ]);
              await session.sessionUpdate({
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: {
                    type: "text",
                    text: "正在盘点本地未提交文件并运行 tests/unit 门禁检查，完成后为您汇总并整理。",
                  },
                },
              });
              return { stopReason: "end_turn" };
            }

            await appendTranscriptSteps(brainDir, sessionId, [
              {
                step_index: 6,
                source: "USER_EXPLICIT",
                type: "USER_INPUT",
                status: "DONE",
                content: text,
              },
              {
                step_index: 7,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                content: "已按照您的选择完成拆分为 2 个原子提交并保留本地 PPTX。",
              },
            ]);
            await session.sessionUpdate({
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: "已按照您的选择完成拆分为 2 个原子提交并保留本地 PPTX。",
                },
              },
            });
            return { stopReason: "end_turn" };
          },
        };
        sessionRef = session;
        return session;
      }

      async resumeSession(): Promise<AgentSession> {
        throw new Error("not used");
      }

      async fetchCatalog() {
        return { models: [], modes: [] };
      }

      async isAvailable(): Promise<boolean> {
        return true;
      }
    }

    const manager = new AgentManager({
      clients: { antigravity: new TestAntigravityClient() },
      logger,
    });

    const agent = await manager.createAgent({ provider: "antigravity", cwd: tempDir }, undefined, {
      workspaceId: undefined,
    });

    for await (const _event of manager.streamAgent(agent.id, "整理一下本地未提交文件")) {
      // Initial foreground turn ends while pytest runs in the background
    }

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");

    // Simulate background pytest finishing and waking agy autonomously, calling ask_question
    // (using compact stringified questions in transcript.jsonl to mirror live agy behavior)
    const compactStep5: AntigravityTranscriptStep = {
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "请确认您希望如何提交与处理这些内容：",
      tool_calls: [
        {
          name: "ask_question",
          args: {
            questions: JSON.stringify([
              {
                is_multi_select: false,
                options: ["(Recommended) 按职责拆分为 2 个原子提交", "合并为单个提交"],
                question: "核心代码与审计文档（50 个文件）希望如何提交？",
              },
              {
                is_multi_select: true,
                options: ["提交 2 份架构 PPTX", "提交 uv.lock"],
                question: "其余未跟踪文件希望纳入哪些？",
              },
            ]),
          },
        },
      ],
    };

    await appendTranscriptSteps(
      brainDir,
      sessionId,
      [
        {
          step_index: 4,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-1 content=Task id "${sessionId}/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        },
        compactStep5,
      ],
      { compactOnly: true },
    );

    // Wait for QuestionFormCard permission_requested to be surfaced on AgentManager
    await vi.waitFor(() => {
      const pending = Array.from(manager.getAgent(agent.id)?.pendingPermissions.values() ?? []);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        provider: "antigravity",
        name: "ask_question",
        kind: "question",
        title: "请确认您希望如何提交与处理这些内容：",
        input: {
          questions: [
            {
              header: "Q1",
              question: "核心代码与审计文档（50 个文件）希望如何提交？",
              multiSelect: false,
              allowOther: true,
              options: [
                { label: "(Recommended) 按职责拆分为 2 个原子提交" },
                { label: "合并为单个提交" },
              ],
            },
            {
              header: "Q2",
              question: "其余未跟踪文件希望纳入哪些？",
              multiSelect: true,
              allowOther: true,
              options: [{ label: "提交 2 份架构 PPTX" }, { label: "提交 uv.lock" }],
            },
          ],
        },
      });
    });

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");
    await expect(sessionRef.canStopRuntime()).resolves.toBe(false);

    const [questionPermission] = Array.from(
      manager.getAgent(agent.id)!.pendingPermissions.values(),
    );

    // Answer via Paseo's canonical respondToAgentPermission flow
    await respondToAgentPermission({
      agentManager: manager,
      agentId: agent.id,
      requestId: questionPermission!.id,
      response: {
        behavior: "allow",
        updatedInput: {
          answers: {
            Q1: "(Recommended) 按职责拆分为 2 个原子提交",
            Q2: "提交 uv.lock, 保留本地 PPTX 不提交",
          },
        },
      },
      logger,
    });

    // Wait for follow-up turn to finish
    await vi.waitFor(() => {
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
      expect(dispatchedPrompts).toHaveLength(2);
    });

    expect(cancelCalls).toBe(1);
    expect(closeCalls).toBe(1);
    expect(resumeCalls).toBe(1);
    expect(manager.getAgent(agent.id)?.pendingPermissions.size).toBe(0);
    expect(dispatchedPrompts[1]).toBe(
      [
        "Answers to your questions:",
        "",
        "1. 核心代码与审计文档（50 个文件）希望如何提交？",
        "(Recommended) 按职责拆分为 2 个原子提交",
        "",
        "2. 其余未跟踪文件希望纳入哪些？",
        "提交 uv.lock, 保留本地 PPTX 不提交",
      ].join("\n"),
    );

    const timeline = manager.getTimeline(agent.id);
    expect(timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_call",
          callId: "agy-auto-5-0",
          status: "completed",
        }),
        expect.objectContaining({
          type: "assistant_message",
          text: "已按照您的选择完成拆分为 2 个原子提交并保留本地 PPTX。",
        }),
      ]),
    );

    await sessionRef.close();
  });

  test("cleans up autonomous ask_question permission on dismiss or manual foreground preemption and waits for full transcript when tool_calls is truncated", async () => {
    const sessionId = "c8811223-414c-43c9-a04e-cdacaaa7ce99";
    let cancelCalls = 0;
    const events: AgentStreamEvent[] = [];

    const session = new ACPAgentSession(
      { provider: "antigravity", cwd: tempDir },
      {
        provider: "antigravity",
        logger,
        defaultCommand: ["agy.exe", "acp"],
        defaultModes: [],
        capabilities: new ACPAgentClient({
          provider: "antigravity",
          logger,
          defaultCommand: ["agy", "acp"],
        }).capabilities,
        antigravityBrainDir: brainDir,
        antigravityAutonomousPollMs: 20,
      },
    );
    session.subscribe((event) => events.push(event));

    const internals = asInternals<FakeAntigravitySessionInternals>(session);
    internals.sessionId = sessionId;
    internals.agentCapabilities = {
      loadSession: true,
      sessionCapabilities: { close: {}, resume: {}, load: {}, list: {} },
    };
    internals.connection = {
      signal: new AbortController().signal,
      cancel: async () => {
        cancelCalls += 1;
      },
      unstable_closeSession: async () => ({}),
      unstable_resumeSession: async () => ({ configOptions: [] }),
      prompt: async () => ({ stopReason: "end_turn" }),
    };

    // Baseline step 0
    await appendTranscriptSteps(
      brainDir,
      sessionId,
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: "hi",
        },
      ],
      { compactOnly: true },
    );
    const monitor = (
      session as unknown as {
        antigravityAutonomous: { onSessionInitialized(): Promise<void>; pollOnce(): Promise<void> };
      }
    ).antigravityAutonomous;
    await monitor.onSessionInitialized();

    // Write compact step 1 with truncated tool_calls BEFORE transcript_full.jsonl exists
    const logsDir = path.join(brainDir, sessionId, ".system_generated", "logs");
    await appendFile(
      path.join(logsDir, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Choose one:",
        truncated_fields: ["tool_calls"],
        tool_calls: [{ name: "ask_question", args: { questions: '[{"question":"truncated...' } }],
      })}\n`,
      "utf8",
    );

    // First poll waits for transcript_full.jsonl instead of dropping the truncated ask_question
    await monitor.pollOnce();
    expect(session.getPendingPermissions()).toHaveLength(0);

    // Flush full untruncated step 1 into transcript_full.jsonl
    await appendFile(
      path.join(logsDir, "transcript_full.jsonl"),
      `${JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Choose one:",
        tool_calls: [
          {
            name: "ask_question",
            args: {
              questions: [
                {
                  question: "Deploy target?",
                  options: ["Staging", "Production"],
                  is_multi_select: false,
                },
              ],
            },
          },
        ],
      })}\n`,
      "utf8",
    );

    await monitor.pollOnce();
    expect(session.getPendingPermissions()).toHaveLength(1);
    const firstPerm = session.getPendingPermissions()[0]!;
    expect(firstPerm.kind).toBe("question");

    // Dismiss (deny without interrupt) -> cancels provider session, clears permission, completes turn without followUpPrompt
    const dismissResult = await session.respondToPermission(firstPerm.id, {
      behavior: "deny",
      message: "Skip for now",
    });
    expect(dismissResult).toBeUndefined();
    expect(session.getPendingPermissions()).toHaveLength(0);
    expect(cancelCalls).toBe(1);
    expect(countCompletedTurns(events)).toBe(1);

    // Second autonomous ask_question preempted by manual user startTurn() -> clears permission automatically
    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Another question:",
        tool_calls: [
          {
            name: "ask_question",
            args: {
              questions: [{ question: "Continue?", options: ["Yes", "No"] }],
            },
          },
        ],
      },
    ]);
    await monitor.pollOnce();
    expect(session.getPendingPermissions()).toHaveLength(1);
    const secondPermId = session.getPendingPermissions()[0]!.id;

    await session.startTurn("Actually do something else");
    expect(session.getPendingPermissions()).toHaveLength(0);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "permission_resolved",
        requestId: secondPermId,
      }),
    );

    await session.close();
  });
});

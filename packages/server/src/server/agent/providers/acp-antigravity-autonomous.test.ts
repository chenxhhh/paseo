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

  test("does not duplicate trailing reply after mid-turn stream interruption ERROR_MESSAGE + tool-calling continuation (edd2bbec regression)", async () => {
    const sessionId = "a7c4367e-0a3d-402b-83c7-dd2fb8049346";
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
        antigravityAutonomousPollMs: 15,
      },
    );
    session.subscribe((event) => events.push(event));

    const finalReply =
      "已向夜间执行 Agent（fd9ec1dc）发送完整的 42 款业务地图 v4 三轮闭环执行方案与可直接运行的 PowerShell 脚本。";

    const internals = asInternals<FakeAntigravitySessionInternals>(session);
    internals.sessionId = sessionId;
    internals.connection = {
      signal: new AbortController().signal,
      cancel: async () => undefined,
      prompt: async ({ prompt }) => {
        const text = prompt.map((b) => b.text ?? "").join("");
        // Exact step structure from production session edd2bbec (steps 350..374):
        // - step 366: thinking-only PLANNER_RESPONSE with empty tool_calls (cut off by stream drop)
        // - step 367: SYSTEM ERROR_MESSAGE ("The stream was interrupted...")
        // - step 368: PLANNER_RESPONSE with tool_calls [read_file] and NO content
        // - step 369: GENERIC DONE
        // - step 372: PLANNER_RESPONSE with tool_calls [mcp_paseo_send_agent_prompt] and NO content
        // - step 373: GENERIC DONE
        // - step 374: terminal PLANNER_RESPONSE with final assistant reply
        await appendTranscriptSteps(brainDir, sessionId, [
          {
            step_index: 350,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            content: text,
          },
          {
            step_index: 366,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "Preparing final PowerShell script before stream interruption.",
            content: "",
          },
          {
            step_index: 367,
            source: "SYSTEM",
            type: "ERROR_MESSAGE",
            status: "DONE",
            content:
              "Error: The stream was interrupted. Please continue the task you were working on.",
          },
          {
            step_index: 368,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "Resuming after stream interruption: reading cli.py.",
            tool_calls: [{ id: "tc-read-1", name: "read_file", args: { Path: "D:/repo/cli.py" } }],
          },
          {
            step_index: 369,
            source: "MODEL",
            type: "GENERIC",
            status: "DONE",
            content: "Showing lines 1-50 of 50",
          },
          {
            step_index: 372,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "Sending prompt to overnight agent.",
            tool_calls: [
              {
                id: "tc-paseo-1",
                name: "mcp_paseo_send_agent_prompt",
                args: { agentId: "fd9ec1dc", prompt: "run sweep" },
              },
            ],
          },
          {
            step_index: 373,
            source: "MODEL",
            type: "GENERIC",
            status: "DONE",
            content: '{"ok":true}',
          },
          {
            step_index: 374,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "Summarizing final delivery.",
            content: finalReply,
          },
        ]);

        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Resuming after stream interruption: reading cli.py." },
          },
        });
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-read-1",
            title: "Read cli.py",
            kind: "read",
            status: "completed",
          },
        });
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Summarizing final delivery." },
          },
        });
        // Stream final reply in chunks just like real agy.exe acp
        for (const chunk of [
          "已向夜间执行 Agent（fd9ec1dc）",
          "发送完整的 42 款业务地图 v4 三轮闭环执行方案",
          "与可直接运行的 PowerShell 脚本。",
        ]) {
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "fg-msg-374",
              content: { type: "text", text: chunk },
            },
          });
        }
        return { stopReason: "end_turn" };
      },
    };

    await session.startTurn("开始夜间三轮编排");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(1);
    });

    // Wait several poll cycles to ensure post-foreground anchor + idle polling never re-emit steps 367..374
    await new Promise((resolve) => setTimeout(resolve, 80));

    const startedTurnIds = events.flatMap((e) => (e.type === "turn_started" ? [e.turnId] : []));
    expect(startedTurnIds).toHaveLength(1);
    expect(startedTurnIds[0]).not.toMatch(/^autonomous-/);

    const combinedAssistantByMsgId = new Map<string, string>();
    for (const event of events) {
      if (event.type === "timeline" && event.item.type === "assistant_message") {
        const key = event.item.messageId ?? "default";
        combinedAssistantByMsgId.set(
          key,
          (combinedAssistantByMsgId.get(key) ?? "") + event.item.text,
        );
      }
    }
    expect(Array.from(combinedAssistantByMsgId.values())).toEqual([finalReply]);

    // Standalone CHECKPOINT / ERROR_MESSAGE while idle must NOT open a stuck autonomous turn
    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 375,
        source: "SYSTEM",
        type: "CHECKPOINT",
        status: "DONE",
        content: "# Resuming from a compaction\n<CONTEXT_SUMMARY>...</CONTEXT_SUMMARY>",
      },
      {
        step_index: 376,
        source: "SYSTEM",
        type: "ERROR_MESSAGE",
        status: "DONE",
        content: "Error: transient warning",
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(events.filter((e) => e.type === "turn_started")).toHaveLength(1);
    expect(session.getPendingPermissions()).toHaveLength(0);

    await session.close();
  });

  test("does not duplicate foreground turn on mid-turn SYSTEM_MESSAGE wakeup + CHECKPOINT while still projecting genuinely un-emitted trailing SYSTEM_MESSAGE wakeups", async () => {
    const sessionId = "mid-turn-and-trailing-wakeup-session";
    const events: AgentStreamEvent[] = [];
    let turnNumber = 0;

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
        antigravityAutonomousPollMs: 15,
      },
    );
    session.subscribe((event) => events.push(event));

    const internals = asInternals<FakeAntigravitySessionInternals>(session);
    internals.sessionId = sessionId;
    internals.connection = {
      signal: new AbortController().signal,
      cancel: async () => undefined,
      prompt: async ({ prompt }) => {
        turnNumber += 1;
        const text = prompt.map((b) => b.text ?? "").join("");

        if (turnNumber === 1) {
          // Exact pattern from 901336fb / e84e804c / 6ae9e6c0:
          // Interim tc=[] message -> mid-turn SYSTEM_MESSAGE -> tool-calling PLANNER_RESPONSE (no content)
          // -> CHECKPOINT -> terminal foreground PLANNER_RESPONSE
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
                  args: { CommandLine: "npm test", toolSummary: "Run tests" },
                },
              ],
            },
            {
              step_index: 2,
              source: "MODEL",
              type: "GENERIC",
              status: "RUNNING",
              content: `Tool is running as a background task with task id: ${sessionId}/task-1`,
            },
            {
              step_index: 3,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "已启动后台测试，正在等待结果。",
            },
            {
              step_index: 4,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
            },
            {
              step_index: 5,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              status: "DONE",
              thinking: "Task-1 finished inside the foreground turn; inspecting report.",
              tool_calls: [{ name: "read_file", args: { Path: "D:/repo/report.json" } }],
            },
            {
              step_index: 6,
              source: "MODEL",
              type: "GENERIC",
              status: "DONE",
              content: '{"passed":42}',
            },
            {
              step_index: 7,
              source: "SYSTEM",
              type: "CHECKPOINT",
              status: "DONE",
              content: "# Resuming from a compaction",
            },
            {
              step_index: 8,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "第一轮前台任务已在同一回合内全部完成（42 passed）。",
            },
          ]);

          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "m-interim-1",
              content: { type: "text", text: "已启动后台测试，正在等待结果。" },
            },
          });
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "m-final-1",
              content: {
                type: "text",
                text: "第一轮前台任务已在同一回合内全部完成（42 passed）。",
              },
            },
          });
          return { stopReason: "end_turn" };
        }

        // Turn 2: Mid-turn SYSTEM_MESSAGE handled in foreground PLUS a second fast trailing
        // SYSTEM_MESSAGE + PLANNER_RESPONSE written on disk right after Turn 2's foreground reply!
        await appendTranscriptSteps(brainDir, sessionId, [
          {
            step_index: 9,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            content: text,
          },
          {
            step_index: 10,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "正在执行第二轮并启动快速后台校验。",
          },
          {
            step_index: 11,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-fast-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
          },
          {
            step_index: 12,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "read_file", args: { Path: "D:/repo/check.txt" } }],
          },
          {
            step_index: 13,
            source: "MODEL",
            type: "GENERIC",
            status: "DONE",
            content: "ok",
          },
          {
            step_index: 14,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "第二轮前台收尾完毕。",
          },
          // Fast trailing wakeup that landed on disk right before post-foreground anchor read transcript!
          {
            step_index: 15,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-fast-2" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
          },
          {
            step_index: 16,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "异步补充通知：task-fast-2 也已顺利通过。",
          },
        ]);

        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m-interim-2",
            content: { type: "text", text: "正在执行第二轮并启动快速后台校验。" },
          },
        });
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m-final-2",
            content: { type: "text", text: "第二轮前台收尾完毕。" },
          },
        });
        return { stopReason: "end_turn" };
      },
    };

    // Run Turn 1 -> must NOT produce an autonomous turn
    await session.startTurn("跑第一轮");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(events.filter((e) => e.type === "turn_started")).toHaveLength(1);

    // Run Turn 2 -> foreground completes (turn 2) + trailing step 15..16 projected once as autonomous (turn 3)
    await session.startTurn("跑第二轮");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(3);
    });
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(countCompletedTurns(events)).toBe(3);

    const assistantTexts = events.flatMap((e) =>
      e.type === "timeline" && e.item.type === "assistant_message" ? [e.item.text] : [],
    );
    expect(assistantTexts).toEqual([
      "已启动后台测试，正在等待结果。",
      "第一轮前台任务已在同一回合内全部完成（42 passed）。",
      "正在执行第二轮并启动快速后台校验。",
      "第二轮前台收尾完毕。",
      "异步补充通知：task-fast-2 也已顺利通过。",
    ]);

    await session.close();
  });

  test("prevents duplicate autonomous replay when a turn_completed subscriber immediately starts the next foreground turn", async () => {
    const sessionId = "back-to-back-foreground-race-session";
    const events: AgentStreamEvent[] = [];
    let turnCount = 0;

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
        antigravityAutonomousPollMs: 15,
      },
    );

    let triggeredFollowUp = false;
    session.subscribe((event) => {
      events.push(event);
      if (event.type === "turn_completed" && !triggeredFollowUp) {
        triggeredFollowUp = true;
        // Synchronously kick off Turn 2 inside Turn 1's turn_completed callback!
        void session.startTurn("紧接着执行第二轮");
      }
    });

    const internals = asInternals<FakeAntigravitySessionInternals>(session);
    internals.sessionId = sessionId;
    internals.connection = {
      signal: new AbortController().signal,
      cancel: async () => undefined,
      prompt: async ({ prompt }) => {
        turnCount += 1;
        const text = prompt.map((b) => b.text ?? "").join("");
        const base = (turnCount - 1) * 2;
        const reply = turnCount === 1 ? "第一轮正式回复。" : "第二轮正式回复。";
        await appendTranscriptSteps(brainDir, sessionId, [
          {
            step_index: base,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            content: text,
          },
          {
            step_index: base + 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: reply,
          },
        ]);
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: `fg-${turnCount}`,
            content: { type: "text", text: reply },
          },
        });
        return { stopReason: "end_turn" };
      },
    };

    await session.startTurn("开始第一轮");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(2);
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    const startedTurnIds = events.flatMap((e) => (e.type === "turn_started" ? [e.turnId] : []));
    expect(startedTurnIds).toHaveLength(2);
    expect(startedTurnIds.every((id) => !id.startsWith("autonomous-"))).toBe(true);

    const assistantTexts = events.flatMap((e) =>
      e.type === "timeline" && e.item.type === "assistant_message" ? [e.item.text] : [],
    );
    expect(assistantTexts).toEqual(["第一轮正式回复。", "第二轮正式回复。"]);

    await session.close();
  });

  test("deduplicates multi-chunk stale replay in Layer-2 catchup guard without truncating live messages sharing a short prefix", async () => {
    const sessionId = "chunked-catchup-dedupe-session";
    const events: AgentStreamEvent[] = [];
    let promptCalls = 0;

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
        antigravityAutonomousPollMs: 15,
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
      cancel: async () => undefined,
      unstable_closeSession: async () => ({}),
      unstable_resumeSession: async () => ({}),
      prompt: async ({ prompt }) => {
        promptCalls += 1;
        const text = prompt.map((b) => b.text ?? "").join("");
        if (promptCalls === 1) {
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
              type: "GENERIC",
              status: "RUNNING",
              content: `Tool is running as a background task with task id: ${sessionId}/task-daemon`,
            },
            {
              step_index: 2,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "守护进程已启动。",
            },
          ]);
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "m-turn1",
              content: { type: "text", text: "守护进程已启动。" },
            },
          });
          return { stopReason: "end_turn" };
        }

        // Turn 2 while task-daemon is still open (Layer-2 catchup guard active):
        // Simulate agy flushing multi-chunk stale autonomous thinking + assistant message
        // AND then streaming a live response in the same prompt (e.g. flushed on live interaction)!
        await appendTranscriptSteps(brainDir, sessionId, [
          {
            step_index: 5,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            content: text,
          },
          {
            step_index: 6,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "已为您汇总最新健康状态：一切正常。",
          },
        ]);

        // Replayed multi-chunk stale reasoning + assistant message from step 4
        for (const thoughtChunk of ["Checking daemon port.\n\n", "Port 8080 is healthy."]) {
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: thoughtChunk },
            },
          });
        }
        for (const staleChunk of ["已完成端口探活：", "8080 监听正常，", "无异常日志。"]) {
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "stale-auto-msg",
              content: { type: "text", text: staleChunk },
            },
          });
        }

        // Live response chunks starting with the SAME character "已" as the stale message!
        for (const liveChunk of ["已", "为您汇总最新健康状态：", "一切正常。"]) {
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "live-msg-6",
              content: { type: "text", text: liveChunk },
            },
          });
        }
        return { stopReason: "end_turn" };
      },
    };

    await session.startTurn("启动守护进程");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(1);
    });

    // Autonomous wakeup while daemon stays open
    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 3,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-probe" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "Checking daemon port.\n\nPort 8080 is healthy.",
        content: "已完成端口探活：8080 监听正常，无异常日志。",
      },
    ]);
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(2);
    });

    await session.startTurn("现在状态怎么样");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(3);
    });

    const byMessageId = new Map<string, string>();
    const messageOrder: string[] = [];
    for (const event of events) {
      if (event.type === "timeline" && event.item.type === "assistant_message") {
        const key = event.item.messageId ?? "default";
        if (!byMessageId.has(key)) {
          messageOrder.push(key);
        }
        byMessageId.set(key, (byMessageId.get(key) ?? "") + event.item.text);
      }
    }

    expect(messageOrder.map((id) => byMessageId.get(id))).toEqual([
      "守护进程已启动。",
      "已完成端口探活：8080 监听正常，无异常日志。",
      "已为您汇总最新健康状态：一切正常。",
    ]);

    const reasoningTexts = events.flatMap((e) =>
      e.type === "timeline" && e.item.type === "reasoning" ? [e.item.text] : [],
    );
    expect(reasoningTexts).toEqual(["Checking daemon port.\n\nPort 8080 is healthy."]);

    await session.close();
  });

  test("suppresses >650ms multi-step stale replay (agy acp tool titles, POSIX paths, pre-sync background task completion, and SYSTEM ERROR_MESSAGE notices) before streaming live reply in the same prompt call (6e278a62 regression)", async () => {
    const sessionId = "6e278a62-4b66-4cda-a7ba-b3e2eb02f3be";
    const events: AgentStreamEvent[] = [];
    let promptCalls = 0;
    let closeCalls = 0;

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
        antigravityAutonomousPollMs: 15,
      },
    );
    session.subscribe((event) => events.push(event));

    const buildCmd = "Set-Location C:\\Users\\dev\\worktree; python -m playtest build --json";
    const sweepCmd =
      'Set-Location C:\\Users\\dev\\worktree; python -m playtest sweep play --games "安慕希,山谷小镇" --budget 75';
    const inspectCmd = "Set-Location C:\\Users\\dev\\worktree; python inspect_gate_c.py";
    const staleApiError =
      'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": unexpected EOF';
    const liveApiError =
      'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": connection reset by peer';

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
        const text = prompt.map((b) => b.text ?? "").join("");

        if (promptCalls === 1) {
          // Foreground Turn 1 starts background task-1002 (call_fg_1002) and finishes while task-1002 is still RUNNING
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
              // Real transcript.jsonl omits tc.id!
              tool_calls: [
                {
                  name: "run_command",
                  args: {
                    CommandLine: buildCmd,
                    WaitMsBeforeAsync: 5000,
                    toolSummary: "Run Gate C build",
                  },
                },
              ],
            },
            {
              step_index: 2,
              source: "MODEL",
              type: "GENERIC",
              status: "RUNNING",
              content: `Tool is running as a background task with task id: ${sessionId}/task-1002`,
            },
            {
              step_index: 3,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "已启动全量构建校验（task-1002）。",
            },
          ]);
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call_fg_1002",
              title: buildCmd,
              kind: "execute",
              status: "in_progress",
              rawInput: { command: buildCmd },
            },
          });
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "fg-msg-1",
              content: { type: "text", text: "已启动全量构建校验（task-1002）。" },
            },
          });
          return { stopReason: "end_turn" };
        }

        // Foreground Turn 2 ("进度如何了") while task-1470 is STILL running:
        // agy acp replays ALL unsynced autonomous steps across >650ms (exceeding the old 600ms
        // hard timeout!) using agy acp's fresh call_... IDs and raw title/POSIX path formats,
        // pauses briefly while the model thinks, and then streams live step [13..15] in the SAME prompt()!
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_replay_sweep_1470",
            title: sweepCmd,
            kind: "execute",
            status: "in_progress",
            rawInput: { command: sweepCmd },
          },
        });
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_fg_1002",
            title: buildCmd,
            kind: "execute",
            status: "completed",
            rawInput: { command: buildCmd },
            rawOutput: { output: "6 failed", exitCode: 1 },
          },
        });
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: {
              type: "text",
              text: "Examining the output of task-1002 reveals 6 unresolved script refs.",
            },
          },
        });
        // Real agy acp read_file replay: title = "File /C:/...", POSIX forward-slash location!
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_replay_read_1",
            title: "File /C:/Users/dev/worktree/playtest/catalog/build.py",
            kind: "read",
            status: "completed",
            locations: [{ path: "C:/Users/dev/worktree/playtest/catalog/build.py" }],
          },
        });
        // Real agy acp run_command replay: title = raw CommandLine (NOT toolSummary)!
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_replay_exec_1",
            title: inspectCmd,
            kind: "execute",
            status: "completed",
            rawInput: { command: inspectCmd },
          },
        });
        // Real agy acp edit_file + manage_task replay
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_replay_edit_1",
            title: "File /C:/Users/dev/worktree/playtest/catalog/build.py",
            kind: "edit",
            status: "completed",
            locations: [{ path: "C:/Users/dev/worktree/playtest/catalog/build.py" }],
          },
        });
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_replay_manage_1",
            title: "Run manage_task",
            kind: "other",
            status: "completed",
            rawInput: { Action: "status", TaskId: `${sessionId}/task-1002` },
          },
        });

        // Stretch the stale replay past 650ms (> old 600ms hard deadline) with SYSTEM ERROR_MESSAGE
        // notice and final autonomous interim message!
        await new Promise((resolve) => setTimeout(resolve, 350));
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "stale-err-msg",
            content: { type: "text", text: `\n⚠ ${staleApiError}\n` },
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 350));
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "stale-auto-msg-1",
            content: {
              type: "text",
              text: "正在运行 build.py 边界修复与 mechanism lint 单测，等待结果后继续。",
            },
          },
        });
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "stale-auto-msg-2",
            content: {
              type: "text",
              text: "Gate D 12 款代表游戏已完成编译校验，现已启动 planner-v4 实测（task-1470）。",
            },
          },
        });

        // Simulate LLM thinking gap after the >700ms stale replay burst before live execution starts
        await new Promise((resolve) => setTimeout(resolve, 140));

        await appendTranscriptSteps(brainDir, sessionId, [
          {
            step_index: 14,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            content: text,
          },
          {
            step_index: 15,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "Checking live progress of task-1470.",
            tool_calls: [
              {
                name: "manage_task",
                args: { Action: "status", TaskId: `${sessionId}/task-1470` },
              },
            ],
          },
          {
            step_index: 16,
            source: "MODEL",
            type: "GENERIC",
            status: "DONE",
            content: "Status: RUNNING (10/12 completed)",
          },
          {
            step_index: 17,
            source: "SYSTEM",
            type: "ERROR_MESSAGE",
            status: "DONE",
            error: liveApiError,
            content: `Error: ${liveApiError}`,
          },
          {
            step_index: 18,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "当前 Gate D 实测（task-1470）已完成 10/12 款游戏，剩余 2 款正在收尾。",
          },
        ]);

        // Live Turn 2 notifications in the SAME prompt() call!
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Checking live progress of task-1470." },
          },
        });
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_live_manage_1470",
            title: "Run manage_task",
            kind: "other",
            status: "completed",
            rawInput: { Action: "status", TaskId: `${sessionId}/task-1470` },
          },
        });
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "live-err-msg",
            content: { type: "text", text: `\n⚠ ${liveApiError}\n` },
          },
        });
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "live-reply-16",
            content: {
              type: "text",
              text: "当前 Gate D 实测（task-1470）已完成 10/12 款游戏，剩余 2 款正在收尾。",
            },
          },
        });

        return { stopReason: "end_turn" };
      },
    };

    // 1. Run Foreground Turn 1
    await session.startTurn("开始修复并跑全流程");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(1);
    });

    // 2. Autonomous wakeup: task-1002 finishes -> read/exec/edit/manage_task + SYSTEM ERROR_MESSAGE + launches task-1470 (STILL RUNNING!)
    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-1002" finished with result:\nCommand exited with code 1.\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "Examining the output of task-1002 reveals 6 unresolved script refs.",
        tool_calls: [
          {
            name: "read_file",
            args: {
              Path: "C:\\Users\\dev\\worktree\\playtest\\catalog\\build.py",
              StartLine: 1,
              EndLine: 620,
            },
          },
          {
            name: "run_command",
            args: {
              CommandLine: inspectCmd,
              WaitMsBeforeAsync: 5000,
              toolSummary: "Inspect Gate C build results",
            },
          },
          {
            name: "edit_file",
            args: {
              Path: "C:\\Users\\dev\\worktree\\playtest\\catalog\\build.py",
              Target: "old",
              Replacement: "new",
            },
          },
          {
            name: "manage_task",
            args: {
              Action: "status",
              TaskId: `${sessionId}/task-1002`,
            },
          },
        ],
      },
      { step_index: 6, source: "MODEL", type: "GENERIC", status: "DONE", content: "lines 1..620" },
      { step_index: 7, source: "MODEL", type: "GENERIC", status: "DONE", content: "6 failed" },
      { step_index: 8, source: "MODEL", type: "GENERIC", status: "DONE", content: "Edited" },
      { step_index: 9, source: "MODEL", type: "GENERIC", status: "DONE", content: "DONE" },
      {
        step_index: 10,
        source: "SYSTEM",
        type: "ERROR_MESSAGE",
        status: "DONE",
        error: staleApiError,
        content: `Error: ${staleApiError}`,
      },
      {
        step_index: 11,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "正在运行 build.py 边界修复与 mechanism lint 单测，等待结果后继续。",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: sweepCmd,
              WaitMsBeforeAsync: 5000,
              toolSummary: "Launch Gate D 12-game sweep",
            },
          },
        ],
      },
      {
        step_index: 12,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: `Tool is running as a background task with task id: ${sessionId}/task-1470`,
      },
      {
        step_index: 13,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Gate D 12 款代表游戏已完成编译校验，现已启动 planner-v4 实测（task-1470）。",
      },
    ]);

    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(2);
    });

    const eventsBeforeTurn2 = events.length;

    // 3. User sends "进度如何了" while task-1470 is STILL running -> Layer 2 must suppress 100% of stale replay!
    await session.startTurn("进度如何了");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(3);
    });

    expect(closeCalls).toBe(0);
    expect(promptCalls).toBe(2);

    const turn2TimelineItems = events
      .slice(eventsBeforeTurn2)
      .flatMap((e) => (e.type === "timeline" ? [e.item] : []));

    // Turn 2 timeline MUST contain ONLY: user_message + live reasoning + live manage_task(1470) + live API error + live reply!
    expect(turn2TimelineItems.map((it) => it.type)).toEqual([
      "user_message",
      "reasoning",
      "tool_call",
      "assistant_message",
      "assistant_message",
    ]);
    expect(turn2TimelineItems[0]).toMatchObject({ type: "user_message", text: "进度如何了" });
    expect(turn2TimelineItems[1]).toMatchObject({
      type: "reasoning",
      text: "Checking live progress of task-1470.",
    });
    expect(turn2TimelineItems[2]).toMatchObject({
      type: "tool_call",
      callId: "call_live_manage_1470",
      name: "manage_task",
    });
    expect(turn2TimelineItems[3]).toMatchObject({
      type: "assistant_message",
      messageId: "live-err-msg",
      text: `\n⚠ ${liveApiError}\n`,
    });
    expect(turn2TimelineItems[4]).toMatchObject({
      type: "assistant_message",
      messageId: "live-reply-16",
      text: "当前 Gate D 实测（task-1470）已完成 10/12 款游戏，剩余 2 款正在收尾。",
    });

    await session.close();
  });

  test("keeps catchup guard armed across >700ms pure stale replay and still auto-redispatches swallowed prompt on premature end_turn", async () => {
    const sessionId = "slow-stale-redispatch-session";
    const events: AgentStreamEvent[] = [];
    let promptCalls = 0;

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
        antigravityAutonomousPollMs: 15,
      },
    );
    session.subscribe((event) => events.push(event));

    const internals = asInternals<FakeAntigravitySessionInternals>(session);
    internals.sessionId = sessionId;
    internals.connection = {
      signal: new AbortController().signal,
      cancel: async () => undefined,
      prompt: async ({ prompt }) => {
        promptCalls += 1;
        const text = prompt.map((b) => b.text ?? "").join("");
        if (promptCalls === 1) {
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
              type: "GENERIC",
              status: "RUNNING",
              content: `Tool is running as a background task with task id: ${sessionId}/task-daemon`,
            },
            {
              step_index: 2,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "守护任务已启动。",
            },
          ]);
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "m-1",
              content: { type: "text", text: "守护任务已启动。" },
            },
          });
          return { stopReason: "end_turn" };
        }

        if (promptCalls === 2) {
          // Slow (>700ms) stale replay followed by premature end_turn without running the model!
          await appendTranscriptSteps(brainDir, sessionId, [
            {
              step_index: 5,
              source: "USER_EXPLICIT",
              type: "USER_INPUT",
              status: "DONE",
              content: text,
            },
          ]);
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Autonomous batch check done." },
            },
          });
          await new Promise((resolve) => setTimeout(resolve, 720));
          await session.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "stale-slow-msg",
              content: { type: "text", text: "自动巡检完成。" },
            },
          });
          return { stopReason: "end_turn" };
        }

        // promptCalls === 3: auto-redispatched live execution!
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
            content: "收到查询：慢速重放已被完整拦截并自动重发成功。",
          },
        ]);
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "live-redispatch-msg",
            content: { type: "text", text: "收到查询：慢速重放已被完整拦截并自动重发成功。" },
          },
        });
        return { stopReason: "end_turn" };
      },
    };

    await session.startTurn("启动");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(1);
    });

    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 3,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-check" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "Autonomous batch check done.",
        content: "自动巡检完成。",
      },
    ]);
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(2);
    });

    await session.startTurn("现在呢");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(3);
    });

    expect(promptCalls).toBe(3);
    const assistantTexts = events.flatMap((e) =>
      e.type === "timeline" && e.item.type === "assistant_message" ? [e.item.text] : [],
    );
    expect(assistantTexts).toEqual([
      "守护任务已启动。",
      "自动巡检完成。",
      "收到查询：慢速重放已被完整拦截并自动重发成功。",
    ]);

    await session.close();
  });

  test("protects pending invoke_subagent wakeups from runtime reaping and closeSession resets until subagent SYSTEM_MESSAGE or global stop notice arrives", async () => {
    const sessionId = "subagent-wakeup-protection-session";
    const subagentId = "af83f18e-eed5-4694-883b-62f15aecb392";
    const events: AgentStreamEvent[] = [];
    let closeCalls = 0;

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
        antigravityAutonomousPollMs: 15,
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
      cancel: async () => undefined,
      unstable_closeSession: async () => {
        closeCalls += 1;
        return {};
      },
      unstable_resumeSession: async () => ({}),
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
                name: "invoke_subagent",
                args: { TypeName: "self", Role: "Author", Prompt: "Write module docs" },
              },
            ],
          },
          {
            step_index: 2,
            source: "MODEL",
            type: "GENERIC",
            status: "DONE",
            content: `Created At: 2026-11-10T18:56:15+08:00\nCompleted At: 2026-11-10T18:56:25+08:00\nCreated the following subagent:\n{\n  "conversationId":  "${subagentId}",\n  "logAbsoluteUri":  "file:///tmp/${subagentId}"\n}`,
          },
          {
            step_index: 3,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "已派发子 Agent 编写文档，等待回调。",
          },
        ]);
        await session.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "sub-fg-1",
            content: { type: "text", text: "已派发子 Agent 编写文档，等待回调。" },
          },
        });
        return { stopReason: "end_turn" };
      },
    };

    await session.startTurn("派发子 Agent");
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(1);
    });

    // Subagent is running asynchronously -> runtime MUST NOT stop!
    await expect(session.canStopRuntime()).resolves.toBe(false);

    // Unrelated background task finishes while subagent is STILL running -> closeSession MUST NOT fire yet!
    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>Task id "${sessionId}/task-other" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "辅助检查通过，继续等待子 Agent。",
      },
    ]);
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(2);
    });
    expect(closeCalls).toBe(0);
    await expect(session.canStopRuntime()).resolves.toBe(false);

    // Subagent finishes and sends SYSTEM_MESSAGE with sender=<subagentId> -> open tasks becomes empty -> closeSession fires!
    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 6,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-10T11:01:57Z sender=${subagentId} priority=MESSAGE_PRIORITY_HIGH content=已完成全部模块文档。\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 7,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "子 Agent 已完成全部模块文档。",
      },
    ]);
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(3);
      expect(closeCalls).toBe(1);
    });
    await expect(session.canStopRuntime()).resolves.toBe(true);

    // Also verify "[Notice] All your subagents and background tasks have been stopped" clears orphaned tasks
    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 8,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: `Tool is running as a background task with task id: ${sessionId}/task-orphan`,
      },
    ]);
    await expect(session.canStopRuntime()).resolves.toBe(false);

    await appendTranscriptSteps(brainDir, sessionId, [
      {
        step_index: 9,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 10,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "已感知重启通知。",
      },
    ]);
    await vi.waitFor(() => {
      expect(countCompletedTurns(events)).toBe(4);
      expect(closeCalls).toBe(2);
    });
    await expect(session.canStopRuntime()).resolves.toBe(true);

    await session.close();
  });
});

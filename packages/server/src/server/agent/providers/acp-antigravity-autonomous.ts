import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type {
  InitializeResponse,
  PromptResponse,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolKind,
} from "@agentclientprotocol/sdk";
import type { Logger } from "pino";

import type { AgentStreamEvent, AgentTimelineItem, AgentUsage } from "../agent-sdk-types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

const DEFAULT_POLL_INTERVAL_MS = 350;
const CATCHUP_SETTLE_QUIET_MS = 80;
const CATCHUP_MAX_LIVE_HOLD_MS = 600;
const MAX_FULL_TRANSCRIPT_WAIT_TICKS = 2;

const ANTIGRAVITY_BINARY_PATTERN = /^(?:agy|antigravity(?:-cli)?)(?:\.(?:exe|cmd|bat))?$/i;
const BACKGROUND_TASK_RUNNING_PATTERN =
  /Tool is running as a background task with task id:\s*(\S+)/;
const SYSTEM_MESSAGE_TASK_DONE_PATTERN =
  /Task id "([^"]+)" (?:finished with result:|was killed|stopped|failed)/;
const SYSTEM_MESSAGE_SENDER_TASK_PATTERN = /\bsender=([^\s]+\/task-\d+)\b/;
const CREATED_SUBAGENT_ID_PATTERN =
  /Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([^"]+)"/;
const SYSTEM_MESSAGE_SENDER_ID_PATTERN = /\bsender=([^\s]+)\b/;
const ALL_BACKGROUND_STOPPED_PATTERN =
  /\[Notice\]\s*All your subagents and background tasks have been stopped/i;
const COMMAND_EXIT_CODE_PATTERN = /Command exited with code (-?\d+)\./;
const GENERIC_TIMESTAMP_HEADER_PATTERN =
  /^(?:Created At: [^\r\n]+\r?\n|Completed At: [^\r\n]+\r?\n)+/;

export interface AntigravityACPToolSnapshot {
  toolCallId: string;
  title: string;
  kind?: ToolKind | null;
  status?: ToolCallStatus | null;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
}

export type AntigravityRuntimeCommandInput =
  | string
  | readonly string[]
  | { mode: "default" }
  | { mode: "append"; args?: readonly string[] }
  | { mode: "replace"; argv: readonly string[] };

export interface AntigravityTranscriptToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

export interface AntigravityTranscriptStep {
  step_index: number;
  source?: string;
  type?: string;
  status?: string;
  error?: string;
  created_at?: string;
  thinking?: string;
  content?: string;
  tool_calls?: AntigravityTranscriptToolCall[];
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  truncated_fields?: string[];
}

export interface AutonomousQuestionPermissionParams {
  turnId: string;
  toolCallId: string;
  args: Record<string, unknown>;
  assistantText?: string;
}

export type AutonomousQuestionResolutionOutcome =
  | {
      status: "completed";
      answers: Record<string, string | string[]>;
      summaryText: string;
    }
  | {
      status: "dismissed" | "canceled";
      message: string;
    };

export interface AntigravityAutonomousHost {
  readonly provider: string;
  readonly logger: Logger;
  getSessionId(): string | null;
  isClosed(): boolean;
  isForegroundActive(): boolean;
  registerToolSnapshot(snapshot: AntigravityACPToolSnapshot): AgentTimelineItem;
  getToolSnapshot(toolCallId: string): AntigravityACPToolSnapshot | undefined;
  emitEvent(event: AgentStreamEvent): void;
  cancelProviderSession(): Promise<void>;
  resetProviderSessionCursor(): Promise<boolean>;
  requestAutonomousQuestionPermission?(params: AutonomousQuestionPermissionParams): void;
  cancelAutonomousQuestionPermission?(toolCallId?: string): void;
}

export interface AntigravityAutonomousMonitorOptions {
  brainDir: string;
  pollIntervalMs?: number;
}

interface PendingAutonomousToolCall {
  callId: string;
  name: string;
  args: Record<string, unknown>;
}

interface TranscriptReadResult {
  steps: AntigravityTranscriptStep[];
  fullStepIndices: Set<number>;
  hasFullFile: boolean;
}

export function isAntigravityACPSession(input: {
  provider: string;
  initialize?: InitializeResponse | null;
  runtimeCommand?: AntigravityRuntimeCommandInput;
  defaultCommand?: readonly string[];
  antigravityBrainDir?: string;
}): boolean {
  if (input.antigravityBrainDir !== undefined) {
    return true;
  }
  if (input.provider === "antigravity" || input.provider === "agy") {
    return true;
  }
  const agentName = input.initialize?.agentInfo?.name;
  if (typeof agentName === "string" && /antigravity/i.test(agentName)) {
    return true;
  }
  const capabilitiesMeta = input.initialize?.agentCapabilities?._meta;
  if (isRecord(capabilitiesMeta) && "antigravity" in capabilitiesMeta) {
    return true;
  }
  const candidateBinaries = [
    extractCommandBinary(input.runtimeCommand),
    extractCommandBinary(input.defaultCommand),
  ];
  for (const binary of candidateBinaries) {
    if (!binary) continue;
    const base = path.win32.basename(path.posix.basename(binary));
    if (ANTIGRAVITY_BINARY_PATTERN.test(base)) {
      return true;
    }
  }
  return false;
}

export function resolveAntigravityBrainDir(
  env: Record<string, string | undefined>,
  explicitBrainDir?: string,
): string {
  if (explicitBrainDir) {
    return explicitBrainDir;
  }
  const explicitAppData = env.ANTIGRAVITY_CLI_APP_DATA_DIR?.trim();
  if (explicitAppData) {
    return path.join(explicitAppData, "brain");
  }
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  return path.join(home, ".gemini", "antigravity-cli", "brain");
}

function extractCommandBinary(command: AntigravityRuntimeCommandInput | undefined): string | null {
  if (!command) return null;
  if (typeof command === "string") {
    const trimmed = command.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('"')) {
      const closing = trimmed.indexOf('"', 1);
      return closing > 1 ? trimmed.slice(1, closing) : trimmed.slice(1);
    }
    return trimmed.split(/\s+/)[0] ?? null;
  }
  if (Array.isArray(command)) {
    return typeof command[0] === "string" ? command[0] : null;
  }
  if ("mode" in command && command.mode === "replace" && Array.isArray(command.argv)) {
    return typeof command.argv[0] === "string" ? command.argv[0] : null;
  }
  return null;
}

function parseCompleteJsonlSteps(raw: string): AntigravityTranscriptStep[] {
  if (!raw) return [];
  const lines = raw.split(/\r?\n/);
  // Drop the trailing segment after the last newline so partial in-progress writes
  // are never parsed until the writer finishes terminating the line with '\n'.
  lines.pop();

  const steps: AntigravityTranscriptStep[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        isRecord(parsed) &&
        typeof parsed.step_index === "number" &&
        Number.isInteger(parsed.step_index)
      ) {
        steps.push(parsed as unknown as AntigravityTranscriptStep);
      }
    } catch {
      // Ignore malformed lines rather than breaking the watcher.
    }
  }
  return steps;
}

function normalizeCompactArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!args) return {};
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        trimmed === "true" ||
        trimmed === "false" ||
        /^-?\d+(?:\.\d+)?$/.test(trimmed) ||
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      ) {
        try {
          normalized[key] = JSON.parse(trimmed);
          continue;
        } catch {
          // Keep original string if not valid JSON literal.
        }
      }
    }
    normalized[key] = value;
  }
  return normalized;
}

function normalizeCompactStep(step: AntigravityTranscriptStep): AntigravityTranscriptStep {
  if (!step.tool_calls?.length) {
    return step;
  }
  return {
    ...step,
    tool_calls: step.tool_calls.map((tc) => ({
      ...tc,
      args: tc.args ? normalizeCompactArgs(tc.args) : undefined,
    })),
  };
}

class IncrementalJsonlFileCache {
  private filePath: string | null = null;
  private parsedBytes = 0;
  private lastStatSize = -1;
  private lastStatMtimeMs = -1;
  private hasFile = false;
  private steps: AntigravityTranscriptStep[] = [];

  reset(): void {
    this.filePath = null;
    this.parsedBytes = 0;
    this.lastStatSize = -1;
    this.lastStatMtimeMs = -1;
    this.hasFile = false;
    this.steps = [];
  }

  async readSteps(
    targetPath: string,
    transform?: (step: AntigravityTranscriptStep) => AntigravityTranscriptStep,
  ): Promise<{ exists: boolean; changed: boolean; steps: readonly AntigravityTranscriptStep[] }> {
    if (this.filePath !== targetPath) {
      this.reset();
      this.filePath = targetPath;
    }

    const stat = await fs.stat(targetPath).catch(() => null);
    if (!stat) {
      const changed = this.hasFile;
      this.parsedBytes = 0;
      this.lastStatSize = -1;
      this.lastStatMtimeMs = -1;
      this.hasFile = false;
      this.steps = [];
      return { exists: false, changed, steps: this.steps };
    }

    if (
      this.hasFile &&
      stat.size === this.lastStatSize &&
      stat.mtimeMs === this.lastStatMtimeMs &&
      this.parsedBytes === stat.size
    ) {
      return { exists: true, changed: false, steps: this.steps };
    }

    if (stat.size < this.parsedBytes) {
      this.parsedBytes = 0;
      this.steps = [];
    }

    const wasPresent = this.hasFile;
    this.hasFile = true;
    this.lastStatSize = stat.size;
    this.lastStatMtimeMs = stat.mtimeMs;

    const bytesToRead = stat.size - this.parsedBytes;
    if (bytesToRead <= 0) {
      return { exists: true, changed: !wasPresent, steps: this.steps };
    }

    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(targetPath, "r");
      const buffer = Buffer.allocUnsafe(bytesToRead);
      let offset = 0;
      while (offset < bytesToRead) {
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          bytesToRead - offset,
          this.parsedBytes + offset,
        );
        if (bytesRead <= 0) {
          break;
        }
        offset += bytesRead;
      }
      if (offset <= 0) {
        return { exists: true, changed: !wasPresent, steps: this.steps };
      }

      const slice = buffer.subarray(0, offset);
      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        return { exists: true, changed: !wasPresent, steps: this.steps };
      }

      const completeBytes = lastNewline + 1;
      const chunkText = slice.subarray(0, completeBytes).toString("utf8");
      this.parsedBytes += completeBytes;

      const parsedSteps = parseCompleteJsonlSteps(chunkText);
      for (const step of parsedSteps) {
        this.steps.push(transform ? transform(step) : step);
      }
      return { exists: true, changed: parsedSteps.length > 0 || !wasPresent, steps: this.steps };
    } catch {
      return { exists: this.hasFile, changed: false, steps: this.steps };
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}

class IncrementalSessionTranscriptReader {
  private readonly compactCache = new IncrementalJsonlFileCache();
  private readonly fullCache = new IncrementalJsonlFileCache();
  private cachedSessionId: string | null = null;
  private cachedResult: TranscriptReadResult = {
    steps: [],
    fullStepIndices: new Set<number>(),
    hasFullFile: false,
  };

  reset(): void {
    this.compactCache.reset();
    this.fullCache.reset();
    this.cachedSessionId = null;
    this.cachedResult = {
      steps: [],
      fullStepIndices: new Set<number>(),
      hasFullFile: false,
    };
  }

  async read(brainDir: string, sessionId: string): Promise<TranscriptReadResult> {
    if (this.cachedSessionId !== sessionId) {
      this.reset();
      this.cachedSessionId = sessionId;
    }

    const logsDir = path.join(brainDir, sessionId, ".system_generated", "logs");
    const fullPath = path.join(logsDir, "transcript_full.jsonl");
    const compactPath = path.join(logsDir, "transcript.jsonl");

    const [fullRes, compactRes] = await Promise.all([
      this.fullCache.readSteps(fullPath),
      this.compactCache.readSteps(compactPath, normalizeCompactStep),
    ]);

    if (!fullRes.changed && !compactRes.changed) {
      return this.cachedResult;
    }

    const byIndex = new Map<number, AntigravityTranscriptStep>();
    const fullStepIndices = new Set<number>();

    if (compactRes.exists) {
      for (const step of compactRes.steps) {
        byIndex.set(step.step_index, step);
      }
    }
    if (fullRes.exists) {
      for (const step of fullRes.steps) {
        byIndex.set(step.step_index, step);
        fullStepIndices.add(step.step_index);
      }
    }

    const steps = Array.from(byIndex.values()).sort((a, b) => a.step_index - b.step_index);
    this.cachedResult = {
      steps,
      fullStepIndices,
      hasFullFile: fullRes.exists,
    };
    return this.cachedResult;
  }
}

export async function readAntigravityTranscriptSteps(
  brainDir: string,
  sessionId: string,
): Promise<TranscriptReadResult> {
  const logsDir = path.join(brainDir, sessionId, ".system_generated", "logs");
  const fullPath = path.join(logsDir, "transcript_full.jsonl");
  const compactPath = path.join(logsDir, "transcript.jsonl");

  const [fullRaw, compactRaw] = await Promise.all([
    fs.readFile(fullPath, "utf8").catch(() => null),
    fs.readFile(compactPath, "utf8").catch(() => null),
  ]);

  const byIndex = new Map<number, AntigravityTranscriptStep>();
  const fullStepIndices = new Set<number>();

  if (compactRaw !== null) {
    for (const step of parseCompleteJsonlSteps(compactRaw)) {
      byIndex.set(step.step_index, normalizeCompactStep(step));
    }
  }
  if (fullRaw !== null) {
    for (const step of parseCompleteJsonlSteps(fullRaw)) {
      byIndex.set(step.step_index, step);
      fullStepIndices.add(step.step_index);
    }
  }

  const steps = Array.from(byIndex.values()).sort((a, b) => a.step_index - b.step_index);
  return {
    steps,
    fullStepIndices,
    hasFullFile: fullRaw !== null,
  };
}

function stripGenericTimestampHeader(content: string | undefined): string {
  if (!content) return "";
  return content.replace(GENERIC_TIMESTAMP_HEADER_PATTERN, "").trim();
}

function extractCompletedSystemTask(content: string | undefined): {
  taskId: string;
  output: string;
  exitCode: number | undefined;
} | null {
  if (!content) return null;
  const doneMatch = SYSTEM_MESSAGE_TASK_DONE_PATTERN.exec(content);
  const senderMatch = SYSTEM_MESSAGE_SENDER_TASK_PATTERN.exec(content);
  const taskId = doneMatch?.[1] ?? senderMatch?.[1];
  if (!taskId) return null;

  let body = content;
  const resultMarker = "finished with result:\n";
  const resultIdx = body.indexOf(resultMarker);
  if (resultIdx !== -1) {
    body = body.slice(resultIdx + resultMarker.length);
  }
  const closingTagIdx = body.lastIndexOf("</SYSTEM_MESSAGE>");
  if (closingTagIdx !== -1) {
    body = body.slice(0, closingTagIdx);
  }
  body = body.trim();
  const exitMatch = COMMAND_EXIT_CODE_PATTERN.exec(body);
  const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
  return {
    taskId,
    output: body,
    exitCode: Number.isFinite(exitCode) ? exitCode : undefined,
  };
}

function readStringArg(args: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val;
    }
  }
  return undefined;
}

function readNumberArg(args: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

function buildExecuteToolSnapshot(
  callId: string,
  args: Record<string, unknown>,
): AntigravityACPToolSnapshot {
  const command = readStringArg(args, ["CommandLine", "command"]) ?? "run_command";
  const summary = readStringArg(args, ["toolSummary"]) ?? command;
  return {
    toolCallId: callId,
    title: summary,
    kind: "execute",
    status: "in_progress",
    content: null,
    locations: null,
    rawInput: {
      ...args,
      command,
    },
    rawOutput: undefined,
  };
}

function buildReadToolSnapshot(
  callId: string,
  filePath: string | undefined,
  args: Record<string, unknown>,
): AntigravityACPToolSnapshot {
  const startLine = readNumberArg(args, ["StartLine", "offset", "line"]);
  const endLine = readNumberArg(args, ["EndLine"]);
  const limit =
    startLine !== undefined && endLine !== undefined && endLine >= startLine
      ? endLine - startLine + 1
      : readNumberArg(args, ["limit"]);
  return {
    toolCallId: callId,
    title: filePath ? `Read ${filePath}` : "Read file",
    kind: "read",
    status: "in_progress",
    content: null,
    locations: filePath ? [{ path: filePath }] : null,
    rawInput: {
      ...args,
      ...(filePath ? { path: filePath } : {}),
      ...(startLine !== undefined ? { offset: startLine } : {}),
      ...(limit !== undefined ? { limit } : {}),
    },
    rawOutput: undefined,
  };
}

function buildEditToolSnapshot(
  callId: string,
  normalizedName: string,
  filePath: string | undefined,
  args: Record<string, unknown>,
): AntigravityACPToolSnapshot {
  const verb = normalizedName === "write_file" ? "Write" : "Edit";
  const oldString = readStringArg(args, ["Target", "oldString", "oldText"]);
  const newString = readStringArg(args, ["Replacement", "Content", "newString", "newText"]);
  return {
    toolCallId: callId,
    title: filePath ? `${verb} ${filePath}` : `Run ${normalizedName}`,
    kind: "edit",
    status: "in_progress",
    content:
      newString !== undefined
        ? [
            {
              type: "diff",
              path: filePath ?? normalizedName,
              oldText: oldString ?? null,
              newText: newString,
            },
          ]
        : null,
    locations: filePath ? [{ path: filePath }] : null,
    rawInput: {
      ...args,
      ...(filePath ? { path: filePath } : {}),
      ...(oldString !== undefined ? { oldString } : {}),
      ...(newString !== undefined ? { newString } : {}),
    },
    rawOutput: undefined,
  };
}

function buildSearchToolSnapshot(
  callId: string,
  normalizedName: string,
  filePath: string | undefined,
  args: Record<string, unknown>,
): AntigravityACPToolSnapshot {
  const query = readStringArg(args, ["query", "Query", "Pattern", "pattern"]) ?? normalizedName;
  return {
    toolCallId: callId,
    title: `Search ${query}`,
    kind: "search",
    status: "in_progress",
    content: null,
    locations: filePath ? [{ path: filePath }] : null,
    rawInput: {
      ...args,
      query,
    },
    rawOutput: undefined,
  };
}

const SEARCH_TOOL_NAMES = new Set(["search_web", "grep_search", "find_by_name"]);

function buildInitialToolSnapshot(
  callId: string,
  toolName: string,
  args: Record<string, unknown>,
): AntigravityACPToolSnapshot {
  const normalizedName = toolName.trim() || "tool";
  if (normalizedName === "run_command") {
    return buildExecuteToolSnapshot(callId, args);
  }
  const filePath = readStringArg(args, ["Path", "path", "filePath", "file"]);
  if (normalizedName === "read_file") {
    return buildReadToolSnapshot(callId, filePath, args);
  }
  if (normalizedName === "edit_file" || normalizedName === "write_file") {
    return buildEditToolSnapshot(callId, normalizedName, filePath, args);
  }
  if (SEARCH_TOOL_NAMES.has(normalizedName)) {
    return buildSearchToolSnapshot(callId, normalizedName, filePath, args);
  }
  const defaultTitle =
    normalizedName === "ask_question" ? "Ask user question" : `Run ${normalizedName}`;
  return {
    toolCallId: callId,
    title: readStringArg(args, ["toolSummary"]) ?? defaultTitle,
    kind: "other",
    status: "in_progress",
    content: null,
    locations: filePath ? [{ path: filePath }] : null,
    rawInput: args,
    rawOutput: undefined,
  };
}

function buildGenericRawOutput(
  isError: boolean,
  stepError: string | undefined,
  cleanedOutput: string,
  exitCode: number | undefined,
): Record<string, unknown> {
  if (isError) {
    return {
      error: stepError ?? (cleanedOutput || "Tool call failed"),
      output: cleanedOutput || undefined,
    };
  }
  return {
    output: cleanedOutput || undefined,
    content: cleanedOutput || undefined,
    ...(Number.isFinite(exitCode) ? { exitCode } : {}),
  };
}

function accumulateStepUsage(
  current: AgentUsage | undefined,
  step: AntigravityTranscriptStep,
): AgentUsage | undefined {
  const input = typeof step.input_tokens === "number" ? step.input_tokens : undefined;
  const cached = typeof step.cache_read_tokens === "number" ? step.cache_read_tokens : undefined;
  const output = typeof step.output_tokens === "number" ? step.output_tokens : undefined;
  if (input === undefined && cached === undefined && output === undefined) {
    return current;
  }
  return {
    inputTokens: (current?.inputTokens ?? 0) + (input ?? 0),
    cachedInputTokens:
      current?.cachedInputTokens !== undefined || cached !== undefined
        ? (current?.cachedInputTokens ?? 0) + (cached ?? 0)
        : undefined,
    outputTokens: (current?.outputTokens ?? 0) + (output ?? 0),
  };
}

function isConversationTimelineEvent(event: AgentStreamEvent): boolean {
  return event.type === "timeline";
}

function normalizeDedupeText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function stripLeadingWarningPrefix(text: string): string {
  return normalizeDedupeText(text)
    .replace(/^(?:⚠\uFE0F?\s*)+/u, "")
    .trim();
}

function normalizeFilePathKey(filePath: string | undefined): string {
  if (!filePath) return "";
  let normalized = filePath
    .trim()
    .replace(/^(?:Read|Write|Edit|File)\s+/i, "")
    .trim()
    .replace(/\\/g, "/");
  if (/^\/[a-zA-Z]:\//.test(normalized)) {
    normalized = normalized.slice(1);
  }
  if (/^[a-zA-Z]:\//.test(normalized)) {
    normalized = `${normalized[0]!.toLowerCase()}${normalized.slice(1)}`;
  }
  return normalized;
}

function normalizeMcpToolName(name: string): string {
  return name.trim().replace(/^mcp__([^_]+)__/, "mcp_$1_");
}

function canonicalizeJsonValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalizeJsonValue(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${sortedKeys.map((key) => `${JSON.stringify(key)}:${canonicalizeJsonValue(record[key])}`).join(",")}}`;
}

function buildTranscriptToolCallSignatures(tc: AntigravityTranscriptToolCall): string[] {
  const signatures: string[] = [];
  if (typeof tc.id === "string" && tc.id.length > 0) {
    signatures.push(`id:${tc.id}`);
  }
  const name = (tc.name ?? "tool").trim() || "tool";
  const args = isRecord(tc.args) ? tc.args : {};
  const summary = readStringArg(args, ["toolSummary"]);
  if (summary) {
    signatures.push(`summary:${normalizeDedupeText(summary)}`);
  }

  if (name === "run_command") {
    const command = normalizeDedupeText(readStringArg(args, ["CommandLine", "command"]) ?? "");
    if (command) {
      signatures.push(`shell:${command}`);
    }
    return signatures;
  }

  const filePath = normalizeFilePathKey(readStringArg(args, ["Path", "path", "filePath", "file"]));
  if (name === "read_file") {
    if (filePath) {
      signatures.push(`read:${filePath}`);
    }
    return signatures;
  }
  if (name === "edit_file" || name === "write_file") {
    if (filePath) {
      signatures.push(`edit:${filePath}`);
    }
    return signatures;
  }
  if (SEARCH_TOOL_NAMES.has(name)) {
    const query = normalizeDedupeText(
      readStringArg(args, ["query", "Query", "Pattern", "pattern"]) ?? name,
    );
    signatures.push(`search:${query}`);
    signatures.push(`other:${normalizeMcpToolName(name)}:${canonicalizeJsonValue(args)}`);
    return signatures;
  }

  const normalizedName = normalizeMcpToolName(name);
  signatures.push(`other:${normalizedName}:${canonicalizeJsonValue(args)}`);
  signatures.push(`other-label:Run ${normalizedName}`);
  if (name === "ask_question") {
    signatures.push("summary:Ask user question");
  }
  return signatures;
}

function buildTimelineToolCallSignatures(
  item: Extract<AgentTimelineItem, { type: "tool_call" }>,
): string[] {
  const signatures: string[] = [];
  if (item.callId) {
    signatures.push(`id:${item.callId}`);
  }
  const rawTitle =
    typeof item.metadata?.title === "string" ? normalizeDedupeText(item.metadata.title) : "";
  if (rawTitle && !rawTitle.startsWith("Run ")) {
    signatures.push(`summary:${rawTitle}`);
  }

  const detail = item.detail;
  if (detail.type === "shell") {
    const command = normalizeDedupeText(detail.command);
    if (command) {
      signatures.push(`shell:${command}`);
    }
  } else if (detail.type === "read") {
    const filePath = normalizeFilePathKey(detail.filePath);
    if (filePath) {
      signatures.push(`read:${filePath}`);
    }
  } else if (detail.type === "edit") {
    const filePath = normalizeFilePathKey(detail.filePath);
    if (filePath) {
      signatures.push(`edit:${filePath}`);
    }
  } else if (detail.type === "search") {
    const query = normalizeDedupeText(detail.query);
    if (query) {
      signatures.push(`search:${query}`);
    }
  } else if (detail.type === "unknown") {
    const normalizedName = normalizeMcpToolName(item.name);
    const input = isRecord(detail.input) ? detail.input : {};
    signatures.push(`other:${normalizedName}:${canonicalizeJsonValue(input)}`);
  } else if (detail.type === "plain_text") {
    const label = normalizeDedupeText(detail.label ?? rawTitle ?? item.name);
    if (label) {
      signatures.push(`other-label:${normalizeMcpToolName(label)}`);
    }
  }
  return signatures;
}

function isSystemWakeupStep(step: AntigravityTranscriptStep): boolean {
  return step.source === "SYSTEM" && step.type !== "ERROR_MESSAGE" && step.type !== "CHECKPOINT";
}

interface BufferedAssistantAggregation {
  fullAssistantByKey: Map<string, string>;
  keyByEventIndex: Map<number, string>;
}

function buildBufferedAssistantByKey(
  buffered: readonly AgentStreamEvent[],
): BufferedAssistantAggregation {
  const fullAssistantByKey = new Map<string, string>();
  const keyByEventIndex = new Map<number, string>();
  let anonymousRunId = 0;
  let inAnonymousRun = false;

  for (let i = 0; i < buffered.length; i += 1) {
    const event = buffered[i]!;
    if (event.type !== "timeline") {
      continue;
    }
    if (event.item.type !== "assistant_message") {
      inAnonymousRun = false;
      continue;
    }
    let key: string;
    if (event.item.messageId) {
      inAnonymousRun = false;
      key = `msg:${event.item.messageId}`;
    } else {
      if (!inAnonymousRun) {
        anonymousRunId += 1;
        inAnonymousRun = true;
      }
      key = `anon:${anonymousRunId}`;
    }
    keyByEventIndex.set(i, key);
    fullAssistantByKey.set(key, (fullAssistantByKey.get(key) ?? "") + event.item.text);
  }

  return { fullAssistantByKey, keyByEventIndex };
}

interface CatchupEmissionPlan {
  emittable: AgentStreamEvent[];
  firstUnmatchedIndex: number | null;
}

interface CatchupClassificationContext {
  buffered: readonly AgentStreamEvent[];
  fullAssistantByKey: ReadonlyMap<string, string>;
  keyByEventIndex: ReadonlyMap<number, string>;
  skippedAssistantKeys: Set<string>;
  skippedToolCallIds: Set<string>;
  consumedPrefixByKey: Map<string, number>;
}

export class AntigravityAutonomousMonitor {
  private readonly host: AntigravityAutonomousHost;
  private readonly brainDir: string;
  private readonly pollIntervalMs: number;
  private readonly transcriptReader = new IncrementalSessionTranscriptReader();

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private fsWatcher: FSWatcher | null = null;
  private watchedSessionId: string | null = null;
  private pollInFlight: Promise<void> | null = null;
  private pollRequestedAgain = false;
  private cursorSyncInFlight: Promise<boolean> | null = null;
  private postForegroundAnchorInFlight: Promise<void> | null = null;
  private foregroundStarting = false;

  private cursorStepIndex = -1;
  private providerSyncedStepIndex = -1;
  private baselineInitialized = false;
  private foregroundStartStepIndex = -1;
  private readonly foregroundAssistantByMessageId = new Map<string, string>();
  private foregroundCombinedAssistantText = "";
  private readonly foregroundAssistantTexts = new Set<string>();
  private currentForegroundReasoningBuffer = "";
  private readonly foregroundReasoningTexts = new Set<string>();
  private readonly foregroundToolCallIds = new Set<string>();

  private activeAutonomousTurnId: string | null = null;
  private awaitingPlannerResponse = false;
  private pendingToolCalls: PendingAutonomousToolCall[] = [];
  private currentAutonomousUsage: AgentUsage | undefined;
  private readonly truncatedWaitCounts = new Map<number, number>();

  private readonly openBackgroundTaskIds = new Set<string>();
  private readonly autonomousBackgroundToolCalls = new Map<string, string>();

  private hasProjectedAutonomousSteps = false;
  private readonly projectedAssistantTexts = new Set<string>();
  private readonly projectedReasoningTexts = new Set<string>();
  private readonly projectedErrorTexts = new Set<string>();
  private readonly projectedToolSignatures = new Set<string>();

  // Layer-2 fallback catchup state when provider session cursor reset is unavailable or skipped
  private catchupGuardActive = false;
  private catchupPrePromptStepIndex = -1;
  private catchupRedispatched = false;
  private catchupBufferedEvents: AgentStreamEvent[] = [];
  private catchupFirstUnmatchedIndex: number | null = null;
  private catchupFirstUnmatchedAt: number | null = null;
  private catchupQuietTimer: ReturnType<typeof setTimeout> | null = null;
  private catchupMaxHoldTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(host: AntigravityAutonomousHost, options: AntigravityAutonomousMonitorOptions) {
    this.host = host;
    this.brainDir = options.brainDir;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  get activeTurnId(): string | null {
    return this.activeAutonomousTurnId;
  }

  hasActiveTurn(): boolean {
    return this.activeAutonomousTurnId !== null;
  }

  async hasPendingActivity(): Promise<boolean> {
    if (
      this.activeAutonomousTurnId !== null ||
      this.cursorSyncInFlight !== null ||
      this.postForegroundAnchorInFlight !== null
    ) {
      return true;
    }
    const sessionId = this.host.getSessionId();
    if (!sessionId || this.host.isClosed()) {
      return false;
    }
    const { steps } = await this.transcriptReader.read(this.brainDir, sessionId);
    this.rebuildOpenBackgroundTasks(steps);
    return this.openBackgroundTaskIds.size > 0;
  }

  async onSessionInitialized(): Promise<void> {
    const sessionId = this.host.getSessionId();
    if (!sessionId || this.host.isClosed()) {
      return;
    }
    const { steps } = await this.transcriptReader.read(this.brainDir, sessionId);
    this.rebuildOpenBackgroundTasks(steps);
    const maxStep = steps.length > 0 ? steps[steps.length - 1]!.step_index : -1;
    this.cursorStepIndex = maxStep;
    this.providerSyncedStepIndex = maxStep;
    this.baselineInitialized = true;
    if (!this.host.isForegroundActive() && !this.foregroundStarting) {
      this.startIdleWatch();
    }
  }

  recordForegroundAssistantText(text: string, messageId?: string): void {
    this.currentForegroundReasoningBuffer = "";
    this.foregroundCombinedAssistantText += text;
    const trimmed = normalizeDedupeText(text);
    if (trimmed) {
      this.foregroundAssistantTexts.add(trimmed);
    }
    if (messageId) {
      const next = (this.foregroundAssistantByMessageId.get(messageId) ?? "") + text;
      this.foregroundAssistantByMessageId.set(messageId, next);
      const nextTrimmed = normalizeDedupeText(next);
      if (nextTrimmed) {
        this.foregroundAssistantTexts.add(nextTrimmed);
      }
    }
  }

  recordForegroundReasoningText(text: string): void {
    const trimmed = normalizeDedupeText(text);
    if (trimmed) {
      this.foregroundReasoningTexts.add(trimmed);
    }
    this.currentForegroundReasoningBuffer += text;
    const bufferTrimmed = normalizeDedupeText(this.currentForegroundReasoningBuffer);
    if (bufferTrimmed) {
      this.foregroundReasoningTexts.add(bufferTrimmed);
    }
  }

  recordForegroundToolCall(callId: string): void {
    this.currentForegroundReasoningBuffer = "";
    if (callId) {
      this.foregroundToolCallIds.add(callId);
    }
  }

  private recordForegroundTimelineEvent(event: AgentStreamEvent): void {
    if (event.type !== "timeline") {
      return;
    }
    if (event.item.type === "assistant_message") {
      this.recordForegroundAssistantText(event.item.text, event.item.messageId);
    } else if (event.item.type === "reasoning") {
      this.recordForegroundReasoningText(event.item.text);
    } else if (event.item.type === "tool_call") {
      this.recordForegroundToolCall(event.item.callId);
    }
  }

  private clearForegroundTurnTracking(): void {
    this.foregroundAssistantByMessageId.clear();
    this.foregroundCombinedAssistantText = "";
    this.foregroundAssistantTexts.clear();
    this.currentForegroundReasoningBuffer = "";
    this.foregroundReasoningTexts.clear();
    this.foregroundToolCallIds.clear();
  }

  async onForegroundTurnStarting(): Promise<void> {
    this.foregroundStarting = true;
    try {
      this.stopIdleWatch();
      this.clearCatchupGuard();

      if (this.postForegroundAnchorInFlight) {
        await this.postForegroundAnchorInFlight;
      }

      this.clearForegroundTurnTracking();

      if (this.cursorSyncInFlight) {
        await this.cursorSyncInFlight;
      }

      const sessionId = this.host.getSessionId();
      if (sessionId && !this.host.isClosed()) {
        // Flush any autonomous steps that already landed on disk between poll ticks
        // before opening the new foreground turn.
        await this.pollOnce({ skipPostTurnSync: true });
      }

      if (this.activeAutonomousTurnId !== null) {
        const canceledTurnId = this.activeAutonomousTurnId;
        this.host.cancelAutonomousQuestionPermission?.();
        try {
          await this.host.cancelProviderSession();
        } catch (error) {
          this.host.logger.debug(
            { err: error, turnId: canceledTurnId },
            "Antigravity autonomous cancel during foreground preemption failed",
          );
        }
        if (this.activeAutonomousTurnId === canceledTurnId) {
          this.synthesizeCanceledAutonomousToolCalls();
          this.resetActiveAutonomousTurnState();
          this.host.emitEvent({
            type: "turn_canceled",
            provider: this.host.provider,
            reason: "Interrupted by foreground turn",
            turnId: canceledTurnId,
          });
        }
      }

      this.foregroundStartStepIndex = this.cursorStepIndex;
    } finally {
      this.foregroundStarting = false;
    }
  }

  async prepareForegroundDispatch(): Promise<void> {
    if (this.cursorSyncInFlight) {
      await this.cursorSyncInFlight;
    }
    if (!this.hasProjectedAutonomousSteps || this.host.isClosed()) {
      return;
    }

    const sessionId = this.host.getSessionId();
    let maxStepIndex = this.cursorStepIndex;
    let transcriptSteps: AntigravityTranscriptStep[] = [];
    if (sessionId) {
      const { steps } = await this.transcriptReader.read(this.brainDir, sessionId);
      transcriptSteps = steps;
      this.rebuildOpenBackgroundTasks(steps);
      if (steps.length > 0) {
        maxStepIndex = Math.max(maxStepIndex, steps[steps.length - 1]!.step_index);
      }
    }

    // Layer 1: When no background task is currently running inside agy, reset the
    // ACP session cursor in place (close+resume or silent loadSession) so agy's
    // internal step cursor jumps cleanly to EOF with zero replayed notifications
    // and zero swallowed prompt.
    if (this.openBackgroundTaskIds.size === 0) {
      const synced = await this.syncProviderCursorNow(maxStepIndex);
      if (synced) {
        return;
      }
    }

    // Layer 2: Keep live background daemons/subagents untouched (or handle connections without
    // cursor reset support) by seeding dedupe sets across all unsynced transcript steps,
    // buffering stale replay notifications, and re-dispatching if agy prematurely resolves
    // end_turn on stale steps.
    if (transcriptSteps.length > 0) {
      this.seedProjectedDedupeFromTranscript(
        transcriptSteps,
        this.providerSyncedStepIndex,
        maxStepIndex,
      );
    }
    this.catchupGuardActive = true;
    this.catchupPrePromptStepIndex = maxStepIndex;
    this.catchupRedispatched = false;
    this.catchupBufferedEvents = [];
    this.catchupFirstUnmatchedIndex = null;
    this.catchupFirstUnmatchedAt = null;
    this.clearCatchupTimers();
  }

  interceptForegroundEvents(events: AgentStreamEvent[]): AgentStreamEvent[] {
    if (!this.catchupGuardActive) {
      return events;
    }
    const passThrough: AgentStreamEvent[] = [];
    let bufferedTimelineEvent = false;
    for (const event of events) {
      if (isConversationTimelineEvent(event)) {
        this.catchupBufferedEvents.push(event);
        bufferedTimelineEvent = true;
      } else {
        passThrough.push(event);
      }
    }
    if (bufferedTimelineEvent) {
      this.scheduleCatchupEvaluationTimers();
    }
    return passThrough;
  }

  onLiveProviderInteraction(): void {
    if (!this.catchupGuardActive) {
      return;
    }
    this.flushAndDisarmCatchupGuard();
  }

  async shouldRedispatchAfterPromptResponse(
    stopReason: PromptResponse["stopReason"],
  ): Promise<boolean> {
    if (!this.catchupGuardActive) {
      return false;
    }

    this.clearCatchupTimers();
    const sessionId = this.host.getSessionId();
    if (!sessionId || stopReason !== "end_turn" || this.catchupRedispatched) {
      this.flushAndDisarmCatchupGuard();
      return false;
    }

    const { steps } = await this.transcriptReader.read(this.brainDir, sessionId);
    this.rebuildOpenBackgroundTasks(steps);
    const hasNewModelStep = steps.some(
      (step) => step.step_index > this.catchupPrePromptStepIndex && step.source === "MODEL",
    );

    if (!hasNewModelStep) {
      const latestStep =
        steps.length > 0 ? steps[steps.length - 1]!.step_index : this.catchupPrePromptStepIndex;
      this.cursorStepIndex = Math.max(this.cursorStepIndex, latestStep);
      this.providerSyncedStepIndex = Math.max(this.providerSyncedStepIndex, latestStep);
      this.catchupBufferedEvents = [];
      this.catchupFirstUnmatchedIndex = null;
      this.catchupFirstUnmatchedAt = null;
      this.catchupGuardActive = false;
      this.catchupRedispatched = true;
      this.clearProjectedDedupeState();
      this.host.logger.info(
        { sessionId, prePromptStepIndex: this.catchupPrePromptStepIndex },
        "Antigravity ACP flushed buffered autonomous steps before model execution; re-dispatching prompt",
      );
      return true;
    }

    this.flushAndDisarmCatchupGuard();
    return false;
  }

  onForegroundTurnSettled(
    eventType: "turn_completed" | "turn_failed" | "turn_canceled" = "turn_completed",
  ): void {
    this.flushAndDisarmCatchupGuard();
    if (this.host.isClosed()) {
      this.clearForegroundTurnTracking();
      return;
    }

    const previousAnchor = this.postForegroundAnchorInFlight;
    const anchorTask = (async () => {
      if (previousAnchor) {
        await previousAnchor;
      }
      await this.anchorCursorAfterForeground(eventType);
    })().finally(() => {
      if (this.postForegroundAnchorInFlight === anchorTask) {
        this.postForegroundAnchorInFlight = null;
      }
    });
    this.postForegroundAnchorInFlight = anchorTask;
    void this.startIdleWatchAfterAnchor(anchorTask);
  }

  private async startIdleWatchAfterAnchor(anchorTask: Promise<void>): Promise<void> {
    await anchorTask;
    if (!this.host.isClosed() && !this.host.isForegroundActive() && !this.foregroundStarting) {
      this.startIdleWatch();
      await this.pollOnce();
    }
  }

  async interrupt(): Promise<boolean> {
    if (!this.activeAutonomousTurnId) {
      return false;
    }
    const turnId = this.activeAutonomousTurnId;
    this.host.cancelAutonomousQuestionPermission?.();
    try {
      await this.host.cancelProviderSession();
    } catch (error) {
      this.host.logger.debug({ err: error, turnId }, "Antigravity autonomous cancel failed");
    }

    const sessionId = this.host.getSessionId();
    if (sessionId) {
      const { steps } = await this.transcriptReader.read(this.brainDir, sessionId);
      this.rebuildOpenBackgroundTasks(steps);
      if (steps.length > 0) {
        this.cursorStepIndex = Math.max(this.cursorStepIndex, steps[steps.length - 1]!.step_index);
      }
    }

    if (this.activeAutonomousTurnId === turnId) {
      this.synthesizeCanceledAutonomousToolCalls();
      this.resetActiveAutonomousTurnState();
      this.host.emitEvent({
        type: "turn_canceled",
        provider: this.host.provider,
        reason: "Interrupted",
        turnId,
      });
    }
    return true;
  }

  async resolveAutonomousQuestion(
    toolCallId: string,
    outcome: AutonomousQuestionResolutionOutcome,
  ): Promise<void> {
    const turnId = this.activeAutonomousTurnId;
    try {
      await this.host.cancelProviderSession();
    } catch (error) {
      this.host.logger.debug(
        { err: error, turnId, toolCallId },
        "Antigravity autonomous cancel while resolving ask_question failed",
      );
    }

    await this.advanceCursorAfterQuestionCancel();
    this.emitResolvedQuestionToolSnapshot(toolCallId, outcome, turnId);
    this.pendingToolCalls = this.pendingToolCalls.filter(
      (pending) => pending.callId !== toolCallId,
    );

    if (!turnId || this.activeAutonomousTurnId !== turnId) {
      return;
    }

    if (outcome.status === "canceled") {
      this.synthesizeCanceledAutonomousToolCalls();
      this.resetActiveAutonomousTurnState();
      this.host.emitEvent({
        type: "turn_canceled",
        provider: this.host.provider,
        reason: outcome.message,
        turnId,
      });
      return;
    }

    if (this.pendingToolCalls.length === 0) {
      const usage = this.currentAutonomousUsage;
      this.resetActiveAutonomousTurnState();
      this.host.emitEvent({
        type: "turn_completed",
        provider: this.host.provider,
        usage,
        turnId,
      });
      if (outcome.status === "dismissed" && this.shouldSyncProviderCursorAfterTurn(false)) {
        await this.syncProviderCursorNow(this.cursorStepIndex);
      }
    }
  }

  private async advanceCursorAfterQuestionCancel(): Promise<void> {
    const sessionId = this.host.getSessionId();
    if (!sessionId) {
      return;
    }
    const { steps } = await this.transcriptReader.read(this.brainDir, sessionId);
    this.rebuildOpenBackgroundTasks(steps);
    if (steps.length > 0) {
      this.cursorStepIndex = Math.max(this.cursorStepIndex, steps[steps.length - 1]!.step_index);
    }
  }

  private emitResolvedQuestionToolSnapshot(
    toolCallId: string,
    outcome: AutonomousQuestionResolutionOutcome,
    turnId: string | null,
  ): void {
    const existing = this.host.getToolSnapshot(toolCallId);
    if (!existing) {
      return;
    }
    if (outcome.status === "completed") {
      const updated: AntigravityACPToolSnapshot = {
        ...existing,
        status: "completed",
        content: outcome.summaryText
          ? [{ type: "content", content: { type: "text", text: outcome.summaryText } }]
          : existing.content,
        rawOutput: {
          answers: outcome.answers,
          output: outcome.summaryText || undefined,
        },
      };
      const item = this.host.registerToolSnapshot(updated);
      this.host.emitEvent({
        type: "timeline",
        provider: this.host.provider,
        ...(turnId ? { turnId } : {}),
        item,
      });
      return;
    }

    const mapped = this.host.registerToolSnapshot({
      ...existing,
      status: "failed",
      rawOutput: { error: outcome.message },
    });
    if (outcome.status === "canceled" && mapped.type === "tool_call") {
      this.host.emitEvent({
        type: "timeline",
        provider: this.host.provider,
        ...(turnId ? { turnId } : {}),
        item: {
          ...mapped,
          status: "canceled",
          error: null,
        },
      });
      return;
    }
    this.host.emitEvent({
      type: "timeline",
      provider: this.host.provider,
      ...(turnId ? { turnId } : {}),
      item: mapped,
    });
  }

  failOnProcessExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrChunks: readonly string[],
  ): void {
    this.stopIdleWatch();
    this.clearCatchupGuard();
    this.host.cancelAutonomousQuestionPermission?.();
    if (!this.activeAutonomousTurnId) {
      return;
    }
    const turnId = this.activeAutonomousTurnId;
    this.synthesizeCanceledAutonomousToolCalls();
    this.resetActiveAutonomousTurnState();
    this.host.emitEvent({
      type: "turn_failed",
      provider: this.host.provider,
      error: `ACP agent exited unexpectedly (${code ?? "null"}${signal ? `, ${signal}` : ""})`,
      diagnostic: stderrChunks.join("").trim() || undefined,
      turnId,
    });
  }

  dispose(): void {
    this.stopIdleWatch();
    this.clearCatchupGuard();
    this.host.cancelAutonomousQuestionPermission?.();
    this.resetActiveAutonomousTurnState();
    this.transcriptReader.reset();
  }

  private clearProjectedDedupeState(): void {
    this.hasProjectedAutonomousSteps = false;
    this.projectedAssistantTexts.clear();
    this.projectedReasoningTexts.clear();
    this.projectedErrorTexts.clear();
    this.projectedToolSignatures.clear();
  }

  private async syncProviderCursorNow(targetMaxStepIndex?: number): Promise<boolean> {
    if (this.cursorSyncInFlight) {
      return this.cursorSyncInFlight;
    }
    if (!this.hasProjectedAutonomousSteps || this.host.isClosed()) {
      return false;
    }
    const sessionId = this.host.getSessionId();
    const syncTask = (async () => {
      try {
        const synced = await this.host.resetProviderSessionCursor();
        if (synced) {
          if (targetMaxStepIndex !== undefined) {
            this.cursorStepIndex = Math.max(this.cursorStepIndex, targetMaxStepIndex);
          }
          const syncedStep = targetMaxStepIndex ?? this.cursorStepIndex;
          this.providerSyncedStepIndex = Math.max(this.providerSyncedStepIndex, syncedStep);
          this.clearProjectedDedupeState();
          return true;
        }
      } catch (error) {
        this.host.logger.debug(
          { err: error, sessionId },
          "Antigravity ACP cursor reset failed; falling back to catchup guard",
        );
      }
      return false;
    })().finally(() => {
      this.cursorSyncInFlight = null;
    });
    this.cursorSyncInFlight = syncTask;
    return syncTask;
  }

  private async anchorCursorAfterForeground(
    eventType: "turn_completed" | "turn_failed" | "turn_canceled",
  ): Promise<void> {
    const sessionId = this.host.getSessionId();
    if (!sessionId || this.host.isClosed() || this.host.isForegroundActive()) {
      this.clearForegroundTurnTracking();
      return;
    }

    const { steps } = await this.transcriptReader.read(this.brainDir, sessionId);
    this.rebuildOpenBackgroundTasks(steps);

    if (steps.length > 0) {
      const anchor = this.computePostForegroundAnchor(steps, eventType);
      this.cursorStepIndex = Math.max(this.cursorStepIndex, anchor);
      if (eventType === "turn_completed") {
        this.providerSyncedStepIndex = Math.max(this.providerSyncedStepIndex, anchor);
      }
      this.baselineInitialized = true;
    } else if (!this.baselineInitialized) {
      this.cursorStepIndex = -1;
      this.providerSyncedStepIndex = -1;
      this.baselineInitialized = true;
    }

    this.clearForegroundTurnTracking();
  }

  /**
   * Computes the baseline cursor after a foreground turn completes. If a fast
   * background task already wrote a trailing `<SYSTEM_MESSAGE>` step on disk
   * strictly after the foreground turn's last emitted step, anchor just before
   * that `<SYSTEM_MESSAGE>` so it is immediately projected as an autonomous
   * turn instead of being skipped—while never rewinding across mid-turn
   * stream interruptions, compactions, or mid-turn background wakeups whose
   * follow-up steps were already streamed during the foreground turn.
   */
  private computePostForegroundAnchor(
    steps: AntigravityTranscriptStep[],
    eventType: "turn_completed" | "turn_failed" | "turn_canceled",
  ): number {
    const maxStepIndex = steps[steps.length - 1]!.step_index;
    if (eventType !== "turn_completed") {
      return Math.max(this.cursorStepIndex, maxStepIndex);
    }

    const turnSteps = steps.filter((s) => s.step_index > this.foregroundStartStepIndex);
    if (turnSteps.length === 0) {
      return Math.max(this.cursorStepIndex, maxStepIndex);
    }

    const lastConfirmedForegroundIdx = this.findLastConfirmedForegroundStepIndex(turnSteps);
    let seenForegroundTerminalPlanner = false;
    for (let i = 0; i < turnSteps.length; i += 1) {
      const step = turnSteps[i]!;
      if (
        step.source === "MODEL" &&
        step.type === "PLANNER_RESPONSE" &&
        (!step.tool_calls || step.tool_calls.length === 0)
      ) {
        seenForegroundTerminalPlanner = true;
        continue;
      }

      if (
        seenForegroundTerminalPlanner &&
        i > lastConfirmedForegroundIdx &&
        isSystemWakeupStep(step)
      ) {
        return Math.max(this.cursorStepIndex, step.step_index - 1);
      }
    }

    return Math.max(this.cursorStepIndex, maxStepIndex);
  }

  private findLastConfirmedForegroundStepIndex(
    turnSteps: readonly AntigravityTranscriptStep[],
  ): number {
    const normCombinedAssistant = normalizeDedupeText(this.foregroundCombinedAssistantText);
    let cumulativeToolCalls = 0;
    let lastIdx = -1;

    for (let i = 0; i < turnSteps.length; i += 1) {
      const step = turnSteps[i]!;
      if (step.source === "USER_EXPLICIT" || step.type === "USER_INPUT") {
        lastIdx = i;
        continue;
      }
      if (step.source !== "MODEL" || step.type !== "PLANNER_RESPONSE") {
        continue;
      }

      const stepToolCalls = step.tool_calls ?? [];
      cumulativeToolCalls += stepToolCalls.length;

      if (this.isPlannerStepEmittedInForeground(step, cumulativeToolCalls, normCombinedAssistant)) {
        const pairedEndIdx = this.findPairedGenericEndIndex(turnSteps, i, stepToolCalls.length);
        lastIdx = Math.max(lastIdx, pairedEndIdx);
      }
    }
    return lastIdx;
  }

  private isPlannerStepEmittedInForeground(
    step: AntigravityTranscriptStep,
    cumulativeToolCalls: number,
    normCombinedAssistant: string,
  ): boolean {
    const normContent = step.content ? normalizeDedupeText(step.content) : "";
    if (
      normContent.length > 0 &&
      (this.foregroundAssistantTexts.has(normContent) ||
        (normContent.length >= 16 && normCombinedAssistant.endsWith(normContent)))
    ) {
      return true;
    }

    const normThinking = step.thinking ? normalizeDedupeText(step.thinking) : "";
    if (normThinking.length > 0 && this.foregroundReasoningTexts.has(normThinking)) {
      return true;
    }

    const stepToolCalls = step.tool_calls ?? [];
    if (stepToolCalls.length === 0) {
      return false;
    }
    if (cumulativeToolCalls <= this.foregroundToolCallIds.size) {
      return true;
    }
    return stepToolCalls.some(
      (tc) => typeof tc.id === "string" && this.foregroundToolCallIds.has(tc.id),
    );
  }

  private findPairedGenericEndIndex(
    turnSteps: readonly AntigravityTranscriptStep[],
    plannerIdx: number,
    toolCallCount: number,
  ): number {
    if (toolCallCount === 0) {
      return plannerIdx;
    }
    let endIdx = plannerIdx;
    let remainingResults = toolCallCount;
    for (let j = plannerIdx + 1; j < turnSteps.length && remainingResults > 0; j += 1) {
      const nextStep = turnSteps[j]!;
      if (nextStep.type === "GENERIC") {
        endIdx = j;
        remainingResults -= 1;
      } else if (nextStep.source === "MODEL" && nextStep.type === "PLANNER_RESPONSE") {
        break;
      }
    }
    return endIdx;
  }

  private startIdleWatch(): void {
    if (this.host.isClosed() || this.host.isForegroundActive() || this.foregroundStarting) {
      return;
    }
    this.ensureFsWatcher();
    this.scheduleNextPoll();
  }

  private stopIdleWatch(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.fsWatcher !== null) {
      this.fsWatcher.close();
      this.fsWatcher = null;
      this.watchedSessionId = null;
    }
  }

  private scheduleNextPoll(): void {
    if (
      this.pollTimer !== null ||
      this.host.isClosed() ||
      this.host.isForegroundActive() ||
      this.foregroundStarting
    ) {
      return;
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollOnce().finally(() => {
        if (!this.host.isClosed() && !this.host.isForegroundActive() && !this.foregroundStarting) {
          this.ensureFsWatcher();
          this.scheduleNextPoll();
        }
      });
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private ensureFsWatcher(): void {
    const sessionId = this.host.getSessionId();
    if (!sessionId || (this.fsWatcher !== null && this.watchedSessionId === sessionId)) {
      return;
    }
    if (this.fsWatcher !== null) {
      this.fsWatcher.close();
      this.fsWatcher = null;
      this.watchedSessionId = null;
    }
    const logsDir = path.join(this.brainDir, sessionId, ".system_generated", "logs");
    try {
      this.fsWatcher = watch(logsDir, { persistent: false }, (_eventType, filename) => {
        if (!filename || filename === "transcript.jsonl" || filename === "transcript_full.jsonl") {
          void this.pollOnce();
        }
      });
      this.fsWatcher.on("error", () => {
        this.fsWatcher?.close();
        this.fsWatcher = null;
        this.watchedSessionId = null;
      });
      this.watchedSessionId = sessionId;
    } catch {
      // Directory may not exist yet before the first step is written; poll timer will retry.
    }
  }

  async pollOnce(options?: { skipPostTurnSync?: boolean }): Promise<void> {
    if (this.pollInFlight) {
      this.pollRequestedAgain = true;
      return this.pollInFlight;
    }

    const skipPostTurnSync = options?.skipPostTurnSync ?? false;
    this.pollInFlight = (async () => {
      do {
        this.pollRequestedAgain = false;
        await this.processNewTranscriptSteps(skipPostTurnSync);
      } while (this.pollRequestedAgain && !this.host.isClosed() && !this.host.isForegroundActive());
    })().finally(() => {
      this.pollInFlight = null;
    });

    return this.pollInFlight;
  }

  private async processNewTranscriptSteps(skipPostTurnSync: boolean): Promise<void> {
    const sessionId = this.host.getSessionId();
    if (!sessionId || this.host.isClosed() || this.host.isForegroundActive()) {
      return;
    }

    const { steps, fullStepIndices, hasFullFile } = await this.transcriptReader.read(
      this.brainDir,
      sessionId,
    );
    if (steps.length === 0) {
      return;
    }

    this.rebuildOpenBackgroundTasks(steps);

    if (!this.baselineInitialized) {
      const maxStep = steps[steps.length - 1]!.step_index;
      this.cursorStepIndex = maxStep;
      this.providerSyncedStepIndex = maxStep;
      this.baselineInitialized = true;
      return;
    }

    const settledAutonomousTurn = this.consumeUnseenSteps(steps, fullStepIndices, hasFullFile);
    if (settledAutonomousTurn && this.shouldSyncProviderCursorAfterTurn(skipPostTurnSync)) {
      await this.syncProviderCursorNow(this.cursorStepIndex);
    }
  }

  private consumeUnseenSteps(
    steps: readonly AntigravityTranscriptStep[],
    fullStepIndices: ReadonlySet<number>,
    hasFullFile: boolean,
  ): boolean {
    let settledAutonomousTurn = false;
    for (const step of steps) {
      if (this.host.isClosed() || this.host.isForegroundActive()) {
        return false;
      }
      if (step.step_index <= this.cursorStepIndex) {
        continue;
      }
      if (this.shouldWaitForFullTranscriptStep(step, fullStepIndices, hasFullFile)) {
        return false;
      }

      const wasActive = this.activeAutonomousTurnId !== null;
      this.projectStep(step);
      this.cursorStepIndex = step.step_index;
      if (this.didAutonomousTurnJustSettle(wasActive, step)) {
        settledAutonomousTurn = true;
      }
    }
    return settledAutonomousTurn;
  }

  private shouldWaitForFullTranscriptStep(
    step: AntigravityTranscriptStep,
    fullStepIndices: ReadonlySet<number>,
    hasFullFile: boolean,
  ): boolean {
    // If compact transcript truncated this step and transcript_full.jsonl exists on disk
    // (or tool_calls was truncated and transcript_full.jsonl has not flushed its first line yet),
    // wait briefly before falling back to compact.
    const needsFullWait =
      Boolean(step.truncated_fields?.length) &&
      !fullStepIndices.has(step.step_index) &&
      (hasFullFile || Boolean(step.truncated_fields?.includes("tool_calls")));
    if (needsFullWait) {
      const waited = (this.truncatedWaitCounts.get(step.step_index) ?? 0) + 1;
      if (waited <= MAX_FULL_TRANSCRIPT_WAIT_TICKS) {
        this.truncatedWaitCounts.set(step.step_index, waited);
        this.pollRequestedAgain = false;
        return true;
      }
    }
    this.truncatedWaitCounts.delete(step.step_index);
    return false;
  }

  private didAutonomousTurnJustSettle(
    wasActive: boolean,
    step: AntigravityTranscriptStep,
  ): boolean {
    return (
      !this.activeAutonomousTurnId &&
      (wasActive || step.source === "MODEL" || isSystemWakeupStep(step))
    );
  }

  private shouldSyncProviderCursorAfterTurn(skipPostTurnSync: boolean): boolean {
    return (
      !skipPostTurnSync &&
      !this.activeAutonomousTurnId &&
      this.hasProjectedAutonomousSteps &&
      this.openBackgroundTaskIds.size === 0 &&
      !this.host.isClosed() &&
      !this.host.isForegroundActive()
    );
  }

  private projectStep(step: AntigravityTranscriptStep): void {
    if (step.source === "USER_EXPLICIT" || step.type === "USER_INPUT") {
      return;
    }

    const turnId = this.ensureAutonomousTurnStarted(step);
    if (!turnId) {
      return;
    }
    this.hasProjectedAutonomousSteps = true;

    if (step.source === "SYSTEM") {
      this.projectSystemStep(step, turnId);
      return;
    }

    if (step.type === "PLANNER_RESPONSE") {
      this.projectPlannerResponseStep(step, turnId);
      return;
    }

    if (step.type === "GENERIC") {
      this.projectGenericStep(step, turnId);
      return;
    }

    this.settleAbnormalStepStatus(step, turnId);
  }

  private ensureAutonomousTurnStarted(step: AntigravityTranscriptStep): string | null {
    if (this.activeAutonomousTurnId !== null) {
      return this.activeAutonomousTurnId;
    }
    if (!isSystemWakeupStep(step) && step.source !== "MODEL") {
      return null;
    }
    const turnId = `autonomous-${randomUUID()}`;
    this.activeAutonomousTurnId = turnId;
    this.awaitingPlannerResponse = true;
    this.pendingToolCalls = [];
    this.currentAutonomousUsage = undefined;
    this.hasProjectedAutonomousSteps = true;
    this.host.emitEvent({
      type: "turn_started",
      provider: this.host.provider,
      turnId,
    });
    return turnId;
  }

  private projectSystemStep(step: AntigravityTranscriptStep, turnId: string): void {
    if (step.type === "ERROR_MESSAGE") {
      const errText = stripLeadingWarningPrefix(step.error ?? step.content ?? "");
      if (errText) {
        this.projectedErrorTexts.add(errText);
      }
      return;
    }

    this.awaitingPlannerResponse = true;
    if (step.content && ALL_BACKGROUND_STOPPED_PATTERN.test(step.content)) {
      this.openBackgroundTaskIds.clear();
      this.autonomousBackgroundToolCalls.clear();
      return;
    }

    const senderMatch = step.content ? SYSTEM_MESSAGE_SENDER_ID_PATTERN.exec(step.content) : null;
    if (senderMatch?.[1]) {
      this.openBackgroundTaskIds.delete(`subagent:${senderMatch[1]}`);
    }

    const completedTask = extractCompletedSystemTask(step.content);
    if (!completedTask) {
      return;
    }
    this.openBackgroundTaskIds.delete(completedTask.taskId);
    const trackedCallId = this.autonomousBackgroundToolCalls.get(completedTask.taskId);
    if (!trackedCallId) {
      return;
    }
    this.autonomousBackgroundToolCalls.delete(completedTask.taskId);
    const existing = this.host.getToolSnapshot(trackedCallId);
    if (!existing) {
      return;
    }
    const failed = completedTask.exitCode !== undefined && completedTask.exitCode !== 0;
    const updated: AntigravityACPToolSnapshot = {
      ...existing,
      status: failed ? "failed" : "completed",
      content: completedTask.output
        ? [{ type: "content", content: { type: "text", text: completedTask.output } }]
        : existing.content,
      rawOutput: {
        output: completedTask.output,
        ...(completedTask.exitCode !== undefined ? { exitCode: completedTask.exitCode } : {}),
        ...(failed ? { message: `Command exited with code ${completedTask.exitCode}` } : {}),
      },
    };
    const item = this.host.registerToolSnapshot(updated);
    this.host.emitEvent({
      type: "timeline",
      provider: this.host.provider,
      turnId,
      item,
    });
  }

  private projectPlannerResponseStep(step: AntigravityTranscriptStep, turnId: string): void {
    this.currentAutonomousUsage = accumulateStepUsage(this.currentAutonomousUsage, step);

    if (step.thinking && step.thinking.trim().length > 0) {
      this.projectedReasoningTexts.add(normalizeDedupeText(step.thinking));
      this.host.emitEvent({
        type: "timeline",
        provider: this.host.provider,
        turnId,
        item: {
          type: "reasoning",
          text: step.thinking,
        },
      });
    }

    const questionCalls = this.projectPlannerToolCalls(step, turnId);

    if (step.content && step.content.trim().length > 0) {
      this.projectedAssistantTexts.add(normalizeDedupeText(step.content));
      this.host.emitEvent({
        type: "timeline",
        provider: this.host.provider,
        turnId,
        item: {
          type: "assistant_message",
          text: step.content,
          messageId: `agy-auto-msg-${step.step_index}`,
        },
      });
    }

    if (this.settleAbnormalStepStatus(step, turnId)) {
      return;
    }

    for (const questionCall of questionCalls) {
      this.host.requestAutonomousQuestionPermission?.({
        turnId,
        toolCallId: questionCall.callId,
        args: questionCall.args,
        assistantText: step.content,
      });
    }

    if (!this.awaitingPlannerResponse && this.pendingToolCalls.length === 0) {
      const usage = this.currentAutonomousUsage;
      this.resetActiveAutonomousTurnState();
      this.host.emitEvent({
        type: "turn_completed",
        provider: this.host.provider,
        usage,
        turnId,
      });
    }
  }

  private projectPlannerToolCalls(
    step: AntigravityTranscriptStep,
    turnId: string,
  ): PendingAutonomousToolCall[] {
    const toolCalls = step.tool_calls ?? [];
    if (toolCalls.length === 0) {
      this.awaitingPlannerResponse = false;
      return [];
    }
    const questionCalls: PendingAutonomousToolCall[] = [];
    for (let index = 0; index < toolCalls.length; index += 1) {
      const tc = toolCalls[index]!;
      const callId = tc.id ?? `agy-auto-${step.step_index}-${index}`;
      const name = tc.name ?? "tool";
      const args = isRecord(tc.args) ? tc.args : {};
      const snapshot = buildInitialToolSnapshot(callId, name, args);
      for (const sig of buildTranscriptToolCallSignatures(tc)) {
        this.projectedToolSignatures.add(sig);
      }
      this.projectedToolSignatures.add(`summary:${normalizeDedupeText(snapshot.title)}`);
      const item = this.host.registerToolSnapshot(snapshot);
      const pendingCall: PendingAutonomousToolCall = { callId, name, args };
      this.pendingToolCalls.push(pendingCall);
      if (name === "ask_question") {
        questionCalls.push(pendingCall);
      }
      this.host.emitEvent({
        type: "timeline",
        provider: this.host.provider,
        turnId,
        item,
      });
    }
    this.awaitingPlannerResponse = true;
    return questionCalls;
  }

  private projectGenericStep(step: AntigravityTranscriptStep, turnId: string): void {
    const pending = this.pendingToolCalls.shift();
    if (pending?.name === "ask_question") {
      this.host.cancelAutonomousQuestionPermission?.(pending.callId);
    }
    const cleanedOutput = stripGenericTimestampHeader(step.content);
    const runningMatch = BACKGROUND_TASK_RUNNING_PATTERN.exec(cleanedOutput);
    if (step.status === "RUNNING" && runningMatch?.[1]) {
      this.openBackgroundTaskIds.add(runningMatch[1]);
      if (pending) {
        this.autonomousBackgroundToolCalls.set(runningMatch[1], pending.callId);
      }
    }
    const subagentMatch = CREATED_SUBAGENT_ID_PATTERN.exec(cleanedOutput);
    if (step.status === "DONE" && subagentMatch?.[1]) {
      this.openBackgroundTaskIds.add(`subagent:${subagentMatch[1]}`);
    }

    if (!pending) {
      return;
    }
    const existing = this.host.getToolSnapshot(pending.callId);
    if (!existing) {
      return;
    }

    const isError = step.status === "ERROR";
    const exitMatch = COMMAND_EXIT_CODE_PATTERN.exec(cleanedOutput);
    const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
    const updated: AntigravityACPToolSnapshot = {
      ...existing,
      status: isError ? "failed" : "completed",
      content: cleanedOutput
        ? [{ type: "content", content: { type: "text", text: cleanedOutput } }]
        : existing.content,
      rawOutput: buildGenericRawOutput(isError, step.error, cleanedOutput, exitCode),
    };
    const item = this.host.registerToolSnapshot(updated);
    this.host.emitEvent({
      type: "timeline",
      provider: this.host.provider,
      turnId,
      item,
    });
  }

  private settleAbnormalStepStatus(step: AntigravityTranscriptStep, turnId: string): boolean {
    if (step.status === "CANCELED") {
      this.host.cancelAutonomousQuestionPermission?.();
      this.synthesizeCanceledAutonomousToolCalls();
      this.resetActiveAutonomousTurnState();
      this.host.emitEvent({
        type: "turn_canceled",
        provider: this.host.provider,
        reason: "Canceled",
        turnId,
      });
      return true;
    }

    if (step.status === "ERROR" || step.type === "ERROR") {
      this.host.cancelAutonomousQuestionPermission?.();
      this.synthesizeCanceledAutonomousToolCalls();
      this.resetActiveAutonomousTurnState();
      this.host.emitEvent({
        type: "turn_failed",
        provider: this.host.provider,
        error:
          step.error ?? (stripGenericTimestampHeader(step.content) || "Autonomous step failed"),
        turnId,
      });
      return true;
    }

    return false;
  }

  private rebuildOpenBackgroundTasks(steps: AntigravityTranscriptStep[]): void {
    this.openBackgroundTaskIds.clear();
    const knownSubagentIds = new Set<string>();
    const pendingPlannerCalls: AntigravityTranscriptToolCall[] = [];

    for (const step of steps) {
      if (step.source === "MODEL" && step.type === "PLANNER_RESPONSE") {
        pendingPlannerCalls.length = 0;
        for (const tc of step.tool_calls ?? []) {
          pendingPlannerCalls.push(tc);
        }
        continue;
      }
      if (step.type === "GENERIC") {
        const pairedCall = pendingPlannerCalls.shift();
        this.applyGenericStepToOpenTasks(step, pairedCall, knownSubagentIds);
        continue;
      }
      if (step.source === "SYSTEM" && step.content) {
        this.applySystemStepToOpenTasks(step.content);
      }
    }
  }

  private applyGenericStepToOpenTasks(
    step: AntigravityTranscriptStep,
    pairedCall: AntigravityTranscriptToolCall | undefined,
    knownSubagentIds: Set<string>,
  ): void {
    if (step.status === "RUNNING" && step.content) {
      const match = BACKGROUND_TASK_RUNNING_PATTERN.exec(step.content);
      if (match?.[1]) {
        this.openBackgroundTaskIds.add(match[1]);
      }
      return;
    }
    if (step.status !== "DONE") {
      return;
    }
    if (step.content) {
      const subagentMatch = CREATED_SUBAGENT_ID_PATTERN.exec(step.content);
      if (subagentMatch?.[1]) {
        knownSubagentIds.add(subagentMatch[1]);
        this.openBackgroundTaskIds.add(`subagent:${subagentMatch[1]}`);
      }
    }
    if (pairedCall) {
      this.applyPairedCallToOpenTasks(pairedCall, knownSubagentIds);
    }
  }

  private applyPairedCallToOpenTasks(
    pairedCall: AntigravityTranscriptToolCall,
    knownSubagentIds: ReadonlySet<string>,
  ): void {
    const callName = pairedCall.name?.trim();
    const callArgs = isRecord(pairedCall.args) ? pairedCall.args : undefined;
    if (!callName || !callArgs) {
      return;
    }
    if (callName === "send_message") {
      const recipient = readStringArg(callArgs, ["Recipient", "recipient"]);
      if (recipient && knownSubagentIds.has(recipient)) {
        this.openBackgroundTaskIds.add(`subagent:${recipient}`);
      }
      return;
    }
    if (callName === "manage_subagents") {
      this.applyManageSubagentsToOpenTasks(callArgs);
      return;
    }
    if (callName === "manage_task") {
      const action = readStringArg(callArgs, ["Action", "action"]);
      const taskId = readStringArg(callArgs, ["TaskId", "taskId"]);
      if (action === "kill" && taskId) {
        this.openBackgroundTaskIds.delete(taskId);
      }
    }
  }

  private applyManageSubagentsToOpenTasks(callArgs: Record<string, unknown>): void {
    const action = readStringArg(callArgs, ["Action", "action"]);
    if (action === "kill_all") {
      for (const id of Array.from(this.openBackgroundTaskIds)) {
        if (id.startsWith("subagent:")) {
          this.openBackgroundTaskIds.delete(id);
        }
      }
      return;
    }
    if (action === "kill" && Array.isArray(callArgs.ConversationIds)) {
      for (const rawId of callArgs.ConversationIds) {
        if (typeof rawId === "string" && rawId.trim()) {
          this.openBackgroundTaskIds.delete(`subagent:${rawId.trim()}`);
        }
      }
    }
  }

  private applySystemStepToOpenTasks(content: string): void {
    if (ALL_BACKGROUND_STOPPED_PATTERN.test(content)) {
      this.openBackgroundTaskIds.clear();
      return;
    }
    const completed = extractCompletedSystemTask(content);
    if (completed) {
      this.openBackgroundTaskIds.delete(completed.taskId);
    }
    const senderMatch = SYSTEM_MESSAGE_SENDER_ID_PATTERN.exec(content);
    if (senderMatch?.[1]) {
      this.openBackgroundTaskIds.delete(`subagent:${senderMatch[1]}`);
    }
  }

  private seedProjectedDedupeFromTranscript(
    steps: readonly AntigravityTranscriptStep[],
    syncedAfterStepIndex: number,
    upToStepIndex: number,
  ): void {
    const completedTaskIds = new Set<string>();
    for (const step of steps) {
      if (step.step_index <= syncedAfterStepIndex || step.step_index > upToStepIndex) {
        continue;
      }
      if (step.source === "SYSTEM" && step.content) {
        const completed = extractCompletedSystemTask(step.content);
        if (completed) {
          completedTaskIds.add(completed.taskId);
        }
      }
    }

    const preSyncPlannerQueue: AntigravityTranscriptToolCall[] = [];
    for (const step of steps) {
      if (step.step_index > upToStepIndex) {
        break;
      }
      if (step.step_index <= syncedAfterStepIndex) {
        this.seedPreSyncCompletedTaskToolCall(step, preSyncPlannerQueue, completedTaskIds);
        continue;
      }
      this.seedUnsyncedTranscriptStep(step);
    }
  }

  private seedPreSyncCompletedTaskToolCall(
    step: AntigravityTranscriptStep,
    plannerQueue: AntigravityTranscriptToolCall[],
    completedTaskIds: ReadonlySet<string>,
  ): void {
    if (step.source === "MODEL" && step.type === "PLANNER_RESPONSE") {
      plannerQueue.length = 0;
      for (const tc of step.tool_calls ?? []) {
        plannerQueue.push(tc);
      }
      return;
    }
    if (step.type !== "GENERIC") {
      return;
    }
    const pairedCall = plannerQueue.shift();
    if (!pairedCall || step.status !== "RUNNING" || !step.content) {
      return;
    }
    const taskId = BACKGROUND_TASK_RUNNING_PATTERN.exec(step.content)?.[1];
    if (taskId && completedTaskIds.has(taskId)) {
      for (const sig of buildTranscriptToolCallSignatures(pairedCall)) {
        this.projectedToolSignatures.add(sig);
      }
    }
  }

  private seedUnsyncedTranscriptStep(step: AntigravityTranscriptStep): void {
    if (step.thinking && step.thinking.trim().length > 0) {
      this.projectedReasoningTexts.add(normalizeDedupeText(step.thinking));
    }
    if (step.type === "PLANNER_RESPONSE" && step.content && step.content.trim().length > 0) {
      this.projectedAssistantTexts.add(normalizeDedupeText(step.content));
    }
    if (step.source === "SYSTEM" && step.type === "ERROR_MESSAGE") {
      const errText = stripLeadingWarningPrefix(step.error ?? step.content ?? "");
      if (errText) {
        this.projectedErrorTexts.add(errText);
      }
    }
    for (const tc of step.tool_calls ?? []) {
      for (const sig of buildTranscriptToolCallSignatures(tc)) {
        this.projectedToolSignatures.add(sig);
      }
    }
  }

  private synthesizeCanceledAutonomousToolCalls(): void {
    const turnId = this.activeAutonomousTurnId;
    if (!turnId) return;
    for (const pending of this.pendingToolCalls) {
      const existing = this.host.getToolSnapshot(pending.callId);
      if (!existing || (existing.status !== "in_progress" && existing.status !== "pending")) {
        continue;
      }
      const mapped = this.host.registerToolSnapshot({
        ...existing,
        status: "failed",
        rawOutput: { error: "Interrupted" },
      });
      if (mapped.type === "tool_call") {
        this.host.emitEvent({
          type: "timeline",
          provider: this.host.provider,
          turnId,
          item: {
            ...mapped,
            status: "canceled",
            error: null,
          },
        });
      }
    }
  }

  private resetActiveAutonomousTurnState(): void {
    this.activeAutonomousTurnId = null;
    this.awaitingPlannerResponse = false;
    this.pendingToolCalls = [];
    this.currentAutonomousUsage = undefined;
  }

  private scheduleCatchupEvaluationTimers(): void {
    if (this.catchupQuietTimer !== null) {
      clearTimeout(this.catchupQuietTimer);
    }
    this.catchupQuietTimer = setTimeout(() => {
      this.catchupQuietTimer = null;
      this.evaluateCatchupBuffer("quiet");
    }, CATCHUP_SETTLE_QUIET_MS);
    this.catchupQuietTimer.unref?.();

    if (this.catchupMaxHoldTimer === null) {
      this.armCatchupPeriodicTimer(CATCHUP_SETTLE_QUIET_MS);
    }
  }

  private armCatchupPeriodicTimer(delayMs: number): void {
    if (this.catchupMaxHoldTimer !== null) {
      clearTimeout(this.catchupMaxHoldTimer);
    }
    this.catchupMaxHoldTimer = setTimeout(
      () => {
        this.catchupMaxHoldTimer = null;
        this.evaluateCatchupBuffer("periodic");
      },
      Math.max(10, delayMs),
    );
    this.catchupMaxHoldTimer.unref?.();
  }

  private clearCatchupTimers(): void {
    if (this.catchupQuietTimer !== null) {
      clearTimeout(this.catchupQuietTimer);
      this.catchupQuietTimer = null;
    }
    if (this.catchupMaxHoldTimer !== null) {
      clearTimeout(this.catchupMaxHoldTimer);
      this.catchupMaxHoldTimer = null;
    }
  }

  private evaluateCatchupBuffer(reason: "quiet" | "periodic"): void {
    if (!this.catchupGuardActive) {
      return;
    }
    const plan = this.planCatchupBufferEmission(this.catchupBufferedEvents);
    if (plan.firstUnmatchedIndex === null) {
      // Every buffered event so far is confirmed stale replay. Keep catchupGuardActive
      // armed across arbitrarily large replay bursts and across the subsequent LLM
      // thinking pause until genuinely unmatched live output arrives (or prompt settles).
      this.catchupFirstUnmatchedIndex = null;
      this.catchupFirstUnmatchedAt = null;
      return;
    }

    if (reason === "quiet") {
      this.flushAndDisarmCatchupGuard(plan.emittable);
      return;
    }

    const now = Date.now();
    if (
      this.catchupFirstUnmatchedIndex !== plan.firstUnmatchedIndex ||
      this.catchupFirstUnmatchedAt === null
    ) {
      this.catchupFirstUnmatchedIndex = plan.firstUnmatchedIndex;
      this.catchupFirstUnmatchedAt = now;
      this.armCatchupPeriodicTimer(CATCHUP_SETTLE_QUIET_MS);
      return;
    }

    const heldMs = now - this.catchupFirstUnmatchedAt;
    if (heldMs >= CATCHUP_MAX_LIVE_HOLD_MS) {
      this.flushAndDisarmCatchupGuard(plan.emittable);
      return;
    }
    this.armCatchupPeriodicTimer(
      Math.min(CATCHUP_SETTLE_QUIET_MS, CATCHUP_MAX_LIVE_HOLD_MS - heldMs),
    );
  }

  private planCatchupBufferEmission(buffered: readonly AgentStreamEvent[]): CatchupEmissionPlan {
    const { fullAssistantByKey, keyByEventIndex } = buildBufferedAssistantByKey(buffered);
    const context: CatchupClassificationContext = {
      buffered,
      fullAssistantByKey,
      keyByEventIndex,
      skippedAssistantKeys: new Set<string>(),
      skippedToolCallIds: new Set<string>(),
      consumedPrefixByKey: new Map<string, number>(),
    };
    const emittable: AgentStreamEvent[] = [];
    let firstUnmatchedIndex: number | null = null;
    let droppingStalePrefix = true;

    for (let i = 0; i < buffered.length; i += 1) {
      const event = buffered[i]!;
      if (droppingStalePrefix) {
        const decision = this.classifyBufferedCatchupEvent(context, i);
        const startIdx = i;
        i = decision.nextIndex;
        if (decision.kind === "drop") {
          continue;
        }
        droppingStalePrefix = false;
        firstUnmatchedIndex = startIdx;
        if (decision.kind === "emit_trimmed") {
          emittable.push(decision.event);
          continue;
        }
      }
      emittable.push(event);
    }

    return { emittable, firstUnmatchedIndex };
  }

  private flushAndDisarmCatchupGuard(precomputedEmittable?: readonly AgentStreamEvent[]): void {
    this.clearCatchupTimers();
    if (!this.catchupGuardActive) {
      return;
    }
    const buffered = this.catchupBufferedEvents;
    this.catchupBufferedEvents = [];
    this.catchupFirstUnmatchedIndex = null;
    this.catchupFirstUnmatchedAt = null;
    this.catchupGuardActive = false;
    this.providerSyncedStepIndex = Math.max(
      this.providerSyncedStepIndex,
      this.catchupPrePromptStepIndex,
    );

    const emittable = precomputedEmittable ?? this.planCatchupBufferEmission(buffered).emittable;
    for (const event of emittable) {
      this.recordForegroundTimelineEvent(event);
      this.host.emitEvent(event);
    }

    this.clearProjectedDedupeState();
  }

  private classifyBufferedCatchupEvent(
    context: CatchupClassificationContext,
    index: number,
  ):
    | { kind: "drop"; nextIndex: number }
    | { kind: "emit_as_is"; nextIndex: number }
    | { kind: "emit_trimmed"; nextIndex: number; event: AgentStreamEvent } {
    const event = context.buffered[index]!;
    if (event.type !== "timeline") {
      return { kind: "emit_as_is", nextIndex: index };
    }
    if (event.item.type === "reasoning") {
      const reasoningEnd = this.findStaleReasoningBlockEnd(
        context.buffered,
        index,
        event.item.text,
      );
      return reasoningEnd !== null
        ? { kind: "drop", nextIndex: reasoningEnd }
        : { kind: "emit_as_is", nextIndex: index };
    }
    if (event.item.type === "assistant_message") {
      return this.classifyBufferedAssistantEvent(context, event, event.item, index);
    }
    if (event.item.type === "tool_call") {
      if (event.item.callId && context.skippedToolCallIds.has(event.item.callId)) {
        return { kind: "drop", nextIndex: index };
      }
      if (this.isDuplicateAutonomousReplayEvent(event)) {
        if (event.item.callId) {
          context.skippedToolCallIds.add(event.item.callId);
        }
        return { kind: "drop", nextIndex: index };
      }
      return { kind: "emit_as_is", nextIndex: index };
    }
    return { kind: "emit_as_is", nextIndex: index };
  }

  private findStaleReasoningBlockEnd(
    buffered: readonly AgentStreamEvent[],
    startIdx: number,
    firstText: string,
  ): number | null {
    if (this.projectedReasoningTexts.has(normalizeDedupeText(firstText))) {
      return startIdx;
    }
    let blockText = firstText;
    let endIdx = startIdx;
    while (endIdx + 1 < buffered.length) {
      const next = buffered[endIdx + 1]!;
      if (next.type !== "timeline" || next.item.type !== "reasoning") {
        break;
      }
      blockText += next.item.text;
      endIdx += 1;
    }
    return this.projectedReasoningTexts.has(normalizeDedupeText(blockText)) ? endIdx : null;
  }

  private classifyBufferedAssistantEvent(
    context: CatchupClassificationContext,
    event: Extract<AgentStreamEvent, { type: "timeline" }>,
    item: Extract<AgentTimelineItem, { type: "assistant_message" }>,
    index: number,
  ):
    | { kind: "drop"; nextIndex: number }
    | { kind: "emit_as_is"; nextIndex: number }
    | { kind: "emit_trimmed"; nextIndex: number; event: AgentStreamEvent } {
    const msgKey = context.keyByEventIndex.get(index) ?? `msg:${item.messageId ?? ""}`;
    if (context.skippedAssistantKeys.has(msgKey)) {
      return { kind: "drop", nextIndex: index };
    }
    const fullText = context.fullAssistantByKey.get(msgKey) ?? item.text;
    if (this.isExactStaleAssistantOrErrorText(fullText)) {
      context.skippedAssistantKeys.add(msgKey);
      return { kind: "drop", nextIndex: index };
    }
    const stalePrefixCharLen = this.findStaleAssistantPrefixCharLength(fullText);
    if (stalePrefixCharLen === null) {
      return { kind: "emit_as_is", nextIndex: index };
    }
    const remainder = this.consumeStalePrefixFromChunk(
      item.text,
      msgKey,
      stalePrefixCharLen,
      context.consumedPrefixByKey,
    );
    if (!remainder) {
      return { kind: "drop", nextIndex: index };
    }
    return {
      kind: "emit_trimmed",
      nextIndex: index,
      event: {
        ...event,
        item: { ...item, text: remainder },
      },
    };
  }

  private isExactStaleAssistantOrErrorText(text: string): boolean {
    const normalized = normalizeDedupeText(text);
    if (this.projectedAssistantTexts.has(normalized)) {
      return true;
    }
    const strippedErr = stripLeadingWarningPrefix(text);
    return strippedErr.length > 0 && this.projectedErrorTexts.has(strippedErr);
  }

  private findStaleAssistantPrefixCharLength(fullText: string): number | null {
    let cursor = 0;
    while (cursor < fullText.length) {
      const nextCursor = this.matchOneStaleAssistantOrErrorPrefix(fullText, cursor);
      if (nextCursor === null || nextCursor <= cursor) {
        break;
      }
      cursor = nextCursor;
    }
    return cursor > 0 ? cursor : null;
  }

  private matchOneStaleAssistantOrErrorPrefix(fullText: string, startIndex: number): number | null {
    let contentStart = startIndex;
    while (contentStart < fullText.length && /\s/.test(fullText[contentStart]!)) {
      contentStart += 1;
    }
    if (contentStart >= fullText.length) {
      return null;
    }

    const bestAssistant = this.findLongestMatchingPrefix(
      fullText.slice(contentStart),
      this.projectedAssistantTexts,
    );

    const warnPrefixMatch = /^(?:⚠\uFE0F?\s*)+/u.exec(fullText.slice(contentStart));
    const errStart = contentStart + (warnPrefixMatch ? warnPrefixMatch[0].length : 0);
    const bestError =
      errStart < fullText.length
        ? this.findLongestMatchingPrefix(fullText.slice(errStart), this.projectedErrorTexts)
        : null;

    if (
      bestError !== null &&
      (bestAssistant === null || errStart + bestError.length > contentStart + bestAssistant.length)
    ) {
      return this.advanceNormalizedLength(fullText, errStart, bestError.length);
    }
    if (bestAssistant !== null) {
      return this.advanceNormalizedLength(fullText, contentStart, bestAssistant.length);
    }
    return null;
  }

  private findLongestMatchingPrefix(
    rawSlice: string,
    candidates: ReadonlySet<string>,
  ): string | null {
    const normalizedSlice = normalizeDedupeText(rawSlice);
    let best: string | null = null;
    for (const candidate of candidates) {
      if (!candidate) continue;
      if (
        normalizedSlice.startsWith(candidate) &&
        (best === null || candidate.length > best.length)
      ) {
        best = candidate;
      }
    }
    return best;
  }

  private advanceNormalizedLength(
    fullText: string,
    rawStart: number,
    normalizedLength: number,
  ): number {
    let normPos = 0;
    let rawPos = rawStart;
    while (rawPos < fullText.length && normPos < normalizedLength) {
      if (fullText[rawPos] === "\r" && fullText[rawPos + 1] === "\n") {
        rawPos += 2;
      } else {
        rawPos += 1;
      }
      normPos += 1;
    }
    while (rawPos < fullText.length && (fullText[rawPos] === "\r" || fullText[rawPos] === "\n")) {
      rawPos += 1;
    }
    return rawPos;
  }

  private consumeStalePrefixFromChunk(
    chunkText: string,
    msgKey: string,
    stalePrefixCharLen: number,
    consumedByKey: Map<string, number>,
  ): string {
    const alreadyConsumed = consumedByKey.get(msgKey) ?? 0;
    const remainingToDrop = Math.max(0, stalePrefixCharLen - alreadyConsumed);
    if (remainingToDrop === 0) {
      return chunkText;
    }
    const dropNow = Math.min(chunkText.length, remainingToDrop);
    consumedByKey.set(msgKey, alreadyConsumed + dropNow);
    return chunkText.slice(dropNow);
  }

  private clearCatchupGuard(): void {
    this.clearCatchupTimers();
    this.catchupBufferedEvents = [];
    this.catchupFirstUnmatchedIndex = null;
    this.catchupFirstUnmatchedAt = null;
    this.catchupGuardActive = false;
  }

  private isDuplicateAutonomousReplayEvent(event: AgentStreamEvent): boolean {
    if (event.type !== "timeline") {
      return false;
    }
    if (event.item.type === "assistant_message") {
      return this.isExactStaleAssistantOrErrorText(event.item.text);
    }
    if (event.item.type === "reasoning") {
      return this.projectedReasoningTexts.has(normalizeDedupeText(event.item.text));
    }
    if (event.item.type === "tool_call") {
      return buildTimelineToolCallSignatures(event.item).some((sig) =>
        this.projectedToolSignatures.has(sig),
      );
    }
    return false;
  }
}

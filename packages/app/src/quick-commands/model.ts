import { z } from "zod";
import { insertAtSelection } from "@/composer/insert-text";

export const MAX_QUICK_COMMANDS = 50;
export const MAX_QUICK_COMMAND_LABEL_LENGTH = 80;
export const MAX_QUICK_COMMAND_PROMPT_LENGTH = 8000;

export function createQuickCommandId(): string {
  return `qc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function sliceByCodePoints(value: string, maxCodePoints: number): string {
  if (value.length <= maxCodePoints) return value;
  return [...value].slice(0, maxCodePoints).join("");
}

export function canAddQuickCommand(commands: readonly QuickCommand[]): boolean {
  return commands.length < MAX_QUICK_COMMANDS;
}

function commandText(limit: number) {
  return z
    .string()
    .trim()
    .min(1)
    .transform((value) => sliceByCodePoints(value, limit));
}

const QuickCommandSchema = z.object({
  id: z.string().min(1),
  label: commandText(MAX_QUICK_COMMAND_LABEL_LENGTH),
  prompt: commandText(MAX_QUICK_COMMAND_PROMPT_LENGTH),
  scope: z.discriminatedUnion("type", [
    z.object({ type: z.literal("global") }),
    z.object({ type: z.literal("project"), projectId: z.string().min(1) }),
  ]),
});

export type QuickCommand = z.infer<typeof QuickCommandSchema>;
export type QuickCommandScope = QuickCommand["scope"];

export function normalizeQuickCommand(value: unknown): QuickCommand | null {
  const parsed = QuickCommandSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Parses the persisted list: drops unusable entries, later duplicates of an id,
 * and anything past the cap. */
export function normalizeQuickCommands(value: unknown): QuickCommand[] {
  if (!Array.isArray(value)) return [];
  const result: QuickCommand[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (result.length >= MAX_QUICK_COMMANDS) break;
    const command = normalizeQuickCommand(entry);
    if (command === null || seen.has(command.id)) continue;
    seen.add(command.id);
    result.push(command);
  }
  return result;
}

export function groupQuickCommands(commands: readonly QuickCommand[], projectId: string | null) {
  const globalCommands: QuickCommand[] = [];
  const projectCommands: QuickCommand[] = [];
  for (const command of commands) {
    if (command.scope.type === "global") globalCommands.push(command);
    else if (command.scope.projectId === projectId) projectCommands.push(command);
  }
  return { globalCommands, projectCommands };
}

export function upsertQuickCommand(
  commands: readonly QuickCommand[],
  command: QuickCommand,
): QuickCommand[] {
  const index = commands.findIndex((existing) => existing.id === command.id);
  const next = [...commands];
  if (index >= 0) next[index] = command;
  else if (canAddQuickCommand(commands)) next.push(command);
  return next;
}

export function removeQuickCommand(commands: readonly QuickCommand[], id: string): QuickCommand[] {
  return commands.filter((command) => command.id !== id);
}

export interface QuickCommandInsertionInput {
  text: string;
  prompt: string;
  cursorIndex: number;
}

/** Single-line preview of a prompt for menus and list rows. */
export function quickCommandPromptPreview(prompt: string, maxLength = 80): string {
  const firstLine = prompt.trimStart().split("\n", 1)[0]?.trimEnd() ?? "";
  const collapsed = firstLine.replace(/\s+/g, " ");
  const codePoints = [...collapsed];
  return codePoints.length > maxLength ? codePoints.slice(0, maxLength).join("") + "…" : collapsed;
}

/** Builds the composer text with `prompt` spliced in at the cursor, adding a
 * separating space when the preceding character is not whitespace. */
export function buildQuickCommandInsertion(input: QuickCommandInsertionInput): {
  text: string;
  selection: { start: number; end: number };
} {
  const insertAt = Math.min(Math.max(Math.floor(input.cursorIndex), 0), input.text.length);
  const needsSpace =
    insertAt > 0 && !/\s/.test(input.text[insertAt - 1] ?? "") && !/^\s/.test(input.prompt);
  const selection = { start: insertAt, end: insertAt };
  return insertAtSelection(
    { text: input.text, selection },
    needsSpace ? " " + input.prompt : input.prompt,
  );
}

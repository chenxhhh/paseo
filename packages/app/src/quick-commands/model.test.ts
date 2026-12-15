import { describe, expect, it } from "vitest";
import {
  MAX_QUICK_COMMANDS,
  buildQuickCommandInsertion,
  canAddQuickCommand,
  normalizeQuickCommand,
  normalizeQuickCommands,
  groupQuickCommands,
  quickCommandPromptPreview,
  removeQuickCommand,
  sliceByCodePoints,
  upsertQuickCommand,
  type QuickCommand,
} from "./model";

function command(overrides: Partial<QuickCommand> = {}): QuickCommand {
  return {
    id: "id-1",
    label: "Explain diff",
    prompt: "Explain the changes in this diff",
    scope: { type: "global" },
    ...overrides,
  };
}

describe("normalizeQuickCommand", () => {
  it("keeps a well-formed entry", () => {
    expect(normalizeQuickCommand(command())).toEqual(command());
  });

  it("trims and clamps label and prompt", () => {
    const parsed = normalizeQuickCommand({
      id: "id-2",
      label: `  ${"a".repeat(100)}  `,
      prompt: `  ${"p".repeat(9000)}  `,
      scope: { type: "global" },
    });
    expect(parsed?.label).toHaveLength(80);
    expect(parsed?.prompt).toHaveLength(8000);
  });

  it("rejects entries missing required fields", () => {
    expect(normalizeQuickCommand(null)).toBeNull();
    expect(
      normalizeQuickCommand({ id: "x", label: "", prompt: "p", scope: { type: "global" } }),
    ).toBeNull();
    expect(
      normalizeQuickCommand({ id: "x", label: "l", prompt: "", scope: { type: "global" } }),
    ).toBeNull();
    expect(
      normalizeQuickCommand({ id: "x", label: "l", prompt: "p", scope: { type: "nope" } }),
    ).toBeNull();
    expect(
      normalizeQuickCommand({ id: "x", label: "l", prompt: "p", scope: { type: "project" } }),
    ).toBeNull();
  });
});

describe("normalizeQuickCommands", () => {
  it("returns empty for non-array values", () => {
    expect(normalizeQuickCommands(undefined)).toEqual([]);
    expect(normalizeQuickCommands({})).toEqual([]);
  });

  it("drops invalid entries and duplicate ids", () => {
    const kept = command();
    const parsed = normalizeQuickCommands([
      kept,
      { id: "bad", label: "no prompt", prompt: "", scope: { type: "global" } },
      { ...kept, label: "Duplicate id" },
    ]);
    expect(parsed).toEqual([kept]);
  });

  it("caps the list size", () => {
    const many = Array.from({ length: MAX_QUICK_COMMANDS + 10 }, (_, index) =>
      command({ id: `id-${index}` }),
    );
    expect(normalizeQuickCommands(many)).toHaveLength(MAX_QUICK_COMMANDS);
  });
});

describe("groupQuickCommands", () => {
  const global = command({ id: "global" });
  const project = command({ id: "one", scope: { type: "project", projectId: "proj-1" } });
  const other = command({ id: "two", scope: { type: "project", projectId: "proj-2" } });
  const commands = [project, global, other];

  it("offers only global commands without project context", () => {
    expect(groupQuickCommands(commands, null)).toEqual({
      globalCommands: [global],
      projectCommands: [],
    });
  });

  it("separates project commands from global ones and hides other projects", () => {
    expect(groupQuickCommands(commands, "proj-1")).toEqual({
      globalCommands: [global],
      projectCommands: [project],
    });
  });
});

describe("upsertQuickCommand", () => {
  it("appends a new command", () => {
    const next = upsertQuickCommand([command({ id: "a" })], command({ id: "b" }));
    expect(next.map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("replaces an existing command in place", () => {
    const next = upsertQuickCommand(
      [command({ id: "a" }), command({ id: "b" })],
      command({ id: "a", label: "Updated" }),
    );
    expect(next).toHaveLength(2);
    expect(next[0].label).toBe("Updated");
  });

  it("never grows past the cap", () => {
    const full = Array.from({ length: MAX_QUICK_COMMANDS }, (_, index) =>
      command({ id: `id-${index}` }),
    );
    const next = upsertQuickCommand(full, command({ id: "extra" }));
    expect(next).toHaveLength(MAX_QUICK_COMMANDS);
    expect(next.some((entry) => entry.id === "extra")).toBe(false);
  });
});

describe("removeQuickCommand", () => {
  it("removes only the targeted id", () => {
    const next = removeQuickCommand([command({ id: "a" }), command({ id: "b" })], "a");
    expect(next.map((entry) => entry.id)).toEqual(["b"]);
  });
});

describe("quickCommandPromptPreview", () => {
  it("returns the first non-empty line with collapsed whitespace", () => {
    expect(quickCommandPromptPreview("line one\nline two")).toBe("line one");
    expect(quickCommandPromptPreview("  \n  spaced   out  \nrest")).toBe("spaced out");
  });

  it("truncates long prompts with an ellipsis", () => {
    const preview = quickCommandPromptPreview("x".repeat(100), 40);
    expect(preview).toHaveLength(41);
    expect(preview.endsWith("…")).toBe(true);
  });

  it("falls back to an empty string for blank prompts", () => {
    expect(quickCommandPromptPreview(" \n \n ")).toBe("");
  });

  it("counts Unicode code points rather than UTF-16 units when deciding truncation", () => {
    const tenEmojis = "🎉".repeat(10);
    expect(quickCommandPromptPreview(tenEmojis, 10)).toBe(tenEmojis);
    expect(quickCommandPromptPreview(`${tenEmojis}🎉`, 10)).toBe(`${tenEmojis}…`);
  });
});

describe("sliceByCodePoints", () => {
  it("slices by Unicode code points without splitting surrogate pairs", () => {
    expect(sliceByCodePoints("🎉a🎉", 2)).toBe("🎉a");
  });
});

describe("canAddQuickCommand", () => {
  it("enforces the global quick command cap", () => {
    const belowCap = Array.from({ length: MAX_QUICK_COMMANDS - 1 }, (_, index) =>
      command({ id: `id-${index}` }),
    );
    const atCap = [...belowCap, command({ id: `id-${MAX_QUICK_COMMANDS - 1}` })];
    expect(canAddQuickCommand(belowCap)).toBe(true);
    expect(canAddQuickCommand(atCap)).toBe(false);
  });
});

describe("buildQuickCommandInsertion", () => {
  it("inserts into an empty input", () => {
    expect(buildQuickCommandInsertion({ text: "", prompt: "hello", cursorIndex: 0 })).toEqual({
      text: "hello",
      selection: { start: 5, end: 5 },
    });
  });

  it("inserts at the cursor with a separating space", () => {
    expect(
      buildQuickCommandInsertion({ text: "fix the bug", prompt: "now", cursorIndex: 11 }),
    ).toEqual({ text: "fix the bug now", selection: { start: 15, end: 15 } });
  });

  it("does not double the space when one is already present", () => {
    expect(buildQuickCommandInsertion({ text: "fix ", prompt: "now", cursorIndex: 4 }).text).toBe(
      "fix now",
    );
  });

  it("does not add a space when the prompt starts with whitespace", () => {
    expect(
      buildQuickCommandInsertion({ text: "fix", prompt: " the bug", cursorIndex: 3 }).text,
    ).toBe("fix the bug");
  });

  it("inserts before trailing text with a separating space", () => {
    expect(buildQuickCommandInsertion({ text: "ab", prompt: "X", cursorIndex: 1 })).toEqual({
      text: "a Xb",
      selection: { start: 3, end: 3 },
    });
  });

  it("clamps an out-of-range cursor", () => {
    expect(buildQuickCommandInsertion({ text: "ab", prompt: "X", cursorIndex: 99 }).text).toBe(
      "ab X",
    );
    expect(buildQuickCommandInsertion({ text: "ab", prompt: "X", cursorIndex: -3 }).text).toBe(
      "Xab",
    );
  });
});

/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { ScheduleRunsSheet } from "./schedule-runs-sheet";

const { runScheduleNow } = vi.hoisted(() => ({ runScheduleNow: vi.fn() }));

vi.mock("@/hooks/use-schedule-runs", () => ({
  useScheduleRuns: () => ({ result: { status: "loaded", runs: [] }, refetch: vi.fn() }),
}));
vi.mock("@/hooks/use-schedule-mutations", () => ({
  useScheduleMutations: () => ({ runScheduleNow }),
}));
vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ error: vi.fn() }),
}));
vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({ children, visible }: { children: ReactNode; visible: boolean }) =>
    visible ? children : null,
  SheetHeaderIconButton: () => null,
  SheetHeaderSubtitle: () => null,
}));
vi.mock("@/components/markdown/renderer", () => ({ MarkdownRenderer: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));

const schedule: ScheduleSummary & { serverId: string } = {
  serverId: "host-1",
  id: "nightly",
  name: "Nightly",
  prompt: "Run the task",
  cadence: { type: "every", everyMs: 60_000 },
  target: { type: "new-agent", config: { provider: "codex", cwd: "/repo" } },
  status: "paused",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
  pausedAt: "2026-07-01T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  expiresAt: null,
  maxRuns: null,
};
const pausedRow = { schedule, resolved: { state: "paused" } } as const;
const expiredRow = { schedule, resolved: { state: "expired" } } as const;

it("disables Run now while starting and removes it when the live row expires", async () => {
  vi.stubGlobal("React", React);
  const pending = Promise.withResolvers<void>();
  runScheduleNow.mockReturnValueOnce(pending.promise);
  const onClose = vi.fn();
  const { rerender } = render(<ScheduleRunsSheet row={pausedRow} onClose={onClose} />);

  const runButton = screen.getByRole("button", { name: "Run now" });
  fireEvent.click(runButton);
  expect(runScheduleNow).toHaveBeenCalledExactlyOnceWith(schedule.id);
  const startingButton = screen.getByRole("button", { name: "Starting…" });
  expect(startingButton.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(startingButton);
  expect(runScheduleNow).toHaveBeenCalledTimes(1);

  await act(async () => pending.resolve());
  expect(screen.getByRole("button", { name: "Run now" })).toBeTruthy();

  rerender(<ScheduleRunsSheet row={expiredRow} onClose={onClose} />);
  expect(screen.getByText("No runs yet")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();

  rerender(<ScheduleRunsSheet row={undefined} onClose={onClose} />);
  expect(screen.queryByText("No runs yet")).toBeNull();
});

import { describe, expect, it } from "vitest";
import type { ScheduleRun, ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import type { ScheduleRunsQueryResult } from "@/hooks/use-schedule-runs";
import { canRunScheduleNow, resolveSchedule } from "@/schedules/schedule-derivation";
import { navigateToScheduleRunAgent, resolveRunSheetBodyState } from "./schedule-runs-sheet-state";

const RUN: ScheduleRun = {
  id: "run-1",
  scheduledFor: "2026-08-01T00:00:00.000Z",
  startedAt: "2026-08-01T00:00:00.000Z",
  endedAt: "2026-08-01T00:05:00.000Z",
  status: "succeeded",
  agentId: "agent-1",
  workspaceId: null,
  output: "done",
  error: null,
};

const RUNS = [RUN];

function loaded(runs: ScheduleRun[]): ScheduleRunsQueryResult {
  return { status: "loaded", runs };
}

const LOADING: ScheduleRunsQueryResult = { status: "loading" };

describe("resolveRunSheetBodyState", () => {
  it("shows loading while the first fetch is pending in list view", () => {
    expect(resolveRunSheetBodyState({ result: LOADING, view: { kind: "list" } })).toEqual({
      kind: "loading",
    });
  });

  it("shows loading while the host is reconnecting", () => {
    expect(
      resolveRunSheetBodyState({
        result: { status: "connecting" },
        view: { kind: "list" },
      }),
    ).toEqual({ kind: "loading" });
  });

  it("shows loading while idle before the first open", () => {
    expect(
      resolveRunSheetBodyState({ result: { status: "idle" }, view: { kind: "list" } }),
    ).toEqual({ kind: "loading" });
  });

  it("surfaces an error with retry in list view", () => {
    const error = new Error("schedule/logs failed");
    expect(
      resolveRunSheetBodyState({
        result: { status: "error", error },
        view: { kind: "list" },
      }),
    ).toEqual({ kind: "error", error });
  });

  it("shows an empty state when a schedule has no runs", () => {
    expect(resolveRunSheetBodyState({ result: loaded([]), view: { kind: "list" } })).toEqual({
      kind: "empty",
    });
  });

  it("renders the run list when runs exist", () => {
    expect(resolveRunSheetBodyState({ result: loaded(RUNS), view: { kind: "list" } })).toEqual({
      kind: "list",
      runs: RUNS,
    });
  });

  it("keeps an empty filtered list distinct from a schedule with no history", () => {
    expect(
      resolveRunSheetBodyState({
        result: loaded(RUNS),
        view: { kind: "list" },
        filter: "failed",
      }),
    ).toEqual({ kind: "list", runs: [] });
  });

  it("navigates only among the runs visible in the filtered list", () => {
    const first = { ...RUN, id: "first" };
    const last = { ...RUN, id: "last" };
    const skipped = { ...RUN, id: "skip", status: "failed" } as const;
    const result = loaded([first, skipped, RUN, last]);
    const filter = "succeeded";
    const list = resolveRunSheetBodyState({ result, view: { kind: "list" }, filter });
    expect(list).toEqual({ kind: "list", runs: [first, RUN, last] });
    const view = { kind: "detail", runId: RUN.id } as const;
    expect(resolveRunSheetBodyState({ result, view, filter })).toMatchObject({
      kind: "detail",
      run: RUN,
      index: 1,
      total: 3,
      newer: first.id,
      older: last.id,
    });
  });

  it("opens the detail for the selected run", () => {
    expect(
      resolveRunSheetBodyState({
        result: loaded(RUNS),
        view: { kind: "detail", runId: RUN.id },
      }),
    ).toEqual({ kind: "detail", run: RUN, index: 0, total: 1, newer: undefined, older: undefined });
  });

  it("falls back to detail-missing when the viewed run disappears", () => {
    expect(
      resolveRunSheetBodyState({
        result: loaded(RUNS),
        view: { kind: "detail", runId: "run-gone" },
      }),
    ).toEqual({ kind: "detail-missing" });
  });

  it("keeps showing loading for a detail view while data is pending", () => {
    expect(
      resolveRunSheetBodyState({
        result: LOADING,
        view: { kind: "detail", runId: RUN.id },
      }),
    ).toEqual({ kind: "loading" });
  });
});

describe("canRunScheduleNow", () => {
  it("allows active or paused new-agent schedules and rejects agent-targeted or completed ones", () => {
    const newAgent = { target: { type: "new-agent" } } as const;
    expect(canRunScheduleNow(newAgent, "active")).toBe(true);
    expect(canRunScheduleNow(newAgent, "paused")).toBe(true);
    expect(canRunScheduleNow(newAgent, "finished")).toBe(false);
    expect(canRunScheduleNow({ target: { type: "agent" } }, "active")).toBe(false);
  });

  it("blocks an expired paused schedule before it has any runs", () => {
    const schedule: ScheduleSummary = {
      id: "nightly",
      name: "Nightly",
      prompt: "Run the task",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "new-agent", config: { provider: "codex", cwd: "/repo" } },
      status: "paused",
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      pausedAt: "2026-07-01T00:00:00.000Z",
      expiresAt: "2026-07-02T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      maxRuns: null,
    };
    const resolved = resolveSchedule({
      schedule,
      serverId: "srv-1",
      now: Date.parse("2026-08-01T00:00:00.000Z"),
      agentsByKey: new Map(),
      projectNameByCwd: new Map(),
      agentDataLoaded: true,
    });
    expect(resolved).toMatchObject({ state: "expired", bucket: "ended" });
    expect(canRunScheduleNow(schedule, resolved.state)).toBe(false);
  });
});

describe("navigateToScheduleRunAgent", () => {
  it("closes the sheet before pushing the agent route", () => {
    const order: string[] = [];
    navigateToScheduleRunAgent({
      serverId: "srv-1",
      run: { ...RUN, workspaceId: "ws-1" },
      onClose: () => order.push("close"),
      push: (route) => order.push(`push:${route}`),
    });
    expect(order).toHaveLength(2);
    expect(order[0]).toBe("close");
    expect(order[1]).toContain("push:");
    expect(order[1]).toContain("agent-1");
  });
});

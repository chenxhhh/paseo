import type { ScheduleRun } from "@getpaseo/protocol/schedule/types";
import type { ScheduleRunsQueryResult } from "@/hooks/use-schedule-runs";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { filterScheduleRuns, type ScheduleRunStatusFilter } from "./schedule-runs-view-model";

export type ScheduleRunsSheetView = { kind: "list" } | { kind: "detail"; runId: string };

export type ScheduleRunSheetBodyState =
  | { kind: "loading" }
  | { kind: "error"; error: Error }
  | { kind: "empty" }
  | { kind: "list"; runs: ScheduleRun[] }
  | {
      kind: "detail";
      run: ScheduleRun;
      index: number;
      total: number;
      newer?: string;
      older?: string;
    }
  | { kind: "detail-missing" };

export function resolveRunSheetBodyState(input: {
  result: ScheduleRunsQueryResult;
  view: ScheduleRunsSheetView;
  filter?: ScheduleRunStatusFilter;
}): ScheduleRunSheetBodyState {
  const { result, view, filter = "all" } = input;
  if (result.status === "error") return { kind: "error", error: result.error };
  if (result.status !== "loaded") return { kind: "loading" };

  // Only an empty history shows Run now. Empty filter results keep the filter controls.
  const runs = filterScheduleRuns(result.runs, filter);
  if (view.kind === "list") {
    return result.runs.length ? { kind: "list", runs } : { kind: "empty" };
  }
  const index = runs.findIndex((entry) => entry.id === view.runId);
  const run = runs[index];
  if (!run) return { kind: "detail-missing" };
  return {
    kind: "detail",
    run,
    index,
    total: runs.length,
    newer: runs[index - 1]?.id,
    older: runs[index + 1]?.id,
  };
}

export function navigateToScheduleRunAgent(input: {
  serverId: string;
  run: Pick<ScheduleRun, "agentId" | "workspaceId">;
  onClose: () => void;
  push: (route: string) => void;
}): void {
  if (!input.run.agentId) {
    return;
  }
  input.onClose();
  input.push(
    buildHostAgentDetailRoute(
      input.serverId,
      input.run.agentId,
      input.run.workspaceId ?? undefined,
    ),
  );
}

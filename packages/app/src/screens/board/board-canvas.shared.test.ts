import { afterEach, describe, expect, it } from "vitest";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useWorkspaceStatusStore } from "@/stores/workspace-status-store";
import { cloneDefaultWorkspaceStatuses } from "@/utils/workspace-statuses";
import {
  partitionProjectColumns,
  selectWorkspacesToReassignOnStatusRetirement,
  stripBoardDraggableDomAttributes,
  validateWorkspaceStatusLabel,
  type BoardColumn,
} from "./board-canvas.shared";

function column(key: string, collapsed: boolean): BoardColumn {
  return {
    key,
    label: `Column ${key}`,
    workspaces: [],
    status: null,
    assignable: false,
    groups: null,
    collapsed,
    onToggleCollapsed: () => {},
  };
}

describe("partitionProjectColumns", () => {
  it("parks every collapsed lane at the end, in project order", () => {
    const columns = [column("a", false), column("b", true), column("c", false), column("d", true)];
    const { openColumns, collapsedColumns } = partitionProjectColumns(columns);
    expect(openColumns.map((c) => c.key)).toEqual(["a", "c"]);
    expect(collapsedColumns.map((c) => c.key)).toEqual(["b", "d"]);
  });

  it("keeps each side's own order so an expanded lane returns to its place", () => {
    // "b" collapses while it sits between "a" and "c"; expanding it later must
    // put it back in the middle, not at the end.
    const columns = [column("a", false), column("b", true), column("c", false)];
    const { collapsedColumns } = partitionProjectColumns(columns);
    expect(collapsedColumns.map((c) => c.key)).toEqual(["b"]);
    const reopened = [column("a", false), column("b", false), column("c", false)];
    expect(partitionProjectColumns(reopened).openColumns.map((c) => c.key)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("handles all-open and all-collapsed boards", () => {
    const allOpen = [column("a", false), column("b", false)];
    expect(partitionProjectColumns(allOpen).collapsedColumns).toEqual([]);

    const allCollapsed = [column("a", true), column("b", true)];
    const partitioned = partitionProjectColumns(allCollapsed);
    expect(partitioned.openColumns).toEqual([]);
    expect(partitioned.collapsedColumns.map((c) => c.key)).toEqual(["a", "b"]);
  });

  it("returns empty halves for no columns", () => {
    expect(partitionProjectColumns([])).toEqual({ openColumns: [], collapsedColumns: [] });
  });
});

describe("selectWorkspacesToReassignOnStatusRetirement", () => {
  const entry = (workspaceKey: string, userStatus: string | null, serverId = "srv-1") =>
    ({
      workspaceKey,
      workspaceId: workspaceKey,
      serverId,
      userStatus,
    }) as SidebarWorkspaceEntry;

  it("migrates unset workspaces when retiring the default lane and skips unassignable hosts", () => {
    const statusesBeforeRemoval = cloneDefaultWorkspaceStatuses();
    const result = selectWorkspacesToReassignOnStatusRetirement({
      workspaces: [
        entry("ws-default-null", null, "srv-supported"),
        entry("ws-explicit", "in-progress", "srv-supported"),
        entry("ws-todo", "todo", "srv-supported"),
        entry("ws-old-host", "in-progress", "srv-legacy"),
      ],
      retiredStatusId: "in-progress",
      statusesBeforeRemoval,
      canAssign: (ws) => ws.serverId === "srv-supported",
    });

    expect(result.map((ws) => ws.workspaceKey)).toEqual(["ws-default-null", "ws-explicit"]);
  });
});

describe("validateWorkspaceStatusLabel", () => {
  it("rejects case-insensitive duplicate labels while allowing the edited column own label", () => {
    const statuses = cloneDefaultWorkspaceStatuses();
    expect(
      validateWorkspaceStatusLabel({
        value: "  in   PROGRESS ",
        statuses,
        duplicateError: "Duplicate column name",
      }),
    ).toBe("Duplicate column name");
    expect(
      validateWorkspaceStatusLabel({
        value: "in progress",
        statuses,
        excludeId: "in-progress",
        duplicateError: "Duplicate column name",
      }),
    ).toBeNull();
    expect(
      validateWorkspaceStatusLabel({
        value: "Blocked",
        statuses,
        duplicateError: "Duplicate column name",
      }),
    ).toBeNull();
  });
});

describe("stripBoardDraggableDomAttributes", () => {
  it("removes interactive button attributes so BoardCard is never nested in a button", () => {
    const cleaned = stripBoardDraggableDomAttributes({
      role: "button",
      tabIndex: 0,
      "aria-roledescription": "sortable",
      "aria-describedby": "dnd-desc-1",
      "aria-disabled": false,
    });
    expect(cleaned).toEqual({
      "aria-describedby": "dnd-desc-1",
      "aria-disabled": false,
    });
  });
});

describe("useWorkspaceStatusStore.addStatus", () => {
  afterEach(() => {
    useWorkspaceStatusStore.setState({ statuses: cloneDefaultWorkspaceStatuses() });
  });

  it("returns the normalized status definition", () => {
    const created = useWorkspaceStatusStore.getState().addStatus("  QA   Check  ");
    expect(created).toEqual({
      id: "qa-check",
      label: "QA Check",
      color: "sky",
    });
  });
});

import { i18n } from "@/i18n/i18next";
import { describe, expect, it } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import {
  buildSidebarProjection,
  buildSidebarShortcutModel,
  buildSidebarStructuralProjection,
  buildSidebarWorkspaceGroups,
} from "./sidebar-projection";
import type { SidebarSort } from "./sidebar-sort";

function makeWorkspace(
  id: string,
  statusBucket: SidebarWorkspaceEntry["statusBucket"] = "done",
  labels: string[] = [],
  projectViewKey = "project",
  extras?: {
    workspaceKind?: SidebarWorkspaceEntry["workspaceKind"];
    workspaceDirectory?: string;
    workspaceDirectoryLabel?: string;
    projectRootPath?: string;
    currentBranch?: string | null;
  },
) {
  const placement: SidebarWorkspacePlacement = {
    workspaceKey: `srv:${id}`,
    serverId: "srv",
    workspaceId: id,
    projectViewKey,
    projectName: "Project",
    projectKind: "git",
    workspaceKind: extras?.workspaceKind ?? "worktree",
    name: id,
    projectRootPath: extras?.projectRootPath,
    workspaceDirectory: extras?.workspaceDirectory,
  };
  const entry: SidebarWorkspaceEntry = {
    ...placement,
    workspaceDirectory: extras?.workspaceDirectory ?? "",
    workspaceDirectoryLabel: extras?.workspaceDirectoryLabel ?? "",
    title: null,
    userStatus: null,
    activeAgents: [],
    currentBranch: extras?.currentBranch ?? null,
    statusBucket,
    statusEnteredAt: null,
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: null,
    lastUserMessageAt: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    labels,
  };
  return { placement, entry };
}

function makeProject(
  workspaces: SidebarWorkspacePlacement[],
  viewKey = "project",
): SidebarProjectEntry {
  return {
    viewKey,
    projectName: "Project",
    projectKind: "git",
    iconWorkingDir: `/repo/${viewKey}`,
    hosts: [
      {
        serverId: "srv",
        projectId: viewKey,
        iconWorkingDir: `/repo/${viewKey}`,
        worktreeSupport: "supported" as const,
      },
    ],
    workspaces,
  };
}

function projectionInput(options?: {
  groupMode?: "project" | "status" | "user-status" | "none";
  workspaceSort?: SidebarSort;
  pinnedCollapsed?: boolean;
  workspacesCollapsed?: boolean;
}) {
  const pinned = makeWorkspace("pinned", "running");
  const unpinned = makeWorkspace("unpinned", "needs_input");
  return {
    projects: [makeProject([pinned.placement, unpinned.placement])],
    pinnedKeys: {
      pinnedWorkspaceKeys: [pinned.placement.workspaceKey],
      pinnedAtByKey: { [pinned.placement.workspaceKey]: "2026-07-12T12:00:00.000Z" },
    },
    pinnedWorkspaceOrder: [],
    workspaceEntriesByKey: new Map([
      [pinned.entry.workspaceKey, pinned.entry],
      [unpinned.entry.workspaceKey, unpinned.entry],
    ]),
    projectNamesByViewKey: new Map([["project", "Project"]]),
    groupMode: options?.groupMode ?? ("project" as const),
    workspaceSort: options?.workspaceSort ?? ("created" as const),
    workspaceSortSupported: true,
    pinnedCollapsed: options?.pinnedCollapsed ?? false,
    workspacesCollapsed: options?.workspacesCollapsed ?? false,
    collapsedProjectKeys: new Set<string>(),
    collapsedWorkspaceGroupKeys: new Set<string>(),
    statuses: [],
    t: i18n.t,
  };
}

/**
 * Two projects, one workspace each, both labelled — so every grouping mode puts rows from more
 * than one project on screen, and a mode that asked for fewer icons than it renders would show it.
 */
function twoProjectInput(groupMode: "project" | "status" | "user-status" | "none") {
  const first = makeWorkspace("first", "running", ["Urgent"], "project");
  const second = makeWorkspace("second", "needs_input", ["Backend"], "other-project");
  return {
    ...projectionInput({ groupMode }),
    projects: [makeProject([first.placement]), makeProject([second.placement], "other-project")],
    pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
    workspaceEntriesByKey: new Map([
      [first.entry.workspaceKey, first.entry],
      [second.entry.workspaceKey, second.entry],
    ]),
    projectNamesByViewKey: new Map([
      ["project", "Project"],
      ["other-project", "Other project"],
    ]),
  };
}

function rowIds(rows: readonly { workspaceId: string }[] | undefined): string[] {
  return (rows ?? []).map((entry) => entry.workspaceId);
}

describe("buildSidebarProjection", () => {
  // The rule that outlived the bug it was written for: a project icon is fetched per project, so
  // whatever a mode groups by, the rows it produces can only reference projects already covered.
  for (const groupMode of ["project", "status", "none"] as const) {
    it(`covers every row ${groupMode} grouping renders with a project icon target`, () => {
      const projection = buildSidebarProjection(twoProjectInput(groupMode));
      const covered = new Set(projection.projectIconTargets.map((target) => target.projectViewKey));

      // Every leading visual the sidebar can paint from this projection: pinned rows, grouped
      // rows, project headers and the rows under them.
      const renderedProjectViewKeys = new Set<string>();
      for (const entry of projection.pinnedGroups.pinnedChats) {
        renderedProjectViewKeys.add(entry.projectViewKey);
      }
      for (const group of projection.workspaceGroups) {
        for (const entry of group.rows) renderedProjectViewKeys.add(entry.projectViewKey);
      }
      for (const project of projection.pinnedGroups.unpinnedProjects) {
        renderedProjectViewKeys.add(project.viewKey);
        for (const entry of project.workspaces) renderedProjectViewKeys.add(entry.projectViewKey);
      }

      expect([...renderedProjectViewKeys].sort()).toEqual(["other-project", "project"]);
      expect([...renderedProjectViewKeys].filter((viewKey) => !covered.has(viewKey))).toEqual([]);
    });
  }

  it("uses one pin-aware projection for project rows and shortcut order", () => {
    const projection = buildSidebarProjection(projectionInput());

    expect(projection.pinnedGroups.pinnedChats.map((entry) => entry.workspaceId)).toEqual([
      "pinned",
    ]);
    const remainingProject = projection.pinnedGroups.unpinnedProjects[0];
    expect(remainingProject?.workspaces.map((entry) => entry.workspaceId)).toEqual(["unpinned"]);
    expect(projection.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "pinned" },
      { serverId: "srv", workspaceId: "unpinned" },
    ]);
  });

  it("keeps pinned chats above status groups and removes them from those groups", () => {
    const projection = buildSidebarProjection(projectionInput({ groupMode: "status" }));

    expect(projection.workspaceGroups.map((group) => group.key)).toEqual(["needs_input"]);
    expect(rowIds(projection.workspaceGroups[0]?.rows)).toEqual(["unpinned"]);
    expect(projection.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "pinned" },
      { serverId: "srv", workspaceId: "unpinned" },
    ]);
  });

  it("does not number pinned chats while the pinned section is collapsed", () => {
    const projection = buildSidebarProjection(
      projectionInput({ groupMode: "status", pinnedCollapsed: true }),
    );

    expect(projection.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "unpinned" },
    ]);
  });
  it("groups user-status lanes in catalog order and resolves unassigned to the default lane", () => {
    const todo = makeWorkspace("todo", "done");
    const unassigned = makeWorkspace("unassigned", "running");
    const stale = makeWorkspace("stale", "failed");
    todo.entry.userStatus = "todo";
    stale.entry.userStatus = "deleted-status";
    const input = {
      ...projectionInput({ groupMode: "user-status" as const }),
      projects: [makeProject([todo.placement, unassigned.placement, stale.placement])],
      pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
      workspaceEntriesByKey: new Map([
        [todo.entry.workspaceKey, todo.entry],
        [unassigned.entry.workspaceKey, unassigned.entry],
        [stale.entry.workspaceKey, stale.entry],
      ]),
      statuses: [
        { id: "todo", label: "Todo", color: "sky" as const },
        { id: "in-progress", label: "In progress", color: "amber" as const },
      ],
    };

    const projection = buildSidebarProjection(input);

    expect(projection.workspaceGroups.map((group) => group.key)).toEqual([
      "user-status:todo",
      "user-status:in-progress",
    ]);
    expect(projection.workspaceGroups[0]?.rows.map((row) => row.workspaceId)).toEqual(["todo"]);
    // Unassigned and stale-assigned workspaces both resolve to the default lane.
    expect(projection.workspaceGroups[1]?.rows.map((row) => row.workspaceId)).toEqual([
      "stale",
      "unassigned",
    ]);
    expect(projection.workspaceGroups[0]?.leading).toEqual({
      kind: "user-status",
      statusId: "todo",
      color: "sky",
    });
  });

  it("splits project shortcut sections around worktree groups and omits collapsed groups", () => {
    const main = makeWorkspace("main", "done", [], "project", {
      workspaceKind: "local_checkout",
      workspaceDirectory: "/repo",
      projectRootPath: "/repo",
    });
    const feature = makeWorkspace("feature", "running", [], "project", {
      workspaceKind: "worktree",
      workspaceDirectory: "/worktrees/feature",
      workspaceDirectoryLabel: "feature",
      projectRootPath: "/repo",
      currentBranch: "feature",
    });
    const other = makeWorkspace("other", "done", [], "project", {
      workspaceKind: "worktree",
      workspaceDirectory: "/worktrees/other",
      workspaceDirectoryLabel: "other",
      projectRootPath: "/repo",
    });
    const input = {
      ...projectionInput(),
      projects: [makeProject([main.placement, feature.placement, other.placement])],
      pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
      workspaceEntriesByKey: new Map([
        [main.entry.workspaceKey, main.entry],
        [feature.entry.workspaceKey, feature.entry],
        [other.entry.workspaceKey, other.entry],
      ]),
      collapsedWorkspaceGroupKeys: new Set(["project::worktree::/worktrees/other"]),
    };

    const projection = buildSidebarProjection(input);

    expect(projection.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "main" },
      { serverId: "srv", workspaceId: "feature" },
    ]);
  });

  it("keeps a single project shortcut section when there are no groups", () => {
    const withoutGroups = buildSidebarProjection(projectionInput());
    const mainOnly = makeWorkspace("unpinned", "needs_input", [], "project", {
      workspaceKind: "local_checkout",
      workspaceDirectory: "/repo",
      projectRootPath: "/repo",
    });
    const withHydratedMain = buildSidebarProjection({
      ...projectionInput(),
      workspaceEntriesByKey: new Map([
        ...projectionInput().workspaceEntriesByKey,
        [mainOnly.entry.workspaceKey, mainOnly.entry],
      ]),
    });

    expect(withoutGroups.shortcutModel.shortcutTargets).toEqual(
      withHydratedMain.shortcutModel.shortcutTargets,
    );
    expect(withoutGroups.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "pinned" },
      { serverId: "srv", workspaceId: "unpinned" },
    ]);
  });

  it("splits project shortcut sections around branch groups and omits collapsed groups", () => {
    const ungrouped = makeWorkspace("detached", "done", [], "project", {
      workspaceKind: "local_checkout",
      workspaceDirectory: "/repo",
      projectRootPath: "/repo",
    });
    const first = makeWorkspace("checkout-a", "running", [], "project", {
      workspaceKind: "local_checkout",
      workspaceDirectory: "/repo",
      projectRootPath: "/repo",
      currentBranch: "main",
    });
    const second = makeWorkspace("checkout-b", "done", [], "project", {
      workspaceKind: "local_checkout",
      workspaceDirectory: "/repo",
      projectRootPath: "/repo",
      currentBranch: "main",
    });
    const input = {
      ...projectionInput(),
      projects: [makeProject([ungrouped.placement, first.placement, second.placement])],
      pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
      workspaceEntriesByKey: new Map([
        [ungrouped.entry.workspaceKey, ungrouped.entry],
        [first.entry.workspaceKey, first.entry],
        [second.entry.workspaceKey, second.entry],
      ]),
      collapsedWorkspaceGroupKeys: new Set(["project::branch::main"]),
    };

    const collapsed = buildSidebarProjection(input);
    const expanded = buildSidebarProjection({
      ...input,
      collapsedWorkspaceGroupKeys: new Set<string>(),
    });

    expect(collapsed.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "detached" },
    ]);
    expect(expanded.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "detached" },
      { serverId: "srv", workspaceId: "checkout-a" },
      { serverId: "srv", workspaceId: "checkout-b" },
    ]);
  });

  // The open workspace's row stays under a folded header, but like every row a fold hides, it
  // takes no number: Cmd+1 to 9 walk the rows of open containers only.
  for (const groupMode of ["project", "status", "none"] as const) {
    it(`does not number any row under a folded Workspaces section in ${groupMode} grouping`, () => {
      const projection = buildSidebarProjection(
        projectionInput({ groupMode, workspacesCollapsed: true }),
      );

      expect(projection.shortcutModel.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
      ]);
    });
  }

  describe("ungrouped", () => {
    function ungroupedInput(workspaceSort: SidebarSort) {
      const pinned = makeWorkspace("pinned", "running");
      const old = makeWorkspace("old", "done");
      const recent = makeWorkspace("recent", "done");
      old.entry.name = "alpha";
      recent.entry.name = "zulu";
      old.entry.createdAt = new Date("2026-01-01T00:00:00Z");
      old.entry.statusEnteredAt = new Date("2026-03-02T00:00:00Z");
      recent.entry.createdAt = new Date("2026-02-01T00:00:00Z");
      recent.entry.statusEnteredAt = new Date("2026-03-01T00:00:00Z");
      return {
        ...projectionInput({ groupMode: "none", workspaceSort }),
        projects: [makeProject([pinned.placement, old.placement, recent.placement])],
        pinnedKeys: {
          pinnedWorkspaceKeys: [pinned.placement.workspaceKey],
          pinnedAtByKey: { [pinned.placement.workspaceKey]: "2026-07-12T12:00:00.000Z" },
        },
        workspaceEntriesByKey: new Map(
          [pinned, old, recent].map(({ entry }) => [entry.workspaceKey, entry]),
        ),
      };
    }

    it("is one headerless list of the unpinned workspaces, with pinned chats above it", () => {
      const projection = buildSidebarProjection(ungroupedInput("created"));

      expect(projection.workspaceGroups).toHaveLength(1);
      expect(projection.workspaceGroups[0]?.leading).toBeNull();
      expect(rowIds(projection.workspaceGroups[0]?.rows)).toEqual(["recent", "old"]);
      expect(rowIds(projection.pinnedGroups.pinnedChats)).toEqual(["pinned"]);
      expect(projection.shortcutModel.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
        { serverId: "srv", workspaceId: "recent" },
        { serverId: "srv", workspaceId: "old" },
      ]);
    });

    it("orders the list by the stored sort", () => {
      const byStatusChange = buildSidebarProjection(ungroupedInput("statusChange"));

      expect(rowIds(byStatusChange.workspaceGroups[0]?.rows)).toEqual(["old", "recent"]);
    });

    it("orders the flat list by status without group headers when sort is status", () => {
      const pinned = makeWorkspace("pinned", "running");
      const doneRecent = makeWorkspace("done-recent", "done");
      doneRecent.entry.statusEnteredAt = new Date("2026-03-05T00:00:00Z");
      const ready = makeWorkspace("ready", "attention");
      ready.entry.statusEnteredAt = new Date("2026-03-01T00:00:00Z");
      const running = makeWorkspace("running", "running");
      running.entry.statusEnteredAt = new Date("2026-03-02T00:00:00Z");

      const entries = new Map<string, SidebarWorkspaceEntry>();
      for (const { entry } of [pinned, doneRecent, ready, running]) {
        entries.set(entry.workspaceKey, entry);
      }
      const projection = buildSidebarProjection({
        ...projectionInput({ groupMode: "none", workspaceSort: "status" }),
        projects: [
          makeProject([pinned.placement, doneRecent.placement, ready.placement, running.placement]),
        ],
        pinnedKeys: {
          pinnedWorkspaceKeys: [pinned.placement.workspaceKey],
          pinnedAtByKey: { [pinned.placement.workspaceKey]: "2026-07-12T12:00:00.000Z" },
        },
        workspaceEntriesByKey: entries,
      });

      expect(projection.workspaceGroups).toHaveLength(1);
      expect(projection.workspaceGroups[0]?.leading).toBeNull();
      expect(rowIds(projection.workspaceGroups[0]?.rows)).toEqual([
        "ready",
        "running",
        "done-recent",
      ]);
      expect(rowIds(projection.pinnedGroups.pinnedChats)).toEqual(["pinned"]);
      expect(projection.shortcutModel.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
        { serverId: "srv", workspaceId: "ready" },
        { serverId: "srv", workspaceId: "running" },
        { serverId: "srv", workspaceId: "done-recent" },
      ]);
    });

    it("orders by name when a host cannot supply the sort times", () => {
      const projection = buildSidebarProjection({
        ...ungroupedInput("created"),
        workspaceSortSupported: false,
      });

      expect(rowIds(projection.workspaceGroups[0]?.rows)).toEqual(["old", "recent"]);
    });

    it("reads a stored sort this grouping does not offer as Created", () => {
      const projection = buildSidebarProjection(ungroupedInput("manual"));

      expect(rowIds(projection.workspaceGroups[0]?.rows)).toEqual(["recent", "old"]);
    });
  });

  describe("structural vs entry-dependent projection split", () => {
    it("computes structural pinnedGroups and projectIconTargets independently from workspace entries", () => {
      const input = projectionInput({ groupMode: "project" });
      const structural = buildSidebarStructuralProjection({
        projects: input.projects,
        pinnedKeys: input.pinnedKeys,
        pinnedWorkspaceOrder: input.pinnedWorkspaceOrder,
      });

      const groupsFirst = buildSidebarWorkspaceGroups({
        groupMode: "project",
        pinnedKeys: input.pinnedKeys,
        workspaceEntriesByKey: input.workspaceEntriesByKey,
        projectNamesByViewKey: input.projectNamesByViewKey,
        workspaceSort: input.workspaceSort,
        workspaceSortSupported: input.workspaceSortSupported,
        t: input.t,
      });
      const groupsSecond = buildSidebarWorkspaceGroups({
        groupMode: "project",
        pinnedKeys: input.pinnedKeys,
        workspaceEntriesByKey: new Map(),
        projectNamesByViewKey: input.projectNamesByViewKey,
        workspaceSort: input.workspaceSort,
        workspaceSortSupported: input.workspaceSortSupported,
        t: input.t,
      });

      expect(groupsFirst).toBe(groupsSecond);
      expect(groupsFirst).toEqual([]);

      const shortcuts = buildSidebarShortcutModel({
        groupMode: "project",
        pinnedGroups: structural.pinnedGroups,
        workspaceGroups: groupsFirst,
        pinnedCollapsed: input.pinnedCollapsed,
        workspacesCollapsed: input.workspacesCollapsed,
        collapsedProjectKeys: input.collapsedProjectKeys,
        collapsedWorkspaceGroupKeys: input.collapsedWorkspaceGroupKeys,
      });
      expect(shortcuts.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
        { serverId: "srv", workspaceId: "unpinned" },
      ]);
      expect(structural.projectIconTargets).toHaveLength(1);
      expect(structural.projectIconTargets[0]?.projectViewKey).toBe("project");
    });
  });
});

/**
 * @vitest-environment jsdom
 */
import { act, fireEvent, renderHook } from "@testing-library/react";
import { createWorkspaceVisibilityPolicy } from "@/components/sidebar/sidebar-group-visibility";
import { useLimitedSidebarGroup } from "@/components/sidebar/use-limited-sidebar-group";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React from "react";
import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { createProjectViewKey } from "@/projects/workspace-structure";
import {
  branchGroupCollapseKey,
  worktreeGroupCollapseKey,
} from "@/hooks/sidebar-workspaces-view-model";
import { SidebarWorkspaceList } from "@/components/sidebar-workspace-list";
import { SidebarModelProvider } from "@/components/sidebar/sidebar-model";
import { useSidebarSelectionStore } from "@/sidebar-selection";

vi.hoisted(() => {
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
  const ReactModule = require("react") as typeof import("react");
  (globalThis as unknown as { React: typeof import("react") }).React = ReactModule;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

const pathnameState = vi.hoisted(() => ({
  value: "/",
}));

vi.mock("expo-router", () => ({
  router: {
    dismissTo: vi.fn(),
  },
  useLocalSearchParams: () => ({}),
  usePathname: () => pathnameState.value,
}));

vi.mock("react-native-reanimated", () => {
  class Keyframe {
    readonly frames: unknown;
    constructor(frames: unknown) {
      this.frames = frames;
    }
    duration() {
      return this;
    }
  }
  function Animated(props: { children?: React.ReactNode }) {
    return React.createElement("div", props);
  }
  Animated.View = "div";
  Animated.createAnimatedComponent = <T,>(Component: T): T => Component;
  return {
    default: Animated,
    cancelAnimation: () => {},
    Easing: {
      cubic: "cubic",
      ease: "ease",
      in: (value: unknown) => value,
      out: (value: unknown) => value,
      inOut: (value: unknown) => value,
      bezier: () => (value: unknown) => value,
    },
    FadeIn: { duration: () => ({}) },
    FadeOut: { duration: () => ({}) },
    Keyframe,
    interpolateColor: (value: number, _input: number[], output: string[]) =>
      value >= 1 ? output[1] : output[0],
    useAnimatedStyle: (factory: () => unknown) => factory(),
    useDerivedValue: (factory: () => unknown) => ({ value: factory() }),
    useSharedValue: <T,>(initial: T) => ({ value: initial }),
    withTiming: (value: unknown) => value,
    ReduceMotion: { System: "system", Always: "always", Never: "never" },
  };
});

vi.mock("expo-clipboard", () => ({
  setStringAsync: vi.fn(),
  getStringAsync: vi.fn(),
}));

vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
}));

vi.mock("react-native-gesture-handler", () => ({
  Gesture: {},
  GestureDetector: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  ScrollView: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
}));

vi.mock("react-native-draggable-flatlist", () => ({
  NestableScrollContainer: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
}));

vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAwareScrollView: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  KeyboardProvider: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
}));

vi.mock("@gorhom/portal", () => ({
  Portal: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
}));

vi.mock("@/components/sidebar/sidebar-status-list", () => ({
  SidebarStatusWorkspaceList: () => null,
}));

vi.mock("@/components/rename-modal", () => ({
  AdaptiveRenameModal: () => null,
}));

vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
}));

vi.mock("@/components/sidebar/sidebar-workspace-menu", () => {
  function flattenStyle(style: unknown): Record<string, unknown> | undefined {
    if (!style) {
      return undefined;
    }
    if (Array.isArray(style)) {
      return Object.assign({}, ...style.filter(Boolean));
    }
    if (typeof style === "object") {
      return style as Record<string, unknown>;
    }
    return undefined;
  }
  return {
    ARCHIVE_BUTTON_FOOTPRINT: 26,
    SidebarWorkspaceArchiveButton: () => null,
    SidebarWorkspaceContextMenu: ({
      children,
      testID,
      style,
    }: {
      children?: React.ReactNode;
      testID?: string;
      style?: unknown;
    }) =>
      React.createElement("div", { "data-testid": testID, style: flattenStyle(style) }, children),
    SidebarWorkspaceMenu: () => null,
  };
});

vi.mock("@/utils/confirm-dialog", () => ({
  confirmDialog: vi.fn(async () => true),
}));

vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  ContextMenuContent: () => null,
  ContextMenuItem: () => null,
  ContextMenuTrigger: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  useContextMenu: () => null,
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  DropdownMenuTrigger: ({
    children,
  }: {
    children?:
      | React.ReactNode
      | ((state: { hovered?: boolean; open?: boolean }) => React.ReactNode);
  }) =>
    React.createElement(
      "div",
      null,
      typeof children === "function" ? children({ hovered: false, open: false }) : children,
    ),
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
}));

vi.mock("@/workspace/open-in-file-manager/menu-item", () => ({
  OpenInFileManagerMenuItem: () => null,
}));

import {
  createSidebarWorkspaceEntry,
  type SidebarProjectEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import { useSidebarWorkspacesList } from "@/hooks/use-sidebar-workspaces-list";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import type { HostProfile } from "@/types/host-connection";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedRuntimeWorkspaces } from "@/test/seed-session";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { defaultHostAppearance } from "@/hosts/appearance";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn().mockResolvedValue(null),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ error: vi.fn(), show: vi.fn(), copied: vi.fn() }),
}));

vi.mock("@/projects/icons", () => ({
  useProjectIcons: () => new Map(),
}));

vi.mock("@/hooks/use-sidebar-workspace-pin", () => ({
  useSidebarWorkspacePinController: () => () => {},
}));

vi.mock("@/components/workspace-hover-card", () => ({
  WorkspaceHoverCard: ({ children }: { children: React.ReactNode }) =>
    React.createElement("div", null, children),
}));

vi.mock("@/hooks/use-settings", async () => {
  const actual =
    await vi.importActual<typeof import("@/hooks/use-settings")>("@/hooks/use-settings");
  return {
    ...actual,
    useAppSettings: () => ({
      settings: {
        sidebarRowItems: {
          branch: false,
          project: false,
          host: false,
          changeRequest: false,
          services: false,
          labels: false,
          status: false,
          waitingCount: false,
          heartbeats: false,
        },
      },
      isLoading: false,
      error: null,
      updateSettings: async () => {},
      resetSettings: async () => {},
    }),
  };
});

const SERVER_ID = "sidebar-render-count";

interface RenderCounts {
  frame: number;
  headers: Record<string, number>;
  rows: Record<string, number>;
  projectSelection: Record<string, number>;
  rowSelection: Record<string, number>;
}

const runningScript: WorkspaceScriptPayload = {
  scriptName: "web",
  type: "service",
  hostname: "web.paseo.localhost",
  port: 3000,
  proxyUrl: "http://web.paseo.localhost:6767",
  lifecycle: "running",
  health: "healthy",
  exitCode: null,
  terminalId: null,
};

function workspace(input: {
  id: string;
  projectId: string;
  projectDisplayName: string;
  name: string;
  status?: WorkspaceDescriptor["status"];
  scripts?: WorkspaceDescriptor["scripts"];
}): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: input.id,
    projectId: input.projectId,
    projectDisplayName: input.projectDisplayName,
    projectRootPath: `/repo/${input.projectId}`,
    workspaceDirectory: `/repo/${input.projectId}/${input.id}`,
    projectKind: "git",
    workspaceKind: input.name === "main" ? "local_checkout" : "worktree",
    name: input.name,
    status: input.status ?? "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: input.scripts ?? [],
  };
}

function createWorkspaces(): WorkspaceDescriptor[] {
  return [
    workspace({
      id: "a-main",
      projectId: "project-a",
      projectDisplayName: "Project A",
      name: "main",
      scripts: [runningScript],
    }),
    workspace({
      id: "a-one",
      projectId: "project-a",
      projectDisplayName: "Project A",
      name: "one",
    }),
    workspace({
      id: "a-two",
      projectId: "project-a",
      projectDisplayName: "Project A",
      name: "two",
    }),
    workspace({
      id: "b-main",
      projectId: "project-b",
      projectDisplayName: "Project B",
      name: "main",
    }),
    workspace({
      id: "b-one",
      projectId: "project-b",
      projectDisplayName: "Project B",
      name: "one",
    }),
    workspace({
      id: "b-two",
      projectId: "project-b",
      projectDisplayName: "Project B",
      name: "two",
    }),
  ];
}

function makeHost(): HostProfile {
  const now = "2026-04-19T00:00:00.000Z";
  return {
    serverId: SERVER_ID,
    label: "Render Count Host",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function setHostProfiles(hosts: HostProfile[]): void {
  (
    getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
    }
  ).setHostsAndSync(hosts);
}

function initializeSidebarState(workspaces: WorkspaceDescriptor[]): void {
  act(() => {
    setHostProfiles([makeHost()]);
    useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
    seedRuntimeWorkspaces(SERVER_ID, new Map(workspaces.map((entry) => [entry.id, entry])));
    useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    useSidebarOrderStore.setState({
      projectOrder: ["project-a", "project-b"],
    });
  });
}

function resetCounts(counts: RenderCounts): void {
  counts.frame = 0;
  counts.headers = {};
  counts.rows = {};
  counts.projectSelection = {};
  counts.rowSelection = {};
}

function incrementRecord(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

function ProjectHeaderProbe({
  project,
  counts,
}: {
  project: SidebarProjectEntry;
  counts: RenderCounts;
}): null {
  incrementRecord(counts.headers, project.viewKey);
  return null;
}

function WorkspaceRowProbe({
  serverId,
  workspaceId,
  counts,
}: {
  serverId: string;
  workspaceId: string;
  counts: RenderCounts;
}): null {
  const workspaceEntry = useWorkspaceFields(serverId, workspaceId, (entry) =>
    createSidebarWorkspaceEntry({ serverId, workspace: entry }),
  );
  if (workspaceEntry) {
    incrementRecord(counts.rows, workspaceEntry.workspaceId);
  }
  return null;
}

function ProjectActiveProbe({
  serverId,
  project,
  counts,
}: {
  serverId: string;
  project: SidebarProjectEntry;
  counts: RenderCounts;
}): null {
  const activeSelection = useActiveWorkspaceSelection();
  const isActive =
    activeSelection?.serverId === serverId &&
    project.workspaces.some((entry) => entry.workspaceId === activeSelection.workspaceId);
  void isActive;
  incrementRecord(counts.projectSelection, project.viewKey);
  return null;
}

function WorkspaceSelectionProbe({
  serverId,
  workspaceId,
  counts,
}: {
  serverId: string;
  workspaceId: string;
  counts: RenderCounts;
}): null {
  const activeSelection = useActiveWorkspaceSelection();
  const selected =
    activeSelection?.serverId === serverId && activeSelection.workspaceId === workspaceId;
  void selected;
  incrementRecord(counts.rowSelection, workspaceId);
  return null;
}

function SidebarFrameProbe({ counts }: { counts: RenderCounts }): ReactElement {
  counts.frame += 1;
  const { projects } = useSidebarWorkspacesList({ hostFilters: [SERVER_ID] });

  return (
    <>
      {projects.map((project) => (
        <div key={project.viewKey}>
          <ProjectHeaderProbe project={project} counts={counts} />
          <ProjectActiveProbe serverId={SERVER_ID} project={project} counts={counts} />
          {project.workspaces.map((entry) => (
            <React.Fragment key={entry.workspaceKey}>
              <WorkspaceRowProbe
                serverId={entry.serverId}
                workspaceId={entry.workspaceId}
                counts={counts}
              />
              <WorkspaceSelectionProbe
                serverId={entry.serverId}
                workspaceId={entry.workspaceId}
                counts={counts}
              />
            </React.Fragment>
          ))}
        </div>
      ))}
    </>
  );
}

function getHostController(): HostRuntimeController {
  const controllers = (
    getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController>;
    }
  ).controllers;
  const controller = controllers.get(SERVER_ID);
  if (!controller) {
    throw new Error("Host runtime controller was not initialized");
  }
  return controller;
}

function updateControllerSnapshot(
  patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
): void {
  (
    getHostController() as unknown as {
      updateSnapshot: (
        patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    }
  ).updateSnapshot(patch);
}

async function renderProbe(counts: RenderCounts): Promise<{ root: Root; container: HTMLElement }> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    renderSidebarFrame(root, counts);
  });
  resetCounts(counts);
  return { root, container };
}

function renderSidebarFrame(root: Root, counts: RenderCounts) {
  root.render(<SidebarFrameProbe counts={counts} />);
}

describe("sidebar workspace render isolation", () => {
  let root: Root | null = null;
  let container: HTMLElement | null = null;

  beforeEach(async () => {
    initializeSidebarState(createWorkspaces());
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
    }
    root = null;
    container?.remove();
    container = null;
    act(() => {
      pathnameState.value = "/";
      setHostProfiles([]);
      useSessionStore.getState().clearSession(SERVER_ID);
      useSidebarOrderStore.setState({
        projectOrder: [],
      });
    });
  });

  it("re-renders only the changed workspace row for a status update", async () => {
    const counts: RenderCounts = {
      frame: 0,
      headers: {},
      rows: {},
      projectSelection: {},
      rowSelection: {},
    };
    ({ root, container } = await renderProbe(counts));

    act(() => {
      useSessionStore.getState().mergeWorkspaces(SERVER_ID, [
        {
          ...createWorkspaces()[1],
          status: "running",
        },
      ]);
    });

    expect(counts.frame).toBe(0);
    expect(counts.headers).toEqual({});
    expect(counts.rows).toEqual({ "a-one": 1 });
  });

  it("does not re-render the sidebar for a host-runtime probe tick with no content change", async () => {
    const counts: RenderCounts = {
      frame: 0,
      headers: {},
      rows: {},
      projectSelection: {},
      rowSelection: {},
    };
    ({ root, container } = await renderProbe(counts));

    act(() => {
      const probeByConnectionId = getHostController().getSnapshot().probeByConnectionId;
      updateControllerSnapshot({
        probeByConnectionId: new Map(probeByConnectionId),
      });
    });

    expect(counts).toEqual({
      frame: 0,
      headers: {},
      rows: {},
      projectSelection: {},
      rowSelection: {},
    });
  });

  it("updates active selection probes from the active workspace route", async () => {
    const counts: RenderCounts = {
      frame: 0,
      headers: {},
      rows: {},
      projectSelection: {},
      rowSelection: {},
    };

    act(() => {
      pathnameState.value = `/h/${SERVER_ID}/workspace/a-one`;
    });
    ({ root, container } = await renderProbe(counts));

    act(() => {
      pathnameState.value = `/h/${SERVER_ID}/workspace/b-two`;
      if (root) {
        renderSidebarFrame(root, counts);
      }
    });

    expect(counts.frame).toBe(1);
    expect(counts.projectSelection).toEqual({
      [createProjectViewKey({ kind: "equivalence", projectKey: "project-a" })]: 1,
      [createProjectViewKey({ kind: "equivalence", projectKey: "project-b" })]: 1,
    });
    expect(counts.rowSelection).toEqual({
      "a-main": 1,
      "a-one": 1,
      "a-two": 1,
      "b-main": 1,
      "b-one": 1,
      "b-two": 1,
    });
  });
});

function noopToggleProjectCollapsed(_projectViewKey: string): void {}
function noopToggleWorktreeGroupCollapsed(_workspaceGroupKey: string): void {}

describe("sidebar project worktree grouping", () => {
  let root: Root | null = null;
  let container: HTMLElement | null = null;
  let queryClient: QueryClient | null = null;

  const viewKey = "project-a";
  const featureDirectory = "/worktrees/feature";
  const otherDirectory = "/worktrees/other";

  function groupingWorkspace(input: {
    id: string;
    kind: WorkspaceDescriptor["workspaceKind"];
    directory: string;
    slug?: string;
    branch?: string;
  }): WorkspaceDescriptor {
    return {
      createdAt: null,
      lastUserMessageAt: null,
      id: input.id,
      projectId: "project-a",
      projectDisplayName: "Project A",
      projectRootPath: "/repo/project-a",
      workspaceDirectory: input.directory,
      projectKind: "git",
      workspaceKind: input.kind,
      name: input.id,
      title: null,
      status: "done",
      statusEnteredAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
      worktreeSlug: input.slug,
      gitRuntime: input.branch
        ? {
            currentBranch: input.branch,
            isDirty: false,
            aheadOfOrigin: 0,
          }
        : undefined,
    };
  }

  function buildGroupingList(includeMain = true, separateOtherProject = false) {
    const main = groupingWorkspace({
      id: "a-main",
      kind: "local_checkout",
      directory: "/repo/project-a",
    });
    const feature = groupingWorkspace({
      id: "a-feature",
      kind: "worktree",
      directory: featureDirectory,
      slug: "feature",
      branch: "feature",
    });
    const featureSibling = groupingWorkspace({
      id: "a-feature-sibling",
      kind: "worktree",
      directory: featureDirectory,
      slug: "feature",
      branch: "feature",
    });
    const other = groupingWorkspace({
      id: "a-other",
      kind: "worktree",
      directory: otherDirectory,
      slug: "other",
      branch: "other-branch",
    });
    const descriptors = includeMain
      ? [main, feature, featureSibling, other]
      : [feature, featureSibling, other];
    const entries = descriptors.map((descriptor) =>
      createSidebarWorkspaceEntry({ serverId: SERVER_ID, workspace: descriptor }),
    );
    const project: SidebarProjectEntry = {
      viewKey,
      projectName: "Project A",
      projectKind: "git",
      iconWorkingDir: "/repo/project-a",
      hosts: [
        {
          serverId: SERVER_ID,
          projectId: "project-a",
          iconWorkingDir: "/repo/project-a",
          worktreeSupport: "supported",
        },
      ],
      workspaces: entries.slice(0, separateOtherProject ? -1 : entries.length).map((entry) => ({
        workspaceKey: entry.workspaceKey,
        serverId: entry.serverId,
        workspaceId: entry.workspaceId,
        projectViewKey: viewKey,
        projectName: entry.projectName,
        projectRootPath: entry.projectRootPath,
        workspaceDirectory: entry.workspaceDirectory,
        projectKind: entry.projectKind,
        workspaceKind: entry.workspaceKind,
        name: entry.name,
      })),
    };
    const otherEntry = entries.find((entry) => entry.workspaceId === other.id)!;
    const projects = [project];
    if (separateOtherProject) {
      const otherViewKey = "project-b";
      projects.push({
        ...project,
        viewKey: otherViewKey,
        projectName: "Project B",
        workspaces: [{ ...otherEntry, projectViewKey: otherViewKey }],
      });
    }
    return {
      descriptors,
      projects,
      workspaceEntriesByKey: new Map(entries.map((entry) => [entry.workspaceKey, entry])),
      featureGroupKey: worktreeGroupCollapseKey(viewKey, featureDirectory),
      otherGroupKey: worktreeGroupCollapseKey(viewKey, otherDirectory),
    };
  }

  function GroupingListHarness({
    grouping,
    collapsedProjectKeys,
    collapsedWorkspaceGroupKeys,
    onToggleWorktreeGroupCollapsed,
  }: {
    grouping: ReturnType<typeof buildGroupingList>;
    collapsedProjectKeys: ReadonlySet<string>;
    collapsedWorkspaceGroupKeys: ReadonlySet<string>;
    onToggleWorktreeGroupCollapsed: (key: string) => void;
  }) {
    const workspaceGroups = React.useMemo(() => [] as never[], []);
    const projectIconTargets = React.useMemo(() => [] as never[], []);
    const { projects } = grouping;
    const pinnedGroups = React.useMemo(
      () => ({ pinnedChats: [] as never[], unpinnedProjects: projects }),
      [projects],
    );
    const shortcutIndexByWorkspaceKey = React.useMemo(() => new Map<string, number>(), []);
    const entriesStore = React.useMemo(
      () => ({
        getSnapshot: () => grouping.workspaceEntriesByKey,
        getEntry: (key: string) => grouping.workspaceEntriesByKey.get(key),
        subscribeKeys: () => () => {},
        subscribeAll: () => () => {},
      }),
      [grouping.workspaceEntriesByKey],
    );

    return (
      <SidebarWorkspaceList
        workspaceGroups={workspaceGroups}
        projectIconTargets={projectIconTargets}
        pinnedGroups={pinnedGroups}
        projects={projects}
        hasProjectsBeforeFilter
        hasActiveProjectFilter={false}
        entriesStore={entriesStore}
        workspaceEntriesByKey={grouping.workspaceEntriesByKey}
        collapsedProjectKeys={collapsedProjectKeys}
        collapsedWorkspaceGroupKeys={collapsedWorkspaceGroupKeys}
        onToggleProjectCollapsed={noopToggleProjectCollapsed}
        onToggleWorktreeGroupCollapsed={onToggleWorktreeGroupCollapsed}
        shortcutIndexByWorkspaceKey={shortcutIndexByWorkspaceKey}
        groupMode="project"
      />
    );
  }

  function renderList(
    input: {
      collapsedProjectKeys?: ReadonlySet<string>;
      collapsedWorkspaceGroupKeys?: ReadonlySet<string>;
      onToggleWorktreeGroupCollapsed?: (key: string) => void;
      includeMain?: boolean;
      separateOtherProject?: boolean;
      activeWorkspaceId?: string;
    } = {},
  ): ReturnType<typeof buildGroupingList> {
    const grouping = buildGroupingList(input.includeMain, input.separateOtherProject);
    if (input.activeWorkspaceId) {
      pathnameState.value = `/h/${SERVER_ID}/workspace/${input.activeWorkspaceId}`;
    }
    initializeSidebarState(grouping.descriptors);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const collapsedWorkspaceGroupKeys = input.collapsedWorkspaceGroupKeys ?? new Set<string>();
    const onToggleWorktreeGroupCollapsed =
      input.onToggleWorktreeGroupCollapsed ?? noopToggleWorktreeGroupCollapsed;
    act(() => {
      root?.render(
        <QueryClientProvider client={queryClient!}>
          <CoreRegistriesProvider>
            <SidebarModelProvider>
              <GroupingListHarness
                grouping={grouping}
                collapsedProjectKeys={input.collapsedProjectKeys ?? new Set<string>()}
                collapsedWorkspaceGroupKeys={collapsedWorkspaceGroupKeys}
                onToggleWorktreeGroupCollapsed={onToggleWorktreeGroupCollapsed}
              />
            </SidebarModelProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );
    });
    return grouping;
  }

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
    }
    root = null;
    container?.remove();
    container = null;
    queryClient?.clear();
    queryClient = null;
    act(() => {
      pathnameState.value = "/";
      setHostProfiles([]);
      useSessionStore.getState().clearSession(SERVER_ID);
      useSidebarOrderStore.setState({
        projectOrder: [],
        workspaceOrderByProject: {},
      });
    });
  });

  it("renders worktree group headers and keeps the main list testID", () => {
    const grouping = buildGroupingList();
    renderList();

    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-list-${viewKey}"]`),
    ).not.toBeNull();
    expect(
      container?.querySelector(
        `[data-testid="sidebar-worktree-group-${grouping.featureGroupKey}"]`,
      ),
    ).not.toBeNull();
    expect(
      container?.querySelector(`[data-testid="sidebar-worktree-group-${grouping.otherGroupKey}"]`),
    ).not.toBeNull();
    expect(container?.textContent).toContain("feature");
    expect(container?.textContent).toContain("other");
    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:a-main"]`),
    ).not.toBeNull();
    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:a-feature"]`),
    ).not.toBeNull();
  });

  it("hides worktree rows when the group is collapsed", () => {
    const grouping = buildGroupingList();
    renderList({
      collapsedWorkspaceGroupKeys: new Set([grouping.featureGroupKey]),
    });

    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:a-feature"]`),
    ).toBeNull();
    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:a-other"]`),
    ).not.toBeNull();
    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:a-main"]`),
    ).not.toBeNull();
  });

  it("toggles a worktree group from the header", () => {
    const grouping = buildGroupingList();
    const onToggleWorktreeGroupCollapsed = vi.fn();
    renderList({ onToggleWorktreeGroupCollapsed });

    const header = container?.querySelector(
      `[data-testid="sidebar-worktree-group-${grouping.featureGroupKey}"]`,
    );
    expect(header).not.toBeNull();
    act(() => {
      fireEvent.click(header!);
    });
    expect(onToggleWorktreeGroupCollapsed).toHaveBeenCalledWith(grouping.featureGroupKey);
  });

  it("indents worktree rows and leaves main checkout rows flush", () => {
    renderList();

    const mainRow = container?.querySelector(
      `[data-testid="sidebar-workspace-row-${SERVER_ID}:a-main"]`,
    );
    const featureRow = container?.querySelector(
      `[data-testid="sidebar-workspace-row-${SERVER_ID}:a-feature"]`,
    );
    expect(mainRow).not.toBeNull();
    expect(featureRow).not.toBeNull();

    const mainPadding = window.getComputedStyle(mainRow as Element).paddingLeft;
    const featurePadding = window.getComputedStyle(featureRow as Element).paddingLeft;
    expect(Number.parseFloat(featurePadding)).toBeGreaterThan(
      Number.parseFloat(mainPadding || "0"),
    );
  });

  it("keeps the project workspace list testID even when ungrouped workspaces are empty", () => {
    renderList({ includeMain: false });

    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-list-${viewKey}"]`),
    ).not.toBeNull();
    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:a-feature"]`),
    ).not.toBeNull();
  });

  it("skips collapsed subgroup workspaces when resolving Shift+click range selection order", () => {
    const grouping = buildGroupingList();
    renderList({
      collapsedWorkspaceGroupKeys: new Set([grouping.featureGroupKey]),
    });

    act(() => {
      useSidebarSelectionStore.getState().enter(`${SERVER_ID}:a-main`);
      useSidebarSelectionStore.getState().pressWorkspace(`${SERVER_ID}:a-other`, { range: true });
    });

    expect([...useSidebarSelectionStore.getState().selectedKeys]).toEqual([
      `${SERVER_ID}:a-main`,
      `${SERVER_ID}:a-other`,
    ]);

    act(() => {
      useSidebarSelectionStore.getState().exit();
    });
  });

  it.each([
    { containerType: "subgroup", expectedIds: ["a-main", "a-feature", "a-other"] },
    { containerType: "project", expectedIds: ["a-feature", "a-other"] },
  ])(
    "keeps the active subgroup row in the rendered range when its $containerType is collapsed",
    ({ containerType, expectedIds }) => {
      const { featureGroupKey } = buildGroupingList();
      const collapseProject = containerType === "project";
      renderList({
        activeWorkspaceId: "a-feature",
        collapsedProjectKeys: new Set(collapseProject ? [viewKey] : []),
        collapsedWorkspaceGroupKeys: new Set(collapseProject ? [] : [featureGroupKey]),
        separateOtherProject: collapseProject,
      });
      const rowPrefix = "sidebar-workspace-row-";
      const renderedKeys = Array.from(
        container!.querySelectorAll(`[data-testid^="${rowPrefix}"]`),
        (row) => row.getAttribute("data-testid")!.slice(rowPrefix.length),
      );
      expect(renderedKeys).toEqual(expectedIds.map((id) => `${SERVER_ID}:${id}`));

      act(() => {
        useSidebarSelectionStore.getState().enter(`${SERVER_ID}:${expectedIds[0]}`);
        useSidebarSelectionStore.getState().pressWorkspace(`${SERVER_ID}:a-other`, { range: true });
      });
      const { selectedKeys, rangeBaseKeys } = useSidebarSelectionStore.getState();
      expect([...selectedKeys]).toEqual(renderedKeys);
      expect(rangeBaseKeys).toEqual(new Set([renderedKeys[0]]));
      act(() => useSidebarSelectionStore.getState().exit());
    },
  );
});

describe("sidebar project branch grouping", () => {
  let root: Root | null = null;
  let container: HTMLElement | null = null;
  let queryClient: QueryClient | null = null;

  const viewKey = "project-a";
  const mainBranch = "main";

  function groupingWorkspace(input: {
    id: string;
    kind: WorkspaceDescriptor["workspaceKind"];
    directory: string;
    branch?: string;
  }): WorkspaceDescriptor {
    return {
      createdAt: null,
      lastUserMessageAt: null,
      id: input.id,
      projectId: "project-a",
      projectDisplayName: "Project A",
      projectRootPath: "/repo/project-a",
      workspaceDirectory: input.directory,
      projectKind: "git",
      workspaceKind: input.kind,
      name: input.id,
      title: null,
      status: "done",
      statusEnteredAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
      gitRuntime: input.branch
        ? {
            currentBranch: input.branch,
            isDirty: false,
            aheadOfOrigin: 0,
          }
        : undefined,
    };
  }

  function buildBranchGroupingList() {
    const detached = groupingWorkspace({
      id: "a-detached",
      kind: "local_checkout",
      directory: "/repo/project-a",
    });
    const checkoutA = groupingWorkspace({
      id: "a-checkout-a",
      kind: "local_checkout",
      directory: "/repo/project-a",
      branch: mainBranch,
    });
    const checkoutB = groupingWorkspace({
      id: "a-checkout-b",
      kind: "local_checkout",
      directory: "/repo/project-a",
      branch: mainBranch,
    });
    const descriptors = [detached, checkoutA, checkoutB];
    const entries = descriptors.map((descriptor) =>
      createSidebarWorkspaceEntry({ serverId: SERVER_ID, workspace: descriptor }),
    );
    const project: SidebarProjectEntry = {
      viewKey,
      projectName: "Project A",
      projectKind: "git",
      iconWorkingDir: "/repo/project-a",
      hosts: [
        {
          serverId: SERVER_ID,
          projectId: "project-a",
          iconWorkingDir: "/repo/project-a",
          worktreeSupport: "supported",
        },
      ],
      workspaces: entries.map((entry) => ({
        workspaceKey: entry.workspaceKey,
        serverId: entry.serverId,
        workspaceId: entry.workspaceId,
        projectViewKey: viewKey,
        projectName: entry.projectName,
        projectRootPath: entry.projectRootPath,
        workspaceDirectory: entry.workspaceDirectory,
        projectKind: entry.projectKind,
        workspaceKind: entry.workspaceKind,
        name: entry.name,
      })),
    };
    return {
      descriptors,
      project,
      workspaceEntriesByKey: new Map(entries.map((entry) => [entry.workspaceKey, entry])),
      branchGroupKey: branchGroupCollapseKey(viewKey, mainBranch),
    };
  }

  function BranchGroupingListHarness({
    grouping,
    collapsedWorkspaceGroupKeys,
  }: {
    grouping: ReturnType<typeof buildBranchGroupingList>;
    collapsedWorkspaceGroupKeys: ReadonlySet<string>;
  }) {
    const workspaceGroups = React.useMemo(() => [] as never[], []);
    const projectIconTargets = React.useMemo(() => [] as never[], []);
    const projects = React.useMemo(() => [grouping.project], [grouping.project]);
    const pinnedGroups = React.useMemo(
      () => ({ pinnedChats: [] as never[], unpinnedProjects: projects }),
      [projects],
    );
    const collapsedProjectKeys = React.useMemo(() => new Set<string>(), []);
    const shortcutIndexByWorkspaceKey = React.useMemo(() => new Map<string, number>(), []);
    const entriesStore = React.useMemo(
      () => ({
        getSnapshot: () => grouping.workspaceEntriesByKey,
        getEntry: (key: string) => grouping.workspaceEntriesByKey.get(key),
        subscribeKeys: () => () => {},
        subscribeAll: () => () => {},
      }),
      [grouping.workspaceEntriesByKey],
    );

    return (
      <SidebarWorkspaceList
        workspaceGroups={workspaceGroups}
        projectIconTargets={projectIconTargets}
        pinnedGroups={pinnedGroups}
        projects={projects}
        hasProjectsBeforeFilter
        hasActiveProjectFilter={false}
        entriesStore={entriesStore}
        workspaceEntriesByKey={grouping.workspaceEntriesByKey}
        collapsedProjectKeys={collapsedProjectKeys}
        collapsedWorkspaceGroupKeys={collapsedWorkspaceGroupKeys}
        onToggleProjectCollapsed={noopToggleProjectCollapsed}
        onToggleWorktreeGroupCollapsed={noopToggleWorktreeGroupCollapsed}
        shortcutIndexByWorkspaceKey={shortcutIndexByWorkspaceKey}
        groupMode="project"
      />
    );
  }

  function renderList(
    input: {
      collapsedWorkspaceGroupKeys?: ReadonlySet<string>;
    } = {},
  ): ReturnType<typeof buildBranchGroupingList> {
    const grouping = buildBranchGroupingList();
    initializeSidebarState(grouping.descriptors);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const collapsedWorkspaceGroupKeys = input.collapsedWorkspaceGroupKeys ?? new Set<string>();
    act(() => {
      root?.render(
        <QueryClientProvider client={queryClient!}>
          <CoreRegistriesProvider>
            <SidebarModelProvider>
              <BranchGroupingListHarness
                grouping={grouping}
                collapsedWorkspaceGroupKeys={collapsedWorkspaceGroupKeys}
              />
            </SidebarModelProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );
    });
    return grouping;
  }

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
    }
    root = null;
    container?.remove();
    container = null;
    queryClient?.clear();
    queryClient = null;
    act(() => {
      pathnameState.value = "/";
      setHostProfiles([]);
      useSessionStore.getState().clearSession(SERVER_ID);
      useSidebarOrderStore.setState({
        projectOrder: [],
        workspaceOrderByProject: {},
      });
    });
  });

  it("renders a branch group header without a muted suffix and keeps the ungrouped list testID", () => {
    const grouping = buildBranchGroupingList();
    renderList();

    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-list-${viewKey}"]`),
    ).not.toBeNull();
    const header = container?.querySelector(
      `[data-testid="sidebar-worktree-group-${grouping.branchGroupKey}"]`,
    );
    expect(header).not.toBeNull();
    expect(header?.textContent).toBe(mainBranch);
    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:a-detached"]`),
    ).not.toBeNull();
    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:a-checkout-a"]`),
    ).not.toBeNull();
  });

  it("hides branch group rows when the group is collapsed", () => {
    const grouping = buildBranchGroupingList();
    renderList({
      collapsedWorkspaceGroupKeys: new Set([grouping.branchGroupKey]),
    });

    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:a-checkout-a"]`),
    ).toBeNull();
    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:a-checkout-b"]`),
    ).toBeNull();
    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:a-detached"]`),
    ).not.toBeNull();
    expect(
      container?.querySelector(`[data-testid="sidebar-workspace-list-${viewKey}"]`),
    ).not.toBeNull();
  });
});

describe("sidebar group visibility", () => {
  const entries = (statuses: WorkspaceDescriptor["status"][]) =>
    statuses.map((status, index) =>
      createSidebarWorkspaceEntry({
        serverId: SERVER_ID,
        workspace: workspace({
          id: `row-${index + 1}`,
          projectId: "project-a",
          projectDisplayName: "Project A",
          name: `Row ${index + 1}`,
          status,
        }),
      }),
    );
  const policy = {
    kind: "workspaces" as const,
    getStatusBucket: (entry: ReturnType<typeof createSidebarWorkspaceEntry>) => entry.statusBucket,
  };
  const names = (items: readonly ReturnType<typeof createSidebarWorkspaceEntry>[]) =>
    items.map((item) => item.workspaceId);

  it.each([0, 7, 8])("limits %i Done rows to seven", (count) => {
    const items = entries(Array(count).fill("done"));
    const { result } = renderHook(() =>
      useLimitedSidebarGroup({ items, selection: null, expanded: false, collapsed: false, policy }),
    );
    expect(result.current.visibleItems).toEqual(items.slice(0, 7));
    expect(result.current.canToggle).toBe(count > 7);
  });

  it.each(["needs_input", "failed", "attention", "running"] as const)(
    "keeps row twelve visible for %s without filling gaps",
    (status) => {
      const items = entries([...Array(11).fill("done"), status]);
      const { result } = renderHook(() =>
        useLimitedSidebarGroup({
          items,
          selection: null,
          expanded: false,
          collapsed: false,
          policy,
        }),
      );
      expect(names(result.current.visibleItems)).toEqual([
        "row-1",
        "row-2",
        "row-3",
        "row-4",
        "row-5",
        "row-6",
        "row-7",
        "row-12",
      ]);
      expect(result.current.visibleItems[7]).toBe(items[11]);
      expect(result.current.canToggle).toBe(true);
    },
  );

  it("treats placements without a hydrated entry as Done", () => {
    const items = entries([...Array(8).fill("done"), "running", "done"]);
    const hydrated = new Map(items.slice(0, 9).map((item) => [item.workspaceKey, item]));
    for (const entriesByKey of [new Map(), hydrated]) {
      const { result } = renderHook(() =>
        useLimitedSidebarGroup({
          items,
          selection: null,
          expanded: false,
          collapsed: false,
          policy: createWorkspaceVisibilityPolicy(entriesByKey),
        }),
      );
      expect(result.current.canToggle).toBe(true);
      expect(names(result.current.visibleItems)).toEqual(
        entriesByKey.size === 0 ? names(items.slice(0, 7)) : [...names(items.slice(0, 7)), "row-9"],
      );
    }
  });

  it("shows eight active rows once with no redundant toggle", () => {
    const items = entries([
      "running",
      "needs_input",
      "attention",
      "failed",
      "running",
      "attention",
      "needs_input",
      "failed",
    ]);
    const { result } = renderHook(() =>
      useLimitedSidebarGroup({ items, selection: null, expanded: false, collapsed: false, policy }),
    );
    expect(result.current.visibleItems).toEqual(items);
    expect(result.current.canToggle).toBe(false);
  });

  it("recomputes current ordered membership and retains reveal through status, order and size changes", () => {
    const items = entries([
      ...Array(7).fill("done"),
      "running",
      "done",
      "failed",
      "done",
      "attention",
    ]);
    const { result, rerender } = renderHook(
      ({ rows, expanded }) =>
        useLimitedSidebarGroup({
          items: rows,
          selection: null,
          expanded,
          collapsed: false,
          policy,
        }),
      { initialProps: { rows: items, expanded: false } },
    );
    expect(names(result.current.visibleItems)).toEqual([
      "row-1",
      "row-2",
      "row-3",
      "row-4",
      "row-5",
      "row-6",
      "row-7",
      "row-8",
      "row-10",
      "row-12",
    ]);
    rerender({ rows: items, expanded: true });
    expect(result.current.visibleItems).toEqual(items);
    rerender({ rows: items.map((item) => ({ ...item, statusBucket: "running" })), expanded: true });
    expect(result.current.canToggle).toBe(false);
    rerender({ rows: items.slice(0, 3), expanded: true });
    expect(result.current.canToggle).toBe(false);
    rerender({ rows: items.toReversed(), expanded: true });
    expect(result.current.visibleItems).toEqual(items.toReversed());
    rerender({ rows: items.toReversed(), expanded: false });
    expect(names(result.current.visibleItems)).toEqual([
      "row-12",
      "row-11",
      "row-10",
      "row-9",
      "row-8",
      "row-7",
      "row-6",
    ]);
    const newest = { ...items[0], workspaceId: "new", workspaceKey: "srv:new" };
    rerender({ rows: [newest, ...items], expanded: false });
    expect(result.current.visibleItems[0]).toBe(newest);
    expect(result.current.visibleItems).toHaveLength(10);
  });

  it("shows the reveal its owner passes in on every mount", () => {
    // A native drop remounts every project block it moves, so the group holds no reveal of its
    // own. Only the native list remounts rows; the browser list never does, so no test here can
    // drive that remount.
    const items = entries([...Array(7).fill("done"), "running", "done", "failed", "done"]);
    const first = renderHook(() =>
      useLimitedSidebarGroup({ items, selection: null, expanded: true, collapsed: false, policy }),
    );
    expect(first.result.current.visibleItems).toEqual(items);
    first.unmount();
    const remounted = renderHook(() =>
      useLimitedSidebarGroup({ items, selection: null, expanded: true, collapsed: false, policy }),
    );
    expect(remounted.result.current.visibleItems).toEqual(items);
  });

  it("follows effective pending creation, recovery and agent activity without changing Created order", () => {
    const items = entries(Array(12).fill("done"));
    const descriptor = workspace({
      id: "row-12",
      projectId: "project-a",
      projectDisplayName: "Project A",
      name: "Row 12",
    });
    const pending = {
      draftId: "draft",
      serverId: SERVER_ID,
      workspaceId: descriptor.id,
      agentId: null,
      clientMessageId: "message",
      text: "Create",
      timestamp: 1234,
      lifecycle: "active" as const,
    };
    const { result, rerender } = renderHook(
      ({ last }) =>
        useLimitedSidebarGroup({
          items: [...items.slice(0, 11), last],
          selection: null,
          expanded: false,
          collapsed: false,
          policy,
        }),
      { initialProps: { last: items[11] } },
    );
    expect(result.current.visibleItems).toHaveLength(7);
    const creating = createSidebarWorkspaceEntry({
      serverId: SERVER_ID,
      workspace: descriptor,
      pendingCreateAttempts: { draft: pending },
    });
    expect(creating.statusBucket).toBe("running");
    rerender({ last: creating });
    expect(names(result.current.visibleItems)).toEqual([...names(items.slice(0, 7)), "row-12"]);
    const abandoned = createSidebarWorkspaceEntry({
      serverId: SERVER_ID,
      workspace: descriptor,
      pendingCreateAttempts: { draft: { ...pending, lifecycle: "abandoned" } },
    });
    rerender({ last: abandoned });
    expect(result.current.visibleItems).toHaveLength(7);
    rerender({ last: creating });
    for (const status of ["running", "attention", "needs_input", "failed", "done"] as const) {
      const last = createSidebarWorkspaceEntry({
        serverId: SERVER_ID,
        workspace: descriptor,
        workspaceAgentActivity: new Map([
          [descriptor.id, { agentId: "agent", status, enteredAt: null }],
        ]),
      });
      expect(last.statusBucket).toBe(status);
      rerender({ last });
      expect(names(result.current.visibleItems)).toEqual(
        status === "done" ? names(items.slice(0, 7)) : [...names(items.slice(0, 7)), "row-12"],
      );
    }
  });

  it("preserves the twenty-row pinned policy regardless of status", () => {
    const items = entries(Array(21).fill("running"));
    const { result, rerender } = renderHook(
      ({ expanded }) =>
        useLimitedSidebarGroup({ items, selection: null, expanded, collapsed: false }),
      { initialProps: { expanded: false } },
    );
    expect(result.current.visibleItems).toEqual(items.slice(0, 20));
    expect(result.current.canToggle).toBe(true);
    rerender({ expanded: true });
    expect(result.current.visibleItems).toEqual(items);
    rerender({ expanded: false });
    expect(result.current.visibleItems).toHaveLength(20);
  });
});

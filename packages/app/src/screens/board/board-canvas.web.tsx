import { useCallback, useState, type ReactElement, type Ref } from "react";
import { ScrollView, View, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { laneTintStyle, laneTopStyle } from "@/utils/workspace-status-colors";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { BoardCard } from "./board-card";
import {
  BoardColumnHeader,
  CollapsedRail,
  ColumnEmptyBox,
  ProjectStatusGroupView,
  boardCanvasStyles,
} from "./board-canvas-parts";
import {
  partitionProjectColumns,
  stripBoardDraggableDomAttributes,
  type BoardColumn,
  type BoardCanvasHandleAssignment,
} from "./board-canvas.shared";

/**
 * The web board: one column per status or per project, cards draggable between
 * status lanes (plus long-press menu fallback when provided). Project lanes are
 * read-only views, so they opt out of dropping and menu moves.
 */
export function BoardCanvas({
  columns,
  onAssign,
  canAssign,
  renderCardMenu,
}: {
  columns: readonly BoardColumn[];
  onAssign: BoardCanvasHandleAssignment;
  /** False hides the grab affordance for hosts that cannot store assignments. */
  canAssign: (workspace: SidebarWorkspaceEntry) => boolean;
  renderCardMenu?: (workspace: SidebarWorkspaceEntry | null, close: () => void) => ReactElement;
}): ReactElement {
  const [draggingWorkspace, setDraggingWorkspace] = useState<SidebarWorkspaceEntry | null>(null);
  const [menuWorkspace, setMenuWorkspace] = useState<SidebarWorkspaceEntry | null>(null);
  const closeMenu = useCallback(() => setMenuWorkspace(null), []);
  const handleOpenMenu = useCallback(
    (workspace: SidebarWorkspaceEntry) => {
      if (canAssign(workspace)) {
        setMenuWorkspace(workspace);
      }
    },
    [canAssign],
  );
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const handleDragStart = useCallback((event: DragStartEvent) => {
    setDraggingWorkspace((event.active.data.current?.workspace as SidebarWorkspaceEntry) ?? null);
  }, []);
  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setDraggingWorkspace(null);
      const workspace = event.active.data.current?.workspace as SidebarWorkspaceEntry | undefined;
      const statusId = event.over?.data.current?.statusId as string | undefined;
      if (!workspace || !statusId || workspace.userStatus === statusId) return;
      onAssign(workspace, statusId);
    },
    [onAssign],
  );
  const handleDragCancel = useCallback(() => setDraggingWorkspace(null), []);

  // Collapsed lanes are parked together at the end of the row instead of left
  // where they were, so the open lanes stay a solid block.
  const { openColumns, collapsedColumns } = partitionProjectColumns(columns);

  return (
    <>
      <DndContext
        sensors={sensors}
        collisionDetection={pointerWithin}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={[boardCanvasStyles.columnsContent, webStyles.columnsContent]}
          style={boardCanvasStyles.columnsScroll}
          testID="board-columns"
        >
          {openColumns.map((column) => (
            <BoardColumnView
              key={column.key}
              column={column}
              canAssign={canAssign}
              onOpenMenu={column.assignable && renderCardMenu ? handleOpenMenu : undefined}
            />
          ))}
          {collapsedColumns.length > 0 ? (
            <CollapsedRail columns={collapsedColumns} railStyle={webStyles.collapsedRail} />
          ) : null}
        </ScrollView>
        <DragOverlay>
          {draggingWorkspace ? (
            <View style={webStyles.dragOverlay}>
              <BoardCard workspace={draggingWorkspace} dragging />
            </View>
          ) : null}
        </DragOverlay>
      </DndContext>
      {renderCardMenu?.(menuWorkspace, closeMenu) ?? null}
    </>
  );
}

function BoardColumnView({
  column,
  canAssign,
  onOpenMenu,
}: {
  column: BoardColumn;
  canAssign: (workspace: SidebarWorkspaceEntry) => boolean;
  onOpenMenu?: (workspace: SidebarWorkspaceEntry) => void;
}): ReactElement {
  const { setNodeRef, isOver } = useDroppable({
    id: `board-column-${column.key}`,
    disabled: !column.assignable,
    data: { statusId: column.status?.id },
  });
  const laneStyle = column.status
    ? [laneTopStyle(column.status.color), isOver && laneTintStyle(column.status.color)]
    : isOver && webStyles.columnOver;

  return (
    <View
      ref={setNodeRef as unknown as Ref<View>}
      style={[
        boardCanvasStyles.column,
        webStyles.column,
        laneStyle,
        isOver && webStyles.columnOver,
      ]}
      testID={`board-column-${column.key}`}
    >
      <BoardColumnHeader column={column} />
      <ScrollView
        style={boardCanvasStyles.columnScroll}
        contentContainerStyle={boardCanvasStyles.columnScrollContent}
        showsVerticalScrollIndicator={false}
      >
        {column.groups
          ? column.groups.map((group) => (
              <ProjectStatusGroupView key={group.key} group={group}>
                {renderCards(group.workspaces, column, canAssign, onOpenMenu)}
              </ProjectStatusGroupView>
            ))
          : renderCards(column.workspaces, column, canAssign, onOpenMenu)}
      </ScrollView>
    </View>
  );
}

function renderCards(
  workspaces: readonly SidebarWorkspaceEntry[],
  column: BoardColumn,
  canAssign: (workspace: SidebarWorkspaceEntry) => boolean,
  onOpenMenu?: (workspace: SidebarWorkspaceEntry) => void,
): ReactElement {
  if (workspaces.length === 0) {
    return <ColumnEmptyBox />;
  }
  return (
    <>
      {workspaces.map((workspace) =>
        column.assignable && canAssign(workspace) ? (
          <DraggableBoardCard
            key={workspace.workspaceKey}
            workspace={workspace}
            onOpenMenu={onOpenMenu}
          />
        ) : (
          <BoardCard key={workspace.workspaceKey} workspace={workspace} onOpenMenu={onOpenMenu} />
        ),
      )}
    </>
  );
}

function DraggableBoardCard({
  workspace,
  onOpenMenu,
}: {
  workspace: SidebarWorkspaceEntry;
  onOpenMenu?: (workspace: SidebarWorkspaceEntry) => void;
}): ReactElement {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `board-card-${workspace.workspaceKey}`,
    data: { workspace },
  });
  const domAttributes = stripBoardDraggableDomAttributes(attributes);
  return (
    <View
      {...domAttributes}
      ref={setNodeRef as unknown as Ref<View>}
      {...listeners}
      style={[webStyles.draggable, GRAB_CURSOR, isDragging && webStyles.draggableActive]}
    >
      <BoardCard workspace={workspace} onOpenMenu={onOpenMenu} />
    </View>
  );
}

// Module-level: a stable object for the web-only grab cursor, so the style
// array never hands react-native-web a fresh reference per render.
const GRAB_CURSOR = { cursor: "grab" } as unknown as ViewStyle;

const webStyles = StyleSheet.create((theme) => ({
  // Full-height lanes: the content box owns the ScrollView's height, so an empty
  // lane still reads as a lane rather than a floating header.
  columnsContent: {
    height: "100%",
  },
  column: {
    width: 288,
  },
  columnOver: {
    borderColor: theme.colors.ring,
  },
  collapsedRail: {
    maxHeight: "100%",
  },
  draggable: {
    opacity: 1,
  },
  draggableActive: {
    opacity: 0.35,
  },
  dragOverlay: {
    width: 272,
  },
}));

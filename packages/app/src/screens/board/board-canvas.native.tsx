import { useCallback, useState, type ReactElement } from "react";
import { ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { laneTopStyle } from "@/utils/workspace-status-colors";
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
  type BoardColumn,
  type BoardCanvasHandleAssignment,
} from "./board-canvas.shared";

/**
 * The native board: the same columns and cards, without drag. Native DnD has no
 * kanban rails here yet, so a long-press opens the move-to-status menu instead —
 * the assignment is the verb; the gesture is just how this platform says it.
 * Project lanes are read-only, so their cards have no move menu at all.
 */
export function BoardCanvas({
  columns,
  onAssign: _onAssign,
  canAssign,
  renderCardMenu,
}: {
  columns: readonly BoardColumn[];
  onAssign: BoardCanvasHandleAssignment;
  canAssign: (workspace: SidebarWorkspaceEntry) => boolean;
  /** Long-pressed card for the move menu; null dismisses. */
  renderCardMenu: (workspace: SidebarWorkspaceEntry | null, close: () => void) => ReactElement;
}): ReactElement {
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

  // Collapsed lanes are parked together at the end of the row instead of left
  // where they were, so the open lanes stay a solid block.
  const { openColumns, collapsedColumns } = partitionProjectColumns(columns);

  return (
    <>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={boardCanvasStyles.columnsContent}
        style={boardCanvasStyles.columnsScroll}
        testID="board-columns"
      >
        {openColumns.map((column) => (
          <NativeBoardColumn
            key={column.key}
            column={column}
            onOpenMenu={column.assignable ? handleOpenMenu : undefined}
          />
        ))}
        {collapsedColumns.length > 0 ? <CollapsedRail columns={collapsedColumns} /> : null}
      </ScrollView>
      {renderCardMenu(menuWorkspace, closeMenu)}
    </>
  );
}

function NativeBoardColumn({
  column,
  onOpenMenu,
}: {
  column: BoardColumn;
  /** Omitted on read-only lanes, where there is no status to move a card to. */
  onOpenMenu?: (workspace: SidebarWorkspaceEntry) => void;
}): ReactElement {
  return (
    <View
      style={[
        boardCanvasStyles.column,
        nativeStyles.column,
        column.status ? laneTopStyle(column.status.color) : undefined,
      ]}
      testID={`board-column-${column.key}`}
    >
      <BoardColumnHeader column={column} />
      <ScrollView
        style={boardCanvasStyles.columnScroll}
        contentContainerStyle={boardCanvasStyles.columnScrollContent}
        showsVerticalScrollIndicator={false}
        nestedScrollEnabled
      >
        {column.groups
          ? column.groups.map((group) => (
              <ProjectStatusGroupView key={group.key} group={group}>
                {renderCards(group.workspaces, onOpenMenu)}
              </ProjectStatusGroupView>
            ))
          : renderCards(column.workspaces, onOpenMenu)}
      </ScrollView>
    </View>
  );
}

function renderCards(
  workspaces: readonly SidebarWorkspaceEntry[],
  onOpenMenu?: (workspace: SidebarWorkspaceEntry) => void,
): ReactElement {
  if (workspaces.length === 0) {
    return <ColumnEmptyBox />;
  }
  return (
    <>
      {workspaces.map((workspace) => (
        <BoardCard key={workspace.workspaceKey} workspace={workspace} onOpenMenu={onOpenMenu} />
      ))}
    </>
  );
}

const nativeStyles = StyleSheet.create(() => ({
  column: {
    width: 272,
    maxHeight: "100%",
  },
}));

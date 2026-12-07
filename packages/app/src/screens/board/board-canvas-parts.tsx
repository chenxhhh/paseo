import type { ReactElement, ReactNode } from "react";
import { Text, View } from "react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import ChevronLeft from "lucide-react-native/icons/chevron-left";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import ChevronsRight from "lucide-react-native/icons/chevrons-right";
import { laneTintStyle, statusDotStyle } from "@/utils/workspace-status-colors";
import type { BoardColumn, BoardColumnGroup } from "./board-canvas.shared";

// The collapse chevrons sit on a lane header whose tint shifts per lane, so they
// read a plain muted grey rather than a lane color they would rarely match.
export const MUTED_ICON_COLOR = "#8b8b8b" as const;

// A collapsed lane is 44px wide, so its label runs top-to-bottom: one character
// per line, wrapped in the newline the Text needs to stack them.
export function verticalLabel(label: string): string {
  return [...label].join("\n");
}

/**
 * The rail at the end of the row: every folded project, side by side.
 *
 * Folding is not a reordering, so these stay in project order and expanding one
 * hands it back to `openColumns` — which is why a lane you unfold reappears in
 * its old place rather than at the end of the board.
 */
export function CollapsedRail({
  columns,
  railStyle,
}: {
  columns: readonly BoardColumn[];
  railStyle?: object;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <View style={[boardCanvasStyles.collapsedRail, railStyle]} testID="board-collapsed-rail">
      <View style={boardCanvasStyles.collapsedRailHeader}>
        <ChevronsRight size={14} color={MUTED_ICON_COLOR} />
        <Text style={boardCanvasStyles.collapsedRailTitle} numberOfLines={1}>
          {t("workspaceStatus.board.collapsedRail", { count: columns.length })}
        </Text>
      </View>
      <View style={boardCanvasStyles.collapsedRailItems}>
        {columns.map((column) => (
          <PressHighlight
            key={column.key}
            onPress={column.onToggleCollapsed}
            accessibilityRole="button"
            accessibilityLabel={t("workspaceStatus.board.expandColumn", { name: column.label })}
            style={boardCanvasStyles.collapsedLane}
            testID={`board-column-${column.key}`}
          >
            <ChevronRight size={14} color={MUTED_ICON_COLOR} />
            <Text style={boardCanvasStyles.collapsedLabel} numberOfLines={6}>
              {verticalLabel(column.label)}
            </Text>
            <View style={boardCanvasStyles.collapsedCountWrap}>
              <Text style={boardCanvasStyles.columnHeaderCount}>{column.workspaces.length}</Text>
            </View>
          </PressHighlight>
        ))}
      </View>
    </View>
  );
}

export function BoardColumnHeader({ column }: { column: BoardColumn }): ReactElement {
  const { t } = useTranslation();
  return (
    <View
      style={[
        boardCanvasStyles.columnHeader,
        column.status ? laneTintStyle(column.status.color) : undefined,
      ]}
    >
      {column.onToggleCollapsed ? (
        <PressHighlight
          onPress={column.onToggleCollapsed}
          hitSlop={4}
          accessibilityRole="button"
          accessibilityLabel={t("workspaceStatus.board.collapseColumn", { name: column.label })}
          testID={`board-column-collapse-${column.key}`}
        >
          <ChevronLeft size={16} color={MUTED_ICON_COLOR} />
        </PressHighlight>
      ) : null}
      {column.status ? (
        <View style={boardCanvasStyles.columnHeaderDotWrap}>
          <View style={[boardCanvasStyles.columnHeaderDot, statusDotStyle(column.status.color)]} />
        </View>
      ) : null}
      <Text style={boardCanvasStyles.columnHeaderLabel} numberOfLines={1}>
        {column.label}
      </Text>
      <View style={boardCanvasStyles.columnHeaderCountWrap}>
        <Text style={boardCanvasStyles.columnHeaderCount}>{column.workspaces.length}</Text>
      </View>
    </View>
  );
}

/** A status section inside a project lane: a small header, then that status's cards. */
export function ProjectStatusGroupView({
  group,
  children,
}: {
  group: BoardColumnGroup;
  children: ReactNode;
}): ReactElement {
  return (
    <View style={boardCanvasStyles.group}>
      <View style={boardCanvasStyles.groupHeader}>
        {group.status ? (
          <View style={boardCanvasStyles.groupHeaderDotWrap}>
            <View style={[boardCanvasStyles.columnHeaderDot, statusDotStyle(group.status.color)]} />
          </View>
        ) : null}
        <Text style={boardCanvasStyles.groupHeaderLabel} numberOfLines={1}>
          {group.label}
        </Text>
        <Text style={boardCanvasStyles.groupHeaderCount}>{group.workspaces.length}</Text>
      </View>
      {children}
    </View>
  );
}

export function ColumnEmptyBox(): ReactElement {
  const { t } = useTranslation();
  return (
    <View style={boardCanvasStyles.columnEmptyBox}>
      <Text style={boardCanvasStyles.columnEmptyText}>{t("workspaceStatus.board.emptyLane")}</Text>
    </View>
  );
}

export const boardCanvasStyles = StyleSheet.create((theme) => ({
  columnsScroll: {
    flex: 1,
    minWidth: 0,
  },
  columnsContent: {
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[3],
    paddingBottom: theme.spacing[2],
    alignItems: "stretch",
  },
  column: {
    flexShrink: 0,
    flexDirection: "column",
    borderRadius: theme.borderRadius.xl,
    backgroundColor: theme.colors.surfaceSidebar,
    borderWidth: 1,
    borderTopWidth: 2,
    borderColor: theme.colors.border,
    overflow: "hidden",
  },
  columnHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1.5],
    minHeight: 36,
  },
  columnHeaderDotWrap: {
    width: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  columnHeaderDot: {
    width: 8,
    height: 8,
    borderRadius: theme.borderRadius.full,
  },
  columnHeaderLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    flexShrink: 1,
    flexGrow: 1,
    minWidth: 0,
  },
  columnHeaderCountWrap: {
    minWidth: 22,
    height: 20,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    overflow: "hidden",
  },
  columnHeaderCount: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 18,
  },
  // The folded lanes live in one rail at the end of the row. Grouping them keeps
  // the open lanes a solid block and makes "the ones I set aside" a single
  // place to look, instead of narrow rails scattered between wide columns.
  collapsedRail: {
    flexDirection: "column",
    alignItems: "flex-start",
    flexShrink: 0,
    borderRadius: theme.borderRadius.xl,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[2],
    gap: theme.spacing[2],
  },
  collapsedRailHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    flexShrink: 0,
  },
  collapsedRailTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  collapsedRailItems: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: theme.spacing[2],
    minHeight: 0,
    flexShrink: 1,
  },
  collapsedLane: {
    width: 40,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "flex-start",
    gap: theme.spacing[1.5],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surfaceSidebar,
  },
  collapsedLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    flexShrink: 1,
    minWidth: 0,
    textAlign: "center",
  },
  collapsedCountWrap: {
    minWidth: 20,
    height: 18,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 4,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    overflow: "hidden",
  },
  group: {
    gap: theme.spacing[2],
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[1],
    paddingTop: theme.spacing[0.5],
  },
  groupHeaderDotWrap: {
    width: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  groupHeaderLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    letterSpacing: 0.3,
    flexShrink: 1,
    flexGrow: 1,
    minWidth: 0,
  },
  groupHeaderCount: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  columnScroll: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  columnScrollContent: {
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingTop: theme.spacing[1],
    paddingBottom: theme.spacing[2],
  },
  columnEmptyBox: {
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    paddingVertical: theme.spacing[4],
    alignItems: "center",
  },
  columnEmptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));

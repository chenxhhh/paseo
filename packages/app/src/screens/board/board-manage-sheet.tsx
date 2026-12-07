import { useCallback, useMemo, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import ArrowRight from "lucide-react-native/icons/arrow-right";
import Check from "lucide-react-native/icons/check";
import Pencil from "lucide-react-native/icons/pencil";
import Plus from "lucide-react-native/icons/plus";
import Trash2 from "lucide-react-native/icons/trash";
import type { WorkspaceLabelColor } from "@getpaseo/protocol/workspace-labels";
import type { Theme } from "@/styles/theme";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { AdaptiveRenameModal } from "@/components/rename-modal";
import { Button } from "@/components/ui/button";
import { WorkspaceLabelSwatchRow } from "@/workspace-labels/swatch";
import { useWorkspaceStatusStore } from "@/stores/workspace-status-store";
import {
  MAX_STATUS_LABEL_LENGTH,
  resolveStatusRemovalReassignment,
  type WorkspaceStatusDefinition,
} from "@/utils/workspace-statuses";
import { validateWorkspaceStatusLabel } from "./board-canvas.shared";

const ThemedPencil = withUnistyles(Pencil);

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * The board's column manager: the status catalog as one sheet. Rename, recolour,
 * reorder, retire, add. Retiring a column reassigns its workspaces to the
 * neighbour that takes its place — the caller commits those, the sheet decides.
 */
export function BoardManageSheet({
  open,
  onClose,
  onRetire,
}: {
  open: boolean;
  onClose: () => void;
  /** Commits the reassignment of every workspace on the retired status. */
  onRetire: (
    retiredStatusId: string,
    reassignToStatusId: string,
    statusesBeforeRemoval: readonly WorkspaceStatusDefinition[],
  ) => void;
}): ReactElement {
  const { t } = useTranslation();
  const statuses = useWorkspaceStatusStore((state) => state.statuses);
  const addStatus = useWorkspaceStatusStore((state) => state.addStatus);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const closeRenaming = useCallback(() => setRenamingId(null), []);
  const submitRenaming = useCallback(
    (value: string) => {
      if (!renamingId) return;
      useWorkspaceStatusStore.getState().renameStatus(renamingId, value);
    },
    [renamingId],
  );
  const validateRename = useCallback(
    (value: string) =>
      validateWorkspaceStatusLabel({
        value,
        statuses,
        excludeId: renamingId ?? undefined,
        duplicateError: t("workspaceStatus.manage.duplicateName"),
      }),
    [renamingId, statuses, t],
  );
  const openCreating = useCallback(() => setCreating(true), []);
  const closeCreating = useCallback(() => setCreating(false), []);
  const submitCreating = useCallback(
    (value: string) => {
      addStatus(value);
      setCreating(false);
    },
    [addStatus],
  );
  const validateCreate = useCallback(
    (value: string) =>
      validateWorkspaceStatusLabel({
        value,
        statuses,
        duplicateError: t("workspaceStatus.manage.duplicateName"),
      }),
    [statuses, t],
  );
  const removeStatus = useCallback(
    (statusId: string) => {
      const statusesBeforeRemoval = statuses;
      const { reassignTo } = resolveStatusRemovalReassignment({
        removedStatusId: statusId,
        statuses: statusesBeforeRemoval,
      });
      useWorkspaceStatusStore.getState().removeStatus(statusId);
      onRetire(statusId, reassignTo, statusesBeforeRemoval);
    },
    [onRetire, statuses],
  );

  const sheetHeader = useMemo<SheetHeader>(
    () => ({ title: t("workspaceStatus.manage.title") }),
    [t],
  );

  return (
    <>
      <AdaptiveModalSheet
        visible={open}
        onClose={onClose}
        desktopMaxWidth={480}
        header={sheetHeader}
      >
        <View style={styles.sheetBody} testID="board-manage-sheet">
          {statuses.map((status, index) => (
            <ManageStatusRow
              key={status.id}
              status={status}
              index={index}
              isLast={index === statuses.length - 1}
              canRemove={statuses.length > 1}
              onStartRename={setRenamingId}
              onRemove={removeStatus}
            />
          ))}
          <Button
            variant="outline"
            leftIcon={Plus}
            onPress={openCreating}
            testID="board-manage-add"
          >
            {t("workspaceStatus.manage.add")}
          </Button>
          <Button variant="default" leftIcon={Check} onPress={onClose} testID="board-manage-done">
            {t("workspaceStatus.manage.done")}
          </Button>
        </View>
      </AdaptiveModalSheet>
      <AdaptiveRenameModal
        visible={renamingId !== null}
        title={t("workspaceStatus.manage.renameTitle")}
        initialValue={statuses.find((status) => status.id === renamingId)?.label ?? ""}
        maxLength={MAX_STATUS_LABEL_LENGTH}
        validate={validateRename}
        onClose={closeRenaming}
        onSubmit={submitRenaming}
        testID={
          renamingId ? `board-manage-rename-modal-${renamingId}` : "board-manage-rename-modal"
        }
      />
      <AdaptiveRenameModal
        visible={creating}
        title={t("workspaceStatus.manage.addTitle")}
        initialValue=""
        placeholder={t("workspaceStatus.manage.namePlaceholder")}
        submitLabel={t("workspaceLabels.createConfirm")}
        maxLength={MAX_STATUS_LABEL_LENGTH}
        validate={validateCreate}
        onClose={closeCreating}
        onSubmit={submitCreating}
        testID="board-manage-create-modal"
      />
    </>
  );
}

function ManageStatusRow({
  status,
  index,
  isLast,
  canRemove,
  onStartRename,
  onRemove,
}: {
  status: WorkspaceStatusDefinition;
  index: number;
  isLast: boolean;
  canRemove: boolean;
  onStartRename: (statusId: string) => void;
  onRemove: (statusId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const moveStatus = useWorkspaceStatusStore((state) => state.moveStatus);
  const setStatusColor = useWorkspaceStatusStore((state) => state.setStatusColor);

  const openRenaming = useCallback(() => onStartRename(status.id), [onStartRename, status.id]);
  const changeColor = useCallback(
    (color: WorkspaceLabelColor) => setStatusColor(status.id, color),
    [setStatusColor, status.id],
  );
  const moveLeft = useCallback(() => moveStatus(status.id, -1), [moveStatus, status.id]);
  const moveRight = useCallback(() => moveStatus(status.id, 1), [moveStatus, status.id]);
  const remove = useCallback(() => onRemove(status.id), [onRemove, status.id]);

  return (
    <View style={styles.statusRow}>
      <View style={styles.statusRowMain}>
        <PressHighlight
          style={styles.statusNameButton}
          onPress={openRenaming}
          testID={`board-manage-rename-${status.id}`}
        >
          <Text style={styles.statusName} numberOfLines={1}>
            {status.label}
          </Text>
          <ThemedPencil size={12} uniProps={mutedIconMapping} />
        </PressHighlight>
        <WorkspaceLabelSwatchRow
          value={status.color}
          onChange={changeColor}
          testID={`board-manage-colors-${status.id}`}
        />
      </View>
      <View style={styles.statusRowActions}>
        <Button
          variant="ghost"
          size="sm"
          leftIcon={ArrowLeft}
          disabled={index === 0}
          onPress={moveLeft}
          accessibilityLabel={t("workspaceStatus.manage.moveLeft")}
          testID={`board-manage-left-${status.id}`}
        />
        <Button
          variant="ghost"
          size="sm"
          leftIcon={ArrowRight}
          disabled={isLast}
          onPress={moveRight}
          accessibilityLabel={t("workspaceStatus.manage.moveRight")}
          testID={`board-manage-right-${status.id}`}
        />
        <Button
          variant="ghost"
          size="sm"
          leftIcon={Trash2}
          disabled={!canRemove}
          onPress={remove}
          accessibilityLabel={t("workspaceStatus.manage.remove")}
          testID={`board-manage-remove-${status.id}`}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  sheetBody: {
    gap: theme.spacing[2],
    paddingBottom: theme.spacing[3],
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  statusRowMain: {
    flexDirection: "column",
    gap: theme.spacing[1.5],
    flexShrink: 1,
    minWidth: 0,
  },
  statusNameButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  statusName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    flexShrink: 1,
    minWidth: 0,
  },
  statusRowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
}));

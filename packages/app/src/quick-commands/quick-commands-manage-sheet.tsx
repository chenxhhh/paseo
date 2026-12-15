import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Text, View } from "react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import FolderOpen from "lucide-react-native/icons/folder-open";
import Globe from "lucide-react-native/icons/globe";
import Zap from "lucide-react-native/icons/zap";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { FormTextInput } from "@/components/ui/form-field";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { settingsStyles } from "@/styles/settings";
import type { Theme } from "@/styles/theme";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  MAX_QUICK_COMMANDS,
  MAX_QUICK_COMMAND_LABEL_LENGTH,
  MAX_QUICK_COMMAND_PROMPT_LENGTH,
  canAddQuickCommand,
  createQuickCommandId,
  quickCommandPromptPreview,
  normalizeQuickCommand,
  type QuickCommand,
  type QuickCommandScope,
} from "./model";

const ThemedZap = withUnistyles(Zap);
const ThemedGlobe = withUnistyles(Globe);
const ThemedFolderOpen = withUnistyles(FolderOpen);

const iconForegroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

interface QuickCommandsManageSheetProps {
  visible: boolean;
  /** Whether an opening sheet starts in the list or straight in the new-command editor. */
  initialMode: "list" | "new";
  onClose: () => void;
  /** Project the composer belongs to; null means no project context. */
  projectId: string | null;
  projectName: string | null;
  allCommands: readonly QuickCommand[];
  onUpsert: (command: QuickCommand) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
}

function newCommand(projectId: string | null): QuickCommand {
  return {
    id: createQuickCommandId(),
    label: "",
    prompt: "",
    scope: projectId ? { type: "project", projectId } : { type: "global" },
  };
}

export function QuickCommandsManageSheet({
  visible,
  initialMode,
  onClose,
  projectId,
  projectName,
  allCommands,
  onUpsert,
  onRemove,
}: QuickCommandsManageSheetProps) {
  const { t } = useTranslation();
  const [editor, setEditor] = useState<QuickCommand | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const wasVisible = useRef(false);
  const saved = allCommands.find((command) => command.id === editor?.id);

  const openEditor = useCallback((command: QuickCommand | null) => {
    setError(null);
    setEditor(command);
  }, []);
  const openNew = useCallback(() => openEditor(newCommand(projectId)), [openEditor, projectId]);
  const closeEditor = useCallback(() => openEditor(null), [openEditor]);

  // Keep the draft through the exit animation. Reset only on the next open.
  useEffect(() => {
    const opening = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (opening) openEditor(initialMode === "new" ? newCommand(projectId) : null);
  }, [initialMode, projectId, visible, openEditor]);

  const changeLabel = useCallback((label: string) => {
    setEditor((current) => current && { ...current, label });
  }, []);
  const changePrompt = useCallback((prompt: string) => {
    setEditor((current) => current && { ...current, prompt });
  }, []);
  const changeScope = useCallback(
    (value: string) => {
      if (!projectId) return;
      const scope: QuickCommandScope =
        value === "project" ? { type: "project", projectId } : { type: "global" };
      setEditor((current) => current && { ...current, scope });
    },
    [projectId],
  );

  const persist = useCallback(
    async (write: () => Promise<void>) => {
      setPending(true);
      try {
        await write();
        closeEditor();
      } catch {
        setError(t("common.errors.unableToSave"));
      } finally {
        setPending(false);
      }
    },
    [closeEditor, t],
  );

  const handleSave = useCallback(() => {
    if (!editor || pending) return;
    if (!saved && !canAddQuickCommand(allCommands)) {
      setError(t("composer.quickCommands.limitReached", { max: MAX_QUICK_COMMANDS }));
      return;
    }
    const command = normalizeQuickCommand(editor);
    if (!command) {
      setError(
        editor.label.trim()
          ? t("composer.quickCommands.promptRequired")
          : t("composer.quickCommands.labelRequired"),
      );
      return;
    }
    void persist(() => onUpsert(command));
  }, [allCommands, editor, saved, pending, persist, onUpsert, t]);

  const handleDelete = useCallback(async () => {
    if (!saved || pending) return;
    const confirmed = await confirmDialog({
      title: t("composer.quickCommands.deleteTitle"),
      message: t("composer.quickCommands.deleteMessage", { label: saved.label }),
      confirmLabel: t("composer.quickCommands.delete"),
      destructive: true,
    });
    if (confirmed) await persist(() => onRemove(saved.id));
  }, [saved, pending, persist, onRemove, t]);

  const scopeValue = editor?.scope.type ?? "global";
  const headerTitle = resolveHeaderTitle(editor, saved, t);
  const header = useMemo<SheetHeader>(() => ({ title: headerTitle }), [headerTitle]);

  const footer = useMemo(() => {
    if (editor === null) {
      return (
        <Button
          style={styles.footerButton}
          variant="default"
          onPress={openNew}
          testID="quick-commands-add"
        >
          {t("composer.quickCommands.add")}
        </Button>
      );
    }
    return (
      <View style={styles.footerRow}>
        <Button
          style={styles.footerButton}
          variant="secondary"
          onPress={closeEditor}
          disabled={pending}
          testID="quick-commands-cancel"
        >
          {t("common.actions.cancel")}
        </Button>
        <Button
          style={styles.footerButton}
          variant="default"
          onPress={handleSave}
          disabled={pending}
          testID="quick-commands-save"
        >
          {t("composer.quickCommands.save")}
        </Button>
      </View>
    );
  }, [closeEditor, editor, handleSave, openNew, pending, t]);

  const scopeHintText = resolveScopeHint(scopeValue, projectName, t);

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      footer={footer}
      testID="quick-commands-manage-sheet"
    >
      {editor === null ? (
        <View style={settingsStyles.card} testID="quick-commands-list">
          {allCommands.length === 0 ? (
            <View style={styles.emptyState}>
              <View style={styles.iconChip}>
                <ThemedZap size={15} uniProps={iconForegroundMutedMapping} />
              </View>
              <Text style={styles.emptyText}>{t("composer.quickCommands.emptyManage")}</Text>
            </View>
          ) : (
            allCommands.map((command, index) => (
              <CommandRow
                key={command.id}
                command={command}
                currentProjectId={projectId}
                projectName={projectName}
                withBorder={index > 0}
                onPress={openEditor}
              />
            ))
          )}
        </View>
      ) : (
        <View>
          <SettingsSection title={t("composer.quickCommands.labelLabel")}>
            <FormTextInput
              key={`label-${editor.id}`}
              initialValue={editor.label}
              onChangeText={changeLabel}
              editable={!pending}
              placeholder={t("composer.quickCommands.labelPlaceholder")}
              maxLength={MAX_QUICK_COMMAND_LABEL_LENGTH}
              accessibilityLabel={t("composer.quickCommands.labelLabel")}
              testID="quick-commands-label-input"
            />
          </SettingsSection>
          <SettingsSection title={t("composer.quickCommands.promptLabel")}>
            <FormTextInput
              key={`prompt-${editor.id}`}
              initialValue={editor.prompt}
              onChangeText={changePrompt}
              editable={!pending}
              placeholder={t("composer.quickCommands.promptPlaceholder")}
              maxLength={MAX_QUICK_COMMAND_PROMPT_LENGTH}
              multiline
              accessibilityLabel={t("composer.quickCommands.promptLabel")}
              testID="quick-commands-prompt-input"
            />
          </SettingsSection>
          {projectId !== null &&
          (editor.scope.type === "global" || editor.scope.projectId === projectId) ? (
            <SettingsSection title={t("composer.quickCommands.scopeLabel")}>
              <SegmentedControl
                options={[
                  {
                    value: "project",
                    label: t("composer.quickCommands.scopeProject"),
                    disabled: pending,
                  },
                  {
                    value: "global",
                    label: t("composer.quickCommands.scopeGlobal"),
                    disabled: pending,
                  },
                ]}
                value={scopeValue}
                onValueChange={changeScope}
                testID="quick-commands-scope"
              />
              <View style={styles.scopePreviewRow}>
                <ScopeBadge
                  scope={editor.scope}
                  currentProjectId={projectId}
                  projectName={projectName}
                />
                <Text style={styles.scopeHint}>{scopeHintText}</Text>
              </View>
            </SettingsSection>
          ) : null}
          {saved ? (
            <Button
              variant="destructive"
              onPress={handleDelete}
              disabled={pending}
              testID="quick-commands-delete"
            >
              {t("composer.quickCommands.delete")}
            </Button>
          ) : null}
          {error !== null ? <Text style={settingsStyles.rowError}>{error}</Text> : null}
        </View>
      )}
    </AdaptiveModalSheet>
  );
}

function resolveHeaderTitle(
  editor: QuickCommand | null,
  saved: QuickCommand | undefined,
  t: TFunction,
): string {
  if (editor === null) return t("composer.quickCommands.sheetTitle");
  if (!saved) return t("composer.quickCommands.newCommand");
  return t("composer.quickCommands.editCommand");
}

function resolveScopeHint(scopeValue: string, projectName: string | null, t: TFunction): string {
  if (scopeValue === "project") {
    return t("composer.quickCommands.scopeProjectHint", {
      project: projectName ?? t("composer.quickCommands.scopeProjectFallback"),
    });
  }
  return t("composer.quickCommands.scopeGlobalHint");
}

function ScopeBadge({
  scope,
  currentProjectId,
  projectName,
}: {
  scope: QuickCommandScope;
  currentProjectId: string | null;
  projectName: string | null;
}) {
  const { t } = useTranslation();
  const isGlobal = scope.type === "global";
  const leadingIcon = useMemo(
    () =>
      isGlobal ? (
        <ThemedGlobe size={11} uniProps={iconForegroundMutedMapping} />
      ) : (
        <ThemedFolderOpen size={11} uniProps={iconForegroundMutedMapping} />
      ),
    [isGlobal],
  );
  let label: string;
  if (isGlobal) {
    label = t("composer.quickCommands.sectionGlobal");
  } else if (scope.projectId === currentProjectId) {
    label = projectName ?? t("composer.quickCommands.sectionProject");
  } else {
    label = scope.projectId;
  }
  return (
    <View style={styles.scopeBadge}>
      {leadingIcon}
      <Text style={styles.scopeBadgeText} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

function CommandRow({
  command,
  currentProjectId,
  projectName,
  withBorder,
  onPress,
}: {
  command: QuickCommand;
  currentProjectId: string | null;
  projectName: string | null;
  withBorder: boolean;
  onPress: (command: QuickCommand) => void;
}) {
  const handlePress = useCallback(() => onPress(command), [command, onPress]);
  const rowStyle = useCallback(
    ({ hovered, pressed }: PressableStateCallbackType) => [
      styles.row,
      withBorder ? styles.rowBorder : null,
      hovered && !pressed ? styles.rowHovered : null,
      pressed ? styles.rowPressed : null,
    ],
    [withBorder],
  );
  return (
    <PressHighlight
      style={rowStyle}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={command.label}
      testID={`quick-commands-row-${command.id}`}
    >
      <View style={styles.iconChip}>
        <ThemedZap size={15} uniProps={iconForegroundMutedMapping} />
      </View>
      <View style={styles.rowContent}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {command.label}
        </Text>
        <Text style={styles.rowHint} numberOfLines={1}>
          {quickCommandPromptPreview(command.prompt)}
        </Text>
      </View>
      <ScopeBadge
        scope={command.scope}
        currentProjectId={currentProjectId}
        projectName={projectName}
      />
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingVertical: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
  },
  rowBorder: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  rowHovered: {
    backgroundColor: theme.colors.surface2,
  },
  rowPressed: {
    backgroundColor: theme.colors.surface0,
  },
  rowContent: {
    flex: 1,
    minWidth: 0,
  },
  rowTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  rowHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[1],
  },
  iconChip: {
    width: 30,
    height: 30,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  scopeBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingVertical: 2,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    maxWidth: 140,
  },
  scopeBadgeText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  scopePreviewRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginTop: theme.spacing[2],
    flexWrap: "wrap",
  },
  scopeHint: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  emptyState: {
    alignItems: "center",
    gap: theme.spacing[3],
    paddingVertical: theme.spacing[8],
    paddingHorizontal: theme.spacing[4],
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  footerRow: {
    flex: 1,
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  footerButton: {
    flex: 1,
  },
}));

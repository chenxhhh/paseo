import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ListPlus from "lucide-react-native/icons/list-plus";
import Settings2 from "lucide-react-native/icons/settings-2";
import Zap from "lucide-react-native/icons/zap";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuHint,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  controlSizingForLayout,
  toolbarGlyphsFor,
  toolbarGlyphTone,
  toolbarSlot,
} from "@/components/ui/control-geometry";
import { useComposerLocked } from "@/composer/session";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { ComposerToolbarGlyph } from "@/composer/agent-controls/glyph";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { Theme } from "@/styles/theme";
import { useQuickCommands } from "./use-quick-commands";
import { QuickCommandsManageSheet } from "./quick-commands-manage-sheet";
import { quickCommandPromptPreview, type QuickCommand } from "./model";

const ThemedZap = withUnistyles(Zap);
const ThemedListPlus = withUnistyles(ListPlus);
const ThemedSettings2 = withUnistyles(Settings2);

const iconForegroundMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const iconForegroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

interface QuickCommandsButtonProps {
  serverId: string;
  workspaceId: string | null;
  onInsert: (prompt: string) => void;
}

export function QuickCommandsButton({ serverId, workspaceId, onInsert }: QuickCommandsButtonProps) {
  const { t } = useTranslation();
  const disabled = useComposerLocked();
  const project = useWorkspaceFields(serverId, workspaceId, (workspace) => ({
    id: workspace.projectId,
    name: workspace.projectCustomName ?? workspace.projectDisplayName,
  }));
  const projectId = project?.id ?? null;
  const { projectCommands, globalCommands, allCommands, upsert, remove } =
    useQuickCommands(projectId);
  const [manageSheet, setManageSheet] = useState<"closed" | "list" | "new">("closed");
  const handleNew = useCallback(() => setManageSheet("new"), []);
  const handleManage = useCallback(() => setManageSheet("list"), []);
  const handleSheetClose = useCallback(() => setManageSheet("closed"), []);

  const isCompactFormFactor = useIsCompactFormFactor();
  const toolbarGlyph = toolbarGlyphsFor(controlSizingForLayout(isCompactFormFactor)).icon;
  const triggerLabel = t("composer.quickCommands.trigger");
  const triggerStyle = useCallback(
    ({ hovered }: { hovered?: boolean }) => [
      styles.trigger,
      Boolean(hovered) && styles.triggerHovered,
      disabled && styles.triggerDisabled,
    ],
    [disabled],
  );
  const renderTriggerIcon = useCallback(
    ({ hovered }: { hovered?: boolean }) => {
      const tone = toolbarGlyphTone(toolbarGlyph, Boolean(hovered));
      const colorMapping =
        tone === "foreground" ? iconForegroundMapping : iconForegroundMutedMapping;
      return (
        <ComposerToolbarGlyph role="icon">
          <ThemedZap
            size={toolbarGlyph.size}
            strokeWidth={toolbarGlyph.strokeWidth}
            uniProps={colorMapping}
          />
        </ComposerToolbarGlyph>
      );
    },
    [toolbarGlyph],
  );

  const newListIcon = useMemo(
    () => <ThemedListPlus size={16} uniProps={iconForegroundMutedMapping} />,
    [],
  );
  const newManageIcon = useMemo(
    () => <ThemedSettings2 size={16} uniProps={iconForegroundMutedMapping} />,
    [],
  );

  return (
    <>
      <DropdownMenu compactMode="sheet">
        <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger
              disabled={disabled}
              accessibilityLabel={triggerLabel}
              accessibilityRole="button"
              testID="composer-quick-commands-button"
              style={triggerStyle}
            >
              {renderTriggerIcon}
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" align="center" offset={8}>
            <Text style={styles.tooltipText}>{triggerLabel}</Text>
          </TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          side="top"
          align="start"
          offset={8}
          minWidth={280}
          sheetTitle={triggerLabel}
          testID="composer-quick-commands-menu"
        >
          {projectCommands.length === 0 && globalCommands.length === 0 ? (
            <DropdownMenuHint>{t("composer.quickCommands.empty")}</DropdownMenuHint>
          ) : null}
          {projectCommands.length > 0 ? (
            <DropdownMenuLabel>{t("composer.quickCommands.sectionProject")}</DropdownMenuLabel>
          ) : null}
          {projectCommands.map((command) => (
            <CommandMenuItem key={command.id} command={command} onInsert={onInsert} />
          ))}
          {projectCommands.length > 0 && globalCommands.length > 0 ? (
            <DropdownMenuSeparator />
          ) : null}
          {globalCommands.length > 0 ? (
            <DropdownMenuLabel>{t("composer.quickCommands.sectionGlobal")}</DropdownMenuLabel>
          ) : null}
          {globalCommands.map((command) => (
            <CommandMenuItem key={command.id} command={command} onInsert={onInsert} />
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={handleNew}
            leading={newListIcon}
            testID="composer-quick-commands-new"
          >
            {t("composer.quickCommands.newCommand")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={handleManage}
            leading={newManageIcon}
            testID="composer-quick-commands-manage"
          >
            {t("composer.quickCommands.manage")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <QuickCommandsManageSheet
        visible={manageSheet !== "closed"}
        initialMode={manageSheet === "new" ? "new" : "list"}
        onClose={handleSheetClose}
        projectId={projectId}
        projectName={project?.name ?? null}
        allCommands={allCommands}
        onUpsert={upsert}
        onRemove={remove}
      />
    </>
  );
}

function CommandMenuItem({
  command,
  onInsert,
}: {
  command: QuickCommand;
  onInsert: (prompt: string) => void;
}) {
  const leadingIcon = useMemo(
    () => <ThemedZap size={16} uniProps={iconForegroundMutedMapping} />,
    [],
  );
  const handleSelect = useCallback(() => onInsert(command.prompt), [command.prompt, onInsert]);
  return (
    <DropdownMenuItem
      onSelect={handleSelect}
      leading={leadingIcon}
      description={quickCommandPromptPreview(command.prompt)}
      testID={`composer-quick-commands-item-${command.id}`}
    >
      {command.label}
    </DropdownMenuItem>
  );
}

const styles = StyleSheet.create((theme) => ({
  trigger: {
    ...toolbarSlot(),
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  triggerHovered: {
    backgroundColor: theme.colors.surface2,
  },
  triggerDisabled: {
    opacity: theme.opacity[50],
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));

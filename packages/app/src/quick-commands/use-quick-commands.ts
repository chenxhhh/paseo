import { useCallback, useMemo } from "react";
import { useAppSettings } from "@/hooks/use-settings";
import {
  groupQuickCommands,
  removeQuickCommand,
  upsertQuickCommand,
  type QuickCommand,
} from "./model";

export function useQuickCommands(projectId: string | null) {
  const { settings, updateSettings } = useAppSettings();
  const allCommands = settings.quickCommands;
  const groups = useMemo(
    () => groupQuickCommands(allCommands, projectId),
    [allCommands, projectId],
  );

  const upsert = useCallback(
    (command: QuickCommand) =>
      updateSettings((current) => ({
        quickCommands: upsertQuickCommand(current.quickCommands, command),
      })),
    [updateSettings],
  );

  const remove = useCallback(
    (id: string) =>
      updateSettings((current) => ({
        quickCommands: removeQuickCommand(current.quickCommands, id),
      })),
    [updateSettings],
  );

  return { ...groups, allCommands, upsert, remove };
}

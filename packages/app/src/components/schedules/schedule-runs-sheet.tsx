import { useRouter, type Href } from "expo-router";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import * as Clipboard from "expo-clipboard";
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import {
  Text,
  View,
  type GestureResponderEvent,
  type PressableStateCallbackType,
} from "react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ChevronLeft from "lucide-react-native/icons/chevron-left";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import Copy from "lucide-react-native/icons/copy";
import ExternalLink from "lucide-react-native/icons/external-link";
import {
  AdaptiveModalSheet,
  SheetHeaderIconButton,
  SheetHeaderSubtitle,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusBadge } from "@/components/ui/status-badge";
import { useToast } from "@/contexts/toast-context";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";
import { useScheduleMutations } from "@/hooks/use-schedule-mutations";
import { useScheduleRuns } from "@/hooks/use-schedule-runs";
import { canRunScheduleNow, type ResolvedSchedule } from "@/schedules/schedule-derivation";
import { density, densityIconProps } from "@/styles/density";
import { settingsStyles } from "@/styles/settings";
import { resolveScheduleTitle } from "@/utils/schedule-format";
import type { Theme } from "@/styles/theme";
import type { ScheduleRun, ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import {
  navigateToScheduleRunAgent,
  resolveRunSheetBodyState,
  type ScheduleRunSheetBodyState,
  type ScheduleRunsSheetView,
} from "./schedule-runs-sheet-state";
import {
  RUN_STATUS_FILTER_OPTIONS,
  buildScheduleRunDetailMeta,
  buildScheduleRunRowModel,
  formatScheduleRunAge,
  groupScheduleRunsByDay,
  resolveFilteredEmptyLabel,
  resolveRunsHeaderLabel,
  type ScheduleRunStatusFilter,
} from "./schedule-runs-view-model";

const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedExternalLink = withUnistyles(ExternalLink);

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const externalLinkIconProps = densityIconProps("sm", mutedColorMapping);

// Runs have no server-side cap on output length; truncate
// before handing the text to the markdown renderer to bound render cost.
// Copy always uses the untruncated output.
export const MAX_OUTPUT_CHARS = 50_000;

interface ScheduleRunsSheetRow {
  schedule: ScheduleSummary & { serverId: string };
  resolved: Pick<ResolvedSchedule, "state">;
}

interface ScheduleRunsSheetProps {
  row: ScheduleRunsSheetRow | undefined;
  onClose: () => void;
}

export function ScheduleRunsSheet({ row, onClose }: ScheduleRunsSheetProps): ReactElement | null {
  // Keep the last row mounted for the exit animation.
  const [lastRow, setLastRow] = useState(row);

  useEffect(() => {
    if (row) setLastRow(row);
  }, [row]);

  const rendered = row ?? lastRow;
  if (!rendered) {
    return null;
  }

  return (
    <OpenScheduleRunsSheet
      key={JSON.stringify([rendered.schedule.serverId, rendered.schedule.id])}
      serverId={rendered.schedule.serverId}
      schedule={rendered.schedule}
      canRunNow={Boolean(row) && canRunScheduleNow(rendered.schedule, rendered.resolved.state)}
      visible={Boolean(row)}
      onClose={onClose}
    />
  );
}

function OpenScheduleRunsSheet({
  serverId,
  schedule,
  canRunNow,
  visible,
  onClose,
}: {
  serverId: string;
  schedule: ScheduleSummary;
  canRunNow: boolean;
  visible: boolean;
  onClose: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const [view, setView] = useState<ScheduleRunsSheetView>({ kind: "list" });
  const [statusFilter, setStatusFilter] = useState<ScheduleRunStatusFilter>("all");

  // Reset the drill-down and the filter whenever the sheet closes so the next
  // open always lands on the full run list.
  useEffect(() => {
    if (!visible) {
      setView({ kind: "list" });
      setStatusFilter("all");
    }
  }, [visible]);

  const { result, refetch, isRefetching } = useScheduleRuns({
    serverId,
    scheduleId: schedule.id,
    enabled: visible,
  });

  const bodyState = resolveRunSheetBodyState({ result, view, filter: statusFilter });
  const router = useRouter();
  const handleOpenAgent = useCallback(
    (run: ScheduleRun) => {
      navigateToScheduleRunAgent({
        serverId,
        run,
        onClose,
        push: (route) => router.push(route as Href),
      });
    },
    [serverId, onClose, router],
  );

  // The run being viewed disappeared from the list (deleted or trimmed
  // server-side); fall back to the list view instead of a dead-end detail page.
  useEffect(() => {
    if (bodyState.kind === "detail-missing") {
      setView({ kind: "list" });
    }
  }, [bodyState.kind]);

  const handleOpenRun = useCallback((runId: string) => {
    setView({ kind: "detail", runId });
  }, []);
  const handleBack = useCallback(() => setView({ kind: "list" }), []);

  const toast = useToast();
  const detail = bodyState.kind === "detail" ? bodyState : null;
  const newer = detail?.newer;
  const older = detail?.older;
  const output = detail?.run.output;
  const openNewer = useCallback(() => {
    if (newer) handleOpenRun(newer);
  }, [newer, handleOpenRun]);
  const openOlder = useCallback(() => {
    if (older) handleOpenRun(older);
  }, [older, handleOpenRun]);
  const copyOutput = useCallback(() => {
    if (!output) return;
    void Clipboard.setStringAsync(output)
      .then(() => toast.copied(t("scheduleRuns.output")))
      .catch(() => toast.error(t("scheduleRuns.copyFailed")));
  }, [output, toast, t]);
  const now = Date.now();

  function buildHeader(): SheetHeader {
    const titleText = resolveScheduleTitle(schedule, {
      schedule: t("scheduleRuns.untitledSchedule"),
      heartbeat: t("scheduleRuns.untitledHeartbeat"),
    });
    if (detail) {
      return {
        title: t("scheduleRuns.output"),
        subtitle: <SheetHeaderSubtitle text={titleText} />,
        back: { onPress: handleBack, label: t("scheduleRuns.history") },
        actions: (
          <View style={styles.detailHeaderActions}>
            {detail.total > 1 ? (
              <View style={styles.runNavGroup}>
                <SheetHeaderIconButton
                  icon={ChevronLeft}
                  label={t("scheduleRuns.newerRun")}
                  onPress={openNewer}
                  disabled={!newer}
                  testID="schedule-runs-prev"
                />
                <Text style={styles.runNavCounter}>{`${detail.index + 1}/${detail.total}`}</Text>
                <SheetHeaderIconButton
                  icon={ChevronRight}
                  label={t("scheduleRuns.olderRun")}
                  onPress={openOlder}
                  disabled={!older}
                  testID="schedule-runs-next"
                />
              </View>
            ) : null}
            <SheetHeaderIconButton
              icon={Copy}
              label={t("scheduleRuns.copyOutput")}
              onPress={copyOutput}
              disabled={!output}
              testID="schedule-runs-copy"
            />
          </View>
        ),
      };
    }
    const runsLabel =
      result.status === "loaded" && result.runs.length > 0
        ? resolveRunsHeaderLabel(result.runs, now, t)
        : null;
    return {
      title: t("scheduleRuns.history"),
      subtitle: (
        <SheetHeaderSubtitle text={runsLabel ? `${titleText} · ${runsLabel}` : titleText} />
      ),
    };
  }

  const reconnecting = result.status === "connecting";
  const mutations = useScheduleMutations({ serverId });
  const [runNowPending, setRunNowPending] = useState(false);
  const handleRunNow = useCallback(() => {
    if (!canRunNow || runNowPending) return;
    setRunNowPending(true);
    mutations
      .runScheduleNow(schedule.id)
      .catch((error) => {
        toast.error(error instanceof Error ? error.message : t("scheduleRuns.runFailed"));
      })
      .finally(() => {
        setRunNowPending(false);
      });
  }, [canRunNow, mutations, runNowPending, schedule.id, t, toast]);

  return (
    <AdaptiveModalSheet
      header={buildHeader()}
      visible={visible}
      onClose={onClose}
      // Runs carry long output and a multi-row list, so the sheet is larger
      // than the default modal.
      desktopMaxWidth={820}
      desktopHeight={620}
      snapPoints={["70%", "94%"]}
      testID="schedule-runs-sheet"
    >
      <ScheduleRunsSheetBody
        state={bodyState}
        reconnecting={reconnecting}
        onOpenAgent={handleOpenAgent}
        now={now}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        canRunNow={canRunNow}
        runNowPending={runNowPending}
        onRunNow={handleRunNow}
        onOpenRun={handleOpenRun}
        onRetry={refetch}
        retrying={isRefetching}
      />
    </AdaptiveModalSheet>
  );
}

function ScheduleRunsSheetBody({
  state,
  reconnecting,
  onOpenAgent,
  now,
  statusFilter,
  onStatusFilterChange,
  canRunNow,
  runNowPending,
  onRunNow,
  onOpenRun,
  onRetry,
  retrying,
}: {
  state: ScheduleRunSheetBodyState;
  reconnecting: boolean;
  onOpenAgent: (run: ScheduleRun) => void;
  now: number;
  statusFilter: ScheduleRunStatusFilter;
  onStatusFilterChange: (filter: ScheduleRunStatusFilter) => void;
  canRunNow: boolean;
  runNowPending: boolean;
  onRunNow: () => void;
  onOpenRun: (runId: string) => void;
  onRetry: () => void;
  retrying: boolean;
}): ReactElement {
  const { t } = useTranslation();
  // detail-missing is transient: the sheet effect flips the view back to the
  // list immediately, so render the same sized container to avoid layout jump.
  if (state.kind === "loading" || state.kind === "detail-missing") {
    return (
      <View style={styles.centered}>
        <LoadingSpinner size="large" color={styles.spinner.color} />
        {reconnecting ? (
          <Text style={styles.mutedHint}>{t("scheduleRuns.reconnecting")}</Text>
        ) : null}
      </View>
    );
  }

  if (state.kind === "error") {
    return (
      <View style={styles.centered}>
        <Text style={styles.errorText}>{state.error.message}</Text>
        <Button variant="ghost" onPress={onRetry} disabled={retrying} testID="schedule-runs-retry">
          {t("scheduleRuns.retry")}
        </Button>
      </View>
    );
  }

  if (state.kind === "empty") {
    return (
      <View style={styles.centered}>
        <Text style={styles.emptyText}>{t("scheduleRuns.empty")}</Text>
        {canRunNow ? (
          <Button
            variant="ghost"
            onPress={onRunNow}
            disabled={runNowPending}
            testID="schedule-runs-empty-run-now"
          >
            {t(runNowPending ? "scheduleRuns.starting" : "scheduleRuns.runNow")}
          </Button>
        ) : null}
      </View>
    );
  }

  if (state.kind === "detail") {
    return <ScheduleRunDetail run={state.run} now={now} onOpenAgent={onOpenAgent} />;
  }

  return (
    <ScheduleRunsList
      runs={state.runs}
      onOpenAgent={onOpenAgent}
      now={now}
      statusFilter={statusFilter}
      onStatusFilterChange={onStatusFilterChange}
      onOpenRun={onOpenRun}
    />
  );
}

function ScheduleRunsList({
  runs,
  onOpenAgent,
  now,
  statusFilter,
  onStatusFilterChange,
  onOpenRun,
}: {
  runs: ScheduleRun[];
  onOpenAgent: (run: ScheduleRun) => void;
  now: number;
  statusFilter: ScheduleRunStatusFilter;
  onStatusFilterChange: (filter: ScheduleRunStatusFilter) => void;
  onOpenRun: (runId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const options = useMemo(
    () =>
      RUN_STATUS_FILTER_OPTIONS.map(({ labelKey, value, testID }) => ({
        value,
        testID,
        label: t(labelKey),
      })),
    [t],
  );
  const groups = useMemo(() => groupScheduleRunsByDay(runs, now, t), [runs, now, t]);

  // The filter control always renders in the list view: an empty filtered
  // result swaps the body below it, never the control itself — otherwise a
  // filter with no matches strands the user on the empty state.
  return (
    <View style={styles.list}>
      <SegmentedControl
        size="sm"
        value={statusFilter}
        onValueChange={onStatusFilterChange}
        options={options}
        testID="schedule-runs-filter"
      />
      {runs.length === 0 ? (
        <View style={styles.filteredEmpty}>
          <Text style={styles.emptyText}>{resolveFilteredEmptyLabel(statusFilter, t)}</Text>
        </View>
      ) : (
        groups.map((group) => (
          <View key={group.label} style={styles.group}>
            <Text style={styles.groupLabel}>{group.label}</Text>
            <View style={settingsStyles.card}>
              {group.runs.map((run, index) => (
                <ScheduleRunRow
                  key={run.id}
                  run={run}
                  onOpenAgent={onOpenAgent}
                  now={now}
                  isFirst={index === 0}
                  onOpenRun={onOpenRun}
                />
              ))}
            </View>
          </View>
        ))
      )}
    </View>
  );
}

function runBadge(
  run: ScheduleRun,
  t: TFunction,
): {
  label: string;
  variant: "success" | "error" | "muted";
} {
  switch (run.status) {
    case "succeeded":
      return { label: t("scheduleRuns.status.succeeded"), variant: "success" };
    case "failed":
      return { label: t("scheduleRuns.status.failed"), variant: "error" };
    case "running":
      return { label: t("scheduleRuns.status.running"), variant: "muted" };
  }
}

/**
 * One run as a settings-style row: absolute started-at title, a duration /
 * preview meta line (the preview renders red when it came from the run's
 * error), a status badge, the agent shortcut (when the run spawned one), and a
 * chevron marking the drill-down. Hover lives on the outer plain View
 * (docs/hover.md): the inner Pressable owns press, and the nested agent button
 * stops propagation so it never fights the row's drill-down.
 */
function ScheduleRunRow({
  run,
  onOpenAgent,
  now,
  isFirst,
  onOpenRun,
}: {
  run: ScheduleRun;
  onOpenAgent: (run: ScheduleRun) => void;
  now: number;
  isFirst: boolean;
  onOpenRun: (runId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const [isHovered, setIsHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const model = useMemo(() => buildScheduleRunRowModel(run, now, t), [run, now, t]);
  const badge = runBadge(run, t);
  const handleOpen = useCallback(() => onOpenRun(run.id), [onOpenRun, run.id]);

  const rowStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.cardRow,
      styles.runRow,
      !isFirst && settingsStyles.rowBorder,
      isHovered && !isCompact && styles.rowHovered,
      pressed && styles.rowPressed,
    ],
    [isFirst, isHovered, isCompact],
  );

  return (
    <View
      style={styles.runRowContainer}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <PressHighlight
        style={rowStyle}
        onPress={handleOpen}
        accessibilityRole="button"
        accessibilityLabel={t("scheduleRuns.runStarted", {
          relative: formatScheduleRunAge(new Date(run.startedAt), now, t),
        })}
        testID={`schedule-run-${run.id}`}
      >
        <View style={styles.runMain}>
          <Text style={styles.cardRowTitle} numberOfLines={1}>
            {model.title}
          </Text>
          <Text style={styles.cardRowHint} numberOfLines={1}>
            {model.durationLabel}
            {model.preview ? " · " : null}
            {model.preview ? (
              <Text style={model.previewIsError ? styles.previewError : undefined}>
                {model.preview}
              </Text>
            ) : null}
          </Text>
        </View>
        <View style={styles.runTrailing}>
          <StatusBadge label={badge.label} variant={badge.variant} />
          {run.agentId ? <OpenRunAgentButton onOpenAgent={onOpenAgent} run={run} /> : null}
          <ThemedChevronRight size={16} uniProps={mutedColorMapping} />
        </View>
      </PressHighlight>
    </View>
  );
}

function OpenRunAgentButton({
  onOpenAgent,
  run,
}: {
  onOpenAgent: (run: ScheduleRun) => void;
  run: ScheduleRun;
}): ReactElement {
  const { t } = useTranslation();
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      onOpenAgent(run);
    },
    [onOpenAgent, run],
  );

  return (
    <PressHighlight
      onPress={handlePress}
      hitSlop={8}
      style={styles.agentButton}
      highlightStyle={styles.agentButtonPressed}
      accessibilityRole={isNative ? "button" : undefined}
      accessibilityLabel={t("scheduleRuns.openAgent")}
      testID={`schedule-run-open-agent-${run.id}`}
    >
      <ThemedExternalLink uniProps={externalLinkIconProps} />
    </PressHighlight>
  );
}

/** The metadata card pinned above a run's output: status, timing, delay, agent. */
function RunDetailMetaCard({
  run,
  meta,
  onOpenAgent,
}: {
  run: ScheduleRun;
  meta: ReturnType<typeof buildScheduleRunDetailMeta>;
  onOpenAgent: (run: ScheduleRun) => void;
}): ReactElement {
  const { t } = useTranslation();
  const badge = runBadge(run, t);
  const handleOpenAgent = useCallback(() => onOpenAgent(run), [onOpenAgent, run]);
  const agentRowStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.cardRow,
      settingsStyles.rowBorder,
      styles.agentRow,
      pressed && styles.rowPressed,
    ],
    [],
  );

  return (
    <View style={settingsStyles.card} testID="schedule-run-detail-meta">
      <View style={[styles.cardRow, styles.metaRow]}>
        <View style={styles.runMain}>
          <Text style={styles.cardRowTitle} numberOfLines={1}>
            {meta.startedLabel}
          </Text>
          <Text style={styles.cardRowHint} numberOfLines={1}>
            {t("scheduleRuns.startedWithDuration", {
              relative: meta.startedAgoLabel,
              duration: meta.durationLabel,
            })}
          </Text>
        </View>
        <StatusBadge label={badge.label} variant={badge.variant} />
      </View>
      {meta.lateLabel ? (
        <View style={[styles.cardRow, settingsStyles.rowBorder]}>
          <Text style={styles.detailError}>{meta.lateLabel}</Text>
        </View>
      ) : null}
      {run.agentId ? (
        <PressHighlight
          style={agentRowStyle}
          onPress={handleOpenAgent}
          accessibilityRole="button"
          accessibilityLabel={t("scheduleRuns.openAgent")}
          testID="schedule-run-detail-open-agent"
        >
          <Text style={styles.cardRowTitle}>{t("scheduleRuns.openAgent")}</Text>
          <ThemedChevronRight size={16} uniProps={mutedColorMapping} />
        </PressHighlight>
      ) : null}
    </View>
  );
}

function ScheduleRunDetail({
  run,
  now,
  onOpenAgent,
}: {
  run: ScheduleRun;
  now: number;
  onOpenAgent: (run: ScheduleRun) => void;
}): ReactElement {
  const { t } = useTranslation();
  const meta = useMemo(() => buildScheduleRunDetailMeta(run, now, t), [run, now, t]);
  const output = run.output ?? "";
  const isTruncated = output.length > MAX_OUTPUT_CHARS;
  const displayOutput = isTruncated ? output.slice(0, MAX_OUTPUT_CHARS) : output;

  return (
    <View style={styles.detail}>
      <RunDetailMetaCard run={run} meta={meta} onOpenAgent={onOpenAgent} />
      {/* error and output can coexist; both render, error first */}
      {run.error ? <Text style={styles.detailError}>{run.error}</Text> : null}
      {displayOutput.length > 0 ? (
        <MarkdownRenderer text={displayOutput} compact />
      ) : (
        <Text style={styles.mutedHint}>{t("scheduleRuns.noOutput")}</Text>
      )}
      {isTruncated ? (
        <Text style={styles.mutedHint}>{t("scheduleRuns.outputTruncated")}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Same-sized state containers keep the body from jumping between loading /
  // empty / error / list (docs/design.md §11).
  centered: {
    flex: 1,
    minHeight: 200,
    justifyContent: "center",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingVertical: theme.spacing[8],
  },
  // Filtered-out body: sits under the filter control, sized like `centered`
  // so switching filters never resizes the sheet body (docs/design.md §11).
  filteredEmpty: {
    minHeight: 200,
    justifyContent: "center",
    alignItems: "center",
    paddingVertical: theme.spacing[8],
  },
  spinner: {
    color: theme.colors.foregroundMuted,
  },
  mutedHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  errorText: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  detailError: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
  },
  previewError: {
    color: theme.colors.palette.red[300],
  },
  list: {
    gap: theme.spacing[4],
    paddingBottom: theme.spacing[2],
  },
  group: {
    gap: theme.spacing[2],
  },
  groupLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    letterSpacing: 0.5,
    textTransform: "uppercase",
  },
  runRowContainer: {
    position: "relative",
  },
  cardRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
  },
  cardRowTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  cardRowHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginTop: 2,
  },
  runRow: {
    gap: theme.spacing[3],
  },
  rowHovered: {
    backgroundColor: theme.colors.surface2,
  },
  rowPressed: {
    backgroundColor: theme.colors.surface3,
  },
  runMain: {
    flex: 1,
    minWidth: 0,
  },
  runTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  agentButton: {
    width: density.iconButton,
    height: density.iconButton,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  agentButtonPressed: {
    backgroundColor: theme.colors.surface2,
  },
  detailHeaderActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  runNavGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  runNavCounter: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    minWidth: 28,
    textAlign: "center",
  },
  metaRow: {
    gap: theme.spacing[3],
  },
  agentRow: {
    justifyContent: "space-between",
  },
  detail: {
    gap: theme.spacing[3],
  },
}));

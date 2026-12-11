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
  filterScheduleRuns,
  formatScheduleRunAge,
  groupScheduleRunsByDay,
  resolveFilteredEmptyLabel,
  resolveRunsHeaderLabel,
  type ScheduleRunStatusFilter,
} from "./schedule-runs-view-model";

// Themed lucide wrappers — module-scope so only the icon re-renders on theme
// change (never call useUnistyles in render). See docs/unistyles.md.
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

  const bodyState = useMemo(() => resolveRunSheetBodyState({ result, view }), [result, view]);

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
  const detailRun = bodyState.kind === "detail" ? bodyState.run : null;
  const handleCopy = useCallback(() => {
    const output = detailRun?.output;
    if (!output) {
      return;
    }
    void Clipboard.setStringAsync(output)
      .then(() => toast.copied(t("scheduleRuns.output")))
      .catch(() => toast.error(t("scheduleRuns.copyFailed")));
  }, [detailRun, t, toast]);

  const navRuns = useMemo(
    () => (result.status === "loaded" ? filterScheduleRuns(result.runs, statusFilter) : []),
    [result, statusFilter],
  );
  const currentRunIndex = useMemo(
    () =>
      view.kind === "detail" ? navRuns.findIndex((candidate) => candidate.id === view.runId) : -1,
    [navRuns, view],
  );
  const prevRunId = currentRunIndex > 0 ? navRuns[currentRunIndex - 1]?.id : undefined;
  const nextRunId =
    currentRunIndex >= 0 && currentRunIndex < navRuns.length - 1
      ? navRuns[currentRunIndex + 1]?.id
      : undefined;

  const handlePrevRun = useCallback(() => {
    if (prevRunId) {
      setView({ kind: "detail", runId: prevRunId });
    }
  }, [prevRunId]);

  const handleNextRun = useCallback(() => {
    if (nextRunId) {
      setView({ kind: "detail", runId: nextRunId });
    }
  }, [nextRunId]);

  // Rerender time-dependent labels (elapsed running time, "latest X ago")
  // whenever fresh run data arrives — the query polls every 5s while a run is
  // in flight. The dep is the result identity, not a value read inside.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const now = useMemo(() => Date.now(), [result]);

  const header = useMemo<SheetHeader>(() => {
    const titleText = resolveScheduleTitle(schedule, {
      schedule: t("scheduleRuns.untitledSchedule"),
      heartbeat: t("scheduleRuns.untitledHeartbeat"),
    });
    if (view.kind === "detail") {
      return {
        title: t("scheduleRuns.output"),
        subtitle: <SheetHeaderSubtitle text={titleText} />,
        back: { onPress: handleBack, label: t("scheduleRuns.history") },
        actions: (
          <View style={styles.detailHeaderActions}>
            {navRuns.length > 1 && currentRunIndex >= 0 ? (
              <View style={styles.runNavGroup}>
                <SheetHeaderIconButton
                  icon={ChevronLeft}
                  label={t("scheduleRuns.newerRun")}
                  onPress={handlePrevRun}
                  disabled={!prevRunId}
                  testID="schedule-runs-prev"
                />
                <Text
                  style={styles.runNavCounter}
                >{`${currentRunIndex + 1}/${navRuns.length}`}</Text>
                <SheetHeaderIconButton
                  icon={ChevronRight}
                  label={t("scheduleRuns.olderRun")}
                  onPress={handleNextRun}
                  disabled={!nextRunId}
                  testID="schedule-runs-next"
                />
              </View>
            ) : null}
            <SheetHeaderIconButton
              icon={Copy}
              label={t("scheduleRuns.copyOutput")}
              onPress={handleCopy}
              disabled={!detailRun?.output}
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
  }, [
    currentRunIndex,
    detailRun,
    handleBack,
    handleCopy,
    handleNextRun,
    handlePrevRun,
    navRuns.length,
    nextRunId,
    now,
    prevRunId,
    result,
    schedule,
    t,
    view.kind,
  ]);

  const reconnecting = result.status === "connecting";

  // The empty state's "Run now" CTA reuses the schedules mutations; the settle
  // invalidation already refreshes this sheet's runs query (prefix match on the
  // shared "schedules" key), so the new run appears without extra wiring.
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
      header={header}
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
        serverId={serverId}
        now={now}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        canRunNow={canRunNow}
        runNowPending={runNowPending}
        onRunNow={handleRunNow}
        onOpenRun={handleOpenRun}
        onClose={onClose}
        onRetry={refetch}
        retrying={isRefetching}
      />
    </AdaptiveModalSheet>
  );
}

function ScheduleRunsSheetBody({
  state,
  reconnecting,
  serverId,
  now,
  statusFilter,
  onStatusFilterChange,
  canRunNow,
  runNowPending,
  onRunNow,
  onOpenRun,
  onClose,
  onRetry,
  retrying,
}: {
  state: ScheduleRunSheetBodyState;
  reconnecting: boolean;
  serverId: string;
  now: number;
  statusFilter: ScheduleRunStatusFilter;
  onStatusFilterChange: (filter: ScheduleRunStatusFilter) => void;
  canRunNow: boolean;
  runNowPending: boolean;
  onRunNow: () => void;
  onOpenRun: (runId: string) => void;
  onClose: () => void;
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
    return <ScheduleRunDetail run={state.run} now={now} serverId={serverId} onClose={onClose} />;
  }

  return (
    <ScheduleRunsList
      runs={state.runs}
      serverId={serverId}
      now={now}
      statusFilter={statusFilter}
      onStatusFilterChange={onStatusFilterChange}
      onOpenRun={onOpenRun}
      onClose={onClose}
    />
  );
}

function ScheduleRunsList({
  runs,
  serverId,
  now,
  statusFilter,
  onStatusFilterChange,
  onOpenRun,
  onClose,
}: {
  runs: ScheduleRun[];
  serverId: string;
  now: number;
  statusFilter: ScheduleRunStatusFilter;
  onStatusFilterChange: (filter: ScheduleRunStatusFilter) => void;
  onOpenRun: (runId: string) => void;
  onClose: () => void;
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
  const filtered = useMemo(() => filterScheduleRuns(runs, statusFilter), [runs, statusFilter]);
  const groups = useMemo(() => groupScheduleRunsByDay(filtered, now, t), [filtered, now, t]);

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
      {filtered.length === 0 ? (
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
                  serverId={serverId}
                  now={now}
                  isFirst={index === 0}
                  onOpenRun={onOpenRun}
                  onClose={onClose}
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
  serverId,
  now,
  isFirst,
  onOpenRun,
  onClose,
}: {
  run: ScheduleRun;
  serverId: string;
  now: number;
  isFirst: boolean;
  onOpenRun: (runId: string) => void;
  onClose: () => void;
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
          {run.agentId ? (
            <OpenRunAgentButton serverId={serverId} run={run} onClose={onClose} />
          ) : null}
          <ThemedChevronRight size={16} uniProps={mutedColorMapping} />
        </View>
      </PressHighlight>
    </View>
  );
}

function OpenRunAgentButton({
  serverId,
  run,
  onClose,
}: {
  serverId: string;
  run: ScheduleRun;
  onClose: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const router = useRouter();
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      // The button sits inside the row's Pressable; stop the drill-down from
      // also firing when navigating to the agent.
      event.stopPropagation();
      navigateToScheduleRunAgent({
        serverId,
        run,
        onClose,
        push: (route) => router.push(route as Href),
      });
    },
    [onClose, router, run, serverId],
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
  serverId,
  onClose,
}: {
  run: ScheduleRun;
  meta: ReturnType<typeof buildScheduleRunDetailMeta>;
  serverId: string;
  onClose: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const router = useRouter();
  const badge = runBadge(run, t);
  const handleOpenAgent = useCallback(() => {
    navigateToScheduleRunAgent({
      serverId,
      run,
      onClose,
      push: (route) => router.push(route as Href),
    });
  }, [onClose, router, run, serverId]);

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
  serverId,
  onClose,
}: {
  run: ScheduleRun;
  now: number;
  serverId: string;
  onClose: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const meta = useMemo(() => buildScheduleRunDetailMeta(run, now, t), [run, now, t]);
  const output = run.output ?? "";
  const isTruncated = output.length > MAX_OUTPUT_CHARS;
  const displayOutput = isTruncated ? output.slice(0, MAX_OUTPUT_CHARS) : output;

  return (
    <View style={styles.detail}>
      <RunDetailMetaCard run={run} meta={meta} serverId={serverId} onClose={onClose} />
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

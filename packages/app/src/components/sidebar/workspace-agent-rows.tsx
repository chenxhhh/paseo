import { memo, useEffect, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { StatusRing } from "@/components/status-ring";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { formatCompactTimeAgo } from "@/utils/time";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import type { WorkspaceAgentRowSummary } from "@/utils/workspace-agent-rows";

const RELATIVE_TIME_TICK_MS = 60_000;
const incrementTick = (tick: number) => tick + 1;

/**
 * The inline agent activity under a workspace row — the piece the sidebar's single status
 * dot cannot say: which agents are doing something, and what they last touched.
 *
 * The rows sit under the workspace's own content, indented to the title's rail, at a smaller
 * text size so the workspace above stays the subject.
 */
export const WorkspaceAgentRows = memo(function WorkspaceAgentRows({
  agents,
  backdrop,
  nested = false,
}: {
  agents: readonly WorkspaceAgentRowSummary[];
  backdrop: SidebarSurfaceBackdrop;
  nested?: boolean;
}) {
  const [, setMinuteTick] = useState(0);
  useEffect(() => {
    if (agents.length === 0) {
      return;
    }
    const tick = () => setMinuteTick(incrementTick);
    const timer = setInterval(tick, RELATIVE_TIME_TICK_MS);
    return () => clearInterval(timer);
  }, [agents.length]);

  if (agents.length === 0) {
    return null;
  }

  return (
    <View
      style={[styles.container, nested && styles.containerNested]}
      testID="sidebar-workspace-agent-rows"
    >
      {agents.map((agent) => (
        <AgentActivityRow key={agent.agentId} agent={agent} backdrop={backdrop} />
      ))}
    </View>
  );
});

function AgentActivityRow({
  agent,
  backdrop,
}: {
  agent: WorkspaceAgentRowSummary;
  backdrop: SidebarSurfaceBackdrop;
}) {
  const { t } = useTranslation();
  const label = agent.title ?? t("workspace.tabs.fallback.agent");
  const time = formatCompactTimeAgo(agent.activityAt);
  const isHoverBackdrop = backdrop === "surfaceSidebarHover";
  const isSelectedBackdrop = backdrop === "surfaceSidebarSelected";

  return (
    <View style={styles.row}>
      <View style={styles.dotSlot}>
        {agent.bucket === "running" ? (
          <StatusRing />
        ) : (
          <View style={[styles.dot, activityDotStyle(agent.bucket)]} />
        )}
      </View>
      <Text
        style={[
          styles.title,
          isHoverBackdrop && styles.foregroundHovered,
          isSelectedBackdrop && styles.foregroundSelected,
        ]}
        numberOfLines={1}
      >
        {label}
      </Text>
      <Text
        style={[
          styles.time,
          isHoverBackdrop && styles.foregroundHovered,
          isSelectedBackdrop && styles.foregroundSelected,
        ]}
      >
        {time}
      </Text>
    </View>
  );
}

// Per-bucket dot colors, prebuilt — `useUnistyles` is a restricted import, so the
// theme read happens once here rather than in every row.
const themedDots = StyleSheet.create((theme) => ({
  needsInput: { backgroundColor: getStatusDotColor({ theme, bucket: "needs_input" }) ?? undefined },
  failed: { backgroundColor: getStatusDotColor({ theme, bucket: "failed" }) ?? undefined },
  attention: { backgroundColor: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined },
  waiting: { backgroundColor: getStatusDotColor({ theme, bucket: "waiting" }) ?? undefined },
}));

function activityDotStyle(bucket: WorkspaceAgentRowSummary["bucket"]) {
  switch (bucket) {
    case "needs_input":
      return themedDots.needsInput;
    case "waiting":
      return themedDots.waiting;
    case "failed":
      return themedDots.failed;
    case "attention":
      return themedDots.attention;
    default:
      return null;
  }
}

const styles = StyleSheet.create((theme) => ({
  container: {
    gap: 1,
    // The workspace row's content starts after its leading status slot; aligning the agent
    // rows to that rail keeps them reading as belongings of the row above, not peers of it.
    paddingLeft: 28,
    paddingRight: theme.spacing[2],
    paddingTop: 1,
  },
  containerNested: {
    paddingLeft: 36,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minHeight: 20,
  },
  dotSlot: {
    width: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: theme.borderRadius.full,
  },
  title: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 1,
    minWidth: 0,
  },
  time: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    opacity: 0.7,
    flexShrink: 0,
  },
  foregroundHovered: {
    color: theme.colors.foregroundSidebarHover,
  },
  foregroundSelected: {
    color: theme.colors.foregroundSidebarSelected,
  },
}));

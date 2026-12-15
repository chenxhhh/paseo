import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { normalizeWorkspacePath } from "@/utils/workspace-identity";

function isChatHistoryTextAttachment(attachment: AgentAttachment): boolean {
  return attachment.type === "text" && attachment.contextKind === "chat_history";
}

export function getWorkspaceNamingAttachments(
  attachments: readonly AgentAttachment[],
): AgentAttachment[] {
  return attachments.filter((attachment) => !isChatHistoryTextAttachment(attachment));
}

export function remapDraftCwdToWorkspace(input: {
  cwd: string;
  sourceDirectory?: string | null;
  workspaceDirectory: string;
}): string {
  const workspace = input.workspaceDirectory.trim();
  const cwd = normalizeWorkspacePath(input.cwd.trim());
  if (!workspace || !cwd) return workspace || input.cwd.trim();

  const windows = /^[A-Za-z]:\//.test(cwd) || cwd.startsWith("//");
  const path = windows ? cwd.toLowerCase() : cwd;
  const separator = workspace.includes("\\") && !workspace.includes("/") ? "\\" : "/";

  // The draft may already point inside the destination, including a worktree nested in the source.
  for (const directory of [workspace, input.sourceDirectory?.trim()]) {
    const root = normalizeWorkspacePath(directory);
    if (!root) continue;
    const comparable = windows ? root.toLowerCase() : root;
    if (path === comparable) return workspace;
    const prefix = comparable.endsWith("/") ? comparable : comparable + "/";
    if (!path.startsWith(prefix)) continue;
    const suffix = cwd.slice(prefix.length).replaceAll("/", separator);
    return workspace.replace(/[\\/]+$/, "") + separator + suffix;
  }
  return workspace;
}

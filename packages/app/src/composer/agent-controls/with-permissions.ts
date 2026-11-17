import type { ComposerOptionControls } from "@/agent-controls/option-controls";

export function usesKnotCliPermissions(provider: string): boolean {
  return provider === "with" || provider === "with-metadata";
}

export function resolveEffectiveOptionControls(
  optionControls: ComposerOptionControls | undefined,
  provider: string,
): ComposerOptionControls | undefined {
  if (!optionControls || !usesKnotCliPermissions(provider)) return optionControls;
  return {
    ...optionControls,
    controls: optionControls.controls.filter((control) => control.key !== "auto_accept"),
  };
}

export function knotCliPermissionNotice(provider: string, language: string): string | null {
  if (!usesKnotCliPermissions(provider)) return null;
  return language.toLowerCase().startsWith("zh")
    ? "权限由 Knot CLI 管理，Paseo 不提供执行前确认。工具可能直接修改文件或运行命令；Worktree 不是安全沙箱。"
    : "Permissions are managed by Knot CLI. Paseo does not provide approval before execution. Tools may modify files or run commands directly; a worktree is not a security sandbox.";
}

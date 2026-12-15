import type { ProviderUpdateResult } from "@getpaseo/plugin/server/provider";
import stripAnsi from "strip-ansi";
import { execCommand, spawnProcess } from "../../../utils/spawn.js";
import type { AgentClientUpdateContext } from "../agent-sdk-types.js";
import type { ProviderEnvSpec } from "../provider-launch-config.js";

interface UpdateCommandStep {
  command: string;
  args: string[];
  env: ProviderEnvSpec;
}

export interface UpdateCommand extends UpdateCommandStep {
  /** Shown when the command exits 0. */
  successMessage: string;
}

interface CliUpdate extends UpdateCommand {
  wrappedFlag: "--claude" | "--codex";
  isWrappedVersionOutput: (versionOutput: string) => boolean;
}

/** The success message for a CLI that Paseo starts once per agent. */
export function updatedForNewAgents(name: string): string {
  return `${name} is updated. New agents use the new version; running agents keep theirs until restarted.`;
}

interface UpdateStepOutcome {
  failure: string | null;
  endedWithNewline: boolean;
}

function runSingleUpdateStep(
  step: UpdateCommandStep,
  context: AgentClientUpdateContext,
): Promise<UpdateStepOutcome> {
  const commandLine = [step.command, ...step.args].join(" ");
  let endedWithNewline = true;
  context.report({ type: "message", text: `Running ${commandLine}\n` });
  return new Promise((resolve, reject) => {
    const child = spawnProcess(step.command, step.args, {
      ...step.env,
      stdio: ["ignore", "pipe", "pipe"],
      signal: context.signal,
    });
    for (const type of ["stdout", "stderr"] as const) {
      child[type]?.setEncoding("utf8");
      child[type]?.on("data", (text: string) => {
        if (text.length > 0) endedWithNewline = text.endsWith("\n");
        context.report({ type, text });
      });
    }
    child.once("error", reject);
    child.once("close", (code, signal) => {
      let failure = null;
      if (code === null) failure = commandLine + " stopped by " + signal;
      else if (code !== 0) failure = commandLine + " exited with code " + code;
      resolve({ failure, endedWithNewline });
    });
  });
}

export async function runUpdateCommand(
  update: UpdateCommand,
  context: AgentClientUpdateContext,
): Promise<ProviderUpdateResult> {
  context.signal.throwIfAborted();
  const { failure } = await runSingleUpdateStep(update, context);
  if (failure) return { status: "failed", message: failure };
  return { status: "succeeded", message: update.successMessage };
}

// Only a wrapper advertising the exact package flag can update its bundled CLI separately.
async function supportsBundledUpdate(cli: CliUpdate, signal: AbortSignal): Promise<boolean> {
  async function probe(...args: string[]): Promise<string> {
    const { stdout, stderr } = await execCommand(cli.command, [...cli.args, ...args], {
      ...cli.env,
      timeout: 5_000,
      signal,
    });
    return stripAnsi(stdout + "\n" + stderr).trim();
  }

  try {
    if (!cli.isWrappedVersionOutput(await probe("--version"))) return false;
    const help = await probe("update", "--help");
    return new RegExp(`(?:^|\\s)${cli.wrappedFlag}(?:\\s|,|=|$)`).test(help);
  } catch (error) {
    if (signal.aborted) throw error;
    // A failed probe must still allow the normal CLI update.
    return false;
  }
}

export async function runCliUpdate(
  cli: CliUpdate,
  context: AgentClientUpdateContext,
): Promise<ProviderUpdateResult> {
  const update = { ...cli, args: [...cli.args, "update"] };
  if (!(await supportsBundledUpdate(cli, context.signal))) {
    return runUpdateCommand(update, context);
  }

  // A nonzero wrapper exit does not prevent an independent package update.
  context.signal.throwIfAborted();
  const wrapper = await runSingleUpdateStep(update, context);
  context.signal.throwIfAborted();
  context.report({ type: "message", text: wrapper.endedWithNewline ? "\n" : "\n\n" });
  const bundled = await runUpdateCommand(
    { ...update, args: [...update.args, cli.wrappedFlag] },
    context,
  );
  if (!wrapper.failure) return bundled;
  const failures = [wrapper.failure];
  if (bundled.status === "failed") failures.push(bundled.message);
  return { status: "failed", message: failures.join("; ") };
}

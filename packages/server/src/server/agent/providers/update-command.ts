import type { ProviderUpdateResult } from "@getpaseo/plugin/server/provider";
import stripAnsi from "strip-ansi";
import { execCommand, spawnProcess } from "../../../utils/spawn.js";
import type { AgentClientUpdateContext } from "../agent-sdk-types.js";
import type { ProviderEnvSpec } from "../provider-launch-config.js";

export interface UpdateCommandStep {
  command: string;
  args: string[];
  env: ProviderEnvSpec;
}

export interface UpdateCommand extends UpdateCommandStep {
  /** Shown when the command exits 0. */
  successMessage: string;
}

export interface UpdateCommandSequence {
  steps: readonly [UpdateCommandStep, ...UpdateCommandStep[]];
  /** Shown when every step exits 0. */
  successMessage: string;
}

/** The success message for a CLI that Paseo starts once per agent. */
export function updatedForNewAgents(name: string): string {
  return `${name} is updated. New agents use the new version; running agents keep theirs until restarted.`;
}

interface UpdateStepOutcome {
  status: "succeeded" | "failed";
  message?: string;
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
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (text: string) => {
      if (text.length > 0) endedWithNewline = text.endsWith("\n");
      context.report({ type: "stdout", text });
    });
    child.stderr?.on("data", (text: string) => {
      if (text.length > 0) endedWithNewline = text.endsWith("\n");
      context.report({ type: "stderr", text });
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve({ status: "succeeded", endedWithNewline });
      else
        resolve({
          status: "failed",
          message:
            code === null
              ? `${commandLine} stopped by ${signal}`
              : `${commandLine} exited with code ${code}`,
          endedWithNewline,
        });
    });
  });
}

/**
 * Runs a CLI's own updater and passes its output through unchanged. Exit code 0 is success;
 * anything else is a failure. Aborting the signal kills the command.
 */
export function runUpdateCommand(
  update: UpdateCommand,
  context: AgentClientUpdateContext,
): Promise<ProviderUpdateResult> {
  return runUpdateCommands({ steps: [update], successMessage: update.successMessage }, context);
}

/**
 * Runs one or more update steps sequentially, streaming every step's output through `context`.
 * When a wrapper CLI updates itself and an internal package in separate steps, a non-zero exit
 * from an earlier step still runs the remaining steps unless aborted, then reports the failure.
 */
export async function runUpdateCommands(
  update: UpdateCommandSequence,
  context: AgentClientUpdateContext,
): Promise<ProviderUpdateResult> {
  const failures: string[] = [];
  let previousEndedWithNewline = true;
  for (let index = 0; index < update.steps.length; index += 1) {
    context.signal.throwIfAborted();
    if (index > 0) {
      context.report({ type: "message", text: previousEndedWithNewline ? "\n" : "\n\n" });
    }
    const outcome = await runSingleUpdateStep(update.steps[index]!, context);
    previousEndedWithNewline = outcome.endedWithNewline;
    if (outcome.status === "failed") {
      failures.push(outcome.message ?? "Update step failed");
      if (context.signal.aborted) {
        return { status: "failed", message: failures.join("; ") };
      }
    }
  }
  if (failures.length > 0) {
    return { status: "failed", message: failures.join("; ") };
  }
  return { status: "succeeded", message: update.successMessage };
}

/**
 * Checks whether a CLI's `update --help` advertises a dedicated flag (such as `--codex` or
 * `--claude`) for updating a wrapped upstream package separately from the wrapper itself.
 */
export async function supportsUpdateSubcommandFlag(input: {
  command: string;
  args: string[];
  env: ProviderEnvSpec;
  flag: string;
  signal: AbortSignal;
}): Promise<boolean> {
  try {
    const { stdout, stderr } = await execCommand(
      input.command,
      [...input.args, "update", "--help"],
      {
        ...input.env,
        timeout: 5_000,
        signal: input.signal,
      },
    );
    const help = stripAnsi(`${stdout}\n${stderr}`);
    const escapedFlag = input.flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|\\s)${escapedFlag}(?:\\s|,|=|$)`, "m").test(help);
  } catch (error) {
    if (input.signal.aborted) throw error;
    return false;
  }
}

/**
 * Resolves the `update` steps for a CLI that may be a wrapper managing an internal upstream
 * package (for example `tcodex update` followed by `tcodex update --codex`). Probes
 * `update --help` only when `--version` output identifies a wrapper, so direct upstream CLIs
 * never incur an extra `update --help` invocation.
 */
export async function resolveCliUpdateSteps(input: {
  command: string;
  args: string[];
  env: ProviderEnvSpec;
  wrappedFlag: string;
  isWrappedVersionOutput: (versionOutput: string) => boolean;
  signal: AbortSignal;
}): Promise<[UpdateCommandStep, ...UpdateCommandStep[]]> {
  const baseStep: UpdateCommandStep = {
    command: input.command,
    args: [...input.args, "update"],
    env: input.env,
  };
  let versionOutput = "";
  try {
    const { stdout, stderr } = await execCommand(input.command, [...input.args, "--version"], {
      ...input.env,
      timeout: 5_000,
      signal: input.signal,
    });
    versionOutput = stripAnsi(`${stdout}\n${stderr}`).trim();
  } catch (error) {
    if (input.signal.aborted) throw error;
    return [baseStep];
  }
  if (!input.isWrappedVersionOutput(versionOutput)) {
    return [baseStep];
  }
  const hasWrappedFlag = await supportsUpdateSubcommandFlag({
    command: input.command,
    args: input.args,
    env: input.env,
    flag: input.wrappedFlag,
    signal: input.signal,
  });
  if (!hasWrappedFlag) {
    return [baseStep];
  }
  return [
    baseStep,
    {
      command: input.command,
      args: [...input.args, "update", input.wrappedFlag],
      env: input.env,
    },
  ];
}

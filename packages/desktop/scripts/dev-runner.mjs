#!/usr/bin/env node
import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  createElectronSpawnOptions,
  metroRestartDelay,
  registerDevRunnerShutdownSignals,
  resolveChildKillTarget,
} from "./dev-runner-config.mjs";

import { waitForMetro } from "./dev-runner-readiness.mjs";
import { resolveDevElectronArgs } from "./dev-runner-args.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const rootDir = path.resolve(desktopDir, "../..");
const appDir = path.resolve(desktopDir, "../app");
const require = createRequire(import.meta.url);
const electron = require("electron");

const expoPort = Number(process.env.EXPO_PORT);
if (!Number.isInteger(expoPort) || expoPort <= 0) {
  console.error("[dev] EXPO_PORT must be set before running desktop dev");
  process.exit(1);
}

const expoDevUrl = process.env.EXPO_DEV_URL || `http://localhost:${expoPort}`;
const electronArgs = resolveDevElectronArgs(process.platform, process.argv.slice(2));
const colorEnv = {
  FORCE_COLOR: process.env.FORCE_COLOR || "1",
  npm_config_color: process.env.npm_config_color || "always",
};
const devBuildLabel = execFileSync("git", ["branch", "--show-current"], {
  cwd: rootDir,
  encoding: "utf8",
}).trim();

const children = new Map();
const windows = process.platform === "win32";
const metroFailures = [];
let restartTimer;
let stopping = false;
let exitCode = 0;

function prefixStream(name, stream, target) {
  let buffered = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffered += chunk;
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      target.write(line ? `[${name}] ${line}\n` : `[${name}]\n`);
    }
  });
  stream.on("end", () => {
    if (buffered) {
      target.write(`[${name}] ${buffered}\n`);
    }
  });
}

function spawnChild(name, command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: rootDir,
    env: {
      ...process.env,
      ...colorEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });

  const managedChild = {
    process: child,
    detached: options.detached === true,
  };
  children.set(name, managedChild);
  prefixStream(name, child.stdout, process.stdout);
  prefixStream(name, child.stderr, process.stderr);

  if (windows && name === "metro") {
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-16384);
    });
    child.on("error", (error) => {
      stderr += error.message;
    });
    child.once("close", (code, signal) => {
      children.delete(name);
      if (!stopping) recoverMetro(signal ?? code, stderr);
    });
    return child;
  }

  child.on("error", (error) => {
    children.delete(name);
    console.error(`[${name}] failed to start: ${error.message}`);
    exitCode = 1;
    stopAll("SIGTERM");
  });

  child.on("exit", (code, signal) => {
    children.delete(name);
    if (!stopping) {
      if (code !== 0) {
        exitCode = code ?? 1;
        console.error(`[${name}] exited with ${signal ?? code}`);
      }
      stopAll("SIGTERM");
    }
  });

  return child;
}

function killChild({ process: child, detached }, signal) {
  if (!child.pid || child.killed) {
    return;
  }

  try {
    process.kill(resolveChildKillTarget(child.pid, detached), signal);
  } catch {
    // The child may have exited between the liveness check and the signal.
  }
}

function stopAll(signal) {
  if (stopping) {
    return;
  }

  stopping = true;
  clearTimeout(restartTimer);
  for (const child of children.values()) {
    killChild(child, signal);
  }

  const forceKill = setTimeout(() => {
    for (const child of children.values()) {
      killChild(child, "SIGKILL");
    }
  }, 2500);
  forceKill.unref();

  const finish = setInterval(() => {
    if (children.size === 0) {
      clearInterval(finish);
      process.exit(exitCode);
    }
  }, 50);
}

registerDevRunnerShutdownSignals({ signalSource: process, stop: stopAll });

function startMetro() {
  // Spawn Node directly on Windows so the tracked PID owns the listening socket.
  const args = windows ? [require.resolve("expo/bin/cli", { paths: [appDir] })] : ["expo"];
  spawnChild(
    "metro",
    windows ? process.execPath : "npx",
    [...args, "start", "--localhost", "--port", String(expoPort)],
    {
      cwd: appDir,
      detached: !windows,
      env: {
        ...process.env,
        ...colorEnv,
        BROWSER: "none",
        APP_VARIANT: "development",
        EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL: devBuildLabel,
        PASEO_WEB_PLATFORM: "electron",
      },
    },
  );
}

function recoverMetro(reason, stderr) {
  const delay = metroRestartDelay(metroFailures, Date.now());
  const message = delay === null ? "retry limit reached" : `retrying in ${delay}ms`;
  const summary = `[metro] exited with ${reason}, ${message}`;
  console.error(summary);
  try {
    const dir = path.join(rootDir, ".dev");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "metro-last-crash.log"),
      `${new Date().toISOString()} ${summary}\n${stderr}`,
    );
  } catch (error) {
    console.error("[metro] could not save crash log", error);
  }
  if (delay !== null) {
    restartTimer = setTimeout(startMetro, delay);
  } else if (!children.has("electron")) {
    exitCode = 1;
    stopAll("SIGTERM");
  }
}

startMetro();

try {
  await waitForMetro(expoDevUrl);
} catch (error) {
  console.error(`[dev] ${error.message}`);
  exitCode = 1;
  stopAll("SIGTERM");
}

if (!stopping) {
  spawnChild(
    "electron",
    electron,
    [...electronArgs, desktopDir],
    createElectronSpawnOptions({
      env: process.env,
      colorEnv,
      expoDevUrl,
      devBuildLabel,
    }),
  );
}

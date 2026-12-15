import { COLD_BUNDLE_TIMEOUT_MS, warmMetro } from "./metro-warmup.mjs";
export { warmMetro } from "./metro-warmup.mjs";
import { startStaticWebServer } from "./static-web-server";
export { startStaticWebServer } from "./static-web-server";
import { spawn, type ChildProcess } from "node:child_process";
import { killProcessTree } from "./helpers/spawn-node";
import { existsSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import dotenv from "dotenv";

interface WaitForMetroOptions {
  timeoutMs?: number;
  label: string;
  childProcess?: ChildProcess | null;
  getRecentOutput?: () => string;
}

const RESERVED_LOCAL_PORTS = new Set([
  6767, // Installed daemon.
  6768, // Developer daemon.
  61680, // OpenCode's default local server.
]);

function createLineBuffer(maxLines = 120): { add: (line: string) => void; dump: () => string } {
  const lines: string[] = [];
  return {
    add(line) {
      lines.push(line);
      if (lines.length > maxLines) lines.shift();
    },
    dump: () => lines.join("\n"),
  };
}

function formatRecentOutput(getRecentOutput?: () => string): string {
  const output = getRecentOutput?.().trim();
  return output ? `\nRecent output:\n${output}` : "";
}

async function getAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to acquire port")));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

async function getAvailableE2EPort(): Promise<number> {
  for (;;) {
    const port = await getAvailablePort();
    if (!RESERVED_LOCAL_PORTS.has(port)) return port;
  }
}

export async function waitForMetro(baseUrl: URL, options: WaitForMetroOptions): Promise<void> {
  const { timeoutMs = 15_000, label, childProcess, getRecentOutput } = options;
  const statusUrl = new URL("status", baseUrl);
  const deadline = Date.now() + timeoutMs;
  let lastConnectionError: unknown = null;

  while (Date.now() < deadline) {
    if (childProcess?.exitCode !== null && childProcess?.exitCode !== undefined) {
      const signal = childProcess.signalCode ? `, signal ${childProcess.signalCode}` : "";
      throw new Error(
        `${label} exited before listening on ${baseUrl.href} (exit code ${childProcess.exitCode}${signal}).${formatRecentOutput(getRecentOutput)}`,
      );
    }
    try {
      await probeMetro(statusUrl);
      return;
    } catch (error) {
      lastConnectionError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  const reason =
    lastConnectionError instanceof Error
      ? ` Last connection error: ${lastConnectionError.message}`
      : "";
  throw new Error(
    `${label} did not start on ${baseUrl.href} within ${timeoutMs}ms.${reason}${formatRecentOutput(getRecentOutput)}`,
  );
}

async function probeMetro(statusUrl: URL): Promise<void> {
  const response = await fetch(statusUrl, {
    signal: AbortSignal.timeout(1_000),
  });
  const body = (await response.text()).trim();
  if (response.status !== 200 || body !== "packager-status:running") {
    throw new Error(
      `Expected Metro status at ${statusUrl.href}, received HTTP ${response.status}: ${JSON.stringify(body.slice(0, 200))}`,
    );
  }
}

function startMetro(port: number, buffer: ReturnType<typeof createLineBuffer>): ChildProcess {
  const appDir = path.resolve(__dirname, "../..");
  const expoCli = require.resolve("expo/bin/cli");
  // Spawns Node directly to bypass Windows .cmd shim execution restrictions without shell: true.
  const child = spawn(process.execPath, [expoCli, "start", "--web", "--port", String(port)], {
    cwd: appDir,
    env: {
      ...process.env,
      BROWSER: "none",
      // Automation never opens native DevTools or installs its desktop shell.
      EXPO_UNSTABLE_HEADLESS: "1",
      ...(process.env.E2E_DESKTOP_RUNTIME === "1" ? { PASEO_WEB_PLATFORM: "electron" } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: false,
  });
  const log = (chunk: Buffer, stream: "stdout" | "stderr") => {
    for (const line of chunk.toString().split("\n").filter(Boolean)) {
      buffer.add(`[${stream}] ${line}`);
      console[stream === "stdout" ? "log" : "error"](`[metro] ${line}`);
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => log(chunk, "stdout"));
  child.stderr?.on("data", (chunk: Buffer) => log(chunk, "stderr"));
  return child;
}

async function loadHarnessEnvironment(repoRoot: string): Promise<void> {
  const envTestPath = path.join(repoRoot, ".env.test");
  if (existsSync(envTestPath)) dotenv.config({ path: envTestPath });
}

const METRO_START_TIMEOUT_MS = 120_000;
// Playwright starts its setup clock before Expo starts listening. Leave the cold
// compile its full budget even when two other browser workers share the runner.
export const DEV_METRO_SETUP_TIMEOUT_MS = METRO_START_TIMEOUT_MS + COLD_BUNDLE_TIMEOUT_MS;

export interface MetroServerHandle {
  port: number;
  baseUrl: URL;
  close(): Promise<void>;
}

export async function startMetroServer(options?: {
  warm?: boolean;
  includeLazyChunks?: boolean;
  baseUrl?: string;
}): Promise<MetroServerHandle> {
  const { warm = true, includeLazyChunks = true, baseUrl: reuseBaseUrl } = options ?? {};
  // With E2E_BASE_URL pointing at an already-running dev Metro (e.g. the
  // `npm run dev` server on 8081), reuse it instead of bundling a second copy
  // from a cold cache alongside the dev server.
  const localPort = reuseBaseUrl ? null : await getAvailableE2EPort();
  const baseUrl = new URL(reuseBaseUrl || `http://localhost:${localPort}`);
  const port = Number(baseUrl.port || (baseUrl.protocol === "https:" ? "443" : "80"));
  const metroOutput = createLineBuffer();
  let metroProcess: ChildProcess | null = null;

  try {
    if (localPort !== null) {
      metroProcess = startMetro(localPort, metroOutput);
    }
    await waitForMetro(baseUrl, {
      label: "Metro web server",
      timeoutMs: METRO_START_TIMEOUT_MS,
      childProcess: metroProcess,
      getRecentOutput: metroOutput.dump,
    });
    if (warm) {
      await warmMetro(baseUrl, { includeLazyChunks });
    }
    return {
      port,
      baseUrl,
      close: async () => {
        await killProcessTree(metroProcess);
      },
    };
  } catch (error) {
    await killProcessTree(metroProcess);
    throw error;
  }
}

export default async function globalSetup() {
  if (process.env.PASEO_REPLICA_CACHE_MEASUREMENT === "1") {
    if (!process.env.PASEO_REPLICA_CACHE_MEASUREMENT_URL) {
      throw new Error("PASEO_REPLICA_CACHE_MEASUREMENT_URL must be set for live measurement");
    }
    return;
  }
  const repoRoot = path.resolve(__dirname, "../../../..");
  await loadHarnessEnvironment(repoRoot);

  const staticWebDir = process.env.E2E_WEB_DIST_DIR?.trim();
  if (staticWebDir) {
    const resolvedDir = path.resolve(repoRoot, staticWebDir);
    const server = await startStaticWebServer(resolvedDir);
    process.env.E2E_BASE_URL = `http://localhost:${server.port}/`;
    process.env.E2E_METRO_PORT = String(server.port);
    console.log(`[e2e] Static web export ready on port ${server.port} (${resolvedDir})`);
    return async () => {
      await server.close();
      console.log("[e2e] Static web server stopped");
    };
  }

  const metro = await startMetroServer({ warm: true, baseUrl: process.env.E2E_BASE_URL });
  process.env.E2E_BASE_URL = metro.baseUrl.href;
  process.env.E2E_METRO_PORT = String(metro.port);
  console.log(`[e2e] Metro warmed at ${metro.baseUrl.href}`);

  return async () => {
    await metro.close();
    console.log("[e2e] Metro stopped");
  };
}

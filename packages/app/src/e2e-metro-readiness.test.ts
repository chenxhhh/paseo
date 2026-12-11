import { createServer, type Server } from "node:http";
import { afterEach, expect, test, vi } from "vitest";

import globalSetup, { waitForMetro, warmMetro } from "../e2e/support/global-setup";

class MetroPort {
  private readonly responses = new Map<string, { status: number; body: string }>();
  readonly requests: string[] = [];

  private constructor(
    readonly port: number,
    private readonly server: Server,
  ) {}

  get url(): URL {
    return new URL(`http://127.0.0.1:${this.port}`);
  }

  static async listen(): Promise<MetroPort> {
    let endpoint!: MetroPort;
    const server = createServer((request, response) => {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      endpoint.requests.push(pathname);
      const served = endpoint.responses.get(pathname) ?? { status: 500, body: "fallback" };
      response.writeHead(served.status, { "content-type": "text/plain" });
      response.end(served.body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Failed to listen for Metro readiness test");
    }
    endpoint = new MetroPort(address.port, server);
    return endpoint;
  }

  serveMetro(): void {
    this.responses.set("/status", { status: 200, body: "packager-status:running" });
  }

  serveWarmableDocument(): void {
    this.responses.set("/", {
      status: 200,
      body: '<html><script src="/index.bundle?platform=web"></script></html>',
    });
    this.responses.set("/index.bundle", { status: 200, body: "compiled bundle" });
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

let endpoint: MetroPort | null = null;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await endpoint?.close();
  endpoint = null;
});

test("Metro readiness rejects another HTTP listener on the selected port", async () => {
  endpoint = await MetroPort.listen();

  await expect(waitForMetro(endpoint.url, { label: "Metro", timeoutMs: 150 })).rejects.toThrow(
    "Expected Metro status",
  );

  endpoint.serveMetro();
  await expect(waitForMetro(endpoint.url, { label: "Metro", timeoutMs: 150 })).resolves.toBe(
    undefined,
  );
});

test("Metro warmup compiles the document's same-origin scripts before tests start", async () => {
  endpoint = await MetroPort.listen();
  endpoint.serveWarmableDocument();

  await warmMetro(endpoint.url);

  expect(endpoint.requests).toEqual(["/", "/index.bundle"]);
});

test("Metro setup preserves a remote HTTPS URL and its default port", async () => {
  const baseUrl = "https://metro.example.test/dev/";
  vi.stubEnv("E2E_BASE_URL", baseUrl);
  vi.stubEnv("E2E_METRO_PORT", undefined);
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: URL) => {
    requests.push(url.href);
    switch (url.pathname) {
      case "/dev/status":
        return new Response("packager-status:running");
      case "/dev/":
        return new Response('<script src="index.bundle?platform=web"></script>');
      default:
        return new Response("compiled bundle");
    }
  });

  const teardown = await globalSetup();
  await teardown?.();
  expect(requests).toEqual([`${baseUrl}status`, baseUrl, `${baseUrl}index.bundle?platform=web`]);
  expect(process.env.E2E_BASE_URL).toBe(baseUrl);
  expect(process.env.E2E_METRO_PORT).toBe("443");
});

import { beforeEach, describe, expect, it, vi } from "vitest";

interface ListenerMap {
  [channel: string]: Array<(event: unknown, payload: unknown) => void>;
}

describe("preload desktop bridge", () => {
  let exposedApi: {
    events: {
      on: (event: string, handler: (payload: unknown) => void) => Promise<() => void>;
    };
    window: {
      getCurrentWindow: () => {
        onResized: (handler: (payload: unknown) => void) => () => void;
      };
    };
  };
  let listeners: ListenerMap;
  const onSpy = vi.fn((channel: string, listener: (event: unknown, payload: unknown) => void) => {
    listeners[channel] ??= [];
    listeners[channel].push(listener);
  });
  const removeListenerSpy = vi.fn(
    (channel: string, listener: (event: unknown, payload: unknown) => void) => {
      const current = listeners[channel] ?? [];
      listeners[channel] = current.filter((item) => item !== listener);
    },
  );

  beforeEach(async () => {
    vi.resetModules();
    listeners = {};
    onSpy.mockClear();
    removeListenerSpy.mockClear();

    vi.doMock("electron", () => ({
      contextBridge: {
        exposeInMainWorld: (_name: string, api: typeof exposedApi) => {
          exposedApi = api;
        },
      },
      ipcRenderer: {
        on: onSpy,
        removeListener: removeListenerSpy,
        invoke: vi.fn(),
      },
      webUtils: {
        getPathForFile: vi.fn(),
      },
    }));

    await import("./preload.js");
  });

  it("keeps duplicate function references independent when subscribing and unsubscribing", async () => {
    const handler = vi.fn();
    const unsub1 = await exposedApi.events.on("agent_update", handler);
    const unsub2 = await exposedApi.events.on("agent_update", handler);

    expect(onSpy).toHaveBeenCalledTimes(1);
    for (const listener of listeners["paseo:event:agent_update"] ?? []) {
      listener({}, { ok: 1 });
    }
    expect(handler).toHaveBeenCalledTimes(2);

    unsub1();
    handler.mockClear();
    for (const listener of listeners["paseo:event:agent_update"] ?? []) {
      listener({}, { ok: 2 });
    }
    expect(handler).toHaveBeenCalledTimes(1);

    unsub2();
    expect(removeListenerSpy).toHaveBeenCalledTimes(1);
  });

  it("multiplexes window resize listeners on one ipcRenderer subscription", () => {
    const win = exposedApi.window.getCurrentWindow();
    const handlerA = vi.fn();
    const handlerB = vi.fn();

    const unsubA = win.onResized(handlerA);
    const unsubB = win.onResized(handlerB);

    expect(listeners["paseo:window:resized"]).toHaveLength(1);
    for (const listener of listeners["paseo:window:resized"] ?? []) {
      listener({}, { width: 800 });
    }
    expect(handlerA).toHaveBeenCalledWith({ width: 800 });
    expect(handlerB).toHaveBeenCalledWith({ width: 800 });

    unsubA();
    expect(listeners["paseo:window:resized"]).toHaveLength(1);
    unsubB();
    expect(listeners["paseo:window:resized"]).toHaveLength(0);
  });
});

/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import {
  APP_SETTINGS_KEY,
  DEFAULT_CLIENT_SETTINGS,
  loadAppSettingsFromStorage,
} from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import type { QuickCommand } from "./model";
import { useQuickCommands } from "./use-quick-commands";

const { storage } = vi.hoisted(() => ({ storage: new Map<string, string>() }));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: async (key: string) => {
      storage.delete(key);
    },
  },
}));

function command(id: string): QuickCommand {
  return { id, label: id, prompt: `Run ${id}`, scope: { type: "global" } };
}

it("keeps consecutive saves and a deletion from one render in memory and storage", async () => {
  const queryClient = new QueryClient();
  const initial = { ...DEFAULT_CLIENT_SETTINGS, quickCommands: [command("obsolete")] };
  queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, initial);
  storage.set(APP_SETTINGS_KEY, JSON.stringify(initial));
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const { result, unmount } = renderHook(() => useQuickCommands(null), { wrapper: Wrapper });
  const { upsert, remove } = result.current;
  const expected = [command("first"), command("second")];

  await act(async () => {
    await Promise.all([upsert(expected[0]), upsert(expected[1]), remove("obsolete")]);
  });

  await waitFor(() => expect(result.current.allCommands).toEqual(expected));
  expect((await loadAppSettingsFromStorage()).quickCommands).toEqual(expected);
  unmount();
  queryClient.clear();
});

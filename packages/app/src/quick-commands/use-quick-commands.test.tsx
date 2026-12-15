/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import {
  APP_SETTINGS_KEY,
  DEFAULT_CLIENT_SETTINGS,
  loadAppSettingsFromStorage,
} from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import type { QuickCommand } from "./model";
import { QuickCommandsManageSheet } from "./quick-commands-manage-sheet";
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

vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({ children, footer }: { children: ReactNode; footer: ReactNode }) => (
    <>
      {children}
      {footer}
    </>
  ),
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
  expect(result.current.globalCommands).toEqual(expected);
  expect(result.current.projectCommands).toEqual([]);
  expect((await loadAppSettingsFromStorage()).quickCommands).toEqual(expected);
  unmount();
  queryClient.clear();
});

it("keeps the draft and its project on a failed save and retries the same command", async () => {
  vi.stubGlobal("React", React);
  const save = vi
    .fn<(command: QuickCommand) => Promise<void>>()
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce(undefined);
  const { unmount } = render(
    <QuickCommandsManageSheet
      visible
      initialMode="new"
      projectId="project-1"
      projectName="Paseo"
      allCommands={[]}
      onUpsert={save}
      onRemove={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  const [label, prompt] = screen.getAllByRole("textbox");
  fireEvent.change(label, { target: { value: " Review " } });
  fireEvent.change(prompt, { target: { value: " Check changes " } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Unable to save")).toBeTruthy();
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      label: "Review",
      prompt: "Check changes",
      scope: { type: "project", projectId: "project-1" },
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByText("Unable to save")).toBeNull());
  expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
  unmount();
  vi.unstubAllGlobals();
});

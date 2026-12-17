import type { WebContents } from "electron";

export function sendIfAlive(
  contents: Pick<WebContents, "isDestroyed" | "isCrashed" | "send"> & {
    readonly mainFrame: unknown;
  },
  channel: string,
  payload: unknown,
): void {
  if (contents.isDestroyed() || contents.isCrashed()) return;
  try {
    if (contents.mainFrame) contents.send(channel, payload);
  } catch {
    // The render frame can be disposed between the checks and delivery.
  }
}

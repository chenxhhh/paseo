import { describe, expect, it, vi } from "vitest";
import type { ComposerOptionControls } from "@/agent-controls/option-controls";
import { knotCliPermissionNotice, resolveEffectiveOptionControls } from "./with-permissions";

const optionControls: ComposerOptionControls = {
  controls: [
    { type: "toggle", key: "auto_accept", label: "Auto Accept", defaultValue: true },
    {
      type: "select",
      key: "max_context_tokens",
      label: "Context",
      defaultValue: "",
      choices: [],
    },
  ],
  options: { auto_accept: true },
  onSetOption: vi.fn(),
};

describe("With CLI permission presentation", () => {
  it.each(["with", "with-metadata"])("hides auto_accept option control for %s", (provider) => {
    const effective = resolveEffectiveOptionControls(optionControls, provider);
    expect(effective?.controls.map((control) => control.key)).toEqual(["max_context_tokens"]);
    expect(effective?.options).toBe(optionControls.options);
    expect(effective?.onSetOption).toBe(optionControls.onSetOption);
    expect(optionControls.controls).toHaveLength(2);
    expect(resolveEffectiveOptionControls(undefined, provider)).toBeUndefined();
    expect(knotCliPermissionNotice(provider, "zh-CN")).toContain("Paseo 不提供执行前确认");
    expect(knotCliPermissionNotice(provider, "en")).toContain("does not provide approval");
    expect(knotCliPermissionNotice(provider, "fr")).toContain("does not provide approval");
  });

  it.each(["claude", "acp", "kimi", "with-custom"])(
    "leaves other providers unchanged: %s",
    (provider) => {
      expect(resolveEffectiveOptionControls(optionControls, provider)).toBe(optionControls);
      expect(knotCliPermissionNotice(provider, "en")).toBeNull();
    },
  );
});

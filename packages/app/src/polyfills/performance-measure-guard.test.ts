import { describe, expect, it, vi } from "vitest";
import { polyfillPerformanceMeasureGuard } from "./performance-measure-guard";

describe("polyfillPerformanceMeasureGuard", () => {
  it("strips React dev detail while preserving measurements and their return values", () => {
    const originalMeasure = performance.measure;
    const originalClearMeasures = performance.clearMeasures;
    const measure = { entryType: "measure" } as PerformanceMeasure;
    const measureSpy = vi.fn<Performance["measure"]>(() => measure);
    const clearSpy = vi.fn();

    performance.measure = measureSpy as unknown as typeof performance.measure;
    performance.clearMeasures = clearSpy;

    try {
      polyfillPerformanceMeasureGuard();

      const actual = performance.measure("\u200bStreamRowContent", {
        start: 10,
        duration: 10,
        detail: { devtools: { properties: [["items", "[large array]"]] } },
      });

      expect(actual).toBe(measure);
      expect(measureSpy).toHaveBeenCalledWith("\u200bStreamRowContent", {
        start: 10,
        duration: 10,
      });

      performance.measure("custom-app-measure", {
        start: 5,
        end: 15,
        detail: { keep: true },
      });

      expect(measureSpy).toHaveBeenLastCalledWith("custom-app-measure", {
        start: 5,
        end: 15,
        detail: { keep: true },
      });

      for (let i = 0; i < 200; i += 1) {
        performance.measure("\u200bComponent", { start: 1, end: 2, detail: {} });
      }
      expect(clearSpy).not.toHaveBeenCalled();
    } finally {
      performance.measure = originalMeasure;
      performance.clearMeasures = originalClearMeasures;
    }
  });

  it("rethrows errors for non-React performance.measure calls", () => {
    const originalMeasure = performance.measure;
    const measureSpy = vi.fn(() => {
      throw new DOMException("The mark 'missing' does not exist.", "SyntaxError");
    });
    performance.measure = measureSpy as unknown as typeof performance.measure;

    try {
      polyfillPerformanceMeasureGuard();
      expect(() => performance.measure("custom-app-measure", "missing")).toThrow(
        "The mark 'missing' does not exist.",
      );
    } finally {
      performance.measure = originalMeasure;
    }
  });
});

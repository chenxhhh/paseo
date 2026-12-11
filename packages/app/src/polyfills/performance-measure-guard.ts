// React 19's development build logs every component render and effect via
// performance.measure("\u200b" + ComponentName, { detail: { devtools: ... } }).
// In long-running streaming sessions, React serializes and structured-clones
// large prop diffs into Chromium's performance entry buffer thousands of times
// per minute without ever clearing them, eventually exhausting renderer memory
// ("DataCloneError: Failed to execute 'measure' on 'Performance': Data cannot
// be cloned, out of memory") and crashing the Electron renderer (black screen).

export function polyfillPerformanceMeasureGuard(): void {
  if (typeof performance === "undefined" || typeof performance.measure !== "function") {
    return;
  }

  const originalMeasure = performance.measure.bind(performance);

  try {
    performance.measure = function guardedPerformanceMeasure(...args) {
      const [measureName, options] = args;
      // React 19 dev prefixes component render/effect measures with U+200B (zero-width space)
      // and attaches a potentially huge `detail.devtools.properties` diff array.
      if (
        typeof measureName === "string" &&
        measureName.charCodeAt(0) === 0x200b &&
        options &&
        typeof options === "object" &&
        "detail" in options
      ) {
        const { detail: _detail, ...timing } = options;
        args[1] = timing;
      }
      return originalMeasure(...args);
    };
  } catch {
    // Ignore if performance.measure is read-only in this environment.
  }
}

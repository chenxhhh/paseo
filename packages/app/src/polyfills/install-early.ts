// Side-effect module imported first by index.ts. Babel hoists imports above
// statements, so polyfill calls written in index.ts would run only after every
// imported module had evaluated. Modules that read these globals at load time,
// such as @xterm/headless reading navigator.userAgent, need them installed here.
import { polyfillCrypto } from "./crypto";
import { polyfillNativeBase64 } from "./native-base64";
import { polyfillNavigator } from "./navigator";
import { polyfillPerformanceMeasureGuard } from "./performance-measure-guard";
import { polyfillScreenOrientation } from "./screen-orientation";
import { configureZodJit } from "./zod-jit";

configureZodJit();
polyfillCrypto();
polyfillNativeBase64();
polyfillNavigator();
if (typeof __DEV__ !== "undefined" && __DEV__) {
  polyfillPerformanceMeasureGuard();
}
// Polyfill screen.orientation for WebKitGTK desktop runtimes that lack the API.
polyfillScreenOrientation();

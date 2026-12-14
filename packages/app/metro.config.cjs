const { getDefaultConfig } = require("expo/metro-config");
const { resolve } = require("metro-resolver");
const path = require("path");

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, "../..");
const appNodeModulesRoot = path.resolve(projectRoot, "node_modules");
const appSrcRoot = path.resolve(projectRoot, "src");
const isWatchdogBuild = process.env.PASEO_WATCHDOG_BUILD === "1";
const isFdroidBuild = process.env.PASEO_FDROID_BUILD === "1";
const isWebProfilingBuild = process.env.PASEO_WEB_PROFILING === "1";
const fdroidModuleOverrides = {
  "expo-camera": path.resolve(appSrcRoot, "fdroid/expo-camera.tsx"),
  "expo-notifications": path.resolve(appSrcRoot, "fdroid/expo-notifications.ts"),
};
const customWebPlatform = (process.env.PASEO_WEB_PLATFORM ?? "")
  .trim()
  .replace(/^\./, "")
  .toLowerCase();

const config = getDefaultConfig(projectRoot);
if (!config.resolver.assetExts.includes("woff2")) {
  config.resolver.assetExts.push("woff2");
}
// The suffix invalidates transform caches written before inline requires.
config.cacheVersion = `${isWatchdogBuild ? "watchdog" : "standard"}-inline-requires`;

if (isWebProfilingBuild) {
  config.transformer.minifierConfig = {
    ...config.transformer.minifierConfig,
    keep_classnames: true,
    keep_fnames: true,
    mangle: {
      ...(typeof config.transformer.minifierConfig?.mangle === "object"
        ? config.transformer.minifierConfig.mangle
        : {}),
      keep_classnames: true,
      keep_fnames: true,
    },
  };
}

// Inline requires: a named, default or namespace import becomes a `require` at each use, so a
// module evaluates when the code that uses it first runs, not when the bundle loads. Cold start
// then evaluates what the first screen renders instead of the whole app. A bare `import "x"`
// stays eager and in source order; `index.ts` lists the startup side effects that way. A
// module whose only purpose is an import-time side effect stops running once nothing
// references it: start that work explicitly from `index.ts`.
const getDefaultTransformOptions = config.transformer.getTransformOptions;
config.transformer.getTransformOptions = async (...args) => {
  const options = await getDefaultTransformOptions(...args);
  return {
    ...options,
    transform: { ...options.transform, inlineRequires: true },
  };
};
const defaultResolveRequest = config.resolver.resolveRequest ?? resolve;

// Keep app exports deterministic across dev machines and CI. Metro's Watchman
// crawler behavior depends on the host Watchman build/capabilities, while the
// node crawler is the path used when Watchman is absent.
config.resolver.useWatchman = false;

const pathSeparatorPattern = "[\\\\/]";
const escapePathForRegex = (targetPath) =>
  targetPath
    .split(path.sep)
    .map((segment) => segment.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&"))
    .join(pathSeparatorPattern);
const escapedAppSrcRoot = escapePathForRegex(appSrcRoot);
const escapedWorkspaceRoot = escapePathForRegex(workspaceRoot);

config.resolver.extraNodeModules = {
  ...config.resolver.extraNodeModules,
  react: path.join(appNodeModulesRoot, "react"),
  "react-dom": path.join(appNodeModulesRoot, "react-dom"),
  "react/jsx-runtime": path.join(appNodeModulesRoot, "react/jsx-runtime"),
  "react/jsx-dev-runtime": path.join(appNodeModulesRoot, "react/jsx-dev-runtime"),
};
const existingBlockList = config.resolver.blockList;
let defaultBlockList = [];
if (Array.isArray(existingBlockList)) {
  defaultBlockList = existingBlockList;
} else if (existingBlockList) {
  defaultBlockList = [existingBlockList];
}

config.resolver.blockList = [
  ...defaultBlockList,
  new RegExp(
    `(^${escapedAppSrcRoot}${pathSeparatorPattern}.*\\.(test|spec)\\.(ts|tsx)$|${pathSeparatorPattern}__tests__${pathSeparatorPattern}.*|^${escapedWorkspaceRoot}(?:${pathSeparatorPattern}packages${pathSeparatorPattern}[^\\\\/]+)?${pathSeparatorPattern}\\.dev${pathSeparatorPattern}.*|^${escapedWorkspaceRoot}${pathSeparatorPattern}\\.claude${pathSeparatorPattern}worktrees${pathSeparatorPattern}.*)$`,
  ),
];

function wrapCacheStoreWithConcurrencyLimit(store, maxConcurrent = 64) {
  if (!store || typeof store.get !== "function" || typeof store.set !== "function") {
    return store;
  }
  let active = 0;
  const queue = [];
  const acquire = () =>
    new Promise((resolveSlot) => {
      if (active < maxConcurrent) {
        active += 1;
        resolveSlot();
      } else {
        queue.push(resolveSlot);
      }
    });
  const release = () => {
    const next = queue.shift();
    if (next) {
      next();
    } else {
      active -= 1;
    }
  };
  const runWithRetry = async (fn, isRead) => {
    await acquire();
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await fn();
        } catch (err) {
          const code = err && err.code;
          const isTransientFsError = code === "EMFILE" || code === "ENFILE" || code === "EBUSY";
          if (isTransientFsError && attempt < 4) {
            await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
            continue;
          }
          if (isTransientFsError) {
            return isRead ? null : undefined;
          }
          throw err;
        }
      }
    } finally {
      release();
    }
  };

  const originalGet = store.get.bind(store);
  const originalSet = store.set.bind(store);
  store.get = (key) => runWithRetry(() => originalGet(key), true);
  store.set = (key, value) => runWithRetry(() => originalSet(key, value), false);
  return store;
}

if (Array.isArray(config.cacheStores)) {
  config.cacheStores = config.cacheStores.map((store) => wrapCacheStoreWithConcurrencyLimit(store));
}

function isLocalModuleImport(moduleName) {
  return (
    moduleName.startsWith("./") ||
    moduleName.startsWith("../") ||
    moduleName.startsWith("@/") ||
    path.isAbsolute(moduleName)
  );
}

function resolveWithCustomWebOverlay(context, moduleName, platform) {
  const shouldResolveCustomWebVariant =
    platform === "web" &&
    customWebPlatform.length > 0 &&
    customWebPlatform !== "web" &&
    isLocalModuleImport(moduleName);

  if (shouldResolveCustomWebVariant) {
    const overlayContext = {
      ...context,
      // Resolve only "<custom-platform>.<ext>" variants in overlay mode.
      sourceExts: context.sourceExts.map((ext) => `${customWebPlatform}.${ext}`),
      preferNativePlatform: false,
    };

    try {
      return defaultResolveRequest(overlayContext, moduleName, null);
    } catch {
      // Ignore overlay misses and continue with normal web resolution.
    }
  }

  return defaultResolveRequest(context, moduleName, platform);
}

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (
    isWatchdogBuild &&
    platform === "android" &&
    /[/\\]Renderer[/\\]shims[/\\]/.test(context.originModulePath) &&
    /implementations\/(ReactFabric|ReactNativeRenderer)-prod$/.test(moduleName)
  ) {
    return defaultResolveRequest(context, moduleName.replace(/-prod$/, "-profiling"), platform);
  }
  if (isWebProfilingBuild && platform === "web" && moduleName === "react-dom/client") {
    return defaultResolveRequest(context, "react-dom/profiling", platform);
  }
  if (isFdroidBuild && platform === "android" && fdroidModuleOverrides[moduleName]) {
    return resolveWithCustomWebOverlay(context, fdroidModuleOverrides[moduleName], platform);
  }

  return resolveWithCustomWebOverlay(context, moduleName, platform);
};

if (process.env.PASEO_SERVE_SIM_PREVIEW === "1") {
  const { simMiddleware } = require("serve-sim/middleware");
  const originalEnhanceMiddleware = config.server?.enhanceMiddleware;
  config.server = config.server ?? {};
  config.server.enhanceMiddleware = (metroMiddleware, server) => {
    const middleware = originalEnhanceMiddleware
      ? originalEnhanceMiddleware(metroMiddleware, server)
      : metroMiddleware;
    const serveSimulator = simMiddleware({
      basePath: "/.sim",
      device: process.env.PASEO_SERVE_SIM_DEVICE_UDID,
    });
    return (req, res, next) => {
      serveSimulator(req, res, (error) => {
        if (error) {
          if (next) {
            next(error);
            return;
          }
          throw error;
        }
        middleware(req, res, next);
      });
    };
  };
}

module.exports = config;

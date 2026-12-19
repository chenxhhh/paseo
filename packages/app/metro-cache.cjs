const { setTimeout: delay } = require("node:timers/promises");

// Metro can queue a cache lookup per module before any transform worker runs.
// Leave handles available for the watcher, HMR and error reporting.
function limitCacheIO(store, limit = 64) {
  const waiting = [];
  let active = 0;
  let nextWarning = 0;

  function wrap(operation, fallback) {
    return async (...args) => {
      if (active < limit) active++;
      else await new Promise((resolve) => waiting.push(resolve));
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            return await operation.apply(store, args);
          } catch (error) {
            if (!["EMFILE", "ENFILE", "EBUSY"].includes(error?.code)) throw error;
            if (Date.now() >= nextWarning) {
              nextWarning = Date.now() + 30000;
              console.warn("[metro-cache]", error.code, { active, queued: waiting.length });
            }
            if (attempt === 4) return fallback;
            await delay(15 * (attempt + 1));
          }
        }
      } finally {
        const next = waiting.shift();
        if (next) next();
        else active--;
      }
    };
  }
  store.get = wrap(store.get, null);
  store.set = wrap(store.set, undefined);
}

module.exports = { limitCacheIO };

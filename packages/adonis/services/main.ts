import { type ConfigValue } from '@adonis-agora/config-core';
import { filteredChangeListener } from '../src/key_pattern.js';
import { getRuntime, hasRuntime } from '../src/services/accessor.js';
import type { ConfigChangeSet } from '../src/topology/tenant_client.js';

interface ConfigOnChange {
  (listener: (change: ConfigChangeSet) => void): () => void;
  (pattern: string, listener: (change: ConfigChangeSet) => void): () => void;
}

/** Properties a proxy must never turn into a config node (`await`, JSON serialization). */
const RESERVED_PROPS = new Set(['then', 'toJSON']);

function readValue<T = ConfigValue>(key: string, fallback?: T): ConfigValue | T | undefined {
  if (!hasRuntime()) return fallback;
  return getRuntime().get(key, fallback as ConfigValue | undefined) as ConfigValue | T | undefined;
}

function configKeys(): string[] {
  return hasRuntime() ? Object.keys(getRuntime().all()) : [];
}

function hasNestedKeys(path: string): boolean {
  const prefix = `${path}.`;
  return configKeys().some((key) => key.startsWith(prefix));
}

/**
 * Subscribes to changes: a tenant's fetched document, or the server app's own scope. Returns an
 * unsubscribe function. With a pattern (`sentinel.*`), only fires when a reloadable key matching
 * it was applied live.
 */
const onChange = ((
  patternOrListener: string | ((change: ConfigChangeSet) => void),
  maybeListener?: (change: ConfigChangeSet) => void,
): (() => void) => {
  if (typeof patternOrListener === 'function') {
    return hasRuntime() ? getRuntime().onChange(patternOrListener) : () => {};
  }
  const listener = filteredChangeListener(patternOrListener, maybeListener);
  return hasRuntime() ? getRuntime().onChange(listener) : () => {};
}) as ConfigOnChange;

/**
 * Live view of the config subtree at `path` (`config.sentinel.mode` → `get('sentinel.mode')`).
 * Every read goes through the current values, so a reloaded key is visible without re-reading
 * the root.
 */
function configTree(path: string[]): Record<string, unknown> {
  const current = path.join('.');
  const resolve = (prop: string) => {
    if (!hasRuntime()) return { found: false as const };
    const key = `${current}.${prop}`;
    const value = getRuntime().get(key);
    if (value !== undefined) return { found: true as const, value };
    if (hasNestedKeys(key)) return { found: true as const, value: configTree([...path, prop]) };
    return { found: false as const };
  };

  return new Proxy<Record<string, unknown>>(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== 'string' || RESERVED_PROPS.has(prop)) return undefined;
        const resolved = resolve(prop);
        return resolved.found ? resolved.value : undefined;
      },
      has(_target, prop) {
        if (typeof prop !== 'string' || RESERVED_PROPS.has(prop)) return false;
        return resolve(prop).found;
      },
      ownKeys() {
        if (!hasRuntime()) return [];
        const prefix = `${current}.`;
        const segments = new Set<string>();
        for (const key of configKeys()) {
          if (!key.startsWith(prefix)) continue;
          const segment = key.slice(prefix.length).split('.')[0];
          if (segment) segments.add(segment);
        }
        return [...segments];
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop !== 'string' || RESERVED_PROPS.has(prop)) return undefined;
        const resolved = resolve(prop);
        return resolved.found
          ? { configurable: true, enumerable: true, writable: false, value: resolved.value }
          : undefined;
      },
    },
  );
}

/**
 * `import config from '@adonis-agora/config/services/main'` — the tenant's configuration.
 *
 * ```ts
 * import config from '@adonis-agora/config/services/main'
 *
 * config.checkout.timeoutMs              // reads `checkout.timeoutMs` live
 * config.get('checkout.timeoutMs', 3000) // same, with a fallback
 * config.get('db.host')                  // boot-time: changes need a restart
 * config.status()                        // where the values came from
 * ```
 *
 * Property access reads the live value on every access (a reloaded key shows up immediately) and
 * returns a proxy for nested paths. The methods of this service (`get`, `all`, `nested`, `status`,
 * `onChange`, ...) take precedence over a top-level key of the same name; use `config.get(key)` for
 * those. A key whose value is a primitive is returned as is; a path with child keys returns a
 * proxy that also works with `Object.keys`, spread and `JSON.stringify`.
 *
 * On a control plane or a standalone app, `get` reads that app's own scope from the store; on a
 * tenant it reads what the tenant fetched.
 */
const baseConfig = {
  /** Whether the config runtime is booted (safe to call from anywhere). */
  get ready(): boolean {
    return hasRuntime();
  },

  get<T = ConfigValue>(key: string, fallback?: T): ConfigValue | T | undefined {
    return readValue(key, fallback);
  },

  /** One value as a string, for env-shaped settings. */
  getString(key: string, fallback?: string): string | undefined {
    const value = readValue(key, undefined);
    if (value === undefined) return fallback;
    return typeof value === 'string' ? value : JSON.stringify(value);
  },

  all(): Record<string, ConfigValue> {
    return hasRuntime() ? getRuntime().all() : {};
  },

  /**
   * The values this app's pages may read: the keys listed in `browser.keys`, never a secret. Share
   * them with Inertia (`sharedData: { config: () => config.browser() }`) or Edge.
   */
  browser(): Record<string, ConfigValue> {
    return hasRuntime() ? getRuntime().browser() : {};
  },

  /** The same values as nested JSON (`db.port` → `{ db: { port } }`). */
  nested(): Record<string, ConfigValue> {
    return hasRuntime() ? getRuntime().nested() : {};
  },

  get environment(): string | undefined {
    return hasRuntime() ? getRuntime().environment : undefined;
  },

  get app(): string | undefined {
    return hasRuntime() ? getRuntime().app : undefined;
  },

  get topology(): 'standalone' | 'control-plane' | 'tenant' | undefined {
    return hasRuntime() ? getRuntime().topology : undefined;
  },

  /**
   * Where the values came from, the version and whether they are running stale: a tenant's loaded
   * document, or the server app's own scope (`source: 'store'`).
   */
  status() {
    return hasRuntime() ? getRuntime().status() : undefined;
  },

  /** The tenant client (undefined on a server). */
  get client() {
    return hasRuntime() ? getRuntime().client : undefined;
  },

  /** The store (undefined on a tenant). */
  get store() {
    return hasRuntime() ? getRuntime().store : undefined;
  },

  onChange,
};

function createConfigProxy() {
  const configValue = (prop: string) => {
    if (!hasRuntime()) return { found: false as const };
    const value = getRuntime().get(prop);
    if (value !== undefined) return { found: true as const, value };
    if (hasNestedKeys(prop)) return { found: true as const, value: configTree([prop]) };
    return { found: false as const };
  };

  return new Proxy(baseConfig, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol' || prop in target || RESERVED_PROPS.has(prop)) {
        return Reflect.get(target, prop, receiver);
      }
      const resolved = configValue(prop);
      return resolved.found ? resolved.value : undefined;
    },
    has(target, prop) {
      if (prop in target) return true;
      if (typeof prop !== 'string' || RESERVED_PROPS.has(prop)) return false;
      return configValue(prop).found;
    },
    ownKeys(target) {
      const keys = new Set<string | symbol>(Reflect.ownKeys(target));
      for (const key of configKeys()) {
        const segment = key.split('.')[0];
        if (segment) keys.add(segment);
      }
      return [...keys];
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop in target) return Reflect.getOwnPropertyDescriptor(target, prop);
      if (typeof prop !== 'string' || RESERVED_PROPS.has(prop)) return undefined;
      const resolved = configValue(prop);
      return resolved.found
        ? { configurable: true, enumerable: true, writable: false, value: resolved.value }
        : undefined;
    },
  });
}

// biome-ignore lint/suspicious/noExplicitAny: dynamic dot-path access (`config.sentinel.mode`) has no static schema.
type ConfigService = typeof baseConfig & Record<string, any>;

const config = createConfigProxy() as ConfigService;

export default config;

import { type ConfigValue } from '@adonis-agora/config-core';
import { filteredChangeListener } from '../src/key_pattern.js';
import { getRuntime, hasRuntime } from '../src/services/accessor.js';
import type { ConfigChangeSet } from '../src/topology/tenant_client.js';

interface ConfigOnChange {
  (listener: (change: ConfigChangeSet) => void): () => void;
  (pattern: string, listener: (change: ConfigChangeSet) => void): () => void;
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
 * `import config from '@adonis-agora/config/services/main'` — the tenant's configuration.
 *
 * ```ts
 * import config from '@adonis-agora/config/services/main'
 *
 * config.get('checkout.timeoutMs', 3000)   // reloadable: changes apply without a restart
 * config.get('db.host')                    // boot-time: changes need a restart
 * config.status()                          // where the values came from
 * ```
 *
 * On a control plane or a standalone app, `get` reads that app's own scope from the store; on a
 * tenant it reads what the tenant fetched.
 */
const config = {
  /** Whether the config runtime is booted (safe to call from anywhere). */
  get ready(): boolean {
    return hasRuntime();
  },

  get<T = ConfigValue>(key: string, fallback?: T): ConfigValue | T | undefined {
    if (!hasRuntime()) return fallback;
    return getRuntime().get(key, fallback as ConfigValue | undefined) as
      | ConfigValue
      | T
      | undefined;
  },

  /** One value as a string, for env-shaped settings. */
  getString(key: string, fallback?: string): string | undefined {
    const value = config.get(key, undefined);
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

export default config;

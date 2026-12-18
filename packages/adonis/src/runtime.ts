import type { ConfigValue } from '@adonis-agora/config-core';
import type { ControlPlane } from './http/control_plane.js';
import type { ServerStatus } from './local_config.js';
import type { ConfigStore } from './store/store.js';
import type { ConfigChangeSet, TenantClient, TenantStatus } from './topology/tenant_client.js';
import type { TenantKeyring } from './topology/tenant_keyring.js';

/** Everything the provider built, shared by the service, the console and the commands. */
export interface ConfigRuntime {
  topology: 'standalone' | 'control-plane' | 'tenant';
  /** The environment this process belongs to. */
  environment: string;
  /** The app name on a standalone/control-plane, the partition on a tenant. */
  app: string;
  /** Control plane and standalone only. */
  store?: ConfigStore;
  controlPlane?: ControlPlane;
  /** Tenant only. */
  client?: TenantClient;
  /** Tenant only: the app's own X25519 keyring (opens secrets sealed to it). */
  keys?: TenantKeyring;
  /** Whether an encryption codec is configured (secrets can be stored and read). */
  secrets: boolean;
  /** `true` when the tenant lets local env win (`tenant.localEnv`, on outside production). */
  localEnv: boolean;
  /** One value: the tenant's resolved config, or the server app's own document. */
  get(key: string, fallback?: ConfigValue): ConfigValue | undefined;
  /** Every value the app may use. */
  all(): Record<string, ConfigValue>;
  /** The same values as nested JSON (`db.port` → `{ db: { port } }`). */
  nested(): Record<string, ConfigValue>;
  /** The values the browser may read (`browser.keys`); empty when none are listed. */
  browser(): Record<string, ConfigValue>;
  /**
   * What the tenant loaded, or what a server app's own scope holds: source, version, staleness.
   * Undefined on a server without an own scope (`app` and `APP_NAME` both unset).
   */
  status(): TenantStatus | ServerStatus | undefined;
  /** Subscribes to configuration changes; returns an unsubscribe function. */
  onChange(listener: (change: ConfigChangeSet) => void): () => void;
}

import {
  type ConfigDocument,
  type ConfigDocumentView,
  type ConfigEntryView,
  type ConfigScope,
  type ConfigValue,
  parseVaultReference,
  unflattenObject,
} from '@adonis-agora/config-core';
import type { VaultResolver } from './define_config.js';
import { filteredChangeListener } from './key_pattern.js';
import type { ConfigStore } from './store/store.js';
import type { ConfigChangeSet } from './topology/tenant_client.js';

/** Where a server app's own configuration stands: the scope, the version it booted with, its errors. */
export interface ServerStatus {
  app: string;
  environment: string;
  label: string;
  /** Where the current values came from: the store, or nothing yet. */
  source: 'store' | 'none';
  version: number;
  fingerprint: string;
  loadedAt: Date | null;
  lastError: string | null;
  /** The last read failed and the values are the last ones loaded. */
  stale: boolean;
  streaming: false;
  localEnv: false;
}

export interface LocalConfigOptions {
  store: ConfigStore;
  scope: ConfigScope;
  /** Resolves `vault://` references of this scope when reading its own document. */
  vault?: VaultResolver;
  logger?: {
    info(message: string): void;
    warn(message: string): void;
  };
}

/**
 * A standalone app's (or a control plane's own) configuration, read from the store like a tenant
 * reads from the control plane: split into **boot** values and **live** values. A reloadable key's
 * new value is visible immediately; everything else keeps the value the process booted with until
 * it restarts. `refresh()` re-reads the scope and reports what changed.
 */
export class LocalConfig {
  readonly scope: ConfigScope;
  readonly #store: ConfigStore;
  readonly #vault: VaultResolver | undefined;
  readonly #logger: LocalConfigOptions['logger'];
  readonly #listeners = new Set<(change: ConfigChangeSet) => void>();
  #boot: Record<string, ConfigEntryView> | null = null;
  #live: Record<string, ConfigEntryView> = {};
  /** The last document read, before boot/live splitting. */
  #document: ConfigDocumentView | null = null;
  #initialized = false;
  #version = 0;
  #fingerprint = '';
  #loadedAt: Date | null = null;
  #lastError: string | null = null;
  #source: ServerStatus['source'] = 'none';
  #refreshing: Promise<boolean> | undefined;
  #refreshQueued = false;

  constructor(options: LocalConfigOptions) {
    this.scope = options.scope;
    this.#store = options.store;
    this.#vault = options.vault;
    this.#logger = options.logger;
  }

  get app(): string {
    return this.scope.app;
  }

  get environment(): string {
    return this.scope.environment;
  }

  get label(): string {
    return this.scope.label;
  }

  /** The version of the last document read (0 when the scope has nothing yet). */
  get version(): number {
    return this.#version;
  }

  /** Loads the scope once (no timers). Errors are recorded in `status()`, never thrown. */
  async load(): Promise<void> {
    await this.refresh();
  }

  /**
   * Re-reads the scope now; returns whether anything changed. A refresh requested while one is in
   * flight does not get lost: it queues one more read before the shared promise resolves.
   */
  refresh(): Promise<boolean> {
    if (this.#refreshing) {
      this.#refreshQueued = true;
      return this.#refreshing;
    }
    this.#refreshing = (async () => {
      let changed = false;
      for (;;) {
        this.#refreshQueued = false;
        changed = (await this.#refresh()) || changed;
        if (!this.#refreshQueued) break;
      }
      this.#refreshing = undefined;
      return changed;
    })();
    return this.#refreshing;
  }

  async #refresh(): Promise<boolean> {
    try {
      const document = await this.#store.read(this.scope);
      this.#lastError = null;
      if (!document) {
        if (!this.#initialized) {
          this.#initialized = true;
          this.#boot = {};
          this.#live = {};
          this.#source = 'none';
        }
        return false;
      }
      if (
        this.#initialized &&
        this.#document &&
        document.version === this.#version &&
        document.fingerprint === this.#fingerprint
      ) {
        return false;
      }
      return await this.#apply(document);
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : String(error);
      this.#logger?.warn(
        `[@adonis-agora/config] ${this.scope.app}: could not read the configuration from the store (${this.#lastError})`,
      );
      return false;
    }
  }

  /** Converts the stored document to views, resolving vault references and masking sealed entries. */
  async #view(document: ConfigDocument): Promise<Record<string, ConfigEntryView>> {
    const entries: Record<string, ConfigEntryView> = {};
    for (const [key, entry] of Object.entries(document.entries)) {
      // A sealed value is opaque ciphertext here: only the target app's private key opens it.
      if (entry.sealedTo !== undefined) {
        const { value: _value, ...rest } = entry;
        entries[key] = { ...rest, masked: true };
        continue;
      }
      if (entry.vault !== undefined) {
        let resolved: ConfigValue | undefined;
        if (this.#vault) {
          try {
            resolved = await this.#vault(parseVaultReference(entry.vault), { scope: this.scope });
          } catch {
            resolved = undefined;
          }
        }
        if (resolved !== undefined) {
          entries[key] = { ...entry, value: resolved, masked: false };
        } else {
          const { value: _value, ...rest } = entry;
          entries[key] = { ...rest, masked: true };
        }
        continue;
      }
      entries[key] = { ...entry, masked: false };
    }
    return entries;
  }

  async #apply(document: ConfigDocument): Promise<boolean> {
    const entries = await this.#view(document);
    const previous = this.#document?.entries ?? {};
    const first = !this.#initialized;
    this.#document = {
      app: document.app,
      environment: document.environment,
      label: document.label,
      version: document.version,
      entries,
      createdAt: document.createdAt,
      createdBy: document.createdBy,
      ...(document.message !== undefined ? { message: document.message } : {}),
      fingerprint: document.fingerprint,
    };
    this.#version = document.version;
    this.#fingerprint = document.fingerprint;
    this.#loadedAt = new Date();
    this.#source = 'store';
    if (first) {
      this.#boot = { ...entries };
      this.#live = {};
      this.#initialized = true;
      this.#logger?.info(
        `[@adonis-agora/config] ${this.scope.app}/${this.scope.environment}/${this.scope.label}: ${Object.keys(entries).length} entries at v${document.version}`,
      );
      return true;
    }

    const changes: string[] = [];
    const keys = new Set([...Object.keys(previous), ...Object.keys(entries)]);
    for (const key of keys) {
      const before = previous[key];
      const after = entries[key];
      const changed =
        JSON.stringify(before?.value ?? null) !== JSON.stringify(after?.value ?? null) ||
        (before?.masked ?? false) !== (after?.masked ?? false) ||
        before?.vault !== after?.vault ||
        before?.sealedTo?.kid !== after?.sealedTo?.kid ||
        before?.reloadable !== after?.reloadable ||
        (before?.browser === true) !== (after?.browser === true);
      if (changed) changes.push(key);
    }
    const reloadable: string[] = [];
    const restartRequired: string[] = [];
    for (const key of changes) {
      if (this.#isReloadable(entries[key] ?? previous[key])) {
        reloadable.push(key);
        const after = entries[key];
        if (after === undefined) {
          delete this.#live[key];
          if (this.#boot) delete this.#boot[key];
        } else {
          this.#live[key] = after;
        }
      } else {
        restartRequired.push(key);
      }
    }
    if (reloadable.length > 0 || restartRequired.length > 0) {
      this.#emit({
        version: document.version,
        fingerprint: document.fingerprint,
        reloadable,
        restartRequired,
        added: changes.filter((key) => previous[key] === undefined && entries[key] !== undefined),
        removed: changes.filter((key) => previous[key] !== undefined && entries[key] === undefined),
      });
    }
    if (restartRequired.length > 0) {
      this.#logger?.warn(
        `[@adonis-agora/config] ${this.scope.app}: ${restartRequired.length} changed key(s) need a restart (${restartRequired.join(', ')})`,
      );
    }
    return reloadable.length > 0 || restartRequired.length > 0;
  }

  #isReloadable(entry: ConfigEntryView | undefined): boolean {
    return entry?.reloadable === true;
  }

  /** The values as the app may use them: reloadable keys from the latest document, the rest from boot. */
  values(): Record<string, ConfigValue> {
    const out: Record<string, ConfigValue> = {};
    for (const [key, entry] of Object.entries(this.entries())) {
      if (entry.value === undefined) continue;
      out[key] = entry.value;
    }
    return out;
  }

  /** The whole current document, as nested JSON (`db.port` → `{ db: { port } }`). */
  nested(): Record<string, ConfigValue> {
    return unflattenObject(this.values());
  }

  /** One value. Boot-time keys keep their boot value until the process restarts. */
  get<T = ConfigValue>(key: string, fallback?: T): ConfigValue | T | undefined {
    const entry = this.#entry(key);
    if (entry?.value !== undefined) return entry.value;
    return fallback;
  }

  has(key: string): boolean {
    return this.#entry(key)?.value !== undefined;
  }

  /** Every entry of the current document (flags included). */
  entries(): Record<string, ConfigEntryView> {
    return { ...(this.#boot ?? {}), ...this.#live };
  }

  #entry(key: string): ConfigEntryView | undefined {
    const live = this.#live[key];
    if (live !== undefined) return live;
    return this.#boot?.[key];
  }

  status(): ServerStatus {
    return {
      app: this.scope.app,
      environment: this.scope.environment,
      label: this.scope.label,
      source: this.#source,
      version: this.#version,
      fingerprint: this.#fingerprint,
      loadedAt: this.#loadedAt,
      lastError: this.#lastError,
      stale: this.#lastError !== null && this.#source !== 'none',
      streaming: false,
      localEnv: false,
    };
  }

  /**
   * Subscribes to changes. With a pattern (`sentinel.*`, `site.banner`), only fires when a
   * reloadable key matching it was applied live.
   */
  onChange(listener: (change: ConfigChangeSet) => void): () => void;
  onChange(pattern: string, listener: (change: ConfigChangeSet) => void): () => void;
  onChange(
    patternOrListener: string | ((change: ConfigChangeSet) => void),
    maybeListener?: (change: ConfigChangeSet) => void,
  ): () => void {
    const listener =
      typeof patternOrListener === 'function'
        ? patternOrListener
        : filteredChangeListener(patternOrListener, maybeListener);
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(change: ConfigChangeSet): void {
    for (const listener of this.#listeners) {
      try {
        listener(change);
      } catch {
        // a listener must not break the refresh loop
      }
    }
  }
}

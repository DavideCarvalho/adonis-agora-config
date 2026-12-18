import type { ConfigDocumentView, ConfigScope } from '@adonis-agora/config-core';

/** The application surface a transport factory may resolve an optional peer from. */
export interface ConfigTransportContext {
  app: {
    container: {
      make(token: unknown): Promise<unknown>;
      hasBinding?(token: unknown): boolean;
    };
    config: { get<T>(key: string, fallback?: T): T };
  };
}

/**
 * Runtime details the tenant passes to a transport's `watch()`: the auth material and the resolved
 * control-plane URL. Optional, so two-argument watch implementations (redis, durable, custom) keep
 * working.
 */
export interface ConfigTransportWatchContext {
  /** The bearer token for the tenant, without the `Bearer ` prefix (when available). */
  token?: string;
  /** Request headers for the watch connection (includes `authorization` and the `x-config-*` scope headers). */
  headers?: Record<string, string>;
  /** The resolved control-plane base URL (`transport.url ?? tenant.url`), without a trailing slash. */
  url?: string;
  /** Resolves a fresh tenant token, for watch transports that reconnect after a token expires. */
  getToken?: () => Promise<string>;
}

/**
 * How a tenant and a control plane talk. The default (`http`) is conditional GET over HTTP with
 * polling; the other drivers provide the **watch** channel (a value-free "changed" notification;
 * the tenant fetches the document over HTTP, authenticated). Browsers, the console and every public
 * endpoint always use the control plane's HTTP API, whatever transport the tenants use.
 */
export interface ConfigTransport {
  kind: 'http' | 'redis' | 'durable' | 'transmit' | 'socket';
  /** Overrides the control-plane URL (`transports.http({ url })`). */
  url?: string;
  /** Replaces the global fetch (proxy, mTLS, crypto envelope, tests). */
  fetch?: typeof fetch;
  /** Timeout for the HTTP fetch, in ms. */
  timeoutMs?: number;
  /** Control plane: announce a new version, with the masked document for a broker snapshot. */
  publish?(scope: ConfigScope, version: number, snapshot: ConfigDocumentView): Promise<void>;
  /** Tenant: receive "changed" notifications; returns a stop function. */
  watch?(
    scope: ConfigScope,
    onChanged: (version: number) => void,
    context?: ConfigTransportWatchContext,
  ): Promise<() => void>;
  /** Tenant: last masked document kept by the broker (a boot fallback when there is no local one). */
  snapshot?(scope: ConfigScope): Promise<ConfigDocumentView | null>;
}

/** A lazy transport factory, like durable's `transports.*`. Peer deps load only when selected. */
export type ConfigTransportFactory = (context: ConfigTransportContext) => Promise<ConfigTransport>;

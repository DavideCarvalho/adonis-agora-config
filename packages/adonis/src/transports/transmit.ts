import { randomUUID } from 'node:crypto';
import {
  changedVersionOf,
  configChangedPayload,
  configChannelName,
  errorMessage,
} from './realtime.js';
import type { ConfigTransport, ConfigTransportFactory } from './types.js';

/** The slice of `@adonisjs/transmit/services/main` this transport uses. */
export interface TransmitServiceLike {
  broadcast(channel: string, payload: unknown): unknown;
}

export interface TransmitServiceModule {
  default: TransmitServiceLike;
}

export interface TransmitSubscribeOptions {
  /** Base URL where the transmit endpoints are mounted (no trailing slash). */
  url: string;
  channel: string;
  fetch: typeof fetch;
  token?: string;
  headers?: Record<string, string>;
  getToken?: () => Promise<string>;
  reconnectDelayMs?: number;
  reconnectMaxDelayMs?: number;
  connectTimeoutMs?: number;
  onError?: (error: unknown) => void;
}

/** Starts a transmit subscription; resolves once connected/subscribed, returns the stop function. */
export type TransmitSubscribe = (
  options: TransmitSubscribeOptions,
  onMessage: (payload: unknown) => void,
) => Promise<() => void>;

export interface TransmitClientLike {
  subscribe: TransmitSubscribe;
}

export interface TransmitTransportConfig {
  /** Override the control-plane URL (default: `tenant.url`). */
  url?: string;
  /**
   * Override the base URL the transmit endpoints are mounted on. Defaults to `url`, then the
   * tenant's control-plane URL. Useful when the control plane lives under a prefix
   * (`https://config.example.com/_config`) and transmit is mounted at the root.
   */
  baseUrl?: string;
  /** Channel prefix. Default `config`; the scope is always appended (`config/<app>/<env>/<label>`). */
  channel?: string;
  /** Replaces the global fetch for config requests and the watch SSE/HTTP calls. */
  fetch?: typeof fetch;
  /** Bearer token for the watch connection; default the tenant token passed by `TenantClient`. */
  token?: string;
  /** A `@adonisjs/transmit` service (or fake) used for broadcasts; default the lazy service import. */
  service?: TransmitServiceLike;
  /** Overrides the lazy `@adonisjs/transmit/services/main` import (tests/custom wiring). */
  importService?: () => Promise<TransmitServiceModule>;
  /** Overrides the built-in fetch/SSE watch client (tests/custom wiring). */
  client?: TransmitClientLike;
  /** Shorthand for `client: { subscribe }` (tests/custom wiring). */
  subscribe?: TransmitSubscribe;
  /** Initial reconnect delay for the built-in watch client, in ms. Default 1000. */
  reconnectDelayMs?: number;
  /** Maximum reconnect delay for the built-in watch client, in ms. Default 30000. */
  reconnectMaxDelayMs?: number;
  /** How long the initial connect + subscribe may take before falling back to polling, in ms. */
  connectTimeoutMs?: number;
  /** Receives background watch errors (reconnects); the tenant polls regardless. */
  onError?: (error: unknown) => void;
}

// A non-literal specifier on purpose: `@adonisjs/transmit` is an optional peer, loaded only when
// this driver publishes. A literal import would fail this package's `tsc` without the peer.
const TRANSMIT_SERVICE = '@adonisjs/transmit/services/main';

const defaultImportService = (): Promise<TransmitServiceModule> =>
  import(TRANSMIT_SERVICE) as Promise<TransmitServiceModule>;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

interface OpenConnection {
  uid: string;
  abort: AbortController;
  done: Promise<void>;
}

const parseSseBlock = (block: string): unknown => {
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (!line.startsWith('data:')) continue;
    data.push(line.slice(5).replace(/^ /, ''));
  }
  if (data.length === 0) return undefined;
  try {
    return JSON.parse(data.join('\n')) as unknown;
  } catch {
    return undefined;
  }
};

/**
 * The built-in transmit watch client: a small fetch-based SSE client (Node 24 has no global
 * `EventSource`) that follows transmit's protocol: `GET /__transmit/events?uid=…` for the stream,
 * `POST /__transmit/subscribe` / `/unsubscribe` with `{ uid, channel }`. Reconnects with backoff
 * while the tenant runs; refreshes the bearer token through `getToken` on every attempt.
 */
export const subscribeTransmit: TransmitSubscribe = async (options, onMessage) => {
  const base = options.url.replace(/\/$/, '');
  const fetchImpl = options.fetch.bind(globalThis);
  const initialBackoff = Math.max(1, options.reconnectDelayMs ?? 1_000);
  const maxBackoff = Math.max(initialBackoff, options.reconnectMaxDelayMs ?? 30_000);
  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  let stopped = false;
  let active: OpenConnection | undefined;

  const headersFor = async (extra: Record<string, string>): Promise<Record<string, string>> => {
    const headers: Record<string, string> = { ...(options.headers ?? {}), ...extra };
    let token = options.token;
    if (options.getToken) {
      try {
        token = await options.getToken();
      } catch {
        // Keep the last known token; polling covers an expired one.
      }
    }
    if (typeof token === 'string' && token.length > 0) {
      headers.authorization = `Bearer ${token}`;
    }
    return headers;
  };

  const unsubscribe = async (uid: string): Promise<void> => {
    try {
      const headers = await headersFor({
        accept: 'application/json',
        'content-type': 'application/json',
      });
      await fetchImpl(`${base}/__transmit/unsubscribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ uid, channel: options.channel }),
      });
    } catch {
      // Best effort: the server drops the subscription when the SSE connection closes too.
    }
  };

  const open = async (): Promise<OpenConnection> => {
    const uid = randomUUID();
    const abort = new AbortController();
    const timer = setTimeout(() => {
      abort.abort(new Error(`transmit connect timed out after ${connectTimeoutMs}ms`));
    }, connectTimeoutMs);
    timer.unref?.();
    try {
      const sseHeaders = await headersFor({ accept: 'text/event-stream' });
      const events = await fetchImpl(`${base}/__transmit/events?uid=${encodeURIComponent(uid)}`, {
        method: 'GET',
        headers: sseHeaders,
        signal: abort.signal,
      });
      if (!events.ok || !events.body) {
        abort.abort();
        throw new Error(`transmit events answered ${events.status}`);
      }
      const subscribeHeaders = await headersFor({
        accept: 'application/json',
        'content-type': 'application/json',
      });
      const subscribed = await fetchImpl(`${base}/__transmit/subscribe`, {
        method: 'POST',
        headers: subscribeHeaders,
        body: JSON.stringify({ uid, channel: options.channel }),
        signal: abort.signal,
      });
      if (!subscribed.ok) {
        abort.abort();
        throw new Error(`transmit subscribe answered ${subscribed.status}`);
      }
      clearTimeout(timer);

      const done = (async () => {
        const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        try {
          for (;;) {
            const { value, done: ended } = await reader.read();
            if (ended) break;
            if (!value) continue;
            buffer = (buffer + value).replace(/\r\n/g, '\n');
            let boundary = buffer.indexOf('\n\n');
            while (boundary !== -1) {
              const block = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              const message = parseSseBlock(block);
              if (message && typeof message === 'object') {
                const record = message as { channel?: unknown; payload?: unknown };
                if (record.channel === options.channel) onMessage(record.payload);
              }
              boundary = buffer.indexOf('\n\n');
            }
          }
        } finally {
          try {
            await reader.cancel();
          } catch {
            // already closed
          }
        }
      })();

      return { uid, abort, done };
    } catch (error) {
      clearTimeout(timer);
      if (!abort.signal.aborted) abort.abort();
      throw error;
    }
  };

  try {
    active = await open();
  } catch (error) {
    stopped = true;
    throw new Error(
      `[@adonis-agora/config] transmit watch could not connect to ${base}/__transmit (${errorMessage(error)})`,
      { cause: error },
    );
  }

  void (async () => {
    let backoff = initialBackoff;
    while (!stopped) {
      const current = active;
      if (!current) break;
      await current.done.catch((error) => {
        if (!stopped) options.onError?.(error);
      });
      if (stopped) break;
      void unsubscribe(current.uid);
      let connected = false;
      while (!stopped && !connected) {
        await sleep(backoff);
        if (stopped) break;
        try {
          active = await open();
          connected = true;
          backoff = initialBackoff;
        } catch (error) {
          options.onError?.(error);
          backoff = Math.min(backoff * 2, maxBackoff);
        }
      }
    }
  })();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    const current = active;
    active = undefined;
    current?.abort.abort();
    if (current) void unsubscribe(current.uid);
  };
  return stop;
};

/**
 * Server-sent events (transmit) for the **watch** channel: the control plane broadcasts a value-free
 * `{ version, app, environment, label }` on the scope's channel; the tenant subscribes via
 * transmit's SSE protocol and still fetches the document over HTTP with its token. Optional peer:
 * `@adonisjs/transmit` on the control plane. The tenant watch client is self-contained (fetch).
 */
export function transmitTransport(config: TransmitTransportConfig = {}): ConfigTransportFactory {
  return async () => {
    const fetchImpl = config.fetch;
    const transport: ConfigTransport = {
      kind: 'transmit',
      ...(config.url !== undefined ? { url: config.url } : {}),
      ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
      async publish(scope, version) {
        let service = config.service;
        if (!service) {
          try {
            const loaded = await (config.importService ?? defaultImportService)();
            service = loaded?.default;
          } catch (error) {
            throw new Error(
              `[@adonis-agora/config] transports.transmit could not load @adonisjs/transmit (is the optional peer installed?): ${errorMessage(error)}`,
              { cause: error },
            );
          }
        }
        if (!service || typeof service.broadcast !== 'function') {
          throw new Error(
            '[@adonis-agora/config] transports.transmit has no transmit service to broadcast with',
          );
        }
        await service.broadcast(
          configChannelName(scope, config.channel),
          configChangedPayload(scope, version),
        );
      },
      async watch(scope, onChanged, context = {}) {
        const base = (config.baseUrl ?? context.url ?? config.url)?.replace(/\/$/, '');
        if (!base) {
          throw new Error(
            '[@adonis-agora/config] transports.transmit needs a base URL (set transports.transmit({ url }) or tenant.url)',
          );
        }
        const channel = configChannelName(scope, config.channel);
        const subscribe = config.subscribe ?? config.client?.subscribe ?? subscribeTransmit;
        const resolvedFetch = (fetchImpl ?? fetch).bind(globalThis);
        const token = config.token ?? context.token;
        return subscribe(
          {
            url: base,
            channel,
            fetch: resolvedFetch,
            ...(token !== undefined ? { token } : {}),
            ...(context.headers ? { headers: context.headers } : {}),
            ...(context.getToken ? { getToken: context.getToken } : {}),
            ...(config.reconnectDelayMs !== undefined
              ? { reconnectDelayMs: config.reconnectDelayMs }
              : {}),
            ...(config.reconnectMaxDelayMs !== undefined
              ? { reconnectMaxDelayMs: config.reconnectMaxDelayMs }
              : {}),
            ...(config.connectTimeoutMs !== undefined
              ? { connectTimeoutMs: config.connectTimeoutMs }
              : {}),
            ...(config.onError ? { onError: config.onError } : {}),
          },
          (payload) => {
            const version = changedVersionOf(payload, scope);
            if (version !== undefined) onChanged(version);
          },
        );
      },
    };
    return transport;
  };
}

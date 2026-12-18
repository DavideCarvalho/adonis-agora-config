import type { ConfigScope } from '@adonis-agora/config-core';
import {
  CONFIG_CHANGED_EVENT,
  changedVersionOf,
  configChangedPayload,
  configChannelName,
  errorMessage,
} from './realtime.js';
import type { ConfigTransport, ConfigTransportContext, ConfigTransportFactory } from './types.js';

/** The slice of `@adonisjs/socket`'s `SocketService` needed to broadcast. */
export interface SocketServiceLike {
  to(channel: string): { emit(event: string, data: unknown): unknown };
}

/** The slice of `@adonisjs/socket`'s `ChannelRouter` needed to register channels. */
export interface ChannelRouterLike {
  register(channel: unknown): void;
  list(): Array<{ pattern: string; name?: string; options?: unknown }>;
}

/** The `@adonisjs/socket` module slice used to define the config channel class. */
export interface BaseChannelModule {
  BaseChannel: new (...args: never[]) => object;
}

/** The channel returned by the socket client's `channel(name)`. */
export interface SocketClientChannelLike {
  listen(event: string, handler: (data: unknown) => void): unknown;
  subscribe(): Promise<unknown>;
  unsubscribe?(): Promise<unknown>;
}

export interface SocketClientLike {
  connect(): Promise<void>;
  channel(name: string): SocketClientChannelLike;
  disconnect(): void;
  onStateChange?(handler: (state: string) => void): (() => void) | undefined;
}

export interface SocketClientOptions {
  url: string;
  path: string;
  autoReconnect: boolean;
  reconnectDelay: number;
  reconnectMaxDelay: number;
}

export interface SocketClientModule {
  Socket: new (options: SocketClientOptions) => SocketClientLike;
}

export interface SocketTransportConfig {
  /** Override the control-plane URL (default: `tenant.url`); the socket origin is derived from it. */
  url?: string;
  /** WebSocket path. Default `/socket` (the `@adonisjs/socket` default). */
  path?: string;
  /** Channel prefix. Default `config`; the scope is always appended (`config/<app>/<env>/<label>`). */
  channel?: string;
  /** Channel middlewares (`static middlewares` on the registered config channel class). */
  middleware?: unknown[];
  /** Bearer token for the tenant watch (`?token=…`); default the tenant token passed by `TenantClient`. */
  token?: string;
  /** Initial reconnect delay for the tenant watch client, in ms. Default 250. */
  reconnectDelayMs?: number;
  /** Maximum reconnect delay for the tenant watch client, in ms. Default 5000. */
  reconnectMaxDelayMs?: number;
  /** How long the initial connect + subscribe may take before falling back to polling, in ms. */
  connectTimeoutMs?: number;
  /** Receives background watch errors (reconnects); the tenant polls regardless. */
  onError?: (error: unknown) => void;
  /** Server injection (tests/custom): the `'socket'` service. */
  socket?: SocketServiceLike;
  /** Server injection (tests/custom): the `'socket.router'` channel router. */
  router?: ChannelRouterLike;
  /** Server injection: overrides the lazy `@adonisjs/socket` (BaseChannel) import. */
  importChannel?: () => Promise<BaseChannelModule>;
  /** Tenant injection (tests/custom): builds the socket client. */
  createClient?: (options: SocketClientOptions) => SocketClientLike | Promise<SocketClientLike>;
  /** Tenant injection: overrides the lazy `@adonisjs/socket/client` import. */
  importClient?: () => Promise<SocketClientModule>;
}

// Non-literal specifiers on purpose: `@adonisjs/socket` is an optional peer, loaded only when this
// driver is selected. A literal import would fail this package's `tsc` without the peer.
const SOCKET_PACKAGE = '@adonisjs/socket';
const SOCKET_CLIENT = '@adonisjs/socket/client';

const defaultImportChannel = (): Promise<BaseChannelModule> =>
  import(SOCKET_PACKAGE) as Promise<BaseChannelModule>;
const defaultImportClient = (): Promise<SocketClientModule> =>
  import(SOCKET_CLIENT) as Promise<SocketClientModule>;

const bindingMissing = (name: string) =>
  new Error(
    `[@adonis-agora/config] transports.socket needs the '${name}' binding: register and start @adonisjs/socket/provider (config/socket.ts) on this control plane`,
  );

async function resolveBinding<T>(
  ctx: ConfigTransportContext,
  injected: T | undefined,
  name: string,
): Promise<T> {
  if (injected !== undefined) return injected;
  const container = ctx?.app?.container;
  if (!container) throw bindingMissing(name);
  if (container.hasBinding && !container.hasBinding(name)) throw bindingMissing(name);
  try {
    return (await container.make(name)) as T;
  } catch (error) {
    throw new Error(
      `[@adonis-agora/config] transports.socket could not resolve '${name}' (${errorMessage(error)}): register and start @adonisjs/socket/provider`,
      { cause: error },
    );
  }
}

const withTimeout = <T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  onTimeout: () => void,
): Promise<T> => {
  if (!(ms > 0)) return promise;
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        onTimeout();
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
};

/**
 * WebSocket (`@adonisjs/socket` v1) for the **watch** channel. The control plane registers a config
 * channel class for the scope (extending `@adonisjs/socket`'s `BaseChannel`) and emits a value-free
 * `changed` event `{ version, app, environment, label }` on it; tenants connect with the socket
 * client and refetch the document over HTTP with their token. Optional peer: `@adonisjs/socket` on
 * both sides (the control plane must register `@adonisjs/socket/provider`).
 */
export function socketTransport(config: SocketTransportConfig = {}): ConfigTransportFactory {
  const registered = new Set<string>();
  let BaseChannel: BaseChannelModule['BaseChannel'] | undefined;

  const registerChannel = async (router: ChannelRouterLike, pattern: string): Promise<void> => {
    if (registered.has(pattern)) return;
    const existing = typeof router.list === 'function' ? router.list() : [];
    if (existing.some((channel) => channel.pattern === pattern)) {
      registered.add(pattern);
      return;
    }
    if (!BaseChannel) {
      try {
        const loaded = await (config.importChannel ?? defaultImportChannel)();
        BaseChannel = loaded?.BaseChannel;
      } catch (error) {
        throw new Error(
          `[@adonis-agora/config] transports.socket could not load @adonisjs/socket (is the optional peer installed?): ${errorMessage(error)}`,
          { cause: error },
        );
      }
      if (typeof BaseChannel !== 'function') {
        throw new Error(
          '[@adonis-agora/config] transports.socket loaded @adonisjs/socket without a BaseChannel export',
        );
      }
    }
    class ConfigChannel extends BaseChannel {
      static pattern = pattern;
      static middlewares = config.middleware;
    }
    if (!config.middleware?.length) delete (ConfigChannel as { middlewares?: unknown }).middlewares;
    try {
      router.register(ConfigChannel);
    } catch (error) {
      if (!errorMessage(error).includes('already registered')) throw error;
    }
    registered.add(pattern);
  };

  return async (ctx) => {
    const transport: ConfigTransport = {
      kind: 'socket',
      ...(config.url !== undefined ? { url: config.url } : {}),
      async publish(scope: ConfigScope, version: number) {
        const channel = configChannelName(scope, config.channel);
        const socket = await resolveBinding(ctx, config.socket, 'socket');
        const router = await resolveBinding(ctx, config.router, 'socket.router');
        await registerChannel(router, channel);
        await Promise.resolve(
          socket.to(channel).emit(CONFIG_CHANGED_EVENT, configChangedPayload(scope, version)),
        );
      },
      async watch(scope, onChanged, context = {}) {
        const base = config.url ?? context.url;
        if (!base) {
          throw new Error(
            '[@adonis-agora/config] transports.socket needs a URL (set transports.socket({ url }) or tenant.url)',
          );
        }
        const path = (config.path ?? '/socket').startsWith('/')
          ? (config.path ?? '/socket')
          : `/${config.path}`;
        const channelName = configChannelName(scope, config.channel);
        const initialBackoff = Math.max(1, config.reconnectDelayMs ?? 250);
        const maxBackoff = Math.max(initialBackoff, config.reconnectMaxDelayMs ?? 5_000);
        const connectTimeoutMs = config.connectTimeoutMs ?? 5_000;
        let backoff = initialBackoff;
        let stopped = false;
        let current:
          | { client: SocketClientLike; channel: SocketClientChannelLike; offState?: () => void }
          | undefined;
        let reconnectTimer: NodeJS.Timeout | undefined;

        const urlFor = async (): Promise<string> => {
          let url: URL;
          try {
            url = new URL(base);
          } catch (error) {
            throw new Error(
              `[@adonis-agora/config] transports.socket has an invalid URL "${base}" (${errorMessage(error)})`,
              { cause: error },
            );
          }
          let token = config.token ?? context.token;
          if (context.getToken) {
            try {
              token = await context.getToken();
            } catch {
              // Keep the last known token; polling covers an expired one.
            }
          }
          if (typeof token === 'string' && token.length > 0) {
            url.searchParams.set('token', token);
          }
          return url.toString();
        };

        const clientOptions = async (): Promise<SocketClientOptions> => ({
          url: await urlFor(),
          path,
          // Reconnect ourselves so every attempt can refresh the tenant token query parameter.
          autoReconnect: false,
          reconnectDelay: initialBackoff,
          reconnectMaxDelay: maxBackoff,
        });

        const buildClient = async (options: SocketClientOptions): Promise<SocketClientLike> => {
          if (config.createClient) return config.createClient(options);
          let loaded: SocketClientModule;
          try {
            loaded = await (config.importClient ?? defaultImportClient)();
          } catch (error) {
            throw new Error(
              `[@adonis-agora/config] transports.socket could not load @adonisjs/socket/client (is the optional peer installed?): ${errorMessage(error)}`,
              { cause: error },
            );
          }
          if (typeof loaded?.Socket !== 'function') {
            throw new Error(
              '[@adonis-agora/config] transports.socket loaded @adonisjs/socket/client without a Socket export',
            );
          }
          return new loaded.Socket(options);
        };

        const connectOnce = async () => {
          const options = await clientOptions();
          const client = await buildClient(options);
          let channel: SocketClientChannelLike | undefined;
          try {
            await withTimeout(
              Promise.resolve(client.connect()),
              connectTimeoutMs,
              'socket connect',
              () => {
                try {
                  client.disconnect();
                } catch {
                  // best effort
                }
              },
            );
            channel = client.channel(channelName);
            channel.listen(CONFIG_CHANGED_EVENT, (data) => {
              const version = changedVersionOf(data, scope);
              if (version !== undefined) onChanged(version);
            });
            await withTimeout(
              Promise.resolve(channel.subscribe()),
              connectTimeoutMs,
              'socket subscribe',
              () => {
                try {
                  client.disconnect();
                } catch {
                  // best effort
                }
              },
            );
            const offState = client.onStateChange?.((state) => {
              if (state === 'disconnected' && !stopped) scheduleReconnect();
            });
            return {
              client,
              channel,
              ...(typeof offState === 'function' ? { offState } : {}),
            };
          } catch (error) {
            try {
              void Promise.resolve(channel?.unsubscribe?.()).catch(() => {});
              client.disconnect();
            } catch {
              // best effort
            }
            throw error;
          }
        };

        const disposeCurrent = () => {
          const old = current;
          current = undefined;
          if (!old) return;
          try {
            old.offState?.();
          } catch {
            // best effort
          }
          try {
            void Promise.resolve(old.channel.unsubscribe?.()).catch(() => {});
          } catch {
            // best effort
          }
          try {
            old.client.disconnect();
          } catch {
            // best effort
          }
        };

        const scheduleReconnect = () => {
          if (stopped || reconnectTimer) return;
          const delay = backoff;
          backoff = Math.min(backoff * 2, maxBackoff);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            if (stopped) return;
            disposeCurrent();
            void (async () => {
              try {
                current = await connectOnce();
                backoff = initialBackoff;
              } catch (error) {
                if (!stopped) {
                  config.onError?.(error);
                  scheduleReconnect();
                }
              }
            })();
          }, delay);
          reconnectTimer.unref?.();
        };

        try {
          current = await connectOnce();
        } catch (error) {
          stopped = true;
          throw new Error(
            `[@adonis-agora/config] socket watch could not connect to ${base}${path} (${errorMessage(error)})`,
            { cause: error },
          );
        }
        backoff = initialBackoff;

        return () => {
          if (stopped) return;
          stopped = true;
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
          disposeCurrent();
        };
      },
    };
    return transport;
  };
}

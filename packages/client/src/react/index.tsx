import type { ConfigValue } from '@adonis-agora/config-core';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

export type { ConfigValue };

/** The keys the server lets the browser read (`config.browser()`), by dot path. */
export type ConfigValues = Record<string, ConfigValue>;

/** The default channel of `browser.realtime` on the server. */
export const DEFAULT_CONFIG_CHANNEL = 'config/browser';
/** The event browser realtime channels emit (`browser.realtime.transport: 'socket'`). */
export const DEFAULT_CONFIG_SOCKET_EVENT = 'changed';
/** Default polling interval (ms), also the fallback interval when a push transport fails. */
export const DEFAULT_CONFIG_POLL_INTERVAL_MS = 30_000;

export type RealtimeTransport = 'transmit' | 'socket';
export type RealtimeTransportChoice = RealtimeTransport | 'poll';

const ConfigContext = createContext<ConfigValues>({});

/** Provides config values read on the server, typically from an Inertia shared prop. */
export function ConfigProvider({
  values,
  children,
}: {
  values: ConfigValues;
  children: ReactNode;
}) {
  return <ConfigContext.Provider value={values}>{children}</ConfigContext.Provider>;
}

/** Every value the browser may read. */
export function useConfigValues(): ConfigValues {
  return useContext(ConfigContext);
}

/**
 * One value by dot path (`site.banner`), or `fallback` when the server did not send it: the key is
 * missing, or it is not listed in `browser.keys`.
 */
export function useConfig<T extends ConfigValue = ConfigValue>(key: string): T | undefined;
export function useConfig<T extends ConfigValue = ConfigValue>(key: string, fallback: T): T;
export function useConfig<T extends ConfigValue = ConfigValue>(
  key: string,
  fallback?: T,
): T | undefined {
  const value = useContext(ConfigContext)[key];
  return value === undefined ? fallback : (value as T);
}

/** The part of `@adonisjs/transmit-client` these hooks use. */
export interface TransmitSubscriptionLike {
  create(): Promise<void>;
  onMessage<T>(handler: (message: T) => void): () => void;
  delete(): Promise<void>;
}

export interface TransmitLike {
  subscription(channel: string): TransmitSubscriptionLike;
}

/** The part of `@adonisjs/socket/client`'s Channel these hooks use. */
export interface SocketChannelLike {
  listen(event: string, handler: (data: unknown) => void): unknown;
  subscribe(): Promise<unknown> | unknown;
  unsubscribe?(): Promise<unknown> | unknown;
  stopListening?(event: string, handler?: (data: unknown) => void): unknown;
}

/** The part of `@adonisjs/socket/client`'s Socket these hooks use. */
export interface SocketLike {
  channel(name: string): SocketChannelLike;
  connect?(): Promise<unknown> | unknown;
  disconnect?(): void;
  onStateChange?(handler: (state: string) => void): (() => void) | undefined;
}

export interface ConfigRealtimeBaseOptions {
  /**
   * Called when the server says a read value changed. Polling/fallback passes `0`: the version is
   * unknown, reload the values anyway.
   */
  onChange: (version: number) => void;
  /** Channel name. Default `config/browser`. */
  channel?: string;
  /** Polling interval (ms), also the fallback interval when a push transport fails. Default 30000. */
  intervalMs?: number;
}

export interface TransmitConfigRealtimeOptions extends ConfigRealtimeBaseOptions {
  transport?: 'transmit';
  transmit: TransmitLike;
  socket?: never;
  event?: never;
}

export interface SocketConfigRealtimeOptions extends ConfigRealtimeBaseOptions {
  transport?: 'socket';
  socket: SocketLike;
  transmit?: never;
  /** Socket event name. Default `changed`. */
  event?: string;
}

export interface PollConfigRealtimeOptions extends ConfigRealtimeBaseOptions {
  transport?: 'poll';
  transmit?: never;
  socket?: never;
  event?: never;
}

export type ConfigRealtimeOptions =
  | TransmitConfigRealtimeOptions
  | SocketConfigRealtimeOptions
  | PollConfigRealtimeOptions;

export function resolveRealtimeTransport(options: ConfigRealtimeOptions): RealtimeTransportChoice {
  if ('transmit' in options && options.transmit) return 'transmit';
  if ('socket' in options && options.socket) return 'socket';
  const transport = (options as { transport?: RealtimeTransportChoice }).transport;
  if (transport === 'transmit' || transport === 'socket') return transport;
  return 'poll';
}

/**
 * Calls `onChange` when a value the browser reads changed on the server (`browser.realtime` in
 * `config/config.ts`). The message carries only the version: reload the values from the server.
 *
 * Supports Transmit, a `@adonisjs/socket/client`-like socket, or polling (also the automatic
 * fallback when the configured push transport is unavailable or disconnects).
 *
 * ```tsx
 * useConfigRealtime({ socket, onChange: () => router.reload({ only: ['config'] }) })
 * ```
 */
export function useConfigRealtime(options: ConfigRealtimeOptions) {
  const onChange = useRef(options.onChange);
  onChange.current = options.onChange;
  const channel = options.channel ?? DEFAULT_CONFIG_CHANNEL;
  const intervalMs = options.intervalMs ?? DEFAULT_CONFIG_POLL_INTERVAL_MS;
  const transport = resolveRealtimeTransport(options);
  const transmit = 'transmit' in options ? options.transmit : undefined;
  const socket = 'socket' in options ? options.socket : undefined;
  const event =
    'event' in options && typeof options.event === 'string'
      ? options.event
      : DEFAULT_CONFIG_SOCKET_EVENT;
  const warned = useRef(new Set<string>());

  useEffect(() => {
    let cancelled = false;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let stopPush: (() => void) | undefined;
    const emit = (version: number) => onChange.current(version);
    const versionOf = (message: unknown): number => {
      if (message && typeof message === 'object' && 'version' in message) {
        const version = Number((message as { version?: unknown }).version);
        if (Number.isFinite(version)) return version;
      }
      return 0;
    };
    const startPolling = () => {
      if (cancelled || pollTimer) return;
      pollTimer = setInterval(() => emit(0), intervalMs);
    };
    const stopPolling = () => {
      if (!pollTimer) return;
      clearInterval(pollTimer);
      pollTimer = undefined;
    };
    const fallback = (name: string) => {
      if (cancelled) return;
      if (!warned.current.has(name)) {
        warned.current.add(name);
        console.warn(
          `[config] realtime transport "${name}" is unavailable; falling back to polling`,
        );
      }
      startPolling();
    };

    if (transport === 'transmit' && transmit) {
      const subscription = transmit.subscription(channel);
      let stopListening: (() => void) | undefined;
      void Promise.resolve()
        .then(() => subscription.create())
        .then(() => {
          if (cancelled) return;
          stopListening = subscription.onMessage<{ version?: number }>((message) =>
            emit(versionOf(message)),
          );
        })
        .catch(() => fallback('transmit'));
      stopPush = () => {
        stopListening?.();
        try {
          void Promise.resolve(subscription.delete()).catch(() => {});
        } catch {
          // ignore
        }
      };
    } else if (transport === 'socket' && socket) {
      let channelInstance: SocketChannelLike | undefined;
      let handler: ((data: unknown) => void) | undefined;
      let offState: (() => void) | undefined;
      void Promise.resolve()
        .then(() => socket.connect?.())
        .then(() => {
          if (cancelled) return;
          channelInstance = socket.channel(channel);
          handler = (data: unknown) => emit(versionOf(data));
          channelInstance.listen(event, handler);
          return channelInstance.subscribe();
        })
        .catch(() => fallback('socket'));
      offState = socket.onStateChange?.((state) => {
        if (state === 'disconnected') startPolling();
        else if (state === 'connected') stopPolling();
      });
      stopPush = () => {
        if (channelInstance && handler) {
          try {
            channelInstance.stopListening?.(event, handler);
          } catch {
            // ignore
          }
        }
        if (channelInstance) {
          try {
            void Promise.resolve(channelInstance.unsubscribe?.()).catch(() => {});
          } catch {
            // ignore
          }
        }
        if (typeof offState === 'function') offState();
      };
    } else if (transport !== 'poll') {
      fallback(transport);
    } else {
      startPolling();
    }

    return () => {
      cancelled = true;
      stopPolling();
      stopPush?.();
    };
  }, [transport, transmit, socket, channel, event, intervalMs]);
}

/** How `realtime` reaches the providers below. */
export type ConfigRealtimeProp =
  | false
  | RealtimeTransportChoice
  | {
      transport?: RealtimeTransportChoice | false;
      transmit?: TransmitLike;
      socket?: SocketLike;
      channel?: string;
      intervalMs?: number;
      event?: string;
    };

export interface RemoteConfigProviderProps {
  /** The server's `browser.route` (`/_config/browser`). */
  url: string;
  /** Values to render before the first response (server-rendered pages). Default none. */
  initialValues?: ConfigValues;
  /**
   * Fetch it again when the server says a value changed. Omitted turns push updates off (the route
   * is still read once); a configured push transport that fails falls back to polling.
   */
  realtime?: ConfigRealtimeProp;
  /** Default fallback poll interval (ms) when `realtime` omits `intervalMs`. */
  pollMs?: number;
  /** Default: the global `fetch`, with the page's cookies. */
  fetch?: typeof fetch;
  children: ReactNode;
}

/**
 * For pages that do not get the values as Inertia props: reads them from the server's
 * `browser.route`, and again on every realtime change. A failed request keeps the current values.
 */
export function RemoteConfigProvider({
  url,
  initialValues,
  realtime,
  pollMs,
  fetch: fetcher,
  children,
}: RemoteConfigProviderProps) {
  const [values, setValues] = useState<ConfigValues>(initialValues ?? {});
  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const response = await (fetcher ?? globalThis.fetch)(url, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });
      if (!response.ok) return;
      const body = (await response.json()) as { values?: ConfigValues };
      // An older request that answers last must not overwrite a newer one.
      if (request === latest.current && body.values) setValues(body.values);
    } catch {
      // Offline or the server is restarting: keep what the page has.
    }
  }, [url, fetcher]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <ConfigProvider values={values}>
      {realtime === undefined || realtime === false ? null : (
        <Realtime realtime={realtime} pollMs={pollMs} onChange={load} />
      )}
      {children}
    </ConfigProvider>
  );
}

export function configRealtimeOptions(
  realtime: ConfigRealtimeProp,
  pollMs: number,
  onChange: (version: number) => void,
): ConfigRealtimeOptions {
  const intervalMs = pollMs;
  if (realtime === false) return { transport: 'poll', intervalMs, onChange };
  if (typeof realtime === 'string') {
    return realtime === 'poll'
      ? { transport: 'poll', intervalMs, onChange }
      : ({ transport: realtime, intervalMs, onChange } as ConfigRealtimeOptions);
  }
  const resolvedInterval = realtime.intervalMs ?? pollMs;
  const channel = realtime.channel;
  const transport = realtime.transport;
  const transmitOptions = (
    transmit: NonNullable<typeof realtime.transmit>,
  ): ConfigRealtimeOptions => ({
    transport: 'transmit',
    transmit,
    ...(channel ? { channel } : {}),
    intervalMs: resolvedInterval,
    onChange,
  });
  const socketOptions = (socket: NonNullable<typeof realtime.socket>): ConfigRealtimeOptions => ({
    transport: 'socket',
    socket,
    ...(channel ? { channel } : {}),
    ...(realtime.event ? { event: realtime.event } : {}),
    intervalMs: resolvedInterval,
    onChange,
  });
  if (transport === 'poll' || transport === false) {
    return { transport: 'poll', intervalMs: resolvedInterval, onChange };
  }
  if (transport === 'transmit') {
    return realtime.transmit
      ? transmitOptions(realtime.transmit)
      : ({
          transport: 'transmit',
          intervalMs: resolvedInterval,
          onChange,
        } as ConfigRealtimeOptions);
  }
  if (transport === 'socket') {
    return realtime.socket
      ? socketOptions(realtime.socket)
      : ({ transport: 'socket', intervalMs: resolvedInterval, onChange } as ConfigRealtimeOptions);
  }
  if (realtime.transmit) return transmitOptions(realtime.transmit);
  if (realtime.socket) return socketOptions(realtime.socket);
  return { transport: 'poll', intervalMs: resolvedInterval, onChange };
}

function Realtime({
  realtime,
  pollMs,
  onChange,
}: {
  realtime: ConfigRealtimeProp;
  pollMs: number | undefined;
  onChange: (version: number) => void;
}) {
  useConfigRealtime(
    configRealtimeOptions(realtime, pollMs ?? DEFAULT_CONFIG_POLL_INTERVAL_MS, onChange),
  );
  return null;
}

/** A frozen copy of the values, for code outside React's render. */
export function useConfigSnapshot(): Readonly<ConfigValues> {
  const values = useConfigValues();
  return useMemo(() => Object.freeze({ ...values }), [values]);
}

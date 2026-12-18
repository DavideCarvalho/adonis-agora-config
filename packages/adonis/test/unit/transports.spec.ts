import type { ConfigDocumentView, ConfigScope } from '@adonis-agora/config-core';
import { describe, expect, it } from 'vitest';
import { createTenantClient, type TenantClient } from '../../src/topology/tenant_client.js';
import { httpTransport } from '../../src/transports/http.js';
import {
  type ChannelRouterLike,
  type SocketClientLike,
  type SocketClientOptions,
  type SocketServiceLike,
  type TransmitSubscribeOptions,
} from '../../src/transports/index.js';
import { socketTransport } from '../../src/transports/socket.js';
import { transmitTransport } from '../../src/transports/transmit.js';
import type { ConfigTransportWatchContext } from '../../src/transports/types.js';

const scope: ConfigScope = { app: 'shop', environment: 'production', label: 'main' };

const emptyContext = {
  app: {
    container: {
      make: async () => {
        throw new Error('no binding');
      },
      hasBinding: () => false,
    },
    config: { get: <T>(_key: string, fallback?: T) => fallback as T },
  },
};

function view(version: number, value: unknown = 'db-1'): ConfigDocumentView {
  return {
    app: 'shop',
    environment: 'production',
    label: 'main',
    version,
    fingerprint: `fp-${version}`,
    entries: {
      'db.host': {
        value: value as never,
        secret: false,
        reloadable: true,
        updatedAt: new Date(0).toISOString(),
        updatedBy: 'test',
        masked: false,
      },
    },
    createdAt: new Date(0).toISOString(),
    createdBy: 'test',
  };
}

async function waitFor(label: string, check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function fakeConfigFetch(
  getDocument: () => ConfigDocumentView,
  requested: string[] = [],
): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith('/v1/config')) {
      return new Response(JSON.stringify(getDocument()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/v1/config/stream')) {
      return new Response(null, { status: 503 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
}

function fakeSseStreamResponse(signal?: AbortSignal | null): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener('abort', () => {
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function captureIntervals<T>(run: (delays: number[]) => Promise<T>): Promise<T> {
  const original = globalThis.setInterval;
  const delays: number[] = [];
  globalThis.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    delays.push(timeout ?? 0);
    return original(handler, timeout, ...args);
  }) as typeof setInterval;
  return run(delays).finally(() => {
    globalThis.setInterval = original;
  });
}

describe('http transport', () => {
  it('is the polling default and forwards url/fetch/timeoutMs without a watch channel', async () => {
    const customFetch = (() => Promise.resolve(new Response(''))) as typeof fetch;
    const transport = await httpTransport({
      url: 'http://config.test/_config',
      fetch: customFetch,
      timeoutMs: 1500,
    })(emptyContext);
    expect(transport.kind).toBe('http');
    expect(transport.url).toBe('http://config.test/_config');
    expect(transport.fetch).toBe(customFetch);
    expect(transport.timeoutMs).toBe(1500);
    expect(transport.watch).toBeUndefined();
    expect(transport.publish).toBeUndefined();
  });
});

describe('tenant client transport selection', () => {
  it('polls over HTTP by default: no native SSE stream, 5s interval', async () => {
    const requested: string[] = [];
    const document = view(1);
    const client = createTenantClient({
      url: 'http://config.test/_config',
      partition: 'shop',
      token: 'tenant-token',
      fetch: fakeConfigFetch(() => document, requested),
    });
    try {
      await captureIntervals(async (delays) => {
        await client.start();
        expect(delays).toEqual([5_000]);
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(requested.some((url) => url.includes('/v1/config/stream'))).toBe(false);
      expect(requested.some((url) => url.endsWith('/v1/config'))).toBe(true);
      expect(client.status().streaming).toBe(false);
    } finally {
      await client.stop();
    }
  });

  it('keeps legacy native SSE working when tenant.stream is explicitly true, with a 30s signal poll', async () => {
    const requested: string[] = [];
    let document = view(1);
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requested.push(url);
      if (url.endsWith('/v1/config')) {
        return new Response(JSON.stringify(document), { status: 200 });
      }
      if (url.endsWith('/v1/config/stream')) {
        return fakeSseStreamResponse(init?.signal);
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;
    const client = createTenantClient({
      url: 'http://config.test/_config',
      partition: 'shop',
      token: 'tenant-token',
      stream: true,
      fetch: fakeFetch,
    });
    try {
      await captureIntervals(async (delays) => {
        await client.start();
        expect(delays).toEqual([30_000]);
      });
      await waitFor('native SSE stream request', () =>
        requested.some((url) => url.includes('/v1/config/stream')),
      );
      await client.stop();
      document = view(2);
    } finally {
      await client.stop();
    }
  });

  it('passes token, auth headers and base URL to watch, refreshes on notification, and stops it', async () => {
    let document = view(1, 'db-1');
    let captured:
      | {
          scope: ConfigScope;
          context: ConfigTransportWatchContext | undefined;
        }
      | undefined;
    let notify: (() => void) | undefined;
    let stopped = false;
    const transport = {
      kind: 'transmit' as const,
      fetch: fakeConfigFetch(() => document),
      async watch(
        watched: ConfigScope,
        onChanged: (version: number) => void,
        context?: ConfigTransportWatchContext,
      ) {
        captured = { scope: watched, context };
        void onChanged;
        notify = () => onChanged(2);
        return () => {
          stopped = true;
        };
      },
    };
    const client = createTenantClient({
      url: 'http://config.test/_config/',
      partition: 'shop',
      token: 'tenant-token',
      transport: transport as never,
    });
    try {
      await captureIntervals(async (delays) => {
        await client.start();
        expect(delays).toEqual([30_000]);
      });
      expect(captured?.scope).toEqual(scope);
      expect(captured?.context?.token).toBe('tenant-token');
      expect(captured?.context?.url).toBe('http://config.test/_config');
      expect(captured?.context?.headers).toMatchObject({
        authorization: 'Bearer tenant-token',
        'x-config-app': 'shop',
        'x-config-environment': 'production',
        'x-config-label': 'main',
      });
      expect(await captured?.context?.getToken?.()).toBe('tenant-token');

      document = view(2, 'db-2');
      notify?.();
      await waitFor('watch notification refresh', () => client.get('db.host') === 'db-2');
    } finally {
      await client.stop();
    }
    expect(stopped).toBe(true);
  });

  it('logs a clear warning and falls back to polling when the selected watch transport fails', async () => {
    const warnings: string[] = [];
    let document = view(1, 'db-1');
    const client: TenantClient = createTenantClient({
      url: 'http://config.test/_config',
      partition: 'shop',
      token: 'tenant-token',
      transport: {
        kind: 'socket',
        fetch: fakeConfigFetch(() => document),
        async watch() {
          throw new Error('@adonisjs/socket/client is not installed');
        },
      },
      logger: { info() {}, warn: (message) => warnings.push(message) },
    });
    try {
      await captureIntervals(async (delays) => {
        await client.start();
        expect(delays).toEqual([5_000]);
      });
      expect(warnings.some((line) => line.startsWith('[@adonis-agora/config]'))).toBe(true);
      expect(warnings.some((line) => line.includes('falling back to HTTP polling'))).toBe(true);
      expect(client.status()).toMatchObject({ source: 'remote', version: 1 });
      expect(client.get('db.host')).toBe('db-1');

      // Polling fallback still refreshes the document.
      document = view(2, 'db-2');
      await client.refresh();
      expect(client.get('db.host')).toBe('db-2');
    } finally {
      await client.stop();
    }
  });
});

describe('transmit transport', () => {
  it('publishes a value-free payload on the scope channel with a custom prefix and encoding', async () => {
    const broadcasts: Array<{ channel: string; payload: unknown }> = [];
    const transport = await transmitTransport({
      channel: 'my-config',
      service: {
        broadcast(channel, payload) {
          broadcasts.push({ channel, payload });
        },
      },
    })(emptyContext);
    expect(transport.kind).toBe('transmit');

    const trickyScope = { app: 'shop/api', environment: 'prod:1', label: 'feature*' };
    await transport.publish?.(trickyScope, 7, view(7, 'sk_live_secret'));
    expect(broadcasts).toEqual([
      {
        channel: 'my-config/shop%2Fapi/prod%3A1/feature%2A',
        payload: { version: 7, app: 'shop/api', environment: 'prod:1', label: 'feature*' },
      },
    ]);
    expect(JSON.stringify(broadcasts)).not.toContain('sk_live_secret');
  });

  it('rejects publish with a clear message when @adonisjs/transmit cannot load', async () => {
    const transport = await transmitTransport({
      importService: async () => {
        throw new Error('module not found');
      },
    })(emptyContext);
    await expect(transport.publish?.(scope, 1, view(1))).rejects.toThrow(
      /@adonisjs\/transmit|optional peer/,
    );
  });

  it('watches via an injected client/subscribe and filters notifications by scope', async () => {
    let options: TransmitSubscribeOptions | undefined;
    let message: ((payload: unknown) => void) | undefined;
    let stopped = false;
    const transport = await transmitTransport({
      baseUrl: 'http://events.test/root',
      token: 'fixed-token',
      fetch: (() => Promise.resolve(new Response(''))) as typeof fetch,
      subscribe: async (opts, onMessage) => {
        options = opts;
        message = onMessage;
        return () => {
          stopped = true;
        };
      },
    })(emptyContext);
    const versions: number[] = [];
    const stop = await transport.watch?.(scope, (version) => versions.push(version), {
      token: 'context-token',
      headers: { authorization: 'Bearer context-token', 'x-config-app': 'shop' },
      url: 'http://config.test/_config',
      getToken: async () => 'fresh-token',
    });
    expect(options?.url).toBe('http://events.test/root');
    expect(options?.channel).toBe('config/shop/production/main');
    // Explicit token wins over the tenant context token.
    expect(options?.token).toBe('fixed-token');
    expect(options?.getToken).toBeTypeOf('function');
    message?.({ version: 12, app: 'shop', environment: 'production', label: 'main' });
    message?.('{"version":13,"app":"shop","environment":"production","label":"main"}');
    message?.({ version: 99, app: 'other', environment: 'production', label: 'main' });
    message?.({ version: 'nope' });
    expect(versions).toEqual([12, 13]);
    stop?.();
    expect(stopped).toBe(true);
  });

  it('uses the self-contained fetch/SSE client: auth header, subscribe, event and unsubscribe', async () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const requests: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
    }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === 'string' ? init.body : undefined;
      requests.push({ url, method, headers, ...(body !== undefined ? { body } : {}) });
      if (url.includes('/__transmit/events')) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.close();
              } catch {
                // already closed
              }
            });
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (url.endsWith('/__transmit/subscribe'))
        return new Response('{"ok":true}', { status: 200 });
      if (url.endsWith('/__transmit/unsubscribe')) return new Response('{}', { status: 200 });
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const transport = await transmitTransport({
      fetch: fakeFetch,
      reconnectDelayMs: 5,
      reconnectMaxDelayMs: 10,
    })(emptyContext);
    const versions: number[] = [];
    const stop = await transport.watch?.(scope, (version) => versions.push(version), {
      token: 'tenant-token',
      headers: { authorization: 'Bearer tenant-token', 'x-config-app': 'shop' },
      url: 'http://config.test/_config/',
      getToken: async () => 'refreshed-token',
    });
    expect(stop).toBeTypeOf('function');

    const events = requests.find((request) => request.url.includes('/__transmit/events'));
    expect(events?.method).toBe('GET');
    expect(events?.url).toMatch(/^http:\/\/config\.test\/_config\/__transmit\/events\?uid=/);
    expect(events?.headers.authorization).toBe('Bearer refreshed-token');
    const subscribe = requests.find((request) => request.url.endsWith('/__transmit/subscribe'));
    expect(subscribe?.method).toBe('POST');
    expect(JSON.parse(subscribe?.body ?? '{}')).toMatchObject({
      uid: expect.any(String),
      channel: 'config/shop/production/main',
    });

    await waitFor('SSE reader ready', () => streamController !== undefined);
    streamController?.enqueue(
      encoder.encode(
        `data: ${JSON.stringify({
          channel: 'config/shop/production/main',
          payload: { version: 5, app: 'shop', environment: 'production', label: 'main' },
        })}\n\n`,
      ),
    );
    await waitFor('SSE version', () => versions.includes(5));

    stop?.();
    await waitFor('unsubscribe POST', () =>
      requests.some((request) => request.url.endsWith('/__transmit/unsubscribe')),
    );
    const unsubscribe = requests.find((request) => request.url.endsWith('/__transmit/unsubscribe'));
    expect(JSON.parse(unsubscribe?.body ?? '{}')).toMatchObject({
      channel: 'config/shop/production/main',
    });
  });

  it('rejects watch when the initial transmit connection fails, and when no base URL is available', async () => {
    const failing = await transmitTransport({
      fetch: (() => Promise.resolve(new Response('', { status: 404 }))) as typeof fetch,
      connectTimeoutMs: 500,
    })(emptyContext);
    await expect(
      failing.watch?.(scope, () => {}, { url: 'http://config.test/_config' }),
    ).rejects.toThrow(/transmit watch could not connect/);

    const noUrl = await transmitTransport()(emptyContext);
    await expect(noUrl.watch?.(scope, () => {}, {})).rejects.toThrow(/needs a base URL/);
  });
});

describe('socket transport', () => {
  function fakeSocketServer() {
    const emissions: Array<{ channel: string; event: string; data: unknown }> = [];
    const registered: Array<{ pattern: string; middlewares?: unknown[] }> = [];
    const service: SocketServiceLike = {
      to(channel) {
        return {
          emit(event, data) {
            emissions.push({ channel, event, data });
          },
        };
      },
    };
    const router: ChannelRouterLike = {
      register(channel) {
        const cls = channel as { pattern: string; middlewares?: unknown[] };
        if (registered.some((one) => one.pattern === cls.pattern)) {
          throw new Error(`Channel pattern "${cls.pattern}" is already registered`);
        }
        registered.push(cls);
      },
      list: () => registered.map((one) => ({ pattern: one.pattern })),
    };
    return { emissions, registered, service, router };
  }

  it('registers the config channel class once and emits a value-free changed event', async () => {
    const { emissions, registered, service, router } = fakeSocketServer();
    const middleware = [async (_ctx: unknown, next: () => Promise<void>) => next()];
    const transport = await socketTransport({
      socket: service,
      router,
      middleware,
      importChannel: async () => ({ BaseChannel: class {} as never }),
    })(emptyContext);
    expect(transport.kind).toBe('socket');

    await transport.publish?.(scope, 3, view(3, 'sk_live_secret'));
    await transport.publish?.(scope, 4, view(4, 'sk_live_secret'));
    expect(registered).toHaveLength(1);
    expect(registered[0]?.pattern).toBe('config/shop/production/main');
    expect(registered[0]?.middlewares).toBe(middleware);
    expect(emissions).toEqual([
      {
        channel: 'config/shop/production/main',
        event: 'changed',
        data: { version: 3, app: 'shop', environment: 'production', label: 'main' },
      },
      {
        channel: 'config/shop/production/main',
        event: 'changed',
        data: { version: 4, app: 'shop', environment: 'production', label: 'main' },
      },
    ]);
    expect(JSON.stringify(emissions)).not.toContain('sk_live_secret');
  });

  it('resolves the socket service and router from the app container', async () => {
    const { emissions, service, router } = fakeSocketServer();
    const bindings = new Map<string, unknown>([
      ['socket', service],
      ['socket.router', router],
    ]);
    const ctx = {
      app: {
        container: {
          make: async (token: unknown) => bindings.get(String(token)),
          hasBinding: (token: unknown) => bindings.has(String(token)),
        },
        config: { get: <T>(_key: string, fallback?: T) => fallback as T },
      },
    };
    const transport = await socketTransport({
      importChannel: async () => ({ BaseChannel: class {} as never }),
    })(ctx);
    await transport.publish?.(scope, 1, view(1));
    expect(emissions).toHaveLength(1);
  });

  it('throws a clear message when @adonisjs/socket bindings are missing', async () => {
    const transport = await socketTransport()(emptyContext);
    await expect(transport.publish?.(scope, 1, view(1))).rejects.toThrow(
      /@adonisjs\/socket\/provider|'socket'/,
    );
  });

  it('watches with the injected client: channel, token query, event filter, cleanup', async () => {
    const clients: Array<{
      options: SocketClientOptions;
      connected: number;
      disconnected: number;
      subscribed: number;
      unsubscribed: number;
      listeners: Map<string, (data: unknown) => void>;
      channelName?: string;
    }> = [];
    const transport = await socketTransport({
      url: 'http://config.test/_config',
      reconnectDelayMs: 5,
      reconnectMaxDelayMs: 10,
      createClient: (options) => {
        const state = {
          options,
          connected: 0,
          disconnected: 0,
          subscribed: 0,
          unsubscribed: 0,
          listeners: new Map<string, (data: unknown) => void>(),
          channelName: undefined as string | undefined,
        };
        clients.push(state);
        const client: SocketClientLike = {
          async connect() {
            state.connected += 1;
          },
          channel(name) {
            state.channelName = name;
            return {
              listen(event, handler) {
                state.listeners.set(event, handler);
              },
              async subscribe() {
                state.subscribed += 1;
              },
              async unsubscribe() {
                state.unsubscribed += 1;
              },
            };
          },
          disconnect() {
            state.disconnected += 1;
          },
          onStateChange() {
            return () => {};
          },
        };
        return client;
      },
    })(emptyContext);
    const versions: number[] = [];
    const stop = await transport.watch?.(scope, (version) => versions.push(version), {
      token: 'tenant-token',
      url: 'http://config.test/_config',
    });
    expect(clients).toHaveLength(1);
    const first = clients[0]!;
    expect(first.options.path).toBe('/socket');
    expect(first.options.autoReconnect).toBe(false);
    expect(new URL(first.options.url).searchParams.get('token')).toBe('tenant-token');
    expect(first.channelName).toBe('config/shop/production/main');
    expect(first.connected).toBe(1);
    expect(first.subscribed).toBe(1);

    const listener = first.listeners.get('changed');
    expect(listener).toBeTypeOf('function');
    listener?.({ version: 8, app: 'shop', environment: 'production', label: 'main' });
    listener?.('{"version":9,"app":"shop","environment":"production","label":"main"}');
    listener?.({ version: 99, app: 'other', environment: 'production', label: 'main' });
    expect(versions).toEqual([8, 9]);

    stop?.();
    expect(first.disconnected).toBe(1);
    expect(first.unsubscribed).toBe(1);
  });

  it('reconnects with a fresh token after a disconnect and backs off on errors', async () => {
    let currentToken = 'token-1';
    const tokens: string[] = [];
    let attempt = 0;
    let stateHandler: ((state: string) => void) | undefined;
    let resolveSecond: (() => void) | undefined;
    const secondConnected = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });
    const transport = await socketTransport({
      url: 'http://config.test/_config',
      path: '/ws',
      reconnectDelayMs: 5,
      reconnectMaxDelayMs: 10,
      onError: () => {},
      createClient: (options) => {
        const token = new URL(options.url).searchParams.get('token') ?? '';
        tokens.push(token);
        attempt += 1;
        if (attempt === 2) {
          throw new Error('temporary outage');
        }
        const client: SocketClientLike = {
          async connect() {
            if (attempt >= 3) resolveSecond?.();
          },
          channel() {
            return {
              listen() {},
              async subscribe() {},
              async unsubscribe() {},
            };
          },
          disconnect() {},
          onStateChange(handler) {
            stateHandler = handler;
            return () => {};
          },
        };
        return client;
      },
    })(emptyContext);
    const stop = await transport.watch?.(scope, () => {}, {
      getToken: async () => currentToken,
      url: 'http://config.test/_config',
    });
    expect(tokens).toEqual(['token-1']);
    currentToken = 'token-2';
    stateHandler?.('disconnected');
    await waitFor('second client attempt', () => tokens.length >= 2);
    await waitFor('reconnected with fresh token', () => tokens.includes('token-2'));
    expect(tokens.slice(0, 2)).toEqual(['token-1', 'token-2']);
    stop?.();
    void secondConnected;
  });

  it('rejects watch when the initial connect fails or no URL is available', async () => {
    const failing = await socketTransport({
      url: 'http://config.test/_config',
      connectTimeoutMs: 200,
      createClient: () => ({
        connect: async () => {
          throw new Error('connection refused');
        },
        channel: () => ({
          listen() {},
          subscribe: async () => {},
        }),
        disconnect() {},
      }),
    })(emptyContext);
    await expect(failing.watch?.(scope, () => {}, {})).rejects.toThrow(
      /socket watch could not connect/,
    );

    const noUrl = await socketTransport()(emptyContext);
    await expect(noUrl.watch?.(scope, () => {}, {})).rejects.toThrow(/needs a URL/);

    const missingClient = await socketTransport({
      url: 'http://config.test/_config',
      importClient: async () => {
        throw new Error('module not found');
      },
    })(emptyContext);
    await expect(missingClient.watch?.(scope, () => {}, {})).rejects.toThrow(
      /@adonisjs\/socket\/client|optional peer/,
    );
  });
});

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigAdmin } from '../../src/admin.js';
import { ControlPlane } from '../../src/http/control_plane.js';
import { memoryConfig, seedConfig, testScope } from '../../src/testing/index.js';
import type { TenantVerifier } from '../../src/topology/verify.js';

const verifyTenant: TenantVerifier = async () => ({
  partition: 'shop',
  environment: 'production',
  label: 'main',
  capabilities: ['config:read', 'config:secrets:read'],
});

const authHeaders = {
  authorization: 'Bearer token',
  'x-config-app': 'shop',
};

function makeCtx(headers: Record<string, string> = authHeaders) {
  const req = new EventEmitter();
  (req as EventEmitter & { socket?: { destroyed: boolean } }).socket = { destroyed: false };
  const responseHeaders: Record<string, string> = {};
  let body: PassThrough | null = null;
  const response = {
    statusCode: 200,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    header(name: string, value: string) {
      responseHeaders[name.toLowerCase()] = value;
      return this;
    },
    send(value: unknown) {
      return value;
    },
    json(value: unknown) {
      return value;
    },
    stream(value: PassThrough) {
      body = value;
      return this;
    },
  };
  const lower = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  return {
    ctx: {
      request: {
        header: (name: string) => lower[name.toLowerCase()],
        headers: () => lower,
        qs: () => ({}),
        request: req,
      },
      response,
    } as never,
    req,
    body: () => body,
  };
}

/** Captures the stream's 15s poll callback instead of starting a real interval. */
function captureIntervals() {
  let poll: (() => void) | null = null;
  const stub = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
    fn: () => void,
    ms: number,
  ) => {
    if (ms === 15_000) poll = fn;
    return { unref() {} } as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval);
  return {
    poll: () => poll,
    restore: () => stub.mockRestore(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('control plane SSE metadata reads', () => {
  it('opens a stream with one latestSummary read, no full document read and no decryption', async () => {
    const store = memoryConfig();
    await seedConfig(store, testScope, [['a', 1], { key: 'p', value: 'hunter2', secret: true }]);
    const calls = { read: 0, latestSummary: 0 };
    const read = store.read.bind(store);
    const latestSummary = store.latestSummary.bind(store);
    store.read = async (scope) => {
      calls.read += 1;
      return read(scope);
    };
    store.latestSummary = async (scope) => {
      calls.latestSummary += 1;
      return latestSummary(scope);
    };
    const expected = await read(testScope);
    const controlPlane = new ControlPlane({ store, verifyTenant, environment: 'production' });

    const intervals = captureIntervals();
    const mock = makeCtx();
    await controlPlane.stream(mock.ctx);
    intervals.restore();
    const stream = mock.body()!;
    const chunks: string[] = [];
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => chunks.push(chunk));
    await new Promise((resolve) => setImmediate(resolve));

    expect(calls.latestSummary).toBe(1);
    expect(calls.read).toBe(0);
    expect(chunks.join('')).toContain(
      JSON.stringify({ version: expected!.version, fingerprint: expected!.fingerprint }),
    );
    mock.req.emit('close');
  });

  it('falls back to a single read when the store has no latestSummary', async () => {
    const store = memoryConfig();
    await seedConfig(store, testScope, [['a', 1]]);
    const calls = { read: 0 };
    const read = store.read.bind(store);
    store.read = async (scope) => {
      calls.read += 1;
      return read(scope);
    };
    store.latestSummary = undefined;
    const controlPlane = new ControlPlane({ store, verifyTenant, environment: 'production' });

    const intervals = captureIntervals();
    const mock = makeCtx();
    await controlPlane.stream(mock.ctx);
    intervals.restore();

    expect(calls.read).toBe(1);
    mock.req.emit('close');
  });

  it('checks changes on the 15s tick through latestSummary, not read', async () => {
    const store = memoryConfig();
    await seedConfig(store, testScope, [['a', 1]]);
    const calls = { read: 0, latestSummary: 0 };
    let lastSummary: Promise<unknown> | null = null;
    const read = store.read.bind(store);
    const latestSummary = store.latestSummary.bind(store);
    store.read = async (scope) => {
      calls.read += 1;
      return read(scope);
    };
    store.latestSummary = (scope) => {
      calls.latestSummary += 1;
      const promise = latestSummary(scope);
      lastSummary = promise;
      return promise;
    };
    const controlPlane = new ControlPlane({ store, verifyTenant, environment: 'production' });

    const intervals = captureIntervals();
    const mock = makeCtx();
    await controlPlane.stream(mock.ctx);
    const poll = intervals.poll()!;
    intervals.restore();
    const stream = mock.body()!;
    const chunks: string[] = [];
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => chunks.push(chunk));

    const admin = new ConfigAdmin({
      store,
      onChange: (scope, version) => controlPlane.bus.publish(scope, version),
    });
    await admin.setEntry(testScope, 'a', { value: 2 }, { actor: 'tester' });
    // The bus event writes its own chunk (fingerprint ''); the tick below must notice the version
    // change through metadata alone and emit the real version and fingerprint.
    poll();
    await lastSummary;
    await new Promise((resolve) => setImmediate(resolve));

    expect(calls.read).toBe(0);
    expect(calls.latestSummary).toBe(2);
    expect(chunks.join('')).toContain('"version":2,"fingerprint":"');
    mock.req.emit('close');
  });
});

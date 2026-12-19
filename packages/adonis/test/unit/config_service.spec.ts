import { afterEach, describe, expect, it } from 'vitest';
import config from '../../services/main.js';
import { setRuntime } from '../../src/services/accessor.js';

function boot(values: Record<string, unknown>) {
  setRuntime({
    topology: 'standalone',
    environment: 'production',
    app: 'shop',
    secrets: false,
    localEnv: false,
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
    all: () => ({ ...values }),
    nested: () => ({}),
    browser: () => ({}),
    status: () => undefined,
    onChange: () => () => {},
  } as never);
}

afterEach(() => setRuntime(undefined));

describe('config service property access', () => {
  it('reads nested paths live without re-reading the root', () => {
    const values: Record<string, unknown> = {
      'sentinel.mode': 'count',
      'sentinel.fingerprint.enabled': true,
      'checkout.timeoutMs': 3000,
      'db.host': 'db-1',
    };
    boot(values);

    expect(config.sentinel.mode).toBe('count');
    expect(config.sentinel.fingerprint.enabled).toBe(true);
    expect(config.checkout.timeoutMs).toBe(3000);
    expect(config.db.host).toBe('db-1');

    const sentinel = config.sentinel;
    values['sentinel.mode'] = 'block';
    values['sentinel.fingerprint.enabled'] = false;
    expect(sentinel.mode).toBe('block');
    expect(sentinel.fingerprint.enabled).toBe(false);
    expect(config.sentinel.mode).toBe('block');
  });

  it('works with Object.keys, spread, JSON and the in operator', () => {
    boot({
      'sentinel.mode': 'count',
      'sentinel.fingerprint.enabled': true,
      'sentinel.fingerprint.encryptionKey': 'secret',
      'db.host': 'db-1',
    });

    expect(Object.keys(config.sentinel).sort()).toEqual(['fingerprint', 'mode']);
    expect({ ...config.sentinel.fingerprint }).toEqual({ enabled: true, encryptionKey: 'secret' });
    expect(JSON.parse(JSON.stringify(config.sentinel))).toEqual({
      mode: 'count',
      fingerprint: { enabled: true, encryptionKey: 'secret' },
    });
    expect('sentinel' in config).toBe(true);
    expect('missing' in config).toBe(false);
    expect('fingerprint' in config.sentinel).toBe(true);
    expect('missing' in config.sentinel).toBe(false);
  });

  it('keeps the service API ahead of a top-level key with the same name', () => {
    const values: Record<string, unknown> = { get: 'a', status: 'b', toJSON: 'd' };
    Object.defineProperty(values, 'then', { value: 'c', enumerable: true, writable: true });
    boot(values);

    expect(typeof config.get).toBe('function');
    expect(config.get('get')).toBe('a');
    expect(typeof config.status).toBe('function');
    expect(config.get('status')).toBe('b');
    expect(config.then).toBeUndefined();
    expect(config.toJSON).toBeUndefined();
  });

  it('returns undefined for config paths when the runtime is not booted', () => {
    setRuntime(undefined);

    expect(config.sentinel).toBeUndefined();
    expect(config.get('sentinel.mode', 'fallback')).toBe('fallback');
    expect(config.all()).toEqual({});
    expect(config.nested()).toEqual({});
  });
});

import { describe, expect, it } from 'vitest';
import { browserValues } from '../../src/browser.js';
import { LocalConfig } from '../../src/local_config.js';
import type { ConfigStore } from '../../src/store/store.js';
import { memoryConfig, seedConfig, testScope } from '../../src/testing/index.js';
import type { ConfigChangeSet } from '../../src/topology/tenant_client.js';

describe('LocalConfig', () => {
  it('loads its own scope from the store and exposes values, entries, nested and status', async () => {
    const store = memoryConfig();
    await seedConfig(store, testScope, [
      ['db.host', 'localhost'],
      ['db.port', 5432],
      { key: 'site.banner', value: 'hello', browser: true, reloadable: true },
      { key: 'stripe.secret', value: 'sk_live', secret: true },
    ]);
    const local = new LocalConfig({ store, scope: testScope });
    const seen: ConfigChangeSet[] = [];
    local.onChange((change) => seen.push(change));
    await local.load();

    expect(local.get('db.host')).toBe('localhost');
    expect(local.get('db.port')).toBe(5432);
    expect(local.get('stripe.secret')).toBe('sk_live');
    expect(local.get('missing', 'fallback')).toBe('fallback');
    expect(local.has('db.host')).toBe(true);
    expect(local.has('stripe.secret')).toBe(true);
    expect(local.has('missing')).toBe(false);
    expect(local.values()).toEqual({
      'db.host': 'localhost',
      'db.port': 5432,
      'site.banner': 'hello',
      'stripe.secret': 'sk_live',
    });
    expect(local.nested()).toEqual({
      db: { host: 'localhost', port: 5432 },
      site: { banner: 'hello' },
      stripe: { secret: 'sk_live' },
    });
    expect(browserValues(local, [])).toEqual({ 'site.banner': 'hello' });
    expect(local.entries()['site.banner']).toMatchObject({ browser: true, reloadable: true });
    expect(local.status()).toMatchObject({
      app: testScope.app,
      environment: testScope.environment,
      label: testScope.label,
      source: 'store',
      version: 1,
      lastError: null,
      stale: false,
      streaming: false,
      localEnv: false,
    });
    expect(local.version).toBe(1);
    expect(seen).toEqual([]);
  });

  it('applies reloadable keys immediately and keeps boot values for the rest', async () => {
    const store = memoryConfig();
    await seedConfig(store, testScope, [
      ['db.host', 'db-1'],
      { key: 'feature.flag', value: 'off', reloadable: true },
    ]);
    const local = new LocalConfig({ store, scope: testScope });
    await local.load();
    const seen: ConfigChangeSet[] = [];
    local.onChange((change) => seen.push(change));

    await store.write(
      testScope,
      [
        { key: 'db.host', value: 'db-2' },
        { key: 'feature.flag', value: 'on' },
        { key: 'new.reloadable', value: 1, reloadable: true },
        { key: 'new.boot', value: 'later' },
      ],
      { actor: 'test', now: new Date().toISOString() },
    );
    await expect(local.refresh()).resolves.toBe(true);

    expect(local.get('feature.flag')).toBe('on');
    expect(local.get('new.reloadable')).toBe(1);
    // Boot-time keys keep the value this process started with.
    expect(local.get('db.host')).toBe('db-1');
    expect(local.get('new.boot')).toBeUndefined();
    expect(local.status().version).toBe(2);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      version: 2,
      reloadable: expect.arrayContaining(['feature.flag', 'new.reloadable']),
      restartRequired: expect.arrayContaining(['db.host', 'new.boot']),
      added: expect.arrayContaining(['new.reloadable', 'new.boot']),
    });

    // A reloadable key removed on the server disappears from the live configuration.
    await store.write(testScope, [{ key: 'feature.flag' }], {
      actor: 'test',
      now: new Date().toISOString(),
    });
    await expect(local.refresh()).resolves.toBe(true);
    expect(local.get('feature.flag')).toBeUndefined();
    expect(local.values()).not.toHaveProperty('feature.flag');
    expect(seen.at(-1)).toMatchObject({ reloadable: ['feature.flag'], removed: ['feature.flag'] });

    // Same version again: nothing changed, no event.
    const before = seen.length;
    await expect(local.refresh()).resolves.toBe(false);
    expect(seen).toHaveLength(before);
  });

  it('masks sealed entries and resolves vault references only when a resolver is configured', async () => {
    const store = memoryConfig();
    await seedConfig(store, testScope, [
      {
        key: 'sealed.value',
        value: 'ciphertext',
        secret: true,
        sealedTo: { app: 'other', kid: 'k1' },
      },
      { key: 'vault.value', vault: 'vault://aws/db#pass' },
    ]);
    const without = new LocalConfig({ store, scope: testScope });
    await without.load();
    expect(without.get('sealed.value', 'missing')).toBe('missing');
    expect(without.get('vault.value', 'missing')).toBe('missing');
    expect(without.values()).toEqual({});
    expect(without.entries()['sealed.value']).toMatchObject({ masked: true });
    expect(without.entries()['vault.value']).toMatchObject({ masked: true });

    const withResolver = new LocalConfig({
      store,
      scope: testScope,
      vault: async (reference) =>
        reference.provider === 'aws' && reference.path === 'db' && reference.field === 'pass'
          ? 'hunter2'
          : undefined,
    });
    await withResolver.load();
    expect(withResolver.get('sealed.value', 'missing')).toBe('missing');
    expect(withResolver.get('vault.value')).toBe('hunter2');
    expect(withResolver.values()).toEqual({ 'vault.value': 'hunter2' });
    // A vault reference stays hidden from the browser even when its value resolves.
    expect(browserValues(withResolver, ['vault.*'])).toEqual({});
  });

  it('records a store read failure in status() and recovers on the next refresh', async () => {
    const inner = memoryConfig();
    await seedConfig(inner, testScope, [['db.host', 'db-1']]);
    let fail = true;
    const store: ConfigStore = {
      read: async (scope) => {
        if (fail) throw new Error('store down');
        return inner.read(scope);
      },
      readVersion: (scope, version) => inner.readVersion(scope, version),
      listVersions: (scope, page) => inner.listVersions(scope, page),
      listScopes: () => inner.listScopes(),
      latestVersion: (scope) => inner.latestVersion(scope),
      latestSummary: (scope) => inner.latestSummary(scope),
      write: (scope, changes, context) => inner.write(scope, changes, context),
      rollback: (scope, to, context) => inner.rollback(scope, to, context),
      listAudit: (scope, page, filters) => inner.listAudit(scope, page, filters),
      recordReveal: (scope, key, version, actor) => inner.recordReveal(scope, key, version, actor),
    };
    const local = new LocalConfig({ store, scope: testScope });
    await local.load();
    expect(local.get('db.host', 'fallback')).toBe('fallback');
    expect(local.status()).toMatchObject({ source: 'none', lastError: 'store down', stale: false });

    fail = false;
    await expect(local.refresh()).resolves.toBe(true);
    expect(local.get('db.host')).toBe('db-1');
    expect(local.status()).toMatchObject({ source: 'store', lastError: null, stale: false });
  });

  it('does not lose a refresh requested while a read is in flight', async () => {
    const inner = memoryConfig();
    await seedConfig(inner, testScope, [{ key: 'feature.flag', value: 'off', reloadable: true }]);
    let releaseFirst: (() => void) | undefined;
    let reads = 0;
    const store: ConfigStore = {
      read: async (scope) => {
        reads += 1;
        const document = await inner.read(scope);
        if (reads === 2) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return document;
      },
      readVersion: (scope, version) => inner.readVersion(scope, version),
      listVersions: (scope, page) => inner.listVersions(scope, page),
      listScopes: () => inner.listScopes(),
      latestVersion: (scope) => inner.latestVersion(scope),
      latestSummary: (scope) => inner.latestSummary(scope),
      write: (scope, changes, context) => inner.write(scope, changes, context),
      rollback: (scope, to, context) => inner.rollback(scope, to, context),
      listAudit: (scope, page, filters) => inner.listAudit(scope, page, filters),
      recordReveal: (scope, key, version, actor) => inner.recordReveal(scope, key, version, actor),
    };
    const local = new LocalConfig({ store, scope: testScope });
    await local.load();
    expect(local.get('feature.flag')).toBe('off');

    // A write lands while a refresh is still reading the previous version; the write's own
    // refresh request joins the in-flight one and must still see the new document.
    const seen: ConfigChangeSet[] = [];
    local.onChange((change) => seen.push(change));
    const first = local.refresh();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await inner.write(testScope, [{ key: 'feature.flag', value: 'on' }], {
      actor: 'test',
      now: new Date().toISOString(),
    });
    const second = local.refresh();
    expect(second).toBe(first);
    releaseFirst?.();
    await expect(first).resolves.toBe(true);
    expect(local.get('feature.flag')).toBe('on');
    expect(local.status().version).toBe(2);
    expect(seen).toHaveLength(1);
  });

  it('starts empty when the scope has no document yet and picks up the first write', async () => {
    const store = memoryConfig();
    const local = new LocalConfig({ store, scope: testScope });
    await local.load();
    expect(local.values()).toEqual({});
    expect(local.status()).toMatchObject({ source: 'none', version: 0 });
    const seen: ConfigChangeSet[] = [];
    local.onChange((change) => seen.push(change));

    await store.write(testScope, [{ key: 'feature.flag', value: 'on', reloadable: true }], {
      actor: 'test',
      now: new Date().toISOString(),
    });
    await expect(local.refresh()).resolves.toBe(true);
    expect(local.get('feature.flag')).toBe('on');
    expect(seen[0]).toMatchObject({ reloadable: ['feature.flag'], added: ['feature.flag'] });
  });

  it('onChange(pattern, listener) only fires for reloadable keys matching the pattern', async () => {
    const store = memoryConfig();
    await seedConfig(store, testScope, [
      { key: 'sentinel.mode', value: 'count', reloadable: true },
      { key: 'sentinel.boot', value: 'a' },
      { key: 'checkout.timeoutMs', value: 3000, reloadable: true },
      { key: 'other.flag', value: 'off', reloadable: true },
    ]);
    const local = new LocalConfig({ store, scope: testScope });
    await local.load();
    const prefix: string[][] = [];
    const exact: string[][] = [];
    local.onChange('sentinel.*', (change) => prefix.push(change.reloadable));
    local.onChange('checkout.timeoutMs', (change) => exact.push(change.reloadable));
    expect(() => local.onChange('sentinel.*', undefined as never)).toThrow(/listener is required/);

    // A boot-time key keeps its value: the matching pattern must not fire.
    await store.write(testScope, [{ key: 'sentinel.boot', value: 'b' }], {
      actor: 'test',
      now: new Date().toISOString(),
    });
    await local.refresh();
    expect(prefix).toEqual([]);
    expect(exact).toEqual([]);

    await store.write(testScope, [{ key: 'other.flag', value: 'on' }], {
      actor: 'test',
      now: new Date().toISOString(),
    });
    await local.refresh();
    expect(prefix).toEqual([]);

    await store.write(
      testScope,
      [
        { key: 'sentinel.mode', value: 'block' },
        { key: 'checkout.timeoutMs', value: 5000 },
      ],
      { actor: 'test', now: new Date().toISOString() },
    );
    await local.refresh();
    expect(prefix).toEqual([['sentinel.mode', 'checkout.timeoutMs']]);
    expect(exact).toEqual([['sentinel.mode', 'checkout.timeoutMs']]);
  });
});

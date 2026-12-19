import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IgnitorFactory } from '@adonisjs/core/factories';
import type { ApplicationService } from '@adonisjs/core/types';
import { afterEach, describe, expect, it } from 'vitest';
import appConfig from '../../services/main.js';
import { ConfigAdmin } from '../../src/admin.js';
import {
  type ConfigConfig,
  defineConfig,
  stores,
  type TenantTopologyConfig,
} from '../../src/define_config.js';
import { resetKnownTenants } from '../../src/http/control_plane.js';
import { importRemoteConfig } from '../../src/import_remote.js';
import { memoryConfig, seedConfig } from '../../src/testing/index.js';
import { takeTenantBootstrap, tenantBootstrapKey } from '../../src/topology/tenant_client.js';
import { sharedSecretVerifier } from '../../src/topology/verify.js';
import { addressOf, type Handler, serve } from '../http_harness.js';

const broadcasts: Array<{ channel: string; payload: Record<string, unknown> }> = [];

/**
 * Stands in for `@adonisjs/transmit`'s provider: it binds `transmit` in the container, and
 * `@adonisjs/transmit/services/main` is only filled after boot, so the config provider must read
 * the binding, never that module at boot.
 */
class FakeTransmitProvider {
  constructor(protected app: ApplicationService) {}
  register() {
    this.app.container.singleton('transmit' as never, () => ({
      broadcast: (channel: string, payload: Record<string, unknown>) =>
        broadcasts.push({ channel, payload }),
    }));
  }
}

interface Route {
  method: string;
  pattern: string;
  handler: Handler;
}

const apps: ApplicationService[] = [];
const servers: Server[] = [];
const dirs: string[] = [];
const env = { ...process.env };

afterEach(async () => {
  resetKnownTenants();
  for (const app of apps.splice(0)) {
    try {
      await app.terminate();
    } catch {
      // best effort
    }
  }
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  process.env = { ...env };
});

function root(): URL {
  const dir = mkdtempSync(join(tmpdir(), 'agora-config-int-'));
  dirs.push(dir);
  return new URL(`file://${dir}/`);
}

/** A real AdonisJS app: the core providers plus the config provider, no shortcuts. */
async function boot(
  config: ConfigConfig,
  options: { transmit?: boolean; environment?: 'web' | 'console' | 'repl' } = {},
): Promise<ApplicationService> {
  const ignitor = new IgnitorFactory()
    .withCoreProviders()
    .withCoreConfig()
    .merge({
      rcFileContents: {
        providers: [
          () => import('../../providers/config_provider.js'),
          ...(options.transmit ? [async () => ({ default: FakeTransmitProvider as never })] : []),
        ],
      },
      config: { config },
    })
    .create(root());
  const app = ignitor.createApp(options.environment ?? 'web');
  await app.init();
  await app.boot();
  apps.push(app);
  return app;
}

async function runtimeOf(app: ApplicationService) {
  return (await app.container.make('agora.config')) as {
    topology: string;
    app: string;
    store?: {
      cryptoStatus(): Promise<{ active: number }>;
    };
    controlPlane?: unknown;
    client?: { status(): { streaming: boolean } };
    get(key: string, fallback?: unknown): unknown;
    all(): Record<string, unknown>;
    nested(): Record<string, unknown>;
    browser(): Record<string, unknown>;
    status():
      | {
          app: string;
          environment: string;
          label: string;
          source: string;
          version: number;
          lastError: string | null;
        }
      | undefined;
    onChange(
      listener: (change: {
        version: number;
        reloadable: string[];
        restartRequired: string[];
        added: string[];
        removed: string[];
      }) => void,
    ): () => void;
  };
}

interface MatchedRoute {
  route: { handler: unknown };
  params: Record<string, string>;
}

interface RouterLike {
  match(uri: string, method: string): MatchedRoute | null;
}

/** Boots the HTTP server (which commits the routes) and returns the router. */
async function routerOf(app: ApplicationService): Promise<RouterLike> {
  const server = (await app.container.make('server' as never)) as { boot(): Promise<void> };
  await server.boot();
  return (await app.container.make('router' as never)) as unknown as RouterLike;
}

function routeHandler(matched: MatchedRoute): (ctx: unknown) => Promise<unknown> {
  const handler = (matched.route.handler as { handle?: unknown }).handle ?? matched.route.handler;
  return handler as (ctx: unknown) => Promise<unknown>;
}

/** Calls the console's `PUT /_config/api/entries/:key` on a real Adonis router. */
async function callConsolePut(
  router: RouterLike,
  appName: string,
  key: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const matched = router.match(`/_config/api/entries/${key}`, 'PUT');
  if (!matched) throw new Error('console PUT route not found');
  const ctx = {
    params: matched.params,
    request: {
      qs: () => ({ app: appName }),
      body: () => body,
      header: () => undefined,
    },
    response: {
      status(_code: number) {
        return this;
      },
      header(_name: string, _value: string) {
        return this;
      },
      json(payload: unknown) {
        return payload;
      },
      send(payload: unknown) {
        return payload;
      },
    },
  };
  return routeHandler(matched)(ctx);
}

async function serveControlPlane(controlPlane: { register(router: never): void }) {
  const routes: Route[] = [];
  controlPlane.register({
    get(pattern: string, handler: Handler) {
      routes.push({ method: 'GET', pattern, handler });
      return { as: () => {} };
    },
    route(pattern: string, methods: string[], handler: Handler) {
      for (const method of methods) routes.push({ method, pattern, handler });
      return {};
    },
  } as never);
  const server = await serve(routes);
  servers.push(server);
  return `${addressOf(server)}/_config`;
}

async function waitFor(label: string, check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timeout waiting for ${label}`);
}

describe('real Adonis apps: standalone and control plane', () => {
  it('boots standalone, writes a secret and reports it through the runtime', {
    timeout: 20_000,
  }, async () => {
    process.env.APP_NAME = 'Integration Standalone';
    const app = await boot(
      defineConfig({
        topology: 'standalone',
        store: stores.memory(),
        crypto: { keys: ['a-real-app-key-of-32-characters!!'] },
        console: false,
      }) as ConfigConfig,
    );
    const runtime = await runtimeOf(app);
    expect(runtime.topology).toBe('standalone');
    // `app` omitted: the provider reads APP_NAME.
    expect(runtime.app).toBe('Integration Standalone');
    expect(runtime.store).toBeDefined();

    const admin = new ConfigAdmin({ store: runtime.store as never });
    await admin.setEntry(
      { app: runtime.app, environment: 'production', label: 'main' },
      'db.host',
      { value: 'localhost' },
      { actor: 'integration' },
    );
    await admin.setEntry(
      { app: runtime.app, environment: 'production', label: 'main' },
      'stripe.secret',
      { value: 'sk_live', secret: true },
      { actor: 'integration' },
    );
    const entry = await admin.getEntry(
      { app: runtime.app, environment: 'production', label: 'main' },
      'stripe.secret',
      { canReadSecrets: true },
    );
    expect(entry?.value).toBe('sk_live');
    expect((await runtime.store!.cryptoStatus()).active).toBeGreaterThan(0);
  });

  it('standalone reads its own scope: boot values, live reload, status, nested and browser', {
    timeout: 20_000,
  }, async () => {
    broadcasts.length = 0;
    const store = memoryConfig();
    const scope = { app: 'integration-standalone', environment: 'production', label: 'main' };
    await seedConfig(store, scope, [
      ['db.host', 'db-1'],
      { key: 'feature.flag', value: 'off', reloadable: true },
      { key: 'stripe.secret', value: 'sk_live', secret: true },
      { key: 'site.banner', value: 'hello', browser: true, reloadable: true },
    ]);
    const app = await boot(
      defineConfig({
        topology: 'standalone',
        app: 'integration-standalone',
        environment: 'production',
        store: async () => store,
        crypto: { keys: ['a-real-app-key-of-32-characters!!'] },
        console: { authorize: () => true },
        browser: { keys: ['site.*'], realtime: true, route: '/_config/browser' },
      }) as ConfigConfig,
      { transmit: true },
    );
    const runtime = await runtimeOf(app);
    expect(runtime.topology).toBe('standalone');
    expect(appConfig.app).toBe('integration-standalone');
    expect(appConfig.get('db.host')).toBe('db-1');
    expect(appConfig.db.host).toBe('db-1');
    expect(appConfig.feature.flag).toBe('off');
    expect(appConfig.get('stripe.secret')).toBe('sk_live');
    expect(appConfig.get('missing', 'fallback')).toBe('fallback');
    expect(appConfig.missing).toBeUndefined();
    expect(appConfig.nested()).toMatchObject({ db: { host: 'db-1' }, feature: { flag: 'off' } });
    expect(appConfig.browser()).toEqual({ 'site.banner': 'hello' });
    expect(appConfig.status()).toMatchObject({
      app: 'integration-standalone',
      environment: 'production',
      label: 'main',
      source: 'store',
      version: 1,
      lastError: null,
      stale: false,
      streaming: false,
      localEnv: false,
    });
    expect(runtime.all()).toMatchObject({ 'db.host': 'db-1', 'feature.flag': 'off' });

    const changes: Array<{
      version: number;
      reloadable: string[];
      restartRequired: string[];
    }> = [];
    const stop = appConfig.onChange((change) => changes.push(change));

    const router = await routerOf(app);
    // The browser route serves the marked key only.
    const matched = router.match('/_config/browser', 'GET');
    expect(matched).not.toBeNull();
    const headers: Record<string, string> = {};
    const browserBody = await routeHandler(matched!)({
      response: { header: (name: string, value: string) => (headers[name] = value) },
    });
    expect(browserBody).toMatchObject({ values: { 'site.banner': 'hello' } });
    expect(headers['cache-control']).toBe('no-store');

    // Writes through the console reach this app's runtime: reloadable keys apply, boot-time keys
    // wait for a restart.
    await callConsolePut(router, 'integration-standalone', 'feature.flag', { value: 'on' });
    await waitFor('the reloadable flag', () => appConfig.get('feature.flag') === 'on');
    expect(appConfig.feature.flag).toBe('on');
    await callConsolePut(router, 'integration-standalone', 'db.host', { value: 'db-2' });
    await callConsolePut(router, 'integration-standalone', 'site.banner', { value: 'new' });
    await waitFor(
      'the browser banner',
      () => appConfig.get('site.banner') === 'new' && appConfig.status()?.version === 4,
    );
    await waitFor('the browser broadcast', () => broadcasts.length > 0);

    expect(appConfig.get('db.host')).toBe('db-1');
    expect(appConfig.db.host).toBe('db-1');
    expect(appConfig.browser()).toEqual({ 'site.banner': 'new' });
    expect(changes.some((change) => change.reloadable.includes('feature.flag'))).toBe(true);
    expect(changes.some((change) => change.restartRequired.includes('db.host'))).toBe(true);
    expect(broadcasts).toEqual([
      { channel: 'config/browser', payload: { version: expect.any(Number) } },
    ]);
    stop();
  });

  it('a control plane reads its own scope and keeps serving the tenants', {
    timeout: 20_000,
  }, async () => {
    const store = memoryConfig();
    const ownScope = { app: 'integration-hub', environment: 'production', label: 'main' };
    const tenantScope = { app: 'shop', environment: 'production', label: 'main' };
    await seedConfig(store, ownScope, [
      ['own.host', 'hub-1'],
      { key: 'own.flag', value: 'off', reloadable: true },
    ]);
    await seedConfig(store, tenantScope, [
      ['db.host', 'tenant-db'],
      { key: 'feature.flag', value: 'tenant-off', reloadable: true },
    ]);
    const controlApp = await boot(
      defineConfig({
        topology: 'control-plane',
        app: 'integration-hub',
        environment: 'production',
        verifyTenant: sharedSecretVerifier({
          partitions: {
            shop: { secret: 'shop-secret', capabilities: ['config:read', 'config:secrets:read'] },
          },
        }),
        store: async () => store,
        crypto: { keys: ['a-real-app-key-of-32-characters!!'] },
        console: { authorize: () => true },
      }) as ConfigConfig,
    );
    const runtime = await runtimeOf(controlApp);
    expect(runtime.topology).toBe('control-plane');
    expect(appConfig.app).toBe('integration-hub');
    expect(appConfig.get('own.host')).toBe('hub-1');
    expect(appConfig.own.host).toBe('hub-1');
    expect(appConfig.own.flag).toBe('off');
    expect(appConfig.get('db.host', 'missing')).toBe('missing');
    expect(appConfig.nested()).toMatchObject({ own: { host: 'hub-1', flag: 'off' } });
    expect(appConfig.status()).toMatchObject({
      app: 'integration-hub',
      source: 'store',
      version: 1,
      lastError: null,
    });

    // The tenant API still serves the tenant's scope.
    const base = await serveControlPlane(runtime.controlPlane as never);
    const response = await fetch(`${base}/v1/config`, {
      headers: { authorization: 'Bearer shop-secret', 'x-config-app': 'shop' },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      app: 'shop',
      version: 1,
      entries: {
        'db.host': { value: 'tenant-db' },
        'feature.flag': { value: 'tenant-off', reloadable: true },
      },
    });

    // A write to the control plane's own scope reloads it; a tenant write does not leak into it.
    const router = await routerOf(controlApp);
    await callConsolePut(router, 'integration-hub', 'own.flag', { value: 'on' });
    await callConsolePut(router, 'integration-hub', 'own.host', { value: 'hub-2' });
    await waitFor(
      'the control plane own reload',
      () => appConfig.get('own.flag') === 'on' && appConfig.status()?.version === 3,
    );
    expect(appConfig.get('own.host')).toBe('hub-1');
    expect(appConfig.own.host).toBe('hub-1');
    expect(appConfig.own.flag).toBe('on');

    await callConsolePut(router, 'shop', 'feature.flag', { value: 'tenant-on' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(appConfig.get('feature.flag', 'missing')).toBe('missing');
    expect(appConfig.feature).toBeUndefined();
    expect(appConfig.get('own.flag')).toBe('on');
  });

  it('a server without an app name has no own scope and stays inert', {
    timeout: 20_000,
  }, async () => {
    delete process.env.APP_NAME;
    const controlApp = await boot(
      defineConfig({
        topology: 'control-plane',
        environment: 'production',
        verifyTenant: sharedSecretVerifier({ partitions: { shop: 'shop-secret' } }),
        store: stores.memory(),
        crypto: { keys: ['a-real-app-key-of-32-characters!!'] },
        console: false,
      }) as ConfigConfig,
    );
    const control = await runtimeOf(controlApp);
    expect(control.app).toBe('');
    expect(appConfig.status()).toBeUndefined();
    expect(appConfig.get('anything', 'fallback')).toBe('fallback');
    expect(appConfig.anything).toBeUndefined();
    expect(appConfig.all()).toEqual({});
    expect(appConfig.nested()).toEqual({});
    expect(appConfig.browser()).toEqual({});
    expect(typeof appConfig.onChange(() => {})).toBe('function');

    const standaloneApp = await boot(
      defineConfig({
        topology: 'standalone',
        environment: 'production',
        store: stores.memory(),
        crypto: { keys: ['a-real-app-key-of-32-characters!!'] },
        console: false,
        browser: { keys: ['site.*'] },
      }) as ConfigConfig,
    );
    const standalone = await runtimeOf(standaloneApp);
    expect(standalone.app).toBe('');
    expect(appConfig.status()).toBeUndefined();
    expect(appConfig.get('anything', 'fallback')).toBe('fallback');
    expect(appConfig.anything).toBeUndefined();
    expect(appConfig.all()).toEqual({});
  });

  it('serves a real control plane and a real tenant app: boot, secret, live reload', {
    timeout: 30_000,
  }, async () => {
    const controlPlaneConfig = defineConfig({
      topology: 'control-plane',
      environment: 'production',
      verifyTenant: sharedSecretVerifier({
        partitions: {
          shop: {
            secret: 'shop-secret',
            capabilities: ['config:read', 'config:secrets:read'],
          },
        },
      }),
      store: stores.memory(),
      crypto: { keys: ['a-real-app-key-of-32-characters!!'] },
      console: false,
    }) as ConfigConfig;
    const controlApp = await boot(controlPlaneConfig);
    const controlRuntime = await runtimeOf(controlApp);
    expect(controlRuntime.topology).toBe('control-plane');
    const controlPlane = controlRuntime.controlPlane as never;
    expect(controlPlane).toBeDefined();
    const base = await serveControlPlane(controlPlane);

    const scope = { app: 'shop', environment: 'production', label: 'main' };
    const admin = new ConfigAdmin({
      store: controlRuntime.store as never,
      onChange: (changed, version) =>
        (controlPlane as { bus: { publish(scope: never, version: number): void } }).bus.publish(
          changed as never,
          version,
        ),
    });
    await admin.setEntry(scope, 'db.host', { value: 'db-1' }, { actor: 'integration' });
    await admin.setEntry(
      scope,
      'stripe.secret',
      { value: 'sk_live', secret: true },
      { actor: 'integration' },
    );
    await admin.setEntry(
      scope,
      'feature.flag',
      { value: 'off', reloadable: true },
      { actor: 'integration' },
    );

    const tenantConfig = defineConfig({
      topology: 'tenant',
      tenant: {
        url: base,
        partition: 'shop',
        token: 'shop-secret',
        environment: 'production',
        stream: true,
        intervalMs: 60_000,
        keyPath: false,
      },
    }) as TenantTopologyConfig;
    const tenantApp = await boot(tenantConfig);
    const tenant = await runtimeOf(tenantApp);
    try {
      await waitFor('the tenant fetch', () => tenant.get('db.host') === 'db-1');
    } catch (error) {
      throw new Error(
        `tenant did not load from ${base}: ${JSON.stringify(tenant.status())} value=${String(tenant.get('db.host'))} cause=${(error as Error).message}`,
      );
    }
    expect(tenant.get('stripe.secret')).toBe('sk_live');
    expect(tenant.status().source).toBe('remote');
    await waitFor('the SSE stream', () => tenant.client?.status().streaming === true, 5000);

    // A reloadable key arrives over SSE; a boot-time key keeps the value this process booted with.
    await admin.setEntry(scope, 'feature.flag', { value: 'on' }, { actor: 'integration' });
    await admin.setEntry(scope, 'db.host', { value: 'db-2' }, { actor: 'integration' });
    await waitFor('the reloadable value', () => tenant.get('feature.flag') === 'on');
    expect(tenant.get('db.host')).toBe('db-1');
  });

  it('serves the browser keys of a real tenant app, and broadcasts their live changes', {
    timeout: 30_000,
  }, async () => {
    broadcasts.length = 0;
    const controlApp = await boot(
      defineConfig({
        topology: 'control-plane',
        environment: 'production',
        verifyTenant: sharedSecretVerifier({
          partitions: {
            shop: { secret: 'shop-secret', capabilities: ['config:read', 'config:secrets:read'] },
          },
        }),
        store: stores.memory(),
        crypto: { keys: ['a-real-app-key-of-32-characters!!'] },
        console: false,
      }) as ConfigConfig,
    );
    const controlRuntime = await runtimeOf(controlApp);
    const controlPlane = controlRuntime.controlPlane as never;
    const base = await serveControlPlane(controlPlane);
    const scope = { app: 'shop', environment: 'production', label: 'main' };
    const admin = new ConfigAdmin({
      store: controlRuntime.store as never,
      onChange: (changed, version) =>
        (controlPlane as { bus: { publish(scope: never, version: number): void } }).bus.publish(
          changed as never,
          version,
        ),
    });
    const actor = { actor: 'integration' };
    await admin.setEntry(scope, 'site.banner', { value: 'old', reloadable: true }, actor);
    await admin.setEntry(scope, 'site.token', { value: 'sk_live', secret: true }, actor);
    await admin.setEntry(scope, 'db.host', { value: 'db-1', reloadable: true }, actor);

    const tenantApp = await boot(
      defineConfig({
        topology: 'tenant',
        tenant: {
          url: base,
          partition: 'shop',
          token: 'shop-secret',
          environment: 'production',
          stream: true,
          intervalMs: 60_000,
          keyPath: false,
        },
        browser: { keys: ['site.*'], realtime: true, route: '/_config/browser' },
      }) as TenantTopologyConfig,
      { transmit: true },
    );
    const tenant = (await runtimeOf(tenantApp)) as Awaited<ReturnType<typeof runtimeOf>> & {
      browser(): Record<string, unknown>;
    };
    await waitFor('the tenant fetch', () => tenant.get('site.banner') === 'old');
    await waitFor('the SSE stream', () => tenant.client?.status().streaming === true, 5000);
    expect(tenant.get('site.token')).toBe('sk_live');
    expect(tenant.browser()).toEqual({ 'site.banner': 'old' });

    const router = (await tenantApp.container.make('router')) as unknown as {
      commit(): void;
      match(url: string, method: string): { route: { handler: unknown } } | null;
    };
    router.commit();
    const matched = router.match('/_config/browser', 'GET');
    expect(matched).not.toBeNull();
    const headers: Record<string, string> = {};
    const handler =
      (matched!.route.handler as { handle?: unknown }).handle ?? matched!.route.handler;
    const body = await (handler as (ctx: unknown) => unknown)({
      response: { header: (name: string, value: string) => (headers[name] = value) },
    });
    expect(body).toMatchObject({ values: { 'site.banner': 'old' } });
    expect(headers['cache-control']).toBe('no-store');

    // A key the browser does not read changes: no broadcast.
    await admin.setEntry(scope, 'db.host', { value: 'db-2' }, actor);
    await waitFor('the db change', () => tenant.get('db.host') === 'db-2');
    expect(broadcasts).toEqual([]);

    await admin.setEntry(scope, 'site.banner', { value: 'new' }, actor);
    await waitFor('the browser broadcast', () => broadcasts.length > 0);
    expect(broadcasts).toEqual([
      { channel: 'config/browser', payload: { version: expect.any(Number) } },
    ]);
    expect(tenant.browser()).toEqual({ 'site.banner': 'new' });
  });
});

describe('a config tenant never keeps a process alive (§12)', () => {
  /** A control plane, and every request the tenant makes to it (through a spy on fetch). */
  async function controlPlaneWithSpy() {
    const controlApp = await boot(
      defineConfig({
        topology: 'control-plane',
        environment: 'production',
        verifyTenant: sharedSecretVerifier({
          partitions: { shop: { secret: 'shop-secret', capabilities: ['config:read'] } },
        }),
        store: stores.memory(),
        crypto: { keys: ['a-real-app-key-of-32-characters!!'] },
        console: false,
      }) as ConfigConfig,
    );
    const runtime = await runtimeOf(controlApp);
    const base = await serveControlPlane(runtime.controlPlane as never);
    await new ConfigAdmin({ store: runtime.store as never }).setEntry(
      { app: 'shop', environment: 'production', label: 'main' },
      'db.host',
      { value: 'db-1' },
      { actor: 'integration' },
    );
    const streams: AbortSignal[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/v1/config/stream') && init?.signal) streams.push(init.signal);
      return original(input, init);
    }) as typeof fetch;
    const restore = () => {
      globalThis.fetch = original;
    };
    const tenant = (watch?: boolean) =>
      defineConfig({
        topology: 'tenant',
        tenant: {
          url: base,
          partition: 'shop',
          token: 'shop-secret',
          environment: 'production',
          intervalMs: 60_000,
          keyPath: false,
          ...(watch !== undefined ? { watch } : {}),
        },
      }) as TenantTopologyConfig;
    return { streams, restore, tenant, base };
  }

  it('ace, the REPL: values loaded, no stream, nothing left open after terminate', {
    timeout: 20_000,
  }, async () => {
    const { streams, restore, tenant } = await controlPlaneWithSpy();
    try {
      for (const environment of ['console', 'repl'] as const) {
        const app = await boot(tenant(), { environment });
        const runtime = await runtimeOf(app);
        // Boot-time fetch stays: ace commands need the values.
        expect(runtime.get('db.host')).toBe('db-1');
        expect(runtime.client?.status().streaming).toBe(false);
        await app.terminate();
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(streams).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it('importRemoteConfig (it runs in ace too) loads the values once and opens no stream', {
    timeout: 20_000,
  }, async () => {
    const { streams, restore, base } = await controlPlaneWithSpy();
    try {
      delete process.env.DB_HOST;
      const result = await importRemoteConfig(root(), () => ({
        url: base,
        token: 'shop-secret',
        partition: 'shop',
        environment: 'production',
        snapshotPath: false,
      }));
      expect(result?.source).toBe('remote');
      expect(process.env.DB_HOST).toBe('db-1');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(streams).toHaveLength(0);
    } finally {
      restore();
      takeTenantBootstrap(
        tenantBootstrapKey({ url: base, partition: 'shop', environment: 'production' }),
      );
    }
  });

  it('web streams, and terminate aborts the stream; tenant.watch forces it in a worker', {
    timeout: 20_000,
  }, async () => {
    const { streams, restore, tenant } = await controlPlaneWithSpy();
    try {
      const web = await boot(tenant());
      const runtime = await runtimeOf(web);
      await waitFor('the SSE stream', () => runtime.client?.status().streaming === true, 5000);
      expect(streams).toHaveLength(1);
      await web.terminate();
      expect(streams[0]?.aborted).toBe(true);

      const worker = await boot(tenant(true), { environment: 'console' });
      const workerRuntime = await runtimeOf(worker);
      await waitFor(
        'the worker stream',
        () => workerRuntime.client?.status().streaming === true,
        5000,
      );
      await worker.terminate();
      expect(streams.every((signal) => signal.aborted)).toBe(true);
    } finally {
      restore();
    }
  });
});

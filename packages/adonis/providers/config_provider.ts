import { fileURLToPath } from 'node:url';
import type { HttpContext } from '@adonisjs/core/http';
import type { ApplicationService } from '@adonisjs/core/types';
import { ConfigAdmin } from '../src/admin.js';
import { type AppKey, appKeyOf } from '../src/app_key.js';
import {
  browserRealtime,
  browserValues,
  changesBrowser,
  type ResolvedBrowserRealtime,
} from '../src/browser.js';
import {
  type CryptoOptions,
  createConfigKeyring,
  type EncrypterLike,
  keyringCodec,
  type SecretCodec,
  withFingerprintKey,
} from '../src/crypto/secrets.js';
import { ConfigConsole } from '../src/dashboard/console.js';
import {
  type ConsoleAuthorizeDecision,
  resolveConsoleAuthorize,
} from '../src/dashboard/console_authorize.js';
import {
  configConsoleSearch,
  readAgoraConsoles,
  registerAgoraConsole,
} from '../src/dashboard/console_switcher.js';
import {
  type ResolvedConsoleConfig,
  resolveConsoleConfig,
} from '../src/dashboard/define_config.js';
import {
  type ConfigConfig,
  type ControlPlaneConfig,
  type FactoryContext,
  resolveStandaloneApp,
  type StandaloneConfig,
  scopedVaultResolver,
  stores,
  type TenantTopologyConfig,
} from '../src/define_config.js';
import { registerConfigDevTools } from '../src/dev_tools.js';
import { emitConfig } from '../src/diagnostics.js';
import { registerDoctorChecks } from '../src/doctor/agora_doctor.js';
import { agoraDoctorChecks } from '../src/doctor/checks.js';
import {
  CONSOLE_KEY_PURPOSE,
  configConsoleCommandHandler,
  consoleCommandKeys,
  consoleKeyOwner,
  FederatedConfigApps,
  validateFederatedConfigApp,
} from '../src/federation/console.js';
import {
  type ConsoleSiblings,
  consoleSiblingsOf,
  ensureConsoleKey,
  type ResolvedConsoleAuth,
  resolveAppConsoleAuth,
  resolveFederatedAppAuth,
} from '../src/federation/console_auth.js';
import {
  ConsoleChannelError,
  RedisConsoleChannel,
  redisConnectionsOf,
  resolveRedisConnection,
  UNSIGNED_CHANNEL,
} from '../src/federation/redis_channel.js';
import { ControlPlane } from '../src/http/control_plane.js';
import type { ConfigRuntime } from '../src/runtime.js';
import { setRuntime } from '../src/services/accessor.js';
import { inSchema, type SqlDatabase } from '../src/sql.js';
import type { ConfigStore } from '../src/store/store.js';
import { configTelescopeExtension } from '../src/telescope/extension.js';
import { registerConfigTelescopeExtension } from '../src/telescope/register.js';
import {
  type ResolvedTenantTopologyConfig,
  resolveTenantConfig,
  TenantFieldsError,
} from '../src/topology/tenant_auto.js';
import {
  createTenantClient,
  type TenantClient,
  takeTenantBootstrap,
  tenantBootstrapKey,
} from '../src/topology/tenant_client.js';
import { DEFAULT_TENANT_KEY_PATH, TenantKeyring } from '../src/topology/tenant_keyring.js';
import { resolveTenantVerifier } from '../src/topology/verify.js';
import type { ChannelRouterLike, SocketServiceLike } from '../src/transports/socket.js';
import type { ConfigTransport } from '../src/transports/types.js';

declare module '@adonisjs/core/types' {
  interface ContainerBindings {
    'agora.config': ConfigRuntime;
  }
}

/**
 * Logs a refused or failed console command once per reason (a flood of garbage on the channel is
 * one line, not one per message). Never throws: a bad message is logged and dropped.
 */
function oncePerReason(logger: { warn(message: string): void }): (error: unknown) => void {
  const seen = new Set<string>();
  return (error) => {
    try {
      const reason = error instanceof Error ? error.message : String(error);
      if (seen.has(reason)) return;
      if (seen.size < 100) seen.add(reason);
      // A refusal carries one of the uniform reasons (§11b); anything else (Redis down) is a failure.
      logger.warn(
        error instanceof ConsoleChannelError && error.code === UNSIGNED_CHANNEL
          ? `[@adonis-agora/config] console commands: refused a command (${reason})`
          : `[@adonis-agora/config] console commands: a command failed (${reason})`,
      );
    } catch {
      // A logger that throws must not take the channel down either.
    }
  };
}

/** This console's id in the `'agora.consoles'` registry. */
export const CONSOLE_ID = 'config';

/** The built console (`dist/assets/spa`), resolved from `dist/providers/config_provider.js`. */
function spaDirectory(): string {
  return fileURLToPath(new URL('../assets/spa/', import.meta.url));
}

interface TransmitLike {
  broadcast(channel: string, payload: Record<string, unknown>): void;
}

interface BaseChannelModuleLike {
  BaseChannel?: new (...args: never[]) => object;
}

/**
 * Registers the browser realtime channel class in `@adonisjs/socket`'s router, unless a channel
 * with the same pattern is already registered. The class extends the router's `BaseChannel`
 * directly, as required by `@adonisjs/socket`.
 */
export function ensureBrowserSocketChannel(
  router: ChannelRouterLike,
  BaseChannel: new (...args: never[]) => object,
  pattern: string,
  middleware: unknown[] = [],
): boolean {
  let existing: Array<{ pattern: string }> = [];
  try {
    existing = typeof router.list === 'function' ? router.list() : [];
  } catch {
    existing = [];
  }
  if (existing.some((channel) => channel.pattern === pattern)) return false;

  class ConfigBrowserChannel extends BaseChannel {
    static pattern = pattern;
    static middlewares = middleware;
  }
  Object.defineProperty(ConfigBrowserChannel, 'name', { value: 'ConfigBrowserChannel' });
  if (!middleware.length) delete (ConfigBrowserChannel as { middlewares?: unknown }).middlewares;
  try {
    router.register(ConfigBrowserChannel);
  } catch (error) {
    if (!String((error as Error)?.message ?? error).includes('already registered')) throw error;
  }
  return true;
}

/**
 * Builds the config runtime from `config/config.ts` and publishes it as `'agora.config'` and as
 * `services/main`.
 *
 * - **control plane**: mounts the tenant API under `/_config/v1`, the console (SPA + JSON API)
 *   under `/_config` and the dev tools; registers the `agora:doctor` checks.
 * - **tenant**: loads the configuration before the first request, keeps it fresh and emits the
 *   reload/restart events.
 * - **standalone**: own scope, console, commands; no tenant API.
 *
 * The tenant's values reach `config/*.ts` only through `@adonis-agora/config/bootstrap` in
 * `bin/server.ts`, because config files load before any provider boots.
 */
export default class ConfigProvider {
  #runtime: ConfigRuntime | undefined;
  #building: Promise<ConfigRuntime> | undefined;
  #admin: ConfigAdmin | undefined;
  #console: ConfigConsole | undefined;
  #consoleConfig: ResolvedConsoleConfig | undefined;
  /** The other apps the console shows (`console.federatedApps`). */
  #federated: FederatedConfigApps | undefined;
  /** The app's key, resolved by {@link appKeyOf} when the runtime is built. */
  #appKeyValue: AppKey | undefined;
  /** The channel this app answers other consoles on (`consoleCommands`). */
  #consoleChannel: RedisConsoleChannel | undefined;
  /** How this app authenticates the commands it answers, resolved at boot (web only). */
  #consoleAuth: ResolvedConsoleAuth | undefined;
  /** `@adonis-agora/crypto` and authkit-client in this app, looked up once (web only). */
  #siblings: Promise<ConsoleSiblings> | undefined;

  constructor(protected app: ApplicationService) {}

  async register(): Promise<void> {
    this.app.container.singleton('agora.config', () => this.#build());
    await this.#registerTelescope();
  }

  /** Pushes the config dashboard into telescope's binding (created-if-absent), unless disabled. */
  async #registerTelescope(): Promise<void> {
    try {
      const config = this.app.config.get<ConfigConfig | undefined>('config');
      if (config?.telescope === false) return;
      const options = typeof config?.telescope === 'object' ? config.telescope : {};
      await registerConfigTelescopeExtension(
        this.app.container as never,
        configTelescopeExtension(options),
      );
    } catch {
      // A container without bindValue (a test double) simply has no binding.
    }
  }

  #config(): ConfigConfig {
    const config = this.app.config.get<ConfigConfig | undefined>('config');
    if (!config) {
      throw new Error('config/config.ts is missing (node ace configure @adonis-agora/config)');
    }
    return config;
  }

  #build(): Promise<ConfigRuntime> {
    this.#building ??= this.#doBuild();
    return this.#building;
  }

  async #doBuild(): Promise<ConfigRuntime> {
    const config = this.#config();
    // `app.appKey`, else config/encryption.ts's default key, else APP_KEY (resolved once).
    this.#appKeyValue = await appKeyOf(this.app);
    const environment = config.environment ?? this.#nodeEnvironment();
    const logger = await this.#logger();
    if (config.topology === 'tenant') {
      // url/token/partition left out come from authkit-client (its `service`); explicit wins.
      const { config: resolved } = await resolveTenantConfig(this.app.container, config);
      return this.#tenant(resolved, environment, logger);
    }
    return this.#server(config, environment, logger);
  }

  async #tenant(
    config: ResolvedTenantTopologyConfig,
    environment: string,
    logger: { info(message: string): void; warn(message: string): void },
  ): Promise<ConfigRuntime> {
    const resolved = {
      environment: config.tenant.environment ?? environment,
      label: config.tenant.label,
    };
    const key = tenantBootstrapKey({
      url: config.tenant.url,
      partition: config.tenant.partition,
      environment: resolved.environment,
      ...(resolved.label ? { label: resolved.label } : {}),
    });
    const bootstrapped = takeTenantBootstrap(key);
    const keys = await this.#tenantKeyring(config, logger);
    let transport: ConfigTransport | undefined;
    if (config.tenant.transport) {
      try {
        transport = await config.tenant.transport({ app: this.app as never });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(
          `[@adonis-agora/config] ${config.tenant.partition}: transport unavailable (${message}); falling back to HTTP polling`,
        );
      }
    }
    const client: TenantClient =
      bootstrapped ??
      createTenantClient({
        ...(keys ? { keys } : {}),
        ...(transport ? { transport } : {}),
        ...(config.tenant.registerKey !== undefined
          ? { registerKeys: config.tenant.registerKey }
          : {}),
        url: transport?.url ?? config.tenant.url,
        partition: config.tenant.partition,
        token: config.tenant.token,
        environment: resolved.environment,
        ...(resolved.label ? { label: resolved.label } : {}),
        ...(config.tenant.snapshotPath ? { snapshotPath: config.tenant.snapshotPath } : {}),
        ...(config.tenant.stream !== undefined ? { stream: config.tenant.stream } : {}),
        ...(config.tenant.intervalMs !== undefined ? { intervalMs: config.tenant.intervalMs } : {}),
        ...(config.tenant.required !== undefined ? { required: config.tenant.required } : {}),
        ...(config.tenant.reloadable ? { reloadable: config.tenant.reloadable } : {}),
        ...(config.tenant.env !== undefined ? { env: config.tenant.env } : {}),
        // Sail and every other local env source win outside production: `sail:sync-env` writes the
        // worktree's ports to `.env.local`, and the config server must not shadow them in dev.
        localEnv: config.tenant.localEnv ?? this.#nodeEnvironment() !== 'production',
        logger,
      });
    // Values are loaded in every process (ace needs them too); the stream and the polling run
    // only where the process serves (`web`, or `tenant.watch: true` for a long-running worker),
    // so `node ace`, the REPL and tests exit when done. Shutdown stops them (abort + timers).
    if (!bootstrapped) await client.load();
    else if (keys) {
      // The bootstrap phase built the client before the app root existed: attach the keyring now.
      await client.useKeys(keys);
    }
    const watch = config.tenant.watch ?? this.app.getEnvironment() === 'web';
    if (watch) await client.start();
    client.onChange((change) => {
      emitConfig('tenant.reload', {
        app: status.app,
        environment: status.environment,
        label: status.label,
        version: change.version,
        reloadable: change.reloadable,
        restartRequired: change.restartRequired,
      });
      if (change.reloadable.length > 0) {
        logger.info(
          `[@adonis-agora/config] hot-reloaded ${change.reloadable.length} key(s): ${change.reloadable.join(', ')}`,
        );
      }
      if (change.restartRequired.length > 0) {
        logger.warn(
          `[@adonis-agora/config] restart required for ${change.restartRequired.length} key(s): ${change.restartRequired.join(', ')}`,
        );
      }
      void this.#emit(change);
    });
    const status = client.status();
    if (status.source === 'snapshot') {
      logger.warn(
        `[@adonis-agora/config] ${status.app}: booted from the snapshot at v${status.version} (${status.lastError ?? 'server unreachable'})`,
      );
    }
    const runtime: ConfigRuntime = {
      topology: 'tenant',
      environment: status.environment,
      app: status.app,
      client,
      ...(keys ? { keys } : {}),
      secrets: false,
      localEnv: status.localEnv,
      get: (k, fallback) => client.get(k, fallback),
      all: () => client.values(),
      browser: () => browserValues(client, config.browser?.keys ?? []),
      status: () => client.status(),
    };
    this.#runtime = runtime;
    setRuntime(runtime);
    return runtime;
  }

  /**
   * The app's own X25519 keyring. Its private keys are sealed with the same crypto kit as the
   * server's secrets (APP_KEY), and only the public halves ever go to the control plane. Without a
   * usable key there is no keyring: entries sealed to this app stay masked.
   */
  async #tenantKeyring(
    config: ResolvedTenantTopologyConfig,
    logger: { info(message: string): void; warn(message: string): void },
  ): Promise<TenantKeyring | undefined> {
    if (config.tenant.keyPath === false) return undefined;
    const relative = config.tenant.keyPath ?? DEFAULT_TENANT_KEY_PATH;
    const codec = await this.#secretCodec(undefined);
    if (!codec) {
      logger.warn(
        '[@adonis-agora/config] no encryption key (config/encryption.ts or APP_KEY): this app cannot hold an X25519 key, so secrets sealed to it stay unreadable',
      );
      return undefined;
    }
    try {
      return await TenantKeyring.load({
        path: this.app.makePath(relative),
        codec,
        aad: `config:tenant-key:${config.tenant.partition}`,
      });
    } catch (error) {
      logger.warn(`[@adonis-agora/config] tenant keyring unavailable: ${(error as Error).message}`);
      return undefined;
    }
  }

  async #server(
    config: StandaloneConfig | ControlPlaneConfig,
    environment: string,
    logger: { info(message: string): void; warn(message: string): void },
  ): Promise<ConfigRuntime> {
    const container = this.app.container;
    const codec = await this.#secretCodec(config.crypto);
    let transport: ConfigTransport | undefined;
    if (config.topology === 'control-plane' && config.transport) {
      try {
        transport = await config.transport({ app: this.app as never });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(
          `[@adonis-agora/config] control-plane transport unavailable (${message}); writes stand and tenants fall back to HTTP polling`,
        );
      }
    }
    const autoCreateSchema = config.autoCreateSchema ?? true;
    const factoryContext: FactoryContext = {
      app: this.app,
      autoCreateSchema,
      ...(codec ? { secretCodec: codec } : {}),
      async db(connection?: string) {
        if (!container.hasBinding('lucid.db')) {
          throw new Error(
            '[@adonis-agora/config] the lucid store needs @adonisjs/lucid configured, or set `store: stores.memory()`',
          );
        }
        const db = (await container.make('lucid.db')) as unknown as {
          connection(name?: string): SqlDatabase;
        };
        return inSchema(db.connection(connection), (config as { schema?: string }).schema);
      },
    };
    const store: ConfigStore = await (config.store ?? stores.lucid())(factoryContext);
    await store.setup?.();

    const app =
      config.topology === 'standalone'
        ? (resolveStandaloneApp(config.app, process.env.APP_NAME) ?? '')
        : '';
    const consoleConfig = resolveConsoleConfig(config.console, { environment });

    let controlPlane: ControlPlane | undefined;
    if (config.topology === 'control-plane') {
      const verifyTenant = await resolveTenantVerifier(config.verifyTenant);
      controlPlane = new ControlPlane({
        store,
        verifyTenant,
        environment,
        ...(config.prefix ? { prefix: config.prefix } : {}),
        ...(config.corsOrigins ? { corsOrigins: config.corsOrigins } : {}),
        ...(config.vault ? { vault: scopedVaultResolver(config.vault) } : {}),
        ...(transport ? { transport } : {}),
        logger,
      });
    }
    const admin = new ConfigAdmin({
      store,
      canRevealSecrets: consoleConfig.revealSecrets,
      ...(config.vault ? { vault: scopedVaultResolver(config.vault) } : {}),
      ...(transport ? { transport } : {}),
      logger,
      // Every write (console, MCP, command) reaches the streams of this process immediately; another
      // replica catches up on the stream's own 15s version poll.
      ...(controlPlane
        ? {
            onChange: (scope, version) => {
              controlPlane!.bus.publish(scope, version);
            },
          }
        : {}),
    });
    this.#admin = admin;
    this.#consoleConfig = consoleConfig;
    logger.info(
      `[@adonis-agora/config] ${config.topology ?? 'standalone'} on ${environment}${controlPlane ? ` at ${config.topology === 'control-plane' ? (config.prefix ?? '/_config') : ''}/v1` : ''}`,
    );
    const runtime: ConfigRuntime = {
      topology: config.topology ?? 'standalone',
      environment,
      app,
      store,
      ...(controlPlane ? { controlPlane } : {}),
      secrets: codec !== undefined,
      localEnv: false,
      get: (_key, fallback) => fallback,
      all: () => ({}),
      browser: () => ({}),
      status: () => undefined,
    };
    this.#runtime = runtime;
    setRuntime(runtime);
    return runtime;
  }

  /**
   * The crypto kit keyring. Default: the app's own encryption service (`config/encryption.ts`), so
   * an app that configures nothing keeps working and rotates there (`--all` re-seals). `crypto.keys`
   * lets this package own the keys instead; APP_KEY is the last-resort fallback. Without any usable
   * key there is no codec: writing a secret fails loudly.
   */
  async #secretCodec(crypto: CryptoOptions | undefined): Promise<SecretCodec | undefined> {
    const codec = await this.#keyringCodec(crypto);
    if (!codec) return undefined;
    // Fingerprints hash secrets through an HMAC keyed by the app key (or the first `crypto.keys`
    // key), never as a bare hash a reader without the secret could confirm guesses against.
    const first = crypto?.keys?.[0];
    const secret =
      this.#appKey() ??
      (first === undefined
        ? undefined
        : typeof first === 'object' && first !== null && 'secret' in first
          ? first.secret
          : first);
    return secret === undefined ? codec : withFingerprintKey(codec, secret);
  }

  async #keyringCodec(crypto: CryptoOptions | undefined): Promise<SecretCodec | undefined> {
    try {
      if (crypto?.keys?.length || crypto?.encryption) {
        return keyringCodec(
          createConfigKeyring({
            ...(crypto.keys ? { keys: crypto.keys } : {}),
            ...(crypto.active ? { active: crypto.active } : {}),
            ...(crypto.encryption ? { encryption: crypto.encryption } : {}),
            ...(crypto.kms ? { kms: crypto.kms } : {}),
          }),
        );
      }
      const encryption = await this.#appEncryption();
      if (encryption) {
        return keyringCodec(
          createConfigKeyring({
            encryption,
            ...(crypto?.kms ? { kms: crypto.kms } : {}),
          }),
        );
      }
      return keyringCodec(
        createConfigKeyring({
          appKey: process.env.APP_KEY,
          ...(crypto?.kms ? { kms: crypto.kms } : {}),
        }),
      );
    } catch {
      return undefined;
    }
  }

  /** The app's `encryption` service (`config/encryption.ts`), when the app configured one. */
  async #appEncryption(): Promise<EncrypterLike | undefined> {
    try {
      if (!this.app.container.hasBinding('encryption')) return undefined;
      return (await this.app.container.make('encryption')) as EncrypterLike;
    } catch {
      return undefined;
    }
  }

  /** Ace (and the REPL) run in a short-lived process: no polling, no SSE. */
  #isConsole(): boolean {
    const environment = this.app.getEnvironment();
    return environment === 'console' || environment === 'repl';
  }

  /**
   * The config environment. Adonis' runtime environment is `web`/`console`/`repl`/`test`, not the
   * deployment environment: a control plane booted as `web` must still read `production` (or
   * `NODE_ENV`), otherwise its scopes and its tenants' scopes never meet.
   */
  #nodeEnvironment(): string {
    const environment = this.app.getEnvironment();
    if (environment === 'test') return 'test';
    return process.env.NODE_ENV ?? 'production';
  }

  async #logger(): Promise<{ info(message: string): void; warn(message: string): void }> {
    try {
      const logger = (await this.app.container.make('logger')) as {
        info(message: string): void;
        warn(message: string): void;
      };
      return logger;
    } catch {
      return { info: () => {}, warn: () => {} };
    }
  }

  /** Emits `config:reloaded` / `config:restart-required` on the app's emitter, when there is one. */
  async #emit(change: unknown): Promise<void> {
    try {
      const emitter = (await this.app.container.make('emitter')) as unknown as {
        emit(event: string, data: unknown): Promise<void> | void;
      };
      const payload = change as { reloadable: string[]; restartRequired: string[] };
      if (payload.reloadable.length > 0) await emitter.emit('config:reloaded', change);
      if (payload.restartRequired.length > 0) {
        await emitter.emit('config:restart-required', change);
      }
    } catch {
      // No emitter (ace commands, tests): the log line is the record.
    }
  }

  /** Whether this request may see `app`: inside `console.apps` and the viewer's `apps` grant. */
  async #appAllowed(ctx: HttpContext, app: string): Promise<boolean> {
    const allowed = this.#consoleConfig?.apps;
    if (allowed && !allowed.includes(app)) return false;
    const decision = await this.#authorize(ctx);
    if (!decision.allowed) return false;
    return !Array.isArray(decision.apps) || decision.apps.includes(app);
  }

  /** The console's resolved gate, also used by the switcher and the dev tools. */
  async #authorize(ctx: HttpContext): Promise<ConsoleAuthorizeDecision> {
    const configured = this.#consoleConfig?.authorize;
    if (configured) return resolveConsoleAuthorize(configured)(ctx);
    return this.app.inProduction
      ? { allowed: false, status: 403, reason: 'forbidden' }
      : { allowed: true };
  }

  async #mountConsole(logger: {
    warn(message: string): void;
    info(message: string): void;
  }): Promise<void> {
    const config = this.#consoleConfig;
    const admin = this.#admin;
    if (!config || !admin || !config.enabled) return;
    const registry = await readAgoraConsoles(this.app.container);
    const environment = this.#runtime?.environment ?? 'production';
    if (config.federatedApps) {
      const redisConnections = redisConnectionsOf(this.app.config);
      for (const [key, entry] of Object.entries(config.federatedApps)) {
        validateFederatedConfigApp(key, entry, redisConnections);
      }
      // Web only (where commands are sent): each entry that may act must resolve a mode, or the
      // boot fails here naming the line to add. Ace commands send none, so never fail them.
      const siblings = this.#isWeb() ? await this.#consoleSiblings() : undefined;
      if (this.#isWeb()) {
        for (const [key, entry] of Object.entries(config.federatedApps)) {
          if (entry.controlPlane instanceof RedisConsoleChannel) continue;
          const auth = resolveFederatedAppAuth({
            id: key,
            partition: entry.partition ?? key,
            actions: entry.actions !== false,
            controlPlane: entry.controlPlane,
            siblings,
          });
          logger.info(
            `[@adonis-agora/config] console commands to "${key}": ${auth.modes.join(' + ') || 'none (actions: false, browse only)'}`,
          );
          // Crypto embedded here: create that app's key now, not on the first command.
          const service = siblings?.crypto?.service;
          if (auth.autoCrypto && service) {
            const partition = entry.partition ?? key;
            void ensureConsoleKey(service, partition)
              .then((outcome) => {
                if (outcome === 'created') {
                  logger.info(
                    `[@adonis-agora/config] console commands: created the crypto key "console-config" in partition ${partition}`,
                  );
                }
              })
              .catch((error: unknown) =>
                logger.warn(
                  `[@adonis-agora/config] console commands to "${key}": could not create the crypto key "console-config" in partition ${partition} (${error instanceof Error ? error.message : String(error)}); run \`node ace crypto:keys:create console-config --type aes256-gcm --application ${partition}\` (retried on the first command)`,
                ),
              );
          }
        }
      }
      const container = this.app.container;
      this.#federated = new FederatedConfigApps(config.federatedApps, {
        async db(connection) {
          if (!container.hasBinding('lucid.db')) {
            throw new Error('the federated console reads other apps through @adonisjs/lucid');
          }
          const db = (await container.make('lucid.db')) as unknown as {
            connection(name?: string): SqlDatabase;
          };
          return db.connection(connection);
        },
        redis: (connection) => resolveRedisConnection(container, connection),
        ...(siblings ? { siblings } : {}),
        logger,
      });
    }
    const console = new ConfigConsole({
      admin,
      config,
      spaDir: spaDirectory(),
      environment,
      ...(this.#runtime?.app ? { defaultApp: this.#runtime.app } : {}),
      inProduction: this.app.inProduction,
      ...(registry ? { registry } : {}),
      secrets: this.#runtime?.secrets ?? false,
      topology: this.#runtime?.topology === 'standalone' ? 'standalone' : 'control-plane',
      logger,
      ...(this.#federated ? { federated: this.#federated } : {}),
    });
    this.#console = console;
    if (!config.authorize) {
      logger.warn(
        '[@adonis-agora/config] the console has no `authorize`: it is open outside production and denies every request in production. Set `console.authorize` in config/config.ts.',
      );
    }
    await this.app.booted(async () => {
      const router = await this.app.container.make('router');
      console.register(router as never);
    });
    logger.info(
      `[@adonis-agora/config] console at ${config.path === '' ? '/' : config.path} (API ${config.api})`,
    );
  }

  async #registerConsole(logger: { warn(message: string): void }): Promise<void> {
    const config = this.#consoleConfig;
    if (!config?.enabled) return;
    const path = config.path === '' ? '/' : config.path;
    const defaults = {
      app: this.#runtime?.app ?? '',
      environment: this.#runtime?.environment ?? 'production',
      label: 'main',
    };
    await registerAgoraConsole(
      this.app.container,
      {
        id: CONSOLE_ID,
        title: 'Configuration',
        package: '@adonis-agora/config',
        icon: 'generic',
        path,
        order: 65,
        authorize: async (ctx) => {
          const decision = await this.#authorize(ctx);
          if (decision.allowed) return { allowed: true };
          if (decision.status === 302) {
            return { allowed: false, redirectTo: decision.redirectTo };
          }
          return { allowed: false, reason: decision.reason };
        },
        search: configConsoleSearch(
          async (ctx) => ({
            keys: async (scope) => {
              const app = scope.app || defaults.app;
              if (!(await this.#appAllowed(ctx, app))) return [];
              return this.#admin!.keys({
                app,
                environment: scope.environment || defaults.environment,
                label: scope.label || defaults.label,
              });
            },
          }),
          config.path,
        ),
      },
      logger,
    );
  }

  async #registerDevTools(): Promise<void> {
    const admin = this.#admin;
    if (!admin) return;
    await registerConfigDevTools(this.app.container, {
      admin,
      authorize: async (ctx) => {
        const decision = await this.#authorize(ctx);
        if (decision.allowed) return { allowed: true };
        if (decision.status === 302) {
          return { allowed: false, reason: 'forbidden', redirectTo: decision.redirectTo };
        }
        return { allowed: false, reason: decision.reason };
      },
      appAllowed: (ctx, app) => this.#appAllowed(ctx, app),
    });
  }

  async boot(): Promise<void> {
    const logger = await this.#logger();
    let runtime: ConfigRuntime;
    try {
      runtime = await this.#build();
    } catch (error) {
      // A tenant without url/token/partition (and no authkit-client `service` to discover them)
      // refuses to boot where it serves; `node ace`, the REPL and tests warn instead, so
      // `agora:doctor` and the other commands still run, and `agora.config` throws when used.
      if (!(error instanceof TenantFieldsError) || this.#isWeb()) throw error;
      logger.warn(error.message);
      await registerDoctorChecks(this.app.container, agoraDoctorChecks);
      return;
    }
    await registerDoctorChecks(this.app.container, agoraDoctorChecks);
    if (runtime.topology !== 'tenant') await this.#resolveConsoleCommands(logger);
    if (runtime.topology !== 'tenant') {
      await this.#registerConsole(logger);
      await this.#mountConsole(logger);
      // A console that is disabled exposes no dev tools either (the hub rule every Agora lib follows).
      if (this.#consoleConfig?.enabled) await this.#registerDevTools();
    }
    await this.app.booted(async () => {
      if (!runtime.controlPlane) return;
      const router = await this.app.container.make('router');
      runtime.controlPlane.register(router as never);
    });
    if (runtime.topology === 'tenant') await this.#browser(runtime, logger);
  }

  /**
   * `browser` in config/config.ts: the optional GET route, and the push broadcast when a key the
   * browser reads changes. Neither runs in ace: a command serves no page.
   */
  async #browser(runtime: ConfigRuntime, logger: { warn(message: string): void }): Promise<void> {
    const config = this.app.config.get<ConfigConfig | undefined>('config');
    const browser = config?.topology === 'tenant' ? config.browser : undefined;
    const client = runtime.client;
    if (!browser || !client || this.#isConsole()) return;
    if (browser.route) {
      const route = browser.route;
      await this.app.booted(async () => {
        const router = (await this.app.container.make('router')) as unknown as {
          get(path: string, handler: (ctx: HttpContext) => unknown): { as(name: string): unknown };
        };
        router
          .get(route, (ctx: HttpContext) => {
            ctx.response.header('cache-control', 'no-store');
            return { version: client.status().version, values: runtime.browser() };
          })
          .as('agora_config.browser');
      });
    }
    const realtime = browserRealtime(browser);
    if (!realtime) return;
    const publish = this.#browserPublisher(realtime, logger);
    const keys = browser.keys ?? [];
    // What the browser read before this change: unmarking a key must reach open pages too.
    let before = new Set(Object.keys(runtime.browser()));
    client.onChange((change) => {
      const now = new Set(Object.keys(runtime.browser()));
      const was = before;
      before = now;
      if (!publish || !changesBrowser(change, keys, (key) => was.has(key) || now.has(key))) return;
      try {
        publish({ version: change.version });
      } catch (error) {
        logger.warn(
          `[@adonis-agora/config] browser.realtime broadcast failed: ${(error as Error).message}`,
        );
      }
    });
  }

  /**
   * Resolves the push transport for browser realtime once the app has booted (socket channels can
   * only be registered after `@adonisjs/socket/provider` is ready). A missing or broken optional peer
   * warns once and leaves pages to their HTTP route / polling.
   */
  #browserPublisher(
    realtime: ResolvedBrowserRealtime,
    logger: { warn(message: string): void },
  ): (payload: { version: number }) => void {
    const { transport, channel, middleware } = realtime;
    let publish: ((payload: { version: number }) => void) | undefined;
    void this.app.booted(async () => {
      if (transport === 'transmit') {
        // The `transmit` binding, read once the app has booted. Not
        // `@adonisjs/transmit/services/main`: that module fills its default export only after boot,
        // so importing it here (before boot) would keep `undefined` and every broadcast would be
        // lost.
        try {
          const transmit = (await this.app.container.make('transmit' as never)) as TransmitLike;
          if (typeof transmit?.broadcast !== 'function') throw new Error('no broadcast');
          publish = (payload) => transmit.broadcast(channel, payload);
        } catch {
          logger.warn(
            '[@adonis-agora/config] browser.realtime is on but @adonisjs/transmit is not installed/configured',
          );
        }
        return;
      }
      try {
        const container = this.app.container;
        if (
          typeof container.hasBinding === 'function' &&
          (!container.hasBinding('socket' as never) ||
            !container.hasBinding('socket.router' as never))
        ) {
          throw new Error(
            "@adonisjs/socket is not installed or its provider is not registered (`'socket'`/`'socket.router'` missing)",
          );
        }
        const socket = (await container.make('socket' as never)) as SocketServiceLike;
        const router = (await container.make('socket.router' as never)) as ChannelRouterLike;
        if (typeof socket?.to !== 'function') throw new Error("'socket' binding has no to()");
        if (typeof router?.register !== 'function') {
          throw new Error("'socket.router' binding has no register()");
        }
        const module = (await import('@adonisjs/socket')) as BaseChannelModuleLike;
        if (typeof module.BaseChannel !== 'function') {
          throw new Error('@adonisjs/socket does not export BaseChannel');
        }
        ensureBrowserSocketChannel(router, module.BaseChannel, channel, middleware);
        publish = (payload) => {
          void socket.to(channel).emit('changed', payload);
        };
      } catch (error) {
        logger.warn(
          `[@adonis-agora/config] browser.realtime transport "${transport}" is unavailable (${(error as Error).message}); keeping HTTP polling`,
        );
      }
    });
    return (payload) => {
      if (publish) publish(payload);
    };
  }

  /**
   * Answer another app's federated config console (`consoleCommands` in config/config.ts). Web
   * processes only: a short-lived `ace` command that won a command's claim could exit before it
   * answers. A connection that cannot claim a command (no `SET NX`) answers nothing, and says so.
   */
  async ready(): Promise<void> {
    const config = this.app.config.get<ConfigConfig | undefined>('config');
    if (!config || config.topology === 'tenant') return;
    const options = config.consoleCommands;
    if (!options || this.app.getEnvironment() !== 'web') return;
    const logger = await this.#logger();
    const admin = this.#admin;
    if (!admin) return;
    try {
      const appKey = this.#appKey();
      if (!appKey && (options.actions || options.reveal)) {
        logger.warn(
          '[@adonis-agora/config] consoleCommands: no APP_KEY, so this app takes no changes from another console',
        );
      }
      // Never "every partition" by default: a control plane (no app of its own) lists them.
      const partitions = options.partitions ?? (this.#runtime?.app ? [this.#runtime.app] : []);
      if (partitions.length === 0) {
        logger.warn(
          '[@adonis-agora/config] consoleCommands: no `partitions` and no app of its own, so this app answers for none; list them in consoleCommands.partitions',
        );
      }
      const auth = this.#consoleAuth;
      if (!auth) return;
      const keys = appKey ? consoleCommandKeys(appKey, options.prefix) : undefined;
      // Token mode: the console seals its token to a key derived from APP_KEY.
      const tokenMode = auth.tokenMode && keys !== undefined;
      // Publishing the key tells a console "reach me in token mode" (§13a): only when that is how
      // this app is reached. With crypto active it is not (§13e: nothing published, nothing said),
      // unless crypto commands must carry a token too (explicit crypto + verifyTenant, migrating).
      const publish =
        tokenMode && keys !== undefined && (!auth.crypto || auth.cryptoToken === 'required');
      if (auth.crypto && !publish) {
        // A key an older version of this app published would still steer consoles to token mode:
        // remove this app's own row (idempotent; never fails the boot).
        try {
          const { removed } = (await admin.store.removeTenantKeys?.(
            consoleKeyOwner(options.prefix),
          )) ?? {
            removed: 0,
          };
          if (removed > 0) {
            logger.info(
              '[@adonis-agora/config] console commands: removed the console command key it no longer publishes (crypto is enough)',
            );
          }
        } catch {
          // a store that cannot delete (read-only role) keeps the row; consoles fall back (§13a)
        }
      }
      if (publish && keys) {
        // The console seals each command (and its token) to this key, and reads it from this
        // app's store, never from Redis. Idempotent: the same APP_KEY re-registers the same kid.
        const { d: _private, ...publicKey } = keys.publicKey;
        await admin.store.registerTenantKey?.({
          app: consoleKeyOwner(options.prefix),
          kid: keys.publicKey.kid,
          publicKey,
          active: true,
          createdAt: new Date().toISOString(),
          createdBy: 'config:console-commands',
        });
        // And in authkit's key directory, for a console without SELECT on this store's keys.
        const authkit = (await this.#consoleSiblings()).authkit;
        if (typeof authkit?.publishAppKey === 'function') {
          void Promise.resolve()
            .then(() => authkit.publishAppKey!({ purpose: CONSOLE_KEY_PURPOSE, jwk: publicKey }))
            .catch((error: unknown) =>
              logger.warn(
                `[@adonis-agora/config] console commands: could not publish this app's command key in authkit (${error instanceof Error ? error.message : String(error)}); consoles read it from this app's store meanwhile`,
              ),
            );
        }
      }
      const channel = new RedisConsoleChannel({
        client: await resolveRedisConnection(this.app.container, options.connection),
        prefix: options.prefix,
        ...(auth.secret !== undefined ? { secret: auth.secret } : {}),
        ...(auth.crypto ? { crypto: auth.crypto, cryptoToken: auth.cryptoToken ?? 'none' } : {}),
        ...(auth.verifyTenant !== undefined ? { verifyTenant: auth.verifyTenant } : {}),
        ...(auth.verifyAppCall ? { verifyAppCall: auth.verifyAppCall } : {}),
        ...(tokenMode ? { keys } : {}),
      });
      const siblings = await this.#consoleSiblings();
      if (
        auth.autoCrypto &&
        siblings.crypto?.service &&
        typeof auth.crypto?.cipher === 'function'
      ) {
        // Crypto embedded here: create the key now, so a console can seal before the first command.
        const ensure = auth.crypto.cipher;
        void Promise.resolve()
          .then(() => ensure())
          .catch((error: unknown) =>
            logger.warn(
              `[@adonis-agora/config] console commands: could not create the crypto key "console-config" in partition ${siblings.crypto?.partition} (${error instanceof Error ? error.message : String(error)}); run \`node ace crypto:keys:create console-config --type aes256-gcm --application ${siblings.crypto?.partition}\` (retried on the first command)`,
            ),
          );
      } else if (auth.checkKey) {
        // A crypto tenant: one line when the console key is missing, refused or unreachable.
        void auth.checkKey();
      }
      await channel.answer(
        configConsoleCommandHandler({
          admin,
          prefix: options.prefix,
          actions: options.actions === true,
          reveal: options.reveal === true,
          partitions,
          ...(keys ? { keys } : {}),
          log: (line) => logger.info(line),
        }),
        { onError: oncePerReason(logger) },
      );
      this.#consoleChannel = channel;
    } catch (error) {
      logger.warn(
        `[@adonis-agora/config] consoleCommands is on, but ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  #isWeb(): boolean {
    return this.app.getEnvironment() === 'web';
  }

  /** `@adonis-agora/crypto` and authkit-client when booted in this app (looked up once). */
  #consoleSiblings(): Promise<ConsoleSiblings> {
    this.#siblings ??= consoleSiblingsOf(this.app.container);
    return this.#siblings;
  }

  /**
   * `consoleCommands`: resolve how this app authenticates the commands it answers, in the web
   * process (where the channel starts). Throws when no mode resolves, so a misconfigured app fails
   * its boot instead of silently answering nothing.
   */
  async #resolveConsoleCommands(logger: {
    info(message: string): void;
    warn(message: string): void;
  }): Promise<void> {
    const config = this.app.config.get<ConfigConfig | undefined>('config');
    if (!config || config.topology === 'tenant') return;
    const options = config.consoleCommands;
    if (!options || !this.#isWeb()) return;
    const appKey = this.#appKey();
    const auth = resolveAppConsoleAuth({
      options,
      fallbackVerifyTenant: config.topology === 'control-plane' ? config.verifyTenant : undefined,
      hasAppKey: appKey !== undefined,
      // A short id only: never key material in a log line.
      ...(appKey
        ? { commandKeyId: consoleCommandKeys(appKey, options.prefix).publicKey.kid.slice(0, 8) }
        : {}),
      siblings: await this.#consoleSiblings(),
      logKey: (note) => logger[note.level](note.line),
    });
    this.#consoleAuth = auth;
    logger.info(
      `[@adonis-agora/config] console commands: ${auth.modes.join(' + ')}; ${options.actions === true ? 'actions on' : 'actions off (set consoleCommands.actions to let the console act)'}`,
    );
  }

  /** The app's key (`config/app.ts` → `appKey`, else `APP_KEY`): what seals console commands. */
  /** The app's key, as {@link appKeyOf} resolved it at build time (§13c). */
  #appKey(): AppKey | undefined {
    return this.#appKeyValue;
  }

  async shutdown(): Promise<void> {
    await this.#consoleChannel?.close();
    this.#consoleChannel = undefined;
    this.#consoleAuth = undefined;
    this.#siblings = undefined;
    await this.#federated?.close();
    this.#federated = undefined;
    await this.#runtime?.client?.stop();
    setRuntime(undefined);
    this.#runtime = undefined;
    this.#building = undefined;
    this.#admin = undefined;
    this.#console = undefined;
    this.#consoleConfig = undefined;
  }
}

export {
  CONFIG_RESOURCE,
  CONFIG_SCOPES,
  type ConfigAuditRecord,
  type ConfigDiffRow,
  type ConfigDocument,
  type ConfigDocumentView,
  type ConfigEntryInput,
  type ConfigEntryState,
  type ConfigEntryView,
  type ConfigScope,
  type ConfigSealedTo,
  type ConfigSnapshot,
  type ConfigValue,
  capabilityAllows,
  DEFAULT_ENVIRONMENT,
  DEFAULT_LABEL,
  diffDocuments,
  flattenObject,
  maskDocument,
  type OffsetPage,
  type ScopeSummary,
  unflattenObject,
} from '@adonis-agora/config-core';
export { configure } from '../configure.js';
export {
  ConfigAdmin,
  ConfigCursorError,
  type DocumentStamps,
  type EntryFilters,
  type EntryRow,
  type EntrySort,
  type SetEntryOptions,
} from './admin.js';
export { type BootstrapOptions, type BootstrapResult, bootstrapConfig } from './bootstrap.js';
export {
  type BrowserConfig,
  type BrowserRealtimeConfig,
  type BrowserRealtimeTransport,
  browserRealtime,
  browserValues,
  DEFAULT_BROWSER_CHANNEL,
  isBrowserKey,
  type ResolvedBrowserRealtime,
} from './browser.js';
export {
  ConfigClient,
  type ConfigClientOptions,
  type ConfigClientStatus,
  createConfigClient,
  fetchConfig,
  type Whoami,
} from './client.js';
export {
  CONFIG_SECRET_PURPOSE,
  type CryptoKey,
  type CryptoOptions,
  createConfigKeyring,
  type EncrypterLike,
  entryAad,
  isKitValue,
  keyringCodec,
  type SecretCodec,
} from './crypto/secrets.js';
export {
  activeTenantKey,
  normalizePublicKey,
  registerTenantKeys,
  resealTenantEntries,
  sealForApp,
  type TenantResealUpdate,
} from './crypto/tenant_keys.js';
export { type ConsoleActor, consoleActor } from './dashboard/actor.js';
export {
  anyAuthorize,
  authorizeByToken,
  type ConsoleAuthorize,
  type ConsoleAuthorizeDecision,
  type ConsoleAuthorizeResult,
  type ConsoleAuthorizer,
  type ConsoleAuthorizerClass,
  normalizeConsoleAuthorizeResult,
  resolveConsoleAuthorize,
} from './dashboard/console_authorize.js';
export {
  type ConfigConsoleConfig,
  type ConsoleActorHook,
  consolePath,
  type ResolvedConsoleConfig,
  resolveConsoleConfig,
} from './dashboard/define_config.js';
export {
  type ConfigConfig,
  type ControlPlaneConfig,
  defineConfig,
  type Factory,
  type FactoryContext,
  type StandaloneConfig,
  scopedVaultResolver,
  stores,
  type TenantSettings,
  type TenantTopologyConfig,
  type VaultConfig,
  type VaultContext,
  type VaultResolver,
} from './define_config.js';
export { configDevTools, registerConfigDevTools } from './dev_tools.js';
export { agoraDoctorChecks } from './doctor/checks.js';
export {
  ChangeBus,
  ControlPlane,
  type ControlPlaneOptions,
  configCsrfExceptions,
  knownTenants,
  resetKnownTenants,
  type TenantPresence,
} from './http/control_plane.js';
export { LucidStore, type LucidStoreOptions } from './store/lucid_store.js';
export { MemoryStore } from './store/memory_store.js';
export {
  CONFIG_AUDIT_INDEXES,
  type ConfigSchemaOptions,
  createConfigAuditIndexes,
  createConfigTables,
  dropConfigAuditIndexes,
  dropConfigTables,
  missingConfigColumns,
} from './store/schema.js';
export type {
  AuditPosition,
  ConfigStore,
  StorePage,
  TenantPublicKey,
  TouchedEntry,
  VersionSummary,
  WriteContext,
} from './store/store.js';
export {
  type AuthkitTenantLike,
  type ResolvedTenantFields,
  resolveTenantFields,
  type TenantFieldSource,
  TenantFieldsError,
} from './topology/tenant_auto.js';
export {
  type ConfigChangeSet,
  createTenantClient,
  TenantClient,
  type TenantClientOptions,
  type TenantKeyStatus,
  type TenantStatus,
} from './topology/tenant_client.js';
export {
  DEFAULT_TENANT_KEY_PATH,
  TenantKeyring,
  type TenantKeyringOptions,
  type TenantKeyringStatus,
} from './topology/tenant_keyring.js';
export { TenantUrl, type TenantUrlSource } from './topology/tenant_url.js';
export { resolveTenantToken, type TenantToken, type TenantTokenSource } from './topology/token.js';
export {
  bearerToken,
  checkVerifiedTenant,
  resolveTenantVerifier,
  type SharedSecretTenant,
  sharedSecretVerifier,
  type TenantAuthRequest,
  type TenantVerifier,
  type TenantVerifierInput,
  type TenantVerifierModule,
  type TenantVerifierObject,
  type VerifiedTenant,
} from './topology/verify.js';
export {
  type BaseChannelModule,
  type ChannelRouterLike,
  CONFIG_CHANGED_EVENT,
  type ConfigChangedPayload,
  type ConfigTransport,
  type ConfigTransportContext,
  type ConfigTransportFactory,
  type ConfigTransportWatchContext,
  changedVersionOf,
  configChangedPayload,
  configChannelName,
  type DurableControlPlaneLike,
  type DurableTransportConfig,
  durableTransport,
  type HttpTransportConfig,
  httpTransport,
  type RedisTransportConfig,
  redisTransport,
  type SocketClientChannelLike,
  type SocketClientLike,
  type SocketClientOptions,
  type SocketServiceLike,
  type SocketTransportConfig,
  socketTransport,
  subscribeTransmit,
  type TransmitClientLike,
  type TransmitServiceLike,
  type TransmitServiceModule,
  type TransmitSubscribe,
  type TransmitSubscribeOptions,
  type TransmitTransportConfig,
  transmitTransport,
  transports,
} from './transports/index.js';

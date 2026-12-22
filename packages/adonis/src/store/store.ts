import {
  assertConfigKey,
  type ConfigAuditRecord,
  type ConfigDocument,
  type ConfigEntryInput,
  type ConfigEntryState,
  type ConfigScope,
  type ConfigSealedTo,
  type ConfigValue,
  type FingerprintOptions,
  fingerprintOf,
  isVaultReference,
} from '@adonis-agora/config-core';
import { entryAad, type SecretCodec } from '../crypto/secrets.js';
import type { OkpJwk } from '../crypto-kit/index.js';

/** One version row, as history lists it. */
export interface VersionSummary {
  version: number;
  createdAt: string;
  createdBy: string;
  message?: string;
  entries: number;
  secrets: number;
  fingerprint: string;
}

/** A page of store rows. */
export interface StorePage<T> {
  rows: T[];
  total: number;
}

/** A position in the audit trail, newest first: the `(at, version, id)` of one row. */
export interface AuditPosition {
  at: string;
  version: number;
  id: string;
}

/** Who writes: always a resolved actor (`actor ?? sub`). */
export interface WriteContext {
  actor: string;
  now: string;
  message?: string;
}

/** One entry a write produced, for the audit trail. */
export interface TouchedEntry {
  key: string;
  before?: ConfigEntryState;
  after?: ConfigEntryState;
}

/** The store every control plane reads and writes. */
export interface ConfigStore {
  /** Creates the store's tables (Lucid), when the driver needs it. Idempotent. */
  setup?(): Promise<void> | void;
  /** The current version of a scope, or null when nothing was ever written. */
  read(scope: ConfigScope): Promise<ConfigDocument | null>;
  /**
   * The latest version number of a scope (0 when empty), without reading or decrypting the entries.
   * Optional: the control plane uses it to answer a conditional GET with `304` cheaply.
   */
  latestVersion?(scope: ConfigScope): Promise<number>;
  /**
   * The latest version and public fingerprint of a scope (null when empty), without reading or
   * decrypting the entries. Optional: the control plane uses it to detect changes on open SSE
   * streams without a full read/decrypt; stores without it fall back to `read`.
   */
  latestSummary?(scope: ConfigScope): Promise<{ version: number; fingerprint: string } | null>;
  /** One past version. */
  readVersion(scope: ConfigScope, version: number): Promise<ConfigDocument | null>;
  /** Versions of a scope, newest first. */
  listVersions(
    scope: ConfigScope,
    page: { number: number; size: number },
  ): Promise<StorePage<VersionSummary>>;
  /** Every scope with something in it, sorted by app, environment, label. */
  listScopes(): Promise<ConfigScope[]>;
  /** Applies the changes atomically and produces the next version. A no-op returns `changed: false`. */
  write(
    scope: ConfigScope,
    changes: ConfigEntryInput[],
    context: WriteContext,
  ): Promise<{ document: ConfigDocument; changed: boolean; touched: TouchedEntry[] }>;
  /** Copies a past version's entries into a new version. */
  rollback(
    scope: ConfigScope,
    toVersion: number,
    context: WriteContext,
  ): Promise<{ document: ConfigDocument; changed: boolean }>;
  /** Audit rows of a scope, newest first, optionally filtered by key and action. */
  listAudit(
    scope: ConfigScope,
    page: { number: number; size: number },
    filters?: { key?: string; action?: string },
  ): Promise<StorePage<ConfigAuditRecord>>;
  /**
   * Keyset read of the audit trail, newest first by `(at, version, id)`: rows strictly past `after`,
   * at most `limit`. No count, no offset — what the console pages with. Optional for third-party
   * stores: without it a cursor request is refused and `page` keeps working.
   */
  seekAudit?(
    scope: ConfigScope,
    query: {
      limit: number;
      after?: AuditPosition;
      filters?: { key?: string; action?: string };
    },
  ): Promise<ConfigAuditRecord[]>;
  /**
   * Keyset read of a scope's versions in `order`, strictly past version `from` (below it newest
   * first, above it oldest first), at most `limit`. Optional, as {@link seekAudit}.
   */
  seekVersions?(
    scope: ConfigScope,
    query: { limit: number; order: 'asc' | 'desc'; from?: number },
  ): Promise<VersionSummary[]>;
  /** Records that somebody read a secret value (the console's reveal). */
  recordReveal(scope: ConfigScope, key: string, version: number, actor: string): Promise<void>;
  /** X25519 public keys registered by an app, newest registration first. */
  listTenantKeys?(app: string): Promise<TenantPublicKey[]>;
  /** Registers (or re-activates) one of an app's public keys. */
  registerTenantKey?(key: TenantPublicKey): Promise<{ created: boolean }>;
  /** Removes every public key registered under `app` (an owner that no longer publishes one). */
  removeTenantKeys?(app: string): Promise<{ removed: number }>;
  /** How the stored secrets stand against the active key (doctor). */
  cryptoStatus?(): Promise<CryptoStatusCounts>;
  /** Re-seals values written with a retired/legacy key with the active one (the reseal command). */
  reseal?(options: { dryRun?: boolean; all?: boolean }): Promise<ResealReport>;
}

/**
 * A tenant app's X25519 public key, as the control plane keeps it. Only the public half ever reaches
 * the server: the private key stays in the app, sealed with its own symmetric keyring.
 */
export interface TenantPublicKey {
  app: string;
  /** The kit's key id (`OkpJwk.kid`). */
  kid: string;
  /** The public JWK (`kty: 'OKP'`, `crv: 'X25519'`, `x`, `kid`; never `d`). */
  publicKey: OkpJwk;
  /** The key new `sealTo` writes use. Exactly one active key per app. */
  active: boolean;
  /** ISO date of when the registration was first seen. */
  createdAt: string;
  /**
   * ISO date of the last change (registered, activated or retired). Absent on keys registered
   * before it was recorded.
   */
  updatedAt?: string;
  /** Who registered it (`tenant:<clientId>`, `cli:<user>`, …). */
  createdBy: string;
}

/** Counts of stored secret values per crypto-kit status. */
export interface CryptoStatusCounts {
  active: number;
  retired: number;
  legacy: number;
  unreadable: number;
}

export interface ResealReport {
  dryRun: boolean;
  /** Rewrite every value, even one that already opens with the active key (rotated app key). */
  all: boolean;
  /** Secret values inspected. */
  scanned: number;
  /** Values re-sealed (in a dry run: values that would be). */
  resealed: number;
  failed: number;
  /** Status of every value BEFORE the operation. */
  statuses: CryptoStatusCounts;
}

export function emptyCryptoStatus(): CryptoStatusCounts {
  return { active: 0, retired: 0, legacy: 0, unreadable: 0 };
}

/** Re-seals one stored entry when it is a secret with a non-active key. Mutates `counts`. */
export async function resealStoredEntry(
  entry: ConfigEntryState,
  aad: string,
  codec: SecretCodec,
  dryRun: boolean,
  all: boolean,
  counts: ResealReport,
): Promise<ConfigEntryState> {
  if (!entry.secret || entry.vault !== undefined || entry.sealedTo !== undefined) return entry;
  if (typeof entry.value !== 'string') return entry;
  counts.scanned += 1;
  let status: keyof CryptoStatusCounts;
  try {
    status = await codec.status(entry.value, { aad });
  } catch {
    counts.statuses.unreadable += 1;
    counts.failed += 1;
    return entry;
  }
  counts.statuses[status] += 1;
  if (status === 'unreadable') {
    counts.failed += 1;
    return entry;
  }
  if (status === 'active' && !all) return entry;
  if (dryRun) {
    counts.resealed += 1;
    return entry;
  }
  try {
    const value = await codec.reseal(entry.value, { aad, force: all });
    counts.resealed += 1;
    return { ...entry, value };
  } catch {
    counts.failed += 1;
    return entry;
  }
}

/**
 * Encrypts secret values at the store boundary with the crypto kit. A store only ever sees
 * ciphertext, so a dump of the memory store or the database never contains a secret. Each value is
 * bound to its place through the AAD (`app`, environment and key), so a ciphertext cannot be moved
 * to another entry. Without a codec, writing a secret is an error — silently storing it in plain
 * text is exactly what this package exists to prevent.
 */
export class DocumentSealer {
  /**
   * `redact`: a reader with no keys (a federated console reading another app's store). It never
   * opens a value: a secret, vault or sealed entry comes back without `value` and `vault`, and it
   * refuses to seal, so a store in this mode cannot write a secret either.
   */
  constructor(
    private readonly codec: SecretCodec | undefined,
    private readonly mode: 'open' | 'redact' = 'open',
  ) {}

  get configured(): boolean {
    return this.codec !== undefined;
  }

  /** The codec, for the reseal/status walk. */
  get secretCodec(): SecretCodec | undefined {
    return this.codec;
  }

  /**
   * The fingerprint as callers see it: the stored one passed through the codec's keyed digest.
   * Versions written before fingerprints were keyed stored a bare hash of their secrets; this way no
   * stored fingerprint (old or new) ever leaves the store as-is. Deterministic, so two versions with
   * the same stored fingerprint still compare equal. Without a keyed codec it is the stored value.
   */
  publicFingerprint(stored: string): string {
    const digest = this.codec?.digest;
    if (!digest || stored === '') return stored;
    return digest.call(this.codec, `fingerprint:${stored}`).slice(0, 16);
  }

  /** `document` with its {@link publicFingerprint}: what a write or a rollback hands back. */
  withPublicFingerprint<T extends { fingerprint: string }>(document: T): T {
    return { ...document, fingerprint: this.publicFingerprint(document.fingerprint) };
  }

  /** How this store fingerprints a document: secrets through the codec's keyed digest. */
  get fingerprintOptions(): FingerprintOptions {
    const digest = this.codec?.digest;
    return digest ? { secretDigest: (value) => digest.call(this.codec, value) } : {};
  }

  async sealEntry(entry: ConfigEntryState, aad: string): Promise<ConfigEntryState> {
    if (this.mode === 'redact') {
      throw new Error("@adonis-agora/config: this store only reads another app's configuration");
    }
    // A value sealed to an app is opaque here: the control plane must never open (or re-seal) it.
    if (
      !entry.secret ||
      entry.vault !== undefined ||
      entry.sealedTo !== undefined ||
      entry.value === undefined
    )
      return { ...entry };
    if (!this.codec) {
      throw new Error(
        '@adonis-agora/config: a secret was written but no encryption keyring is configured. Set up `config/encryption.ts` (the default), or pass `crypto.keys` in config/config.ts.',
      );
    }
    return { ...entry, value: await this.codec.seal(entry.value, { aad }) };
  }

  async openEntry(entry: ConfigEntryState, aad: string): Promise<ConfigEntryState> {
    if (this.mode === 'redact') return redactEntry(entry);
    if (
      !entry.secret ||
      entry.vault !== undefined ||
      entry.sealedTo !== undefined ||
      entry.value === undefined
    )
      return { ...entry };
    if (!this.codec) {
      throw new Error(
        '@adonis-agora/config: a secret was read but no encryption keyring is configured. Set up `config/encryption.ts` (the default), or pass `crypto.keys` in config/config.ts.',
      );
    }
    if (typeof entry.value !== 'string' || !this.codec.owns(entry.value)) {
      throw new Error('@adonis-agora/config: a secret is stored in plain text; re-write it');
    }
    return { ...entry, value: await this.codec.open(entry.value, { aad }) };
  }

  async sealDocument(document: ConfigDocument): Promise<ConfigDocument> {
    const entries = await Promise.all(
      Object.entries(document.entries).map(async ([key, entry]) => [
        key,
        await this.sealEntry(entry, entryAad(document, key)),
      ]),
    );
    return { ...document, entries: Object.fromEntries(entries) };
  }

  async openDocument(document: ConfigDocument): Promise<ConfigDocument> {
    const entries = await Promise.all(
      Object.entries(document.entries).map(async ([key, entry]) => [
        key,
        await this.openEntry(entry, entryAad(document, key)),
      ]),
    );
    return {
      ...document,
      entries: Object.fromEntries(entries),
      fingerprint: this.publicFingerprint(document.fingerprint),
    };
  }

  async sealAudit(record: ConfigAuditRecord): Promise<ConfigAuditRecord> {
    const key = record.key ?? '';
    return {
      ...record,
      ...(record.before
        ? { before: await this.sealEntry(record.before, entryAad(record, key)) }
        : {}),
      ...(record.after ? { after: await this.sealEntry(record.after, entryAad(record, key)) } : {}),
    };
  }

  async openAudit(record: ConfigAuditRecord): Promise<ConfigAuditRecord> {
    const key = record.key ?? '';
    return {
      ...record,
      ...(record.before
        ? { before: await this.openEntry(record.before, entryAad(record, key)) }
        : {}),
      ...(record.after ? { after: await this.openEntry(record.after, entryAad(record, key)) } : {}),
    };
  }
}

/**
 * An entry without anything secret in it: a secret, vault-backed or sealed entry loses `value` and
 * `vault` (a vault reference names a credential path); its flags and metadata stay.
 */
export function redactEntry(entry: ConfigEntryState): ConfigEntryState {
  if (!entry.secret && entry.vault === undefined && entry.sealedTo === undefined)
    return { ...entry };
  const { value: _value, vault: _vault, ...rest } = entry;
  return { ...rest, secret: true };
}

/** Whether two entries hold the same value and flags (after sealing). */
function sameEntry(a: ConfigEntryState | undefined, b: ConfigEntryState | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.secret === b.secret &&
    a.reloadable === b.reloadable &&
    (a.browser === true) === (b.browser === true) &&
    (a.description ?? '') === (b.description ?? '') &&
    (a.vault ?? '') === (b.vault ?? '') &&
    JSON.stringify(a.sealedTo ?? null) === JSON.stringify(b.sealedTo ?? null) &&
    JSON.stringify(a.value ?? null) === JSON.stringify(b.value ?? null)
  );
}

function normalizeInput(input: ConfigEntryInput): ConfigEntryInput {
  assertConfigKey(input.key);
  let value = input.value;
  let vault = input.vault;
  if (vault !== undefined && value !== undefined) {
    throw new Error(`config: entry "${input.key}" cannot have both a value and a vault reference`);
  }
  if (value !== undefined && isVaultReference(value)) {
    vault = value;
    value = undefined;
  }
  if (vault !== undefined && !vault.startsWith('vault://')) {
    throw new Error(`config: entry "${input.key}" has an invalid vault reference "${vault}"`);
  }
  if (input.sealedTo === true) {
    throw new Error(
      `config: entry "${input.key}" asked to be sealed but reached the store unresolved; only the config admin can seal to an app key`,
    );
  }
  if (input.sealedTo !== undefined && (vault !== undefined || value === undefined)) {
    throw new Error(`config: entry "${input.key}" must hold a value to be sealed to an app`);
  }
  return {
    key: input.key,
    ...(value !== undefined ? { value } : {}),
    ...(vault !== undefined ? { vault } : {}),
    ...(input.sealedTo !== undefined ? { sealedTo: input.sealedTo } : {}),
    ...(input.secret !== undefined ? { secret: input.secret } : {}),
    ...(input.reloadable !== undefined ? { reloadable: input.reloadable } : {}),
    ...(input.browser !== undefined ? { browser: input.browser } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
  };
}

/**
 * Applies entry changes to the current document and builds the next version. Pure: both stores share
 * it, so memory and Lucid behave identically (same defaults, same no-op detection, same versioning).
 */
export function applyChanges(
  current: ConfigDocument | null,
  changes: readonly ConfigEntryInput[],
  context: WriteContext,
  options: FingerprintOptions = {},
): { document: ConfigDocument; changed: boolean; touched: TouchedEntry[] } {
  const entries: Record<string, ConfigEntryState> = { ...(current?.entries ?? {}) };
  const touched: TouchedEntry[] = [];

  for (const raw of changes) {
    const input = normalizeInput(raw);
    const existing = entries[input.key];
    const unset = input.value === undefined && input.vault === undefined;
    if (unset) {
      delete entries[input.key];
      touched.push({ key: input.key, ...(existing ? { before: existing } : {}) });
      continue;
    }
    const next: ConfigEntryState = {
      ...(input.value !== undefined ? { value: input.value as ConfigValue } : {}),
      ...(input.vault !== undefined ? { vault: input.vault } : {}),
      ...(input.sealedTo !== undefined ? { sealedTo: input.sealedTo as ConfigSealedTo } : {}),
      secret: input.secret ?? existing?.secret ?? input.vault !== undefined,
      reloadable: input.reloadable ?? existing?.reloadable ?? false,
      ...((input.browser ?? existing?.browser) === true ? { browser: true } : {}),
      ...(input.description === null
        ? {}
        : input.description !== undefined
          ? { description: input.description }
          : existing?.description !== undefined
            ? { description: existing.description }
            : {}),
      // A new key is created now; an existing one keeps when it was (unknown on older entries).
      ...(existing
        ? existing.createdAt !== undefined
          ? { createdAt: existing.createdAt }
          : {}
        : { createdAt: context.now }),
      updatedAt: context.now,
      updatedBy: context.actor,
    };
    if (next.browser && (next.secret || next.vault !== undefined || next.sealedTo !== undefined)) {
      throw new Error(
        `config: entry "${input.key}" is a secret and cannot be sent to the browser; unmark browser first`,
      );
    }
    entries[input.key] = next;
    touched.push({ key: input.key, ...(existing ? { before: existing } : {}), after: next });
  }

  const fingerprint = fingerprintOf(entries, options);
  // The current version is fingerprinted again with the same options (rather than trusting its
  // stored fingerprint), so a change in how fingerprints are computed never reads as a change.
  const changed =
    current === null
      ? Object.keys(entries).length > 0
      : fingerprint !== fingerprintOf(current.entries, options) ||
        Object.keys(entries).length !== Object.keys(current.entries).length;
  const document: ConfigDocument = {
    app: current?.app ?? '',
    environment: current?.environment ?? '',
    label: current?.label ?? '',
    version: changed ? (current?.version ?? 0) + 1 : (current?.version ?? 0),
    entries,
    createdAt: context.now,
    createdBy: context.actor,
    ...(context.message !== undefined ? { message: context.message } : {}),
    fingerprint,
  };
  return { document, changed, touched: changed ? touched : [] };
}

/** Builds the audit rows for a write: one per touched entry. */
export async function auditRows(
  scope: ConfigScope,
  version: number,
  touched: readonly TouchedEntry[],
  context: WriteContext,
  sealer: DocumentSealer,
  id: () => string,
): Promise<ConfigAuditRecord[]> {
  const rows: ConfigAuditRecord[] = [];
  for (const entry of touched) {
    if (sameEntry(entry.before, entry.after) && entry.after !== undefined) continue;
    const aad = entryAad(scope, entry.key);
    rows.push({
      id: id(),
      app: scope.app,
      environment: scope.environment,
      label: scope.label,
      actor: context.actor,
      action: entry.after === undefined ? 'unset' : 'set',
      key: entry.key,
      version,
      ...(context.message !== undefined ? { message: context.message } : {}),
      at: context.now,
      ...(entry.before ? { before: await sealer.sealEntry(entry.before, aad) } : {}),
      ...(entry.after ? { after: await sealer.sealEntry(entry.after, aad) } : {}),
    });
  }
  return rows;
}

/** `app:environment:label`, the key a store uses for a scope in memory. */
export function scopeKey(scope: ConfigScope): string {
  return `${scope.app}\u0000${scope.environment}\u0000${scope.label}`;
}

/** Fills in the scope after {@link applyChanges} built a document without one. */
export function withScope(document: ConfigDocument, scope: ConfigScope): ConfigDocument {
  return { ...document, app: scope.app, environment: scope.environment, label: scope.label };
}

/** Secret count and entry count of a document. */
export function countsOf(document: ConfigDocument): { entries: number; secrets: number } {
  const values = Object.values(document.entries);
  return { entries: values.length, secrets: values.filter((entry) => entry.secret).length };
}

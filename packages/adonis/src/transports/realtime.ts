import type { ConfigScope } from '@adonis-agora/config-core';

/** The event every realtime channel emits: a value-free "the scope changed" notification. */
export const CONFIG_CHANGED_EVENT = 'changed';

/**
 * Encodes one channel path segment. `encodeURIComponent` leaves a few characters (`!`, `'`, `(`,
 * `)`, `*`, `~`) that socket channel patterns treat specially (`*` is a wildcard), so encode them
 * too. The same scheme is used by every realtime transport.
 */
export function encodeChannelPart(part: string): string {
  return encodeURIComponent(part).replace(
    /[!'()*~]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * The realtime channel name for a scope: `config/<app>/<environment>/<label>` (each part URL
 * encoded), or `<prefix>/<app>/<environment>/<label>` when a custom prefix is set. Including the
 * whole scope means two apps, environments or labels never share a channel.
 */
export function configChannelName(scope: ConfigScope, prefix = 'config'): string {
  const clean = prefix.replace(/\/+$/, '').replace(/^\/+/, '') || 'config';
  return `${clean}/${encodeChannelPart(scope.app)}/${encodeChannelPart(scope.environment)}/${encodeChannelPart(scope.label)}`;
}

export interface ConfigChangedPayload {
  version: number;
  app: string;
  environment: string;
  label: string;
}

/** The value-free notification payload: a version + scope, never a config value or secret. */
export function configChangedPayload(scope: ConfigScope, version: number): ConfigChangedPayload {
  return {
    version,
    app: scope.app,
    environment: scope.environment,
    label: scope.label,
  };
}

const parseJson = (value: string): unknown => {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
};

/**
 * Extracts a changed version from a notification payload. Accepts the object payload (or its JSON
 * string form) and ignores messages for another scope, non-numeric versions or malformed data.
 */
export function changedVersionOf(data: unknown, scope: ConfigScope): number | undefined {
  let payload = typeof data === 'string' ? parseJson(data) : data;
  // Some transports wrap the payload as a JSON string twice.
  if (typeof payload === 'string') payload = parseJson(payload);
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  if (typeof record.version !== 'number' || !Number.isFinite(record.version)) return undefined;
  if (record.app !== undefined && record.app !== scope.app) return undefined;
  if (record.environment !== undefined && record.environment !== scope.environment)
    return undefined;
  if (record.label !== undefined && record.label !== scope.label) return undefined;
  return record.version;
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

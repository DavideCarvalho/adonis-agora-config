import type { ConfigTransport, ConfigTransportFactory } from './types.js';

export interface HttpTransportConfig {
  /** Override the control-plane URL (default: `tenant.url`). */
  url?: string;
  /** A proxy, mTLS, a crypto envelope, or a test double. */
  fetch?: typeof fetch;
  /** Request timeout in ms. */
  timeoutMs?: number;
}

/**
 * The default: conditional GET over HTTP with an ETag, refreshed by polling (`tenant.intervalMs`,
 * default 5s). Nothing to install; `fetch` and the URL already exist on the tenant.
 *
 * Native server-sent events on the control plane are opt-in for backward compatibility: set
 * `tenant.stream: true` on a tenant using this transport to open `GET /v1/config/stream` (polling
 * still runs as a fallback). For push by default, use `transports.transmit(...)` or
 * `transports.socket(...)`.
 */
export function httpTransport(config: HttpTransportConfig = {}): ConfigTransportFactory {
  return async () => {
    const transport: ConfigTransport = { kind: 'http' };
    if (config.url !== undefined) transport.url = config.url;
    if (config.fetch !== undefined) transport.fetch = config.fetch;
    if (config.timeoutMs !== undefined) transport.timeoutMs = config.timeoutMs;
    return transport;
  };
}

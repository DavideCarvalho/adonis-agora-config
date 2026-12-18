# @adonis-agora/config

Centralized configuration for AdonisJS apps, Spring Cloud Config style. The control plane owns every
app's configuration per environment and label, with versions, history and audit; tenants fetch at
boot, keep a snapshot, and hot-reload the keys marked reloadable.

```ts title="config/config.ts (an app)"
import { defineConfig } from '@adonis-agora/config'

// With @adonis-agora/authkit-client's `service` configured, the URL, token and partition come from it.
export default defineConfig({ topology: 'tenant' })
```

Without authkit-client, or to set them yourself (each field you pass wins):

```ts title="config/config.ts (an app)"
import { defineConfig } from '@adonis-agora/config'

export default defineConfig({
  topology: 'tenant',
  tenant: {
    url: env.get('CONFIG_URL'),
    partition: 'streaming',
    token: env.get('CONFIG_TOKEN'),
    snapshotPath: 'storage/config/snapshot.json',
  },
})
```

Tenants poll the control plane over HTTP by default (conditional GET with ETag). For push updates,
pick a watch transport on both sides: `transports.transmit(...)` (SSE via `@adonisjs/transmit`),
`transports.socket(...)` (WebSocket via `@adonisjs/socket`), `transports.redis(...)` or
`transports.durable(...)`. The optional peers load lazily; if a transport is unavailable the tenant
warns and falls back to HTTP polling. Notifications are value-free (`{ version, app, environment,
label }`); the document is always fetched over HTTP with the tenant token.

It also ships the console (`/_config`), the `config:entry:*`, `config:history`, `config:rollback`,
`config:env` and `config:pull` commands, the MCP dev tools and the `agora:doctor` checks, plus a
remote-safe client (`@adonis-agora/config/client`) for scripts and Sail.

Read the docs at [`docs/`](./docs): the control plane, the tenant, authentication, secrets, the
console, the CLI, MCP tools, deployment topologies and Sail.

Part of the Agora ecosystem. Requires `@adonisjs/core` 7; `@adonisjs/lucid` is optional (the
in-memory store needs nothing).

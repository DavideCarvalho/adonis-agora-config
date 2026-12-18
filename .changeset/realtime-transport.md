---
"@adonis-agora/config": minor
"@adonis-agora/config-client": minor
---

Add configurable realtime watch transports (`@adonisjs/transmit` and `@adonisjs/socket`) alongside HTTP polling (now the default, with ETag conditional GET; legacy native SSE remains opt-in via `tenant.stream: true`). The transport config is shared by tenant and control-plane exports, optional peers are loaded lazily, and a missing or broken transport warns once and degrades to polling. Socket channel registration, configurable channel/interval, auth headers and environment-filtered payloads are supported.

Browser realtime (`browser.realtime`) also accepts `transport: 'socket'` with optional channel middleware, and the React/Inertia bindings accept an injected `@adonisjs/socket/client`-like socket (plus polling fallback on push failure).

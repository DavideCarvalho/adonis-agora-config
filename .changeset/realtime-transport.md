---
"@adonis-agora/config": minor
---

Add configurable realtime watch transports (`@adonisjs/transmit` and `@adonisjs/socket`) alongside HTTP polling (now the default, with ETag conditional GET; legacy native SSE remains opt-in via `tenant.stream: true`). The transport config is shared by tenant and control-plane exports, optional peers are loaded lazily, and a missing or broken transport warns once and degrades to polling. Socket channel registration, configurable channel/interval, auth headers and environment-filtered payloads are supported.

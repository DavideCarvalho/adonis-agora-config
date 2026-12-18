---
'@adonis-agora/config': minor
---

Standalone and control-plane apps now read their own scope from the store through the same
`config.get()` / `config.all()` / `config.nested()` / `config.browser()` / `config.status()` /
`config.onChange()` API a tenant uses. A control plane gets its own scope by setting `app` (or
`APP_NAME`), with reloadable keys applied live and boot-time keys waiting for a restart. `browser`
is accepted on standalone and control-plane apps too.

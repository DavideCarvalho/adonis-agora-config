---
"@adonis-agora/config": minor
---

`config.onChange(pattern, listener)` fires only when a reloadable key matching the pattern (exact or `sentinel.*` prefix) changed, on tenants and on the control plane's own scope. The existing `config.onChange(listener)` keeps receiving every change.

The default export also reads config paths by property: `config.sentinel.mode` reads `sentinel.mode` live (nested paths return a live proxy, working with spread, `Object.keys` and `JSON.stringify`). Service methods keep precedence over a top-level key of the same name; `config.get(key)` remains the explicit form.

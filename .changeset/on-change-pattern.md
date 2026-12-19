---
"@adonis-agora/config": minor
---

`config.onChange(pattern, listener)` fires only when a reloadable key matching the pattern (exact or `sentinel.*` prefix) changed, on tenants and on the control plane's own scope. The existing `config.onChange(listener)` keeps receiving every change.

---
"@adonis-agora/config": patch
---

Avoid full document reads and secret decryptions on control-plane SSE streams: add an optional
`latestSummary` store read used for the initial event and the 15 s change check, and read the
stream's starting version/fingerprint once instead of twice.

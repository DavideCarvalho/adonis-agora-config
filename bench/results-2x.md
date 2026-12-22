# adonis-config 2.x performance design and results (2026-12)

Base: `perf/1x-2026-12` (includes the 1.x metadata-only SSE reads). Branch: `perf/next-major`.

## Breaking changes

1. **`ConfigStore.latestVersion` and `ConfigStore.latestSummary` are now required.** The control
   plane no longer falls back to a full `read()` for stores that omit them. Third-party stores must
   implement both metadata reads (see `LucidStore` / `MemoryStore` for the reference queries).
2. **`read()` caches and returns shared opened documents.** `LucidStore` (default
   `cache: true`, pass `cache: false` to opt out) and `MemoryStore` keep the last opened document
   per scope and validate it with a metadata read (`SELECT version, fingerprint ... LIMIT 1`).
   - Steady-state `read()` is one metadata query and zero secret decryptions instead of one full
     row read and one decryption per secret. A cache miss costs one extra metadata query (two SQL
     statements total).
   - Documents returned by `read()` are cached and shared: callers must treat them as immutable.
     Previously each `read()` returned a fresh object.
   - `write()` and `rollback()` refresh the cached document for their scope.
   - The cache is bounded (256 scopes, oldest evicted first) and per process; correctness does not
     depend on it because every read is validated against the stored version + public fingerprint.
3. **SSE local change events carry the real fingerprint immediately.** A `ChangeBus` notification
   now re-reads `latestSummary` and emits `{ version, fingerprint }` with the actual public
   fingerprint; previously it emitted `fingerprint: ""` and waited for the next poll tick to send
   the real one. Event name/format are unchanged; the payload value is now accurate on the first
   event (and no duplicate follow-up event is sent).

## Migration notes

- Custom `ConfigStore` implementations: add `latestVersion(scope)` and `latestSummary(scope)`.
- Callers that mutated a document returned by `store.read()` must clone it first.
- `LucidStore({ cache: false })` restores per-call documents (still requires `latestSummary`).

## Results vs 1.x (Postgres 16, 40 entries / 20 secrets, 5 interleaved rounds, median [min–max])

| Scenario | Metric | 1.x branch | 2.x branch | Delta |
| --- | --- | ---: | ---: | ---: |
| `sse-open` | SQL queries / open | 1 | 1 | 0% |
| | secret decrypts / open | 0 | 0 | 0% |
| | wall ms / open | 0.775 [0.747–1.118] | 0.492 [0.449–0.845] | -36.5% |
| `sse-poll` (15 s tick) | SQL queries / tick | 1 | 1 | 0% |
| | secret decrypts / tick | 0 | 0 | 0% |
| | wall ms / tick | 0.683 [0.364–0.713] | 0.380 [0.231–0.486] | -44.4% |
| `get-304` | SQL queries / request | 1 | 1 | 0% |
| | secret decrypts / request | 0 | 0 | 0% |
| | wall ms / request | 0.595 [0.350–0.670] | 0.319 [0.288–0.469] | -46.4% |
| `get-full` | SQL queries / request | 1 | 1 | 0% |
| | secret decrypts / request | 20 | 0 | -100% |
| | wall ms / request | 1.264 [0.978–1.509] | 0.428 [0.317–0.545] | -66.1% |
| | CPU µs / request | 1104 [1067–1211] | 313 [289–370] | -71.7% |

`get-full` is the headline 2.x win: steady-state tenant reads and console `store.read()` calls no
longer decrypt every secret. `sse-open`/`sse-poll`/`get-304` already did metadata-only work on 1.x;
their wall-clock deltas are noise on unchanged deterministic counts.

## Reproduce

Same script as 1.x (`scripts/bench-config.mjs`), comparing the 1.x and 2.x worktrees against a real
Postgres 16 container (see `bench/results-1x.md` for container and `pg` setup):

```sh
CONFIG_BENCH_PG_URL=postgres://postgres:postgres@<host>:<port>/configbench \
  NODE_PATH=/path/to/node_modules/with/pg \
  node scripts/bench-config.mjs --compare <1x-root> <2x-root> --rounds 5
```

## Other candidates considered (not implemented)

- Covering index `(app, environment, label, version DESC) INCLUDE (fingerprint)` for Postgres to
  make the metadata read index-only — one-row heap fetch, small gain; left for a schema migration.
- Subscribing the control plane to the broker transport's `watch` to replace the 15 s SSE poll
  entirely — needs shared per-scope watcher bookkeeping and broker outage fallback; kept as future
  work.
- Caching vault-resolved views in the control plane — vault values can change outside config, so
  resolution stays per request.

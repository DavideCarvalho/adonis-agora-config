# adonis-config 1.x performance results (2026-12)

## Setup

- Baseline: `origin/master` at `000ac34` (built in a separate worktree).
- Branch: `perf/1x-2026-12`.
- Store: `LucidStore` against a real Postgres 16 container, with a keyed secret codec and a scope
  holding 40 entries (20 plain, 20 secrets).
- Harness: `scripts/bench-config.mjs` calls the real `ControlPlane` handlers (`stream`, `getConfig`)
  with a mock HTTP context, counts SQL statements by wrapping the Lucid client's `rawQuery`, and
  counts secret decrypts by wrapping the codec's `open`. 5 interleaved rounds (alternating order),
  median `[min–max]`.

Reproduce:

```sh
pnpm install --frozen-lockfile && pnpm build
docker run -d --rm --name perf-config-pg -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_USER=postgres -e POSTGRES_DB=configbench -p 127.0.0.1:0:5432 postgres:16-alpine
# NODE_PATH must resolve `pg` for Lucid's Postgres driver (not a dependency of this repo)
CONFIG_BENCH_PG_URL=postgres://postgres:postgres@<host>:<port>/configbench \
  NODE_PATH=/path/to/node_modules/with/pg \
  node scripts/bench-config.mjs --compare <baseline-root> <branch-root> --rounds 5
```

## Results (Postgres, 5 interleaved rounds)

| Scenario | Metric | Baseline | Branch | Delta |
| --- | --- | ---: | ---: | ---: |
| `sse-open` (open stream, initial event) | SQL queries / open | 2 | 1 | -50% |
| | secret decrypts / open | 40 | 0 | -100% |
| | wall ms / open | 2.096 [1.549–3.549] | 0.477 [0.366–0.807] | -77.2% |
| | CPU µs / open | 2244 [1739–2407] | 418 [356–514] | -81.4% |
| `sse-poll` (15 s cross-replica check tick) | SQL queries / tick | 1 | 1 | 0% |
| | secret decrypts / tick | 20 | 0 | -100% |
| | wall ms / tick | 0.710 [0.706–1.303] | 0.336 [0.236–0.730] | -52.7% |
| | CPU µs / tick | 668 [631–815] | 248 [217–361] | -62.9% |
| `get-304` (conditional GET, unchanged) | SQL queries / request | 1 | 1 | 0% |
| | secret decrypts / request | 0 | 0 | 0% |
| | wall ms / request | 0.402 [0.245–0.719] | 0.467 [0.286–0.570] | noise (untouched path) |
| `get-full` (unconditional GET) | SQL queries / request | 1 | 1 | 0% |
| | secret decrypts / request | 20 | 20 | 0% |
| | wall ms / request | 0.836 [0.605–1.312] | 1.064 [0.820–1.281] | noise (untouched path) |

`get-304` was already metadata-only on current `master` (`latestVersion`); this branch leaves it
unchanged. Its wall-clock difference and `get-full`'s are run-to-run noise on an untouched path;
deterministic counts are identical.

## Optimizations

1. **Metadata-only SSE poll (`latestSummary`)** — added the optional additive store method
   `ConfigStore.latestSummary(scope)` returning `{ version, fingerprint }` (public/keyed
   fingerprint, identical to `read().fingerprint`) without reading entries or decrypting secrets.
   Implemented on `LucidStore` (`SELECT version, fingerprint ... ORDER BY version DESC LIMIT 1`,
   uses the existing `(app, environment, label, version)` unique index) and `MemoryStore` (reads the
   sealed latest document's metadata). `ControlPlane.stream` uses it for both the initial event and
   the 15 s cross-replica check, falling back to `read` for third-party stores without it.
   Eliminates every secret decryption from idle SSE streams: 20 decrypts → 0 per stream per 15 s.
2. **Single read on SSE open** — `ControlPlane.stream` previously called `store.read(scope)` twice
   (once for the fingerprint, once for the version). It now calls `latestSummary` once (or `read`
   once on the fallback path), halving open queries (2 → 1) and removing all 40 decrypts on a
   20-secret scope.

No public exports, signatures, config shape, defaults, wire formats, emitted events, or store
schema semantics changed: `latestSummary` is optional, and the SSE event payloads are byte-for-byte
the same (`{ version, fingerprint }` from the same document metadata).

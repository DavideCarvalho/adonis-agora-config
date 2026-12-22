#!/usr/bin/env node
/**
 * Config performance bench: control-plane read paths against a real database (Postgres when
 * CONFIG_BENCH_PG_URL is set, SQLite otherwise).
 *
 *   CONFIG_BENCH_PG_URL=postgres://... node scripts/bench-config.mjs --one-round
 *   CONFIG_BENCH_PG_URL=postgres://... node scripts/bench-config.mjs --compare <baseRoot> <branchRoot>
 *
 * Scenarios:
 *   sse-open  — ControlPlane.stream() initial read(s) (queries, decrypts, wall/CPU)
 *   sse-poll  — the 15s cross-replica check tick of an open SSE stream, run N times
 *   get-304   — conditional GET answered with 304
 *   get-full  — full tenant GET (read + decrypt + mask + JSON)
 *
 * Deterministic counts (SQL statements via the Lucid client wrapper, secret decrypts via the
 * codec wrapper) are the primary evidence; wall clock / CPU is the median of interleaved rounds.
 */
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(scriptPath, '..', '..');
const args = process.argv.slice(2);
const jsonOut = args.includes('--json');

function argValue(name, fallback) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}

function parseCounts(value, fallback = 1) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const ROUNDS = parseCounts(argValue('--rounds', '5'), 5);
const POLL_OPS = parseCounts(argValue('--poll-ops', '60'), 60);
const OPEN_OPS = parseCounts(argValue('--open-ops', '20'), 20);
const GET_OPS = parseCounts(argValue('--get-ops', '40'), 40);

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const round = (value, digits = 3) => Number(value.toFixed(digits));

async function importFrom(root, relativePath) {
  return import(pathToFileURL(join(root, relativePath)).href);
}

function makeCtx({ headers = {}, query = {} } = {}) {
  const req = new EventEmitter();
  req.socket = { destroyed: false };
  const responseHeaders = {};
  let body = null;
  let stream = null;
  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    header(name, value) {
      responseHeaders[name.toLowerCase()] = value;
      return this;
    },
    send(value) {
      body = value;
      return this;
    },
    json(value) {
      body = value;
      return this;
    },
    stream(value) {
      stream = value;
      return this;
    },
  };
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ctx: {
      request: {
        header: (name) => lower[name.toLowerCase()],
        headers: () => lower,
        qs: () => query,
        request: req,
      },
      response,
    },
    req,
    response,
    responseHeaders,
    body: () => body,
    stream: () => stream,
  };
}

async function createDatabase(root, requireFromPkg) {
  const [{ Database }, { AppFactory }, { LoggerFactory }, { Emitter }] = await Promise.all([
    import(pathToFileURL(requireFromPkg.resolve('@adonisjs/lucid/database')).href),
    import(pathToFileURL(requireFromPkg.resolve('@adonisjs/core/factories/app')).href),
    import(pathToFileURL(requireFromPkg.resolve('@adonisjs/core/factories/logger')).href),
    import(pathToFileURL(requireFromPkg.resolve('@adonisjs/core/events')).href),
  ]);
  const app = new AppFactory().create(
    new URL('./', pathToFileURL(join(root, 'packages/adonis/'))),
    () => {},
  );
  await app.init();
  const pgUrl = process.env.CONFIG_BENCH_PG_URL;
  let connection;
  let cleanup = () => {};
  if (pgUrl) {
    connection = { client: 'pg', connection: pgUrl, pool: { min: 1, max: 1 } };
  } else {
    const dir = mkdtempSync(join(tmpdir(), 'perf-config-bench-'));
    cleanup = () => rmSync(dir, { recursive: true, force: true });
    connection = {
      client: 'better-sqlite3',
      connection: { filename: join(dir, 'bench.sqlite') },
      useNullAsDefault: true,
    };
  }
  const database = new Database(
    { connection: 'bench', connections: { bench: connection } },
    new LoggerFactory().create(),
    new Emitter(app),
  );
  return {
    connection: database.connection(),
    driver: pgUrl ? 'postgres' : 'sqlite',
    close: async () => {
      await database.manager.closeAll();
      cleanup();
    },
  };
}

function countedDb(client) {
  const counts = { queries: 0 };
  const wrap = (target) => ({
    dialect: target.dialect,
    rawQuery(sql, bindings) {
      counts.queries += 1;
      return target.rawQuery(sql, bindings);
    },
    transaction(callback) {
      return target.transaction((trx) => callback(wrap(trx)));
    },
  });
  return {
    db: wrap(client),
    counts,
    reset() {
      counts.queries = 0;
    },
  };
}

async function runRound(root) {
  const dist = (path) => join(root, 'packages/adonis/dist/src', path);
  const requireFromPkg = createRequire(join(root, 'packages/adonis/package.json'));
  const [testing, { LucidStore }, { ControlPlane }, schema] = await Promise.all([
    importFrom(root, 'packages/adonis/dist/src/testing/index.js'),
    importFrom(root, 'packages/adonis/dist/src/store/lucid_store.js'),
    importFrom(root, 'packages/adonis/dist/src/http/control_plane.js'),
    importFrom(root, 'packages/adonis/dist/src/store/schema.js'),
  ]);

  const database = await createDatabase(root, requireFromPkg);
  try {
    const baseCodec = testing.testSecretCodec('perf-config-bench-key');
    const codecCounts = { open: 0, seal: 0, digest: 0 };
    const codec = {
      seal(value, options) {
        codecCounts.seal += 1;
        return baseCodec.seal(value, options);
      },
      open(value, options) {
        codecCounts.open += 1;
        return baseCodec.open(value, options);
      },
      owns: (value) => baseCodec.owns(value),
      status: (value, options) => baseCodec.status(value, options),
      reseal: (value, options) => baseCodec.reseal(value, options),
      ...(baseCodec.digest
        ? {
            digest(value) {
              codecCounts.digest += 1;
              return baseCodec.digest(value);
            },
          }
        : {}),
    };

    const counted = countedDb(database.connection);
    const store = new LucidStore(counted.db, { secretCodec: codec });
    await schema.dropConfigTables(counted.db);
    await store.setup();

    const scope = { app: 'bench', environment: 'production', label: 'main' };
    const entries = [];
    for (let i = 0; i < 40; i += 1) {
      entries.push(
        i < 20
          ? { key: `plain.${i}`, value: `value-${i}` }
          : { key: `secret.${i}`, value: `secret-value-${i}`, secret: true },
      );
    }
    await store.write(scope, entries, { actor: 'bench', now: new Date().toISOString() });

    const verifyTenant = async () => ({
      partition: 'bench',
      environment: 'production',
      label: 'main',
      capabilities: ['config:read', 'config:secrets:read'],
    });
    const cp = new ControlPlane({ store, verifyTenant, environment: 'production' });
    const authHeaders = {
      authorization: 'Bearer bench',
      'x-config-app': 'bench',
      'x-config-environment': 'production',
      'x-config-label': 'main',
    };

    const reset = () => {
      counted.reset();
      codecCounts.open = 0;
      codecCounts.seal = 0;
      codecCounts.digest = 0;
    };
    const snapshotCounts = () => ({
      queries: counted.counts.queries,
      decrypts: codecCounts.open,
    });

    const scenarios = {};

    // 1. SSE open: call ControlPlane.stream() once and close it. Timers are stubbed so the
    // stream can capture its 15s poll callback without leaving handles behind.
    const openStream = async (capturePoll) => {
      const { ctx, req, stream } = makeCtx({ headers: authHeaders });
      let pollFn = null;
      const realSetInterval = globalThis.setInterval;
      globalThis.setInterval = (fn, ms) => {
        if (ms === 15_000 && capturePoll) pollFn = fn;
        return { unref() {}, ref() {} };
      };
      try {
        await cp.stream(ctx);
      } finally {
        globalThis.setInterval = realSetInterval;
      }
      return {
        pollFn,
        close() {
          req.emit('close');
          stream()?.destroy();
        },
      };
    };

    reset();
    {
      const opened = await openStream(false);
      opened.close();
    }
    const openCounts = snapshotCounts();

    {
      reset();
      const started = performance.now();
      const cpuStart = process.cpuUsage();
      for (let i = 0; i < OPEN_OPS; i += 1) {
        const opened = await openStream(false);
        opened.close();
      }
      const wallMs = (performance.now() - started) / OPEN_OPS;
      const cpu = process.cpuUsage(cpuStart);
      scenarios['sse-open'] = {
        ...snapshotCounts(),
        queries: counted.counts.queries / OPEN_OPS,
        decrypts: codecCounts.open / OPEN_OPS,
        msPerOp: round(wallMs),
        cpuUsPerOp: round((cpu.user + cpu.system) / OPEN_OPS, 1),
      };
    }

    // 2. SSE poll: capture the real 15s check callback from an open stream and invoke it N times
    // against an unchanged document (the common cross-replica case).
    let lastStorePromise = null;
    const trackingStore = new Proxy(store, {
      get(target, property) {
        if (property === 'read' || property === 'latestSummary') {
          if (property === 'latestSummary' && typeof target.latestSummary !== 'function') {
            return undefined;
          }
          return (scopeArg) => {
            const promise = target[property](scopeArg);
            lastStorePromise = promise;
            return promise;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const cpTracked = new ControlPlane({
      store: trackingStore,
      verifyTenant,
      environment: 'production',
    });
    {
      const { ctx, req, stream } = makeCtx({ headers: authHeaders });
      let pollFn = null;
      const realSetInterval = globalThis.setInterval;
      globalThis.setInterval = (fn, ms) => {
        if (ms === 15_000) pollFn = fn;
        return { unref() {}, ref() {} };
      };
      try {
        await cpTracked.stream(ctx);
      } finally {
        globalThis.setInterval = realSetInterval;
      }
      reset();
      const started = performance.now();
      const cpuStart = process.cpuUsage();
      for (let i = 0; i < POLL_OPS; i += 1) {
        lastStorePromise = null;
        pollFn();
        if (lastStorePromise) await lastStorePromise;
        await new Promise((resolveTick) => setImmediate(resolveTick));
      }
      const wallMs = (performance.now() - started) / POLL_OPS;
      const cpu = process.cpuUsage(cpuStart);
      scenarios['sse-poll'] = {
        queries: counted.counts.queries / POLL_OPS,
        decrypts: codecCounts.open / POLL_OPS,
        msPerOp: round(wallMs),
        cpuUsPerOp: round((cpu.user + cpu.system) / POLL_OPS, 1),
      };
      req.emit('close');
      stream()?.destroy();
    }

    // 3. Conditional GET (304) and full GET through the real handler.
    const runGet = async (headers, ops) => {
      const warmup = makeCtx({ headers });
      await cp.getConfig(warmup.ctx);
      reset();
      const started = performance.now();
      const cpuStart = process.cpuUsage();
      let status = 0;
      for (let i = 0; i < ops; i += 1) {
        const mock = makeCtx({ headers });
        await cp.getConfig(mock.ctx);
        status = mock.response.statusCode;
      }
      const wallMs = (performance.now() - started) / ops;
      const cpu = process.cpuUsage(cpuStart);
      return {
        status,
        queries: counted.counts.queries / ops,
        decrypts: codecCounts.open / ops,
        msPerOp: round(wallMs),
        cpuUsPerOp: round((cpu.user + cpu.system) / ops, 1),
      };
    };
    scenarios['get-304'] = await runGet(
      { ...authHeaders, 'if-none-match': '"bench:production:main:1"' },
      GET_OPS,
    );
    scenarios['get-full'] = await runGet(authHeaders, GET_OPS);

    return {
      driver: database.driver,
      openCounts,
      scenarios,
    };
  } finally {
    await database.close();
  }
}

async function compare(baseRoot, branchRoot) {
  const base = resolve(baseRoot);
  const branch = resolve(branchRoot);
  const rounds = { base: [], branch: [] };
  for (let roundIndex = 0; roundIndex < ROUNDS; roundIndex += 1) {
    const order =
      roundIndex % 2 === 0
        ? [
            ['base', base],
            ['branch', branch],
          ]
        : [
            ['branch', branch],
            ['base', base],
          ];
    for (const [label, root] of order) {
      const raw = execFileSync(
        process.execPath,
        [scriptPath, '--one-round', '--root', root, '--json'],
        {
          encoding: 'utf8',
          env: { ...process.env, BENCH_ROOT: root },
          stdio: ['ignore', 'pipe', 'inherit'],
        },
      );
      rounds[label].push(JSON.parse(raw));
    }
  }
  const summarize = (label, name, field) => {
    const values = rounds[label].map((roundData) => roundData.scenarios[name][field]);
    return {
      median: median(values),
      min: Math.min(...values),
      max: Math.max(...values),
      values,
    };
  };
  const scenarioNames = Object.keys(rounds.base[0].scenarios);
  const fields = ['queries', 'decrypts', 'msPerOp', 'cpuUsPerOp'];
  const summary = {
    driver: rounds.base[0].driver,
    rounds: ROUNDS,
    scenarios: {},
  };
  for (const name of scenarioNames) {
    summary.scenarios[name] = {};
    for (const field of fields) {
      const baseStats = summarize('base', name, field);
      const branchStats = summarize('branch', name, field);
      const deltaPct =
        baseStats.median === 0
          ? 0
          : ((branchStats.median - baseStats.median) / baseStats.median) * 100;
      summary.scenarios[name][field] = {
        base: baseStats,
        branch: branchStats,
        deltaPct: round(deltaPct, 1),
      };
    }
  }
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  console.log(`driver=${summary.driver} rounds=${summary.rounds} (median [min–max], interleaved)`);
  for (const name of scenarioNames) {
    console.log(`\n${name}`);
    for (const field of fields) {
      const item = summary.scenarios[name][field];
      console.log(
        `  ${field.padEnd(11)} base ${String(round(item.base.median)).padStart(8)} [${round(item.base.min)}–${round(item.base.max)}]  branch ${String(round(item.branch.median)).padStart(8)} [${round(item.branch.min)}–${round(item.branch.max)}]  ${item.deltaPct >= 0 ? '+' : ''}${item.deltaPct}%`,
      );
    }
  }
}

const compareIndex = args.indexOf('--compare');
if (compareIndex !== -1) {
  await compare(args[compareIndex + 1], args[compareIndex + 2]);
} else {
  const root = resolve(argValue('--root', process.env.BENCH_ROOT ?? repoRoot));
  const result = await runRound(root);
  if (jsonOut) process.stdout.write(`${JSON.stringify(result)}\n`);
  else console.log(JSON.stringify(result, null, 2));
}

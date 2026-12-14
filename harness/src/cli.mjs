#!/usr/bin/env node
// Benchmark harness CLI: pnpm harness <command> [options]
import { createHash, randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RESERVED_ENV, cleanEnv } from './env.mjs';
import { findTrackedPrivateManifests, loadManifest, readFileList } from './manifest.mjs';
import { DEFAULT_POOL, REPO_ROOT, SUITES_DIR, cacheDir, expandHome, suitePaths, tools } from './paths.mjs';
import { planRuns } from './plan.mjs';
import { checkoutClean, preflight } from './preflight.mjs';
import { prepare } from './prepare.mjs';
import { describe } from './resolve.mjs';
import { formatPlan, resultsDir, runPlan } from './run.mjs';
import { buildSpec, checkArmDiff, expectedDifference, specHash } from './spec.mjs';

const REPORTER = path.join(REPO_ROOT, 'harness', 'src', 'reporter.mjs');
const DEFAULTS = { warmups: 2, rounds: 10, timeout: 600 };

const USAGE = `Usage: pnpm harness <command> [options]

Commands
  validate [manifest...]      Check manifests against suites/schema.json and the harness
                              rules. No paths: every suites/*/manifest.json. Always also
                              fails if a private manifest is tracked by git.
  prepare <manifest> [--fresh] [--pool <pool.mjs>]
                              Public suite: clone at the pinned commit into the cache,
                              install, write the overlay, check Vitest. Private suite:
                              read-only checks of the checkout, then write the overlay.
  resolve <manifest> --workers <n> [run settings] [--arms <a,b>] [--json] [--elide-files]
                              Print each arm's run spec (directory, environment, command,
                              versions, config digests), its hash, how it differs from
                              stock, and a shell line that runs it. Runs nothing.
  run <manifest> --workers <n> [run settings] [--arms <a,b>] [--warmups <n>] [--rounds <n>]
      [--seed <n>] [--timeout <s>] [--out <dir>] [--plan]
                              Run the plan: --warmups rounds (default ${DEFAULTS.warmups}), then
                              --rounds measured rounds (default ${DEFAULTS.rounds}), every arm once per
                              round in an order drawn from --seed (default: random,
                              printed). --plan prints the plan and runs nothing. Results go
                              to --out (outside the repository) or the harness cache.

Run settings (machine-dependent; a manifest never sets them)
  --workers <n>       Vitest's --maxWorkers, required
  --wrapper "<words>" A prefix for the whole command, e.g. "taskset -c 0-7"
  --env K=V           Extra environment for every arm (repeatable)

Options
  --cache <dir>       Harness cache (default: $MITOSE_HARNESS_CACHE, else ~/.cache/mitose-harness)
`;

// pnpm runs scripts from the workspace root; resolve user paths against where they ran it.
const userCwd = process.env.INIT_CWD ?? process.cwd();
const userPath = (p) => path.resolve(userCwd, expandHome(p));
const shown = (p) => { const r = path.relative(userCwd, p); return r && !r.startsWith('..') ? r : p; };

function parse(argv) {
  const o = { _: [], env: {} };
  const int = (a, v, min) => { if (!/^\d+$/.test(v) || Number(v) < min) throw new Error(`${a} needs an integer of at least ${min}, got ${v}`); return Number(v); };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--arms') o.arms = value().split(',').filter(Boolean);
    else if (a === '--cache') o.cache = value();
    else if (a === '--pool') o.pool = value();
    else if (a === '--out') o.out = value();
    else if (a === '--workers') o.workers = int(a, value(), 1);
    else if (a === '--warmups') o.warmups = int(a, value(), 0);
    else if (a === '--rounds') o.rounds = int(a, value(), 1);
    else if (a === '--seed') o.seed = int(a, value(), 0);
    else if (a === '--timeout') o.timeout = int(a, value(), 1);
    else if (a === '--wrapper') o.wrapper = value().split(/\s+/).filter(Boolean);
    else if (a === '--env') { const kv = value(); const eq = kv.indexOf('='); if (eq < 1) throw new Error(`--env needs K=V, got ${kv}`); o.env[kv.slice(0, eq)] = kv.slice(eq + 1); }
    else if (a === '--json') o.json = true;
    else if (a === '--elide-files') o.elide = true;
    else if (a === '--fresh') o.fresh = true;
    else if (a === '--plan') o.plan = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else o._.push(a);
  }
  return o;
}

function loadOrExit(file) {
  const loaded = loadManifest(file);
  if (loaded.errors.length) {
    for (const e of loaded.errors) console.error(`${shown(loaded.file)}: ${e.path}: ${e.message}`);
    console.error(`${shown(loaded.file)}: invalid manifest; run pnpm harness validate`);
    process.exit(1);
  }
  return loaded;
}

const digest = (file) => {
  try { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
};

/**
 * Everything resolve and run share: the run environment from the options, every arm's spec
 * and hash, and the proof that each arm differs from stock exactly as its manifest says.
 */
function resolveSuite(command, o) {
  if (o._.length !== 1) throw new Error(`${command} takes one manifest path`);
  if (!o.workers) throw new Error(`${command} needs --workers <n> (Vitest's --maxWorkers; the right value depends on the machine, e.g. --workers 8)`);
  const loaded = loadOrExit(userPath(o._[0]));
  const m = loaded.manifest;
  const arms = o.arms ?? Object.keys(m.arms);
  for (const a of arms) if (!m.arms[a]) throw new Error(`unknown arm "${a}" (arms: ${Object.keys(m.arms).join(', ')})`);
  const armKeys = new Set(Object.values(m.arms).flatMap((a) => Object.keys(a.env ?? {})));
  for (const k of Object.keys(o.env)) {
    if (k in RESERVED_ENV) throw new Error(`--env ${k}: not allowed, ${RESERVED_ENV[k]}`);
    if (armKeys.has(k)) throw new Error(`--env ${k}: not allowed, an arm sets it (it is what makes that arm differ from stock)`);
  }
  const cache = cacheDir(o.cache);
  const t = tools();
  const environment = { wrapper: o.wrapper ?? [], workers: o.workers, env: o.env };
  const ctx = {
    dir: loaded.dir, cache, tools: t, nodeVersion: process.versions.node, environment, callerEnv: process.env,
    reporter: REPORTER, digests: { overlay: digest(suitePaths(m, { dir: loaded.dir, cache }).overlay), reporter: digest(REPORTER) },
  };
  const specs = {};
  for (const a of Object.keys(m.arms)) {
    const spec = buildSpec(m, a, ctx);
    specs[a] = { spec, hash: specHash(spec), expected: expectedDifference(m, a, ctx) };
  }
  const problems = arms.flatMap((a) => checkArmDiff(specs.stock.spec, specs[a].spec, specs[a].expected).map((p) => `${a}: ${p}`));
  if (problems.length) throw new Error(`arm specs differ from stock beyond the manifest:\n  ${problems.join('\n  ')}`);
  const fileList = suitePaths(m, ctx).fileList;
  return { loaded, cache, tools: t, environment, arms, specs, files: fileList ? readFileList(fileList)?.length ?? 0 : 0 };
}

function cmdValidate(o) {
  const files = o._.length
    ? o._.map(userPath)
    : fs.readdirSync(SUITES_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(SUITES_DIR, d.name, 'manifest.json')).filter((f) => fs.existsSync(f));
  let bad = 0;
  for (const f of files) {
    const { errors, manifest } = loadManifest(f);
    if (errors.length) { bad++; for (const e of errors) console.log(`${shown(f)}: ${e.path}: ${e.message}`); }
    else console.log(`${shown(f)}: ok (${manifest.name}, ${manifest.visibility}, arms: ${Object.keys(manifest.arms).join(', ')})`);
  }
  const tracked = findTrackedPrivateManifests(REPO_ROOT);
  for (const t of tracked) console.log(`${t}: tracked by git, but declares "visibility": "private"; private manifests must never be committed`);
  if (!tracked.length) console.log('git: no private manifest is tracked');
  if (!files.length) console.log('no manifests found');
  return bad || tracked.length ? 1 : 0;
}

function cmdResolve(o) {
  const s = resolveSuite('resolve', o);
  const out = s.arms.map((arm) => ({ suite: s.loaded.manifest.name, arm, ...s.specs[arm], files: s.files }));
  if (o.json) console.log(JSON.stringify(out.map(({ arm, hash, spec, expected }) => ({ arm, specHash: hash, spec, differsFromStock: expected })), null, 2));
  else console.log(out.map((r) => describe(r, { elide: o.elide })).join('\n\n'));
  return 0;
}

function cmdPrepare(o) {
  if (o._.length !== 1) throw new Error('prepare takes one manifest path');
  const loaded = loadOrExit(userPath(o._[0]));
  const report = prepare(loaded, { cache: cacheDir(o.cache), pool: o.pool ? userPath(o.pool) : DEFAULT_POOL, fresh: o.fresh });
  return report.ok ? 0 : 1;
}

async function cmdRun(o) {
  const s = resolveSuite('run', o);
  const m = s.loaded.manifest;
  const warmups = o.warmups ?? DEFAULTS.warmups;
  const rounds = o.rounds ?? DEFAULTS.rounds;
  const seed = o.seed ?? randomInt(2 ** 31);
  const timeoutMs = (o.timeout ?? DEFAULTS.timeout) * 1000;
  const out = resultsDir(o.out && userPath(o.out), s.cache, m.name);
  const runs = planRuns({ arms: s.arms, warmups, rounds, seed });
  console.log(formatPlan({ suite: m.name, arms: s.arms, specs: s.specs, runs, seed, warmups, rounds, environment: s.environment, timeoutMs, out }));
  if (o.plan) return 0;

  // The pool prepare wrote into the overlay; the overlay must still be exactly that.
  let pool = DEFAULT_POOL;
  try { pool = JSON.parse(fs.readFileSync(path.join(suitePaths(m, { dir: s.loaded.dir, cache: s.cache }).state, 'prepared.json'), 'utf8')).pool ?? pool; } catch {}
  const problems = preflight(s.loaded, { cache: s.cache, pool, tools: s.tools, env: cleanEnv(process.env, s.tools.pathPrefix) });
  if (problems.length) {
    console.error(`\n${m.name} is not ready to run:\n  - ${problems.join('\n  - ')}`);
    return 1;
  }
  console.log('');
  const planRecord = {
    suite: { name: m.name, visibility: m.visibility, commit: m.source.commit, manifestSha256: digest(s.loaded.file) },
    environment: s.environment,
    seed, warmups, rounds, timeoutMs,
    expected: m.expected,
    arms: Object.fromEntries(['stock', ...s.arms.filter((a) => a !== 'stock')].map((a) => [a, { specHash: s.specs[a].hash, spec: s.specs[a].spec, differsFromStock: s.specs[a].expected, selected: s.arms.includes(a) }])),
  };
  const result = await runPlan({
    loaded: s.loaded, specs: s.specs, runs, planRecord, out, timeoutMs,
    checkoutClean: () => checkoutClean(s.loaded, { cache: s.cache }), log: console.log,
  });
  if (result.status === 'interrupted') return 130;
  return result.records.every((r) => r.verdict === 'passed') && result.checkoutClean ? 0 : 1;
}

try {
  const [cmd, ...argv] = process.argv.slice(2);
  const o = parse(argv);
  if (!cmd || o.help || cmd === 'help') { console.log(USAGE); process.exit(cmd ? 0 : 1); }
  const run = { validate: cmdValidate, resolve: cmdResolve, prepare: cmdPrepare, run: cmdRun }[cmd];
  if (!run) throw new Error(`unknown command "${cmd}"`);
  process.exitCode = await run(o);
} catch (e) {
  console.error(`harness: ${e.message}`);
  process.exitCode = 2;
}

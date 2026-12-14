#!/usr/bin/env node
// Benchmark harness CLI: pnpm harness <command> [options]
import fs from 'node:fs';
import path from 'node:path';
import { findTrackedPrivateManifests, loadManifest } from './manifest.mjs';
import { DEFAULT_POOL, REPO_ROOT, SUITES_DIR, cacheDir, expandHome, tools } from './paths.mjs';
import { prepare } from './prepare.mjs';
import { describe, resolveArm } from './resolve.mjs';

const USAGE = `Usage: pnpm harness <command> [options]

Commands
  validate [manifest...]      Check manifests against suites/schema.json and the harness
                              rules. No paths: every suites/*/manifest.json. Always also
                              fails if a private manifest is tracked by git.
  resolve <manifest> [--arm <name>|all] [--json] [--elide-files]
          [--wrapper "<words>"] [--env K=V]... [-- <extra vitest args>]
                              Print the exact command, directory and environment of an arm
                              (default: all arms). Runs nothing. --wrapper, --env and the
                              extra args are the machine-dependent part (e.g. a CPU-pinning
                              wrapper, --maxWorkers=8); a manifest never sets them.
  prepare <manifest> [--fresh] [--pool <pool.mjs>]
                              Public suite: clone at the pinned commit into the cache,
                              install, write the overlay, check Vitest. Private suite:
                              read-only checks of the checkout, then write the overlay.

Options
  --cache <dir>   Harness cache (default: $MITOSE_HARNESS_CACHE, else ~/.cache/mitose-harness)
`;

// pnpm runs scripts from the workspace root; resolve user paths against where they ran it.
const userCwd = process.env.INIT_CWD ?? process.cwd();
const userPath = (p) => path.resolve(userCwd, expandHome(p));
const shown = (p) => { const r = path.relative(userCwd, p); return r && !r.startsWith('..') ? r : p; };

function parse(argv) {
  const o = { _: [], env: {}, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--') { o.rest = argv.slice(i + 1); break; }
    else if (a === '--arm') o.arm = value();
    else if (a === '--cache') o.cache = value();
    else if (a === '--pool') o.pool = value();
    else if (a === '--wrapper') o.wrapper = value().split(/\s+/).filter(Boolean);
    else if (a === '--env') { const kv = value(); const eq = kv.indexOf('='); if (eq < 1) throw new Error(`--env needs K=V, got ${kv}`); o.env[kv.slice(0, eq)] = kv.slice(eq + 1); }
    else if (a === '--json') o.json = true;
    else if (a === '--elide-files') o.elide = true;
    else if (a === '--fresh') o.fresh = true;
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
  if (o._.length !== 1) throw new Error('resolve takes one manifest path');
  const loaded = loadOrExit(userPath(o._[0]));
  const m = loaded.manifest;
  const arms = !o.arm || o.arm === 'all' ? Object.keys(m.arms) : [o.arm];
  const environment = { wrapper: o.wrapper ?? [], args: o.rest, env: o.env };
  const t = tools();
  const out = arms.map((a) => resolveArm(m, a, { dir: loaded.dir, cache: cacheDir(o.cache), tools: t, environment }));
  if (o.json) console.log(JSON.stringify(arms.length === 1 && o.arm ? out[0] : out, null, 2));
  else console.log(out.map((r) => describe(r, { elide: o.elide })).join('\n\n'));
  return 0;
}

function cmdPrepare(o) {
  if (o._.length !== 1) throw new Error('prepare takes one manifest path');
  const loaded = loadOrExit(userPath(o._[0]));
  const report = prepare(loaded, { cache: cacheDir(o.cache), pool: o.pool ? userPath(o.pool) : DEFAULT_POOL, fresh: o.fresh });
  return report.ok ? 0 : 1;
}

try {
  const [cmd, ...argv] = process.argv.slice(2);
  const o = parse(argv);
  if (!cmd || o.help || cmd === 'help') { console.log(USAGE); process.exit(cmd ? 0 : 1); }
  const run = { validate: cmdValidate, resolve: cmdResolve, prepare: cmdPrepare }[cmd];
  if (!run) throw new Error(`unknown command "${cmd}"`);
  process.exitCode = run(o);
} catch (e) {
  console.error(`harness: ${e.message}`);
  process.exitCode = 2;
}

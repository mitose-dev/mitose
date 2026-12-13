// Fixture parity check: runs fixtures/basic under stock Vitest and under Mitose and
// compares results. A small first version; the full parity checker comes later.
//
//   main suite  (tests/): stock once, Mitose twice (record the manifest, then use it).
//               Compared per test: (file relative to the fixture, full name) -> status.
//   crash suite (crash/): fault injection, stock (STOCK=1) and Mitose once each.
//               Compared per file: pass or fail.
//
// Exits non-zero on any difference, any failing stock test in the main suite, a crashed
// Mitose run, or a fork mode other than "rebirth" in the second Mitose run.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'fixtures', 'basic');
// Must match the manifest paths in the fixture's Mitose configs.
const STATE_DIR = path.join(os.tmpdir(), 'mitose-fixtures-basic');
const MANIFESTS = ['mt-manifest.json', 'crash-manifest.json'].map((f) => path.join(STATE_DIR, f));
const RUN_TIMEOUT_MS = 10 * 60 * 1000;

const req = createRequire(path.join(FIXTURE, 'package.json'));
const vitestPkgPath = req.resolve('vitest/package.json');
const VITEST_BIN = path.join(path.dirname(vitestPkgPath), JSON.parse(fs.readFileSync(vitestPkgPath, 'utf8')).bin.vitest);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mitose-check-'));
const problems = [];

// 1. Start clean: no manifest, no probe cache.
for (const m of MANIFESTS) for (const f of [m, `${m}.probe.json`]) fs.rmSync(f, { force: true });

function run(label, config, extraEnv = {}) {
  const json = path.join(work, `${label}.json`);
  const log = path.join(work, `${label}.log`);
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_ENV; // NODE_ENV=production breaks React's act()
  if (!('STOCK' in extraEnv)) delete env.STOCK;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [VITEST_BIN, 'run', '--config', config, '--reporter=json', `--outputFile=${json}`], {
    cwd: FIXTURE, env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 * 1024,
  });
  fs.writeFileSync(log, `${r.stdout ?? ''}\n${r.stderr ?? ''}`);
  let report = null;
  try { report = JSON.parse(fs.readFileSync(json, 'utf8')); } catch {}
  // Vitest exits 1 when tests fail; anything else (a signal, a timeout, no report) is a crash.
  const crashed = r.error || r.signal || (r.status !== 0 && r.status !== 1) || !report;
  const how = r.error ? r.error.message : r.signal ? `killed by ${r.signal}` : `exit ${r.status}`;
  console.log(`  ${label.padEnd(14)} ${how.padEnd(8)} ${((Date.now() - t0) / 1000).toFixed(1)} s${crashed ? '  CRASHED' : ''}  (log: ${log})`);
  return { label, report, crashed, how, log };
}

const rel = (f) => path.relative(FIXTURE, f);
const tests = (report) => {
  const m = new Map();
  for (const file of report?.testResults ?? []) for (const a of file.assertionResults ?? []) m.set(`${rel(file.name)} > ${a.fullName}`, a.status);
  return m;
};
const files = (report) => new Map((report?.testResults ?? []).map((f) => [rel(f.name), f.status]));
const count = (m) => {
  const c = {};
  for (const s of m.values()) c[s] = (c[s] ?? 0) + 1;
  return Object.entries(c).sort().map(([s, n]) => `${n} ${s}`).join(', ') || 'none';
};

function compare(what, expected, actual) {
  const diffs = [];
  for (const k of new Set([...expected.keys(), ...actual.keys()])) {
    const a = expected.get(k) ?? 'missing';
    const b = actual.get(k) ?? 'missing';
    if (a !== b) diffs.push(`${k}: stock ${a}, mitose ${b}`);
  }
  console.log(`  ${what}: ${diffs.length} difference(s)`);
  for (const d of diffs.sort()) console.log(`    ${d}`);
  if (diffs.length) problems.push(`${what}: ${diffs.length} difference(s)`);
  return diffs.length;
}

function noCrash(r) {
  if (r.crashed) problems.push(`${r.label} crashed (${r.how}); see ${r.log}`);
}

// 2-3. Main suite.
console.log('main suite (tests/)');
const stock = run('stock', 'vitest.config.ts');
const stats1 = path.join(work, 'mitose-1.stats.json');
const stats2 = path.join(work, 'mitose-2.stats.json');
const mt1 = run('mitose-1', 'vitest.mitose.config.ts', { MITOSE_STATS: stats1 });
const mt2 = run('mitose-2', 'vitest.mitose.config.ts', { MITOSE_STATS: stats2 });

// 5. Crash suite.
console.log('crash suite (crash/)');
const cStock = run('crash-stock', 'vitest.crash.config.ts', { STOCK: '1' });
const cMt = run('crash-mitose', 'vitest.crash.config.ts');

// 4. Per-test comparison, main suite.
console.log('\nresults');
const stockTests = tests(stock.report);
if (stock.crashed) problems.push(`stock run crashed (${stock.how}); see ${stock.log}`);
const stockFailed = [...stockTests].filter(([, s]) => s === 'failed').map(([k]) => k);
const stockBadFiles = [...files(stock.report)].filter(([, s]) => s !== 'passed').map(([f]) => f);
console.log(`  stock:    ${files(stock.report).size} files, ${stockTests.size} tests (${count(stockTests)})`);
if (stockFailed.length || stockBadFiles.length) {
  problems.push(`stock main suite is not green: ${stockFailed.length} failing test(s), ${stockBadFiles.length} failing file(s)`);
  for (const f of stockBadFiles) console.log(`    stock file failed: ${f}`);
}
for (const r of [mt1, mt2]) {
  noCrash(r);
  console.log(`  ${r.label}: ${files(r.report).size} files, ${tests(r.report).size} tests (${count(tests(r.report))})`);
}
compare('main suite, mitose run 1 (records manifest)', stockTests, tests(mt1.report));
compare('main suite, mitose run 2 (uses manifest)', stockTests, tests(mt2.report));

// 5. Per-file pass or fail, crash suite.
if (cStock.crashed) problems.push(`stock crash-suite run crashed (${cStock.how}); see ${cStock.log}`);
noCrash(cMt);
const passFail = (r) => new Map([...files(r.report)].map(([f, s]) => [f, s === 'passed' ? 'pass' : 'fail']));
console.log(`  crash stock:  ${count(passFail(cStock))} files`);
console.log(`  crash mitose: ${count(passFail(cMt))} files`);
compare('crash suite, per file', passFail(cStock), passFail(cMt));

// 6. Fork mode of the second run.
let forkModes = [];
try { forkModes = Object.values(JSON.parse(fs.readFileSync(stats2, 'utf8')).forkMode ?? {}); } catch {}
const forkMode = [...new Set(forkModes)].join(', ') || 'unknown (no stats)';
console.log(`  fork mode (mitose run 2): ${forkMode}`);
if (!forkModes.length || forkModes.some((m) => m !== 'rebirth')) problems.push(`fork mode is ${forkMode}, expected rebirth`);

// 7. Verdict.
console.log('');
if (problems.length) {
  console.log(`FAIL (${problems.length} problem(s)); outputs kept in ${work}`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exit(1);
}
console.log('PASS: 0 differences in both suites, fork mode rebirth');
fs.rmSync(work, { recursive: true, force: true });

// Fixture parity check: runs fixtures/basic under stock Vitest and under Mitose and
// compares results. A small first version; the full parity checker comes later.
//
//   main suite  (tests/): stock once, Mitose twice (record the manifest, then use it).
//               Compared with stock: exit code, unhandled error count, per-test state.
//   crash suite (crash/): fault injection, stock (STOCK=1) and Mitose once each.
//               Compared with stock: exit code, unhandled error count, per-file state.
//               Both logs must also report the process that dies in teardown.
//
// Results come from scripts/fixture-reporter.mjs, not Vitest's JSON reporter: a worker that
// dies is an unhandled error, not a failed test, and the JSON reporter still calls its file
// "passed" (see fixtures/basic/crash/README.md).
//
// Exits non-zero on any difference, a stock main suite that is not green, a stock crash
// suite where no fault fired, a run that crashed or left no report, or a fork mode other
// than "rebirth" in the second Mitose run.
//
// CHECK_FIXTURES_SUMMARY=<file> also writes the verdict as JSON (used by check-fixtures-fault).
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'fixtures', 'basic');
const REPORTER = path.join(ROOT, 'scripts', 'fixture-reporter.mjs');
// Must match the manifest paths in the fixture's Mitose configs.
const STATE_DIR = path.join(os.tmpdir(), 'mitose-fixtures-basic');
const MANIFESTS = ['mt-manifest.json', 'crash-manifest.json'].map((f) => path.join(STATE_DIR, f));
const RUN_TIMEOUT_MS = 10 * 60 * 1000;

const req = createRequire(path.join(FIXTURE, 'package.json'));
const vitestPkgPath = req.resolve('vitest/package.json');
const VITEST_BIN = path.join(path.dirname(vitestPkgPath), JSON.parse(fs.readFileSync(vitestPkgPath, 'utf8')).bin.vitest);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mitose-check-'));
const problems = []; // { kind: 'difference' | 'stock' | 'crash' | 'fork-mode', run, detail }
const problem = (kind, run, detail) => problems.push({ kind, run, detail });

// 1. Start clean: no manifest, no probe cache.
for (const m of MANIFESTS) for (const f of [m, `${m}.probe.json`]) fs.rmSync(f, { force: true });

function run(label, config, extraEnv = {}) {
  const out = path.join(work, `${label}.json`);
  const log = path.join(work, `${label}.log`);
  const env = { ...process.env, ...extraEnv, CHECK_FIXTURES_OUT: out };
  delete env.NODE_ENV; // NODE_ENV=production breaks React's act()
  if (!('STOCK' in extraEnv)) delete env.STOCK;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [VITEST_BIN, 'run', '--config', config, `--reporter=${REPORTER}`], {
    cwd: FIXTURE, env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 * 1024,
  });
  fs.writeFileSync(log, `${r.stdout ?? ''}\n${r.stderr ?? ''}`);
  let report = null;
  try { report = JSON.parse(fs.readFileSync(out, 'utf8')); } catch {}
  // Vitest exits 1 when tests fail or errors are reported; anything else (a signal, a
  // timeout, no report) is a crash of Vitest itself.
  const crashed = !!(r.error || r.signal || (r.status !== 0 && r.status !== 1) || !report);
  const exit = r.error ? r.error.message : r.signal ? `killed by ${r.signal}` : `exit ${r.status}`;
  const errs = report ? report.unhandledErrors.length : '?';
  console.log(`  ${label.padEnd(14)} ${exit.padEnd(8)} ${String(errs).padStart(2)} unhandled error(s)  ${((Date.now() - t0) / 1000).toFixed(1)} s${crashed ? '  CRASHED' : ''}  (log: ${log})`);
  if (crashed) problem('crash', label, `${label} crashed or left no report (${exit}); see ${log}`);
  return { label, report, exit, log };
}

const tests = (r) => {
  const m = new Map();
  for (const [file, f] of Object.entries(r.report?.files ?? {})) for (const [name, s] of Object.entries(f.tests)) m.set(`${file} > ${name}`, s);
  return m;
};
const files = (r) => new Map(Object.entries(r.report?.files ?? {}).map(([file, f]) => [file, f.state]));
const errorCount = (r) => (r.report ? r.report.unhandledErrors.length : 'no report');
const count = (m) => {
  const c = {};
  for (const s of m.values()) c[s] = (c[s] ?? 0) + 1;
  return Object.entries(c).sort().map(([s, n]) => `${n} ${s}`).join(', ') || 'none';
};

function compare(what, run, expected, actual) {
  const diffs = [];
  for (const k of new Set([...expected.keys(), ...actual.keys()])) {
    const a = expected.get(k) ?? 'missing';
    const b = actual.get(k) ?? 'missing';
    if (a !== b) diffs.push(`${k}: stock ${a}, mitose ${b}`);
  }
  console.log(`  ${what}: ${diffs.length} difference(s)`);
  for (const d of diffs.sort()) console.log(`    ${d}`);
  if (diffs.length) problem('difference', run, `${what}: ${diffs.length} difference(s)`);
}

// Exit code and unhandled errors of a Mitose run against stock. Error messages are logged
// but not compared: they name the pool ("Worker forks" vs "Worker mitose").
function compareRun(suite, stockRun, mtRun) {
  compare(`${suite}, ${mtRun.label}: exit code and unhandled errors`, mtRun.label,
    new Map([['exit code', stockRun.exit], ['unhandled errors', String(errorCount(stockRun))]]),
    new Map([['exit code', mtRun.exit], ['unhandled errors', String(errorCount(mtRun))]]));
  for (const r of [stockRun, mtRun]) for (const e of r.report?.unhandledErrors ?? []) console.log(`    ${r.label} unhandled: ${e}`);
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

// 4. Main suite: stock must be green, then each Mitose run against stock.
console.log('\nmain suite results');
for (const r of [stock, mt1, mt2]) console.log(`  ${r.label.padEnd(9)} ${files(r).size} files (${count(files(r))}), ${tests(r).size} tests (${count(tests(r))})`);
const stockBadTests = [...tests(stock)].filter(([, s]) => s !== 'passed' && s !== 'skipped');
const stockBadFiles = [...files(stock)].filter(([, s]) => s !== 'passed');
if (stock.exit !== 'exit 0' || errorCount(stock) !== 0 || stockBadTests.length || stockBadFiles.length) {
  problem('stock', 'stock', `stock main suite is not green: ${stock.exit}, ${errorCount(stock)} unhandled error(s), ${stockBadTests.length} test(s) and ${stockBadFiles.length} file(s) not passed`);
  for (const [f, s] of stockBadFiles) console.log(`    stock file ${s}: ${f}`);
}
for (const r of [mt1, mt2]) {
  compareRun('main suite', stock, r);
  compare(`main suite, ${r.label}: per test`, r.label, tests(stock), tests(r));
}

// 5. Crash suite: stock must show the injected fault, then Mitose against stock.
console.log('\ncrash suite results');
for (const r of [cStock, cMt]) console.log(`  ${r.label.padEnd(12)} ${r.exit}, ${errorCount(r)} unhandled error(s), files: ${[...files(r)].map(([f, s]) => `${path.basename(f)} ${s}`).join(', ')}`);
if (cStock.report && (cStock.exit === 'exit 0' || errorCount(cStock) === 0)) {
  problem('stock', cStock.label, `stock crash suite shows no fault (${cStock.exit}, ${errorCount(cStock)} unhandled errors): the crash fixture no longer tests anything`);
}
compareRun('crash suite', cStock, cMt);
compare('crash suite, crash-mitose: per file', cMt.label, files(cStock), files(cMt));
// A process that dies in teardown is no unhandled error in either pool, only a logged
// line, so check the logs: both must report it, or teardown.test.ts no longer tests it.
const teardownLogged = {
  [cStock.label]: /Failed to terminate forks worker for test files \S*crash\/teardown\.test\.ts/,
  [cMt.label]: /\[mitose\] child for crash\/teardown\.test\.ts died during teardown/,
};
for (const r of [cStock, cMt]) {
  const seen = teardownLogged[r.label].test(fs.readFileSync(r.log, 'utf8'));
  console.log(`  ${r.label}: teardown crash ${seen ? 'logged' : 'NOT logged'}`);
  if (!seen) problem(r === cStock ? 'stock' : 'difference', r.label, `${r.label} did not log the crash in teardown.test.ts's environment teardown`);
}

// 6. Fork mode of the second run.
let forkModes = [];
try { forkModes = Object.values(JSON.parse(fs.readFileSync(stats2, 'utf8')).forkMode ?? {}); } catch {}
const forkMode = [...new Set(forkModes)].join(', ') || 'unknown (no stats)';
console.log(`\nfork mode (mitose-2): ${forkMode}`);
if (!forkModes.length || forkModes.some((m) => m !== 'rebirth')) problem('fork-mode', mt2.label, `fork mode is ${forkMode}, expected rebirth`);

// 7. Verdict.
console.log('');
if (process.env.CHECK_FIXTURES_SUMMARY) {
  fs.writeFileSync(process.env.CHECK_FIXTURES_SUMMARY, JSON.stringify({ pass: !problems.length, problems, forkMode, outputs: work }, null, 2));
}
if (problems.length) {
  console.log(`FAIL (${problems.length} problem(s)); outputs kept in ${work}`);
  for (const p of problems) console.log(`  - [${p.kind}] ${p.detail}`);
  process.exit(1);
}
console.log('PASS: 0 differences in both suites (exit code, unhandled errors, per-test and per-file state), fork mode rebirth');
fs.rmSync(work, { recursive: true, force: true });

// Runner tests: the clean environment, the run order, the spec diff, the verdict rules and
// where results may go. Pure logic only; nothing here starts a suite. `pnpm test:harness`.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { FIXED_ENV, RUN_ENV, SYSTEM_PATH, cleanEnv } from '../src/env.mjs';
import { loadManifest } from '../src/manifest.mjs';
import { REPO_ROOT, SUITES_DIR } from '../src/paths.mjs';
import { orderRound, planRuns } from '../src/plan.mjs';
import { resultsDir } from '../src/run.mjs';
import { buildSpec, checkArmDiff, expectedDifference, materialize, specHash } from '../src/spec.mjs';
import { judge } from '../src/verdict.mjs';

const MANIFESTS = ['date-fns', 'tanstack-query'].map((n) => path.join(SUITES_DIR, n, 'manifest.json'));
const HOST = { HOME: '/h/u', USER: 'u', LANG: 'en_US.UTF-8', LC_TIME: 'C', TZ: 'Europe/Paris', PATH: '/usr/bin:/bin' };
const POLLUTED = {
  ...HOST,
  MITOSE: '1', MITOSE_SPARES: '0', MITOSE_PROBE_CACHE: '0', ISOLATE: '0',
  VITEST_MAX_WORKERS: '2', VITEST_POOL_ID: '3', CI: 'true', CLAUDECODE: '1',
  NODE_ENV: 'production', NODE_OPTIONS: '--max-old-space-size=64', FORCE_COLOR: '1', UPDATE_SNAPSHOT: 'all',
  npm_config_user_agent: 'pnpm/12.4.1', INIT_CWD: '/elsewhere',
  PATH: '/repo/node_modules/.bin:/h/u/.local/share/mise/shims:/usr/bin:/bin',
};
const TOOLS = { pathPrefix: ['/opt/node/bin'], pinned: (v) => ['/opt/node/bin/corepack', `pnpm@${v}`] };

function specs(file, callerEnv = HOST, environment = { wrapper: [], workers: 8, env: {} }) {
  const { manifest: m, dir } = loadManifest(file);
  const ctx = {
    dir, cache: '/cache', tools: TOOLS, nodeVersion: '24.22.2', environment, callerEnv,
    reporter: '/repo/harness/src/reporter.mjs', digests: { overlay: 'o'.repeat(64), reporter: 'r'.repeat(64) },
  };
  const out = {};
  for (const a of Object.keys(m.arms)) out[a] = { spec: buildSpec(m, a, ctx), expected: expectedDifference(m, a, ctx) };
  return { m, specs: out };
}

test('the clean env keeps host settings only, whatever the caller exported', () => {
  const env = cleanEnv(POLLUTED, ['/opt/node/bin']);
  assert.deepEqual(env, {
    HOME: '/h/u', USER: 'u', LANG: 'en_US.UTF-8', LC_TIME: 'C', TZ: 'Europe/Paris',
    PATH: ['/opt/node/bin', ...SYSTEM_PATH].join(':'),
    ...FIXED_ENV,
  });
});

test('a polluted caller env gives the same spec and hash as a clean one, for every arm', () => {
  for (const file of MANIFESTS) {
    const clean = specs(file, HOST).specs;
    const dirty = specs(file, POLLUTED).specs;
    for (const [arm, { spec }] of Object.entries(clean)) {
      assert.equal(specHash(dirty[arm].spec), specHash(spec), `${file} ${arm}`);
      for (const k of ['MITOSE_SPARES', 'ISOLATE', 'VITEST_MAX_WORKERS', 'CI', 'CLAUDECODE', 'NODE_ENV', 'NODE_OPTIONS', 'npm_config_user_agent']) {
        assert.ok(!(k in dirty[arm].spec.env), `${arm}: ${k} leaked`);
      }
      assert.equal(dirty[arm].spec.env.UPDATE_SNAPSHOT, 'none');
    }
    assert.ok(!('MITOSE' in dirty.stock.spec.env), 'stock must not become Mitose');
  }
});

test('the run command uses the manifest\'s exact pnpm; per-run paths are tokens until materialized', () => {
  const { m, specs: s } = specs(MANIFESTS[0]);
  assert.deepEqual(s.stock.spec.argv.slice(0, 2), ['/opt/node/bin/corepack', `pnpm@${m.packageManager.version}`]);
  assert.equal(s.stock.spec.env.MITOSE_STATS, RUN_ENV.MITOSE_STATS);
  const cmd = materialize(s.mitose.spec, { run: '/out/runs/007', state: '/out/state/mitose' });
  assert.equal(cmd.env.MITOSE_STATS, '/out/runs/007/mitose-stats.json');
  assert.equal(cmd.env.MITOSE_HARNESS_STATE, '/out/state/mitose');
  assert.ok(!JSON.stringify(cmd).includes('{run}') && !JSON.stringify(cmd).includes('{state}'));
});

test('every arm of every committed manifest differs from stock exactly as its entry says', () => {
  for (const file of MANIFESTS) {
    const { specs: s } = specs(file, HOST, { wrapper: ['taskset', '-c', '0-7'], workers: 4, env: { MITOSE_SPARES: '0' } });
    for (const [arm, { spec, expected }] of Object.entries(s)) assert.deepEqual(checkArmDiff(s.stock.spec, spec, expected), [], `${file} ${arm}`);
  }
});

test('the spec diff catches an arm that differs from stock beyond its manifest entry', () => {
  const { specs: s } = specs(MANIFESTS[0]);
  const { spec, expected } = s.mitose;
  const stock = s.stock.spec;
  const extraEnv = { ...spec, env: { ...spec.env, MITOSE_SPARES: '0' } };
  assert.match(checkArmDiff(stock, extraEnv, expected).join('\n'), /env MITOSE_SPARES is "0", expected \(unset\)/);
  const missingEnv = { ...spec, env: { ...spec.env } };
  delete missingEnv.env.MITOSE;
  assert.match(checkArmDiff(stock, missingEnv, expected).join('\n'), /env MITOSE is \(unset\), expected "1"/);
  const droppedHost = { ...spec, env: { ...spec.env } };
  delete droppedHost.env.HOME;
  assert.match(checkArmDiff(stock, droppedHost, expected).join('\n'), /env HOME is \(unset\)/);
  const extraArg = { ...spec, argv: [...spec.argv.slice(0, 3), '--no-isolate', ...spec.argv.slice(3)] };
  assert.match(checkArmDiff(stock, extraArg, expected).join('\n'), /argv is not stock's with nothing changed/);
  const otherCwd = { ...spec, cwd: '/elsewhere' };
  assert.match(checkArmDiff(stock, otherCwd, expected).join('\n'), /cwd is \/elsewhere/);
  const otherFiles = { ...spec, files: { ...spec.files, reporter: 'x'.repeat(64) } };
  assert.match(checkArmDiff(stock, otherFiles, expected).join('\n'), /files differ/);
  // An args arm: the args must be inserted as one block, and nothing else may change.
  const ni = s['no-isolate'];
  const moved = { ...ni.spec, argv: [...stock.argv.slice(0, -1), '--no-isolate', '--extra', stock.argv.at(-1)] };
  assert.match(checkArmDiff(stock, moved, ni.expected).join('\n'), /argv is not stock's with "--no-isolate" inserted/);
});

test('run order: every round runs each arm once, warm-ups first', () => {
  const arms = ['stock', 'no-isolate', 'mitose', 'mitose-no-probe-cache'];
  const runs = planRuns({ arms, warmups: 2, rounds: 10, seed: 42 });
  assert.equal(runs.length, 48);
  assert.deepEqual(runs.map((r) => r.index), Array.from({ length: 48 }, (_, i) => i + 1));
  assert.ok(runs.slice(0, 8).every((r) => r.phase === 'warmup') && runs.slice(8).every((r) => r.phase === 'measure'));
  for (let i = 0; i < runs.length; i += arms.length) {
    const round = runs.slice(i, i + arms.length);
    assert.equal(new Set(round.map((r) => `${r.phase}:${r.round}`)).size, 1);
    assert.deepEqual([...round.map((r) => r.arm)].sort(), [...arms].sort());
  }
});

test('run order: the seed reproduces the order, and another seed changes it', () => {
  const arms = ['stock', 'no-isolate', 'mitose', 'mitose-no-probe-cache'];
  const a = planRuns({ arms, warmups: 2, rounds: 10, seed: 7 });
  assert.deepEqual(planRuns({ arms, warmups: 2, rounds: 10, seed: 7 }), a);
  assert.deepEqual(planRuns({ arms: [...arms].reverse(), warmups: 2, rounds: 10, seed: 7 }), a, 'the order does not depend on how arms are listed');
  assert.notDeepEqual(planRuns({ arms, warmups: 2, rounds: 10, seed: 8 }), a);
  const orders = new Set(Array.from({ length: 10 }, (_, r) => orderRound(arms, 7, 'measure', r + 1).join()));
  assert.ok(orders.size > 1, 'rounds of one plan are not all in the same order');
});

test('run order: over many seeds each arm takes each position about equally often', () => {
  const arms = ['stock', 'no-isolate', 'mitose', 'mitose-no-probe-cache'];
  const count = Object.fromEntries(arms.map((a) => [a, [0, 0, 0, 0]]));
  for (let seed = 0; seed < 400; seed++) orderRound(arms, seed, 'measure', 1).forEach((a, i) => count[a][i]++);
  for (const a of arms) for (const n of count[a]) assert.ok(n >= 75 && n <= 125, `${a}: ${count[a]}`);
});

// A run that passes every rule; each verdict test breaks exactly one thing.
const PASSING = () => ({
  exit: { code: 0, signal: null },
  timedOut: false,
  timeoutMs: 600_000,
  leftover: 0,
  report: {
    reason: 'passed',
    versions: { node: '24.22.2', pnpm: '11.22.0', vitest: '5.0.1' },
    unhandledErrors: [],
    modules: [
      { state: 'passed', tests: [{ state: 'passed' }, { state: 'skipped' }] },
      { state: 'skipped', tests: [{ state: 'skipped' }] },
    ],
  },
  stats: { forks: 2, forkMode: { k: 'rebirth' } },
  expected: { tests: 3, files: 2 },
  versions: { node: '24.22.2', pnpm: '11.22.0', vitest: '5.0.1' },
  mitose: true,
});
function failsWith(change, pattern) {
  const run = PASSING();
  change(run);
  const v = judge(run);
  assert.equal(v.verdict, 'failed', `expected a failure matching ${pattern}`);
  assert.ok(v.reasons.some((r) => pattern.test(r)), `no reason matches ${pattern}: ${JSON.stringify(v.reasons)}`);
}

test('verdict: a run that meets every rule passes, Mitose or not', () => {
  assert.deepEqual(judge(PASSING()), { verdict: 'passed', reasons: [] });
  assert.deepEqual(judge({ ...PASSING(), mitose: false, stats: null }), { verdict: 'passed', reasons: [] });
});

test('verdict: exit code 0 with an unhandled error fails', () => {
  failsWith((r) => { r.report.unhandledErrors = ['Worker exited unexpectedly']; }, /^1 unhandled error$/);
});

test('verdict: a failed file with no failed test fails', () => {
  failsWith((r) => { r.report.modules[0].state = 'failed'; }, /^1 file neither passed nor skipped \(failed 1\)$/);
});

test('verdict: a timeout fails, and so does any non-zero exit or signal', () => {
  failsWith((r) => { r.timedOut = true; r.exit = { code: null, signal: 'SIGKILL' }; }, /^timed out after 600 s/);
  failsWith((r) => { r.exit = { code: 1, signal: null }; }, /^exit code 1$/);
  failsWith((r) => { r.exit = { code: null, signal: 'SIGSEGV' }; }, /^killed by SIGSEGV$/);
});

test('verdict: test or file counts that differ from the manifest fail', () => {
  failsWith((r) => { r.expected.tests = 4; }, /^3 tests, the manifest expects 4$/);
  failsWith((r) => { r.expected.files = 3; }, /^2 files, the manifest expects 3$/);
});

test('verdict: a test neither passed nor skipped, a missing report, or another end reason fails', () => {
  failsWith((r) => { r.report.modules[0].tests[0].state = 'pending'; }, /^1 test neither passed nor skipped \(pending 1\)$/);
  failsWith((r) => { r.report = null; }, /wrote no report/);
  failsWith((r) => { r.report.reason = 'interrupted'; }, /ended the run as "interrupted"/);
});

test('verdict: a tool version other than the spec\'s fails', () => {
  failsWith((r) => { r.report.versions.pnpm = '10.0.0'; }, /^pnpm 10\.0\.0 ran, the spec pins 11\.22\.0$/);
});

test('verdict: processes that outlive the run fail it', () => {
  failsWith((r) => { r.leftover = 2; }, /^2 processes outlived the run/);
});

test('verdict: broken Mitose invariants fail', () => {
  failsWith((r) => { r.stats = null; }, /a Mitose arm, but the pool wrote no stats/);
  failsWith((r) => { r.stats.forks = 1; }, /^the pool forked 1 children for 2 files$/);
  failsWith((r) => { r.stats.forkMode = { k: 'single-threaded' }; }, /^fork mode single-threaded, expected rebirth$/);
  failsWith((r) => { r.mitose = false; }, /not a Mitose arm, but Mitose stats were written/);
});

test('results never go inside the repository', () => {
  assert.throws(() => resultsDir(path.join(REPO_ROOT, 'results', 'x'), '/cache', 'date-fns'), /must not be written inside the repository/);
  assert.throws(() => resultsDir(undefined, path.join(REPO_ROOT, '.cache'), 'date-fns'), /must not be written inside the repository/);
  assert.equal(resultsDir(undefined, '/cache', 'date-fns', new Date('2026-12-13T20:15:03.123Z')), '/cache/results/date-fns/2026-12-13T201503Z');
  assert.equal(resultsDir('/tmp/out', '/cache', 'date-fns'), '/tmp/out');
  const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'harness', 'src', 'cli.mjs'), 'run', MANIFESTS[0], '--workers', '2', '--plan', '--out', path.join(REPO_ROOT, 'results', 'x')], { encoding: 'utf8' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /must not be written inside the repository/);
});

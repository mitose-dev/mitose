// Validator tests: the committed manifests pass, and each kind of broken manifest fails with
// a message naming the field. Run with `pnpm test:harness`.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { findTrackedPrivateManifests, loadManifest, loadSchema, validateManifest } from '../src/manifest.mjs';
import { REPO_ROOT, SUITES_DIR } from '../src/paths.mjs';
import { fillTemplate } from '../src/prepare.mjs';
import { resolveArm } from '../src/resolve.mjs';
import { lintSchema } from '../src/schema-check.mjs';

const CLI = path.join(REPO_ROOT, 'harness', 'src', 'cli.mjs');
const DATE_FNS = path.join(SUITES_DIR, 'date-fns', 'manifest.json');
const PUBLIC = JSON.parse(fs.readFileSync(DATE_FNS, 'utf8'));
const clone = (v) => structuredClone(v);
const SHA = 'a'.repeat(40);

/** Validates `m` as if it lived at `file` (default: the date-fns manifest, so its template resolves). */
const errorsOf = (m, file = DATE_FNS) => validateManifest(m, { file }).map((e) => `${e.path}: ${e.message}`);
function assertError(m, pathPrefix, pattern, file) {
  const errors = errorsOf(m, file);
  assert.ok(errors.some((e) => e.startsWith(`${pathPrefix}: `) && pattern.test(e)), `expected an error at ${pathPrefix} matching ${pattern}, got:\n  ${errors.join('\n  ') || '(none)'}`);
}

// A private suite outside the repository: manifest, overlay template and file list.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mitose-harness-test-'));
const PRIVATE_DIR = path.join(tmp, 'private-suite');
fs.mkdirSync(PRIVATE_DIR);
fs.writeFileSync(path.join(PRIVATE_DIR, 'overlay.mts'), "const POOL = '__MITOSE_POOL__';\nexport default {};\n");
fs.writeFileSync(path.join(PRIVATE_DIR, 'files.txt'), 'src/a.test.ts\nsrc/b.test.ts\n');
const PRIVATE = {
  name: 'private-app',
  visibility: 'private',
  source: { path: path.join(tmp, 'checkout'), commit: SHA },
  cwd: '.',
  packageManager: { name: 'pnpm', version: '12.0.0' },
  vitest: { version: '5.0.1', root: 'apps/web' },
  overlay: { template: 'overlay.mts', target: 'apps/web/node_modules/.bench/overlay.mts' },
  run: { command: ['pnpm', '--filter', 'web', 'exec', 'vitest', 'run'], projects: ['node'], files: 'files.txt' },
  expected: { tests: 10 },
  arms: { stock: {}, mitose: { env: { MITOSE: '1' }, args: ['--config', '{overlay}'] } },
};
const PRIVATE_FILE = path.join(PRIVATE_DIR, 'manifest.json');
fs.writeFileSync(PRIVATE_FILE, JSON.stringify(PRIVATE));

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('the schema uses only keywords the validator supports', () => {
  lintSchema(loadSchema());
});

test('committed manifests are valid', () => {
  const dirs = fs.readdirSync(SUITES_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  assert.ok(dirs.length >= 2);
  for (const d of dirs) {
    const { errors, manifest } = loadManifest(path.join(SUITES_DIR, d.name, 'manifest.json'));
    assert.deepEqual(errors, [], d.name);
    assert.equal(manifest.visibility, 'public');
    assert.deepEqual(Object.keys(manifest.arms), ['stock', 'no-isolate', 'mitose', 'mitose-no-probe-cache']);
  }
});

test('a private manifest outside the repository is valid', () => {
  assert.deepEqual(loadManifest(PRIVATE_FILE).errors, []);
});

test('commit: missing, short, not lowercase hex', () => {
  const missing = clone(PUBLIC); delete missing.source.commit;
  assertError(missing, 'source.commit', /is required/);
  const short = clone(PUBLIC); short.source.commit = PUBLIC.source.commit.slice(0, 9);
  assertError(short, 'source.commit', /full 40-character .* \(got 9 characters\)/);
  const upper = clone(PUBLIC); upper.source.commit = PUBLIC.source.commit.toUpperCase();
  assertError(upper, 'source.commit', /full 40-character/);
});

test('unknown keys are errors, at any depth', () => {
  const top = clone(PUBLIC); top.timeout = 100;
  assertError(top, 'timeout', /unknown key \(allowed: .*name.*\)/);
  const nested = clone(PUBLIC); nested.source.branch = 'main';
  assertError(nested, 'source.branch', /unknown key \(allowed: repo, path, commit\)/);
  const inArm = clone(PUBLIC); inArm.arms.mitose.envs = { MITOSE: '1' };
  assertError(inArm, 'arms.mitose.envs', /unknown key \(allowed: description, env, args\)/);
  const inExclude = clone(PUBLIC); inExclude.exclude = [{ files: 'x', reason: 'y', test: 'z' }];
  assertError(inExclude, 'exclude[0].test', /unknown key/);
});

test('required fields and types', () => {
  const noArms = clone(PUBLIC); delete noArms.arms;
  assertError(noArms, 'arms', /is required/);
  const vis = clone(PUBLIC); vis.visibility = 'internal';
  assertError(vis, 'visibility', /must be one of "public", "private"/);
  const ver = clone(PUBLIC); ver.vitest.version = '^5.0.1';
  assertError(ver, 'vitest.version', /exact version/);
  const count = clone(PUBLIC); count.expected.tests = 0;
  assertError(count, 'expected.tests', /at least 1/);
  const reason = clone(PUBLIC); reason.exclude = [{ files: 'src/slow/**' }];
  assertError(reason, 'exclude[0].reason', /is required/);
  const escape = clone(PUBLIC); escape.cwd = '../elsewhere';
  assertError(escape, 'cwd', /relative path without '\.\.'/);
});

test('a private manifest inside the repository is refused', () => {
  const inRepo = path.join(REPO_ROOT, 'suites', 'private-app', 'manifest.json'); // never written
  assertError(clone(PRIVATE), 'visibility', /private manifest must live outside the repository \(found at suites\/private-app\/manifest\.json\)/, inRepo);
});

test('a public manifest pointing at a local path is refused', () => {
  const local = clone(PUBLIC); local.source.path = '/srv/checkouts/date-fns';
  assertError(local, 'source.path', /public suite must not point at a local path/);
  const noRepo = clone(PUBLIC); delete noRepo.source.repo; noRepo.source.path = '/srv/checkouts/date-fns';
  assertError(noRepo, 'source.repo', /is required for a public suite/);
  const inArgs = clone(PUBLIC); inArgs.run.args = ['--config', '/srv/bench/bench.config.ts'];
  assertError(inArgs, 'run.args[1]', /looks like a local path/);
});

test('private manifests: local path required, no repo, no install', () => {
  const repo = clone(PRIVATE); repo.source.repo = 'https://example.com/x.git';
  assertError(repo, 'source.repo', /use source\.path/, PRIVATE_FILE);
  const rel = clone(PRIVATE); rel.source.path = 'checkouts/app';
  assertError(rel, 'source.path', /absolute path or start with ~\//, PRIVATE_FILE);
  const install = clone(PRIVATE); install.packageManager.install = ['install'];
  assertError(install, 'packageManager.install', /never installs into a private checkout/, PRIVATE_FILE);
});

test('bad arms', () => {
  const noStock = clone(PUBLIC); delete noStock.arms.stock;
  assertError(noStock, 'arms', /must contain a "stock" arm/);
  const stockSets = clone(PUBLIC); stockSets.arms.stock.env = { MITOSE: '1' };
  assertError(stockSets, 'arms.stock', /baseline and must not set env or args/);
  const same = clone(PUBLIC); same.arms.copy = { description: 'no difference' };
  assertError(same, 'arms.copy', /must differ from stock/);
  const name = clone(PUBLIC); name.arms['Mitose Fast'] = { env: { MITOSE: '1' } };
  assertError(name, 'arms["Mitose Fast"]', /invalid name .* lowercase letters, digits and dashes/);
  const notString = clone(PUBLIC); notString.arms.mitose.env.MITOSE = 1;
  assertError(notString, 'arms.mitose.env.MITOSE', /expected string, got integer/);
  const notObject = clone(PUBLIC); notObject.arms.mitose = 'MITOSE=1';
  assertError(notObject, 'arms.mitose', /expected object, got string/);
  const workers = clone(PUBLIC); workers.arms.mitose.args = ['--maxWorkers=8'];
  assertError(workers, 'arms.mitose.args[0]', /--maxWorkers is machine-dependent/);
  const token = clone(PUBLIC); token.arms.mitose.args = ['--config', '{pool}'];
  assertError(token, 'arms.mitose.args[1]', /unknown placeholder \{pool\}/);
});

test('env: NODE_ENV, PATH and secret-looking names are refused', () => {
  const nodeEnv = clone(PUBLIC); nodeEnv.run.env.NODE_ENV = 'test';
  assertError(nodeEnv, 'run.env.NODE_ENV', /NODE_ENV unset/);
  const p = clone(PUBLIC); p.arms.mitose.env.PATH = '/usr/bin';
  assertError(p, 'arms.mitose.env.PATH', /harness sets PATH/);
  const secret = clone(PUBLIC); secret.run.env.NPM_TOKEN = 'x';
  assertError(secret, 'run.env.NPM_TOKEN', /looks like a secret/);
});

test('overlay template and file list are checked', () => {
  const noTemplate = clone(PUBLIC); noTemplate.overlay.template = 'missing.config.ts';
  assertError(noTemplate, 'overlay.template', /file not found/);
  fs.writeFileSync(path.join(PRIVATE_DIR, 'no-pool.mts'), 'export default {};\n');
  const noPool = clone(PRIVATE); noPool.overlay.template = 'no-pool.mts';
  assertError(noPool, 'overlay.template', /pool placeholder/, PRIVATE_FILE);
  fs.writeFileSync(path.join(PRIVATE_DIR, 'bad-files.txt'), 'src/a.test.ts\n\nsrc/a.test.ts\n/abs/c.test.ts\n');
  const badFiles = clone(PRIVATE); badFiles.run.files = 'bad-files.txt';
  assertError(badFiles, 'run.files', /line 2 is blank/, PRIVATE_FILE);
  assertError(badFiles, 'run.files', /line 3 repeats line 1/, PRIVATE_FILE);
  assertError(badFiles, 'run.files', /line 4 is an absolute path/, PRIVATE_FILE);
});

test('a tracked private manifest is found', () => {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'suites', 'leak'), { recursive: true });
  const g = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' });
  g('init', '-q');
  fs.writeFileSync(path.join(repo, 'suites', 'leak', 'manifest.json'), JSON.stringify(PRIVATE, null, 2));
  fs.writeFileSync(path.join(repo, 'untracked.json'), JSON.stringify(PRIVATE));
  assert.deepEqual(findTrackedPrivateManifests(repo), []); // nothing in the index yet
  g('add', 'suites/leak/manifest.json');
  assert.deepEqual(findTrackedPrivateManifests(repo), ['suites/leak/manifest.json']);
  assert.deepEqual(findTrackedPrivateManifests(REPO_ROOT), []);
});

test('the CLI prints the file, field path and message, and exits 1', () => {
  const bad = clone(PUBLIC); bad.source.commit = 'a9739fb3e';
  const dir = path.join(tmp, 'cli');
  fs.mkdirSync(dir);
  fs.copyFileSync(path.join(SUITES_DIR, 'date-fns', PUBLIC.overlay.template), path.join(dir, PUBLIC.overlay.template));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(bad));
  const r = spawnSync(process.execPath, [CLI, 'validate', 'manifest.json'], { encoding: 'utf8', env: { ...process.env, INIT_CWD: dir } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^manifest\.json: source\.commit: must be a full 40-character lowercase hex commit SHA \(got 9 characters\)$/m);
});

test('each arm differs from stock exactly as its manifest entry says', () => {
  const environment = { wrapper: ['wrap', '--'], args: ['--maxWorkers=8'], env: { X: '1' } };
  for (const file of [DATE_FNS, path.join(SUITES_DIR, 'tanstack-query', 'manifest.json'), PRIVATE_FILE]) {
    const { manifest: m, dir } = loadManifest(file);
    const opts = { dir, cache: path.join(tmp, 'cache'), tools: { pathPrefix: ['/opt/node/bin'] }, environment };
    const stock = resolveArm(m, 'stock', opts);
    for (const name of Object.keys(m.arms)) {
      const r = resolveArm(m, name, opts);
      assert.equal(r.cwd, stock.cwd);
      const armArgs = (m.arms[name].args ?? []).map((a) => a.replaceAll('{overlay}', r.overlay));
      // Removing the arm's own args (one contiguous run) gives stock's argv back.
      const at = armArgs.length ? r.argv.findIndex((_, i) => armArgs.every((a, j) => r.argv[i + j] === a)) : 0;
      assert.ok(at >= 0, `${m.name}/${name}: arm args not found in argv`);
      assert.deepEqual([...r.argv.slice(0, at), ...r.argv.slice(at + armArgs.length)], stock.argv, `${m.name}/${name}`);
      assert.deepEqual(r.env, { ...stock.env, ...(m.arms[name].env ?? {}) }, `${m.name}/${name}`);
      assert.deepEqual(r.argv.slice(0, 2), ['wrap', '--']);
    }
  }
});

test('overlay templates: placeholders are filled, unknown ones refused', () => {
  const out = fillTemplate("const POOL = '__MITOSE_POOL__'; const S = '__MITOSE_STATE__';", { __MITOSE_POOL__: 'file:///p/pool.mjs', __MITOSE_STATE__: "/s/it's" }, 't.ts');
  assert.match(out, /const POOL = "file:\/\/\/p\/pool\.mjs"; const S = "\/s\/it's";/);
  assert.throws(() => fillTemplate("'__MITOSE_POOL__' '__MITOSE_OTHER__'", { __MITOSE_POOL__: 'x' }, 't.ts'), /__MITOSE_OTHER__ left unfilled/);
});

test('suites/manifest.d.ts names every schema property', () => {
  const dts = fs.readFileSync(path.join(SUITES_DIR, 'manifest.d.ts'), 'utf8');
  const names = new Set();
  const walk = (s) => {
    if (!s || typeof s !== 'object') return;
    for (const [k, v] of Object.entries(s.properties ?? {})) { names.add(k); walk(v); }
    for (const v of Object.values(s.$defs ?? {})) walk(v);
    if (typeof s.additionalProperties === 'object') walk(s.additionalProperties);
    if (s.items) walk(s.items);
  };
  walk(loadSchema());
  const missing = [...names].filter((n) => !new RegExp(`(^|\\s)${n.replace('$', '\\$')}\\??:`, 'm').test(dts));
  assert.deepEqual(missing, []);
});

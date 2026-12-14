// Loading and validating suite manifests: suites/schema.json first, then the rules that need
// context (where the manifest lives, the files it points at, how arms relate to stock).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkSchema, formatPath } from './schema-check.mjs';
import { REPO_ROOT, SCHEMA_PATH, expandHome } from './paths.mjs';

let schemaCache;
export const loadSchema = () => (schemaCache ??= JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8')));

export const POOL_PLACEHOLDER = "'__MITOSE_POOL__'";
export const PLACEHOLDERS = ['__MITOSE_POOL__', '__MITOSE_STATE__', '__MITOSE_CHECKOUT__'];
const ARG_TOKENS = new Set(['overlay']);
// Settings that depend on the machine; the run environment supplies them.
const MACHINE_ARG = /^--(max-?workers|min-?workers)(=|$)/i;
const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|AUTH)/i;
const RESERVED_ENV = { NODE_ENV: 'tests always run with NODE_ENV unset', PATH: 'the harness sets PATH (pinned node and pnpm first)' };
const LOCAL_PATH = /^(\/|~\/)|\/home\/|\/Users\//;

/** Reads a manifest file. Returns { manifest, file, dir, errors }; errors are { path, message }. */
export function loadManifest(file, options = {}) {
  const abs = path.resolve(file);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (e) {
    return { manifest: null, file: abs, dir: path.dirname(abs), errors: [{ path: '(file)', message: e.code === 'ENOENT' ? 'file not found' : `not valid JSON: ${e.message}` }] };
  }
  return { manifest, file: abs, dir: path.dirname(abs), errors: validateManifest(manifest, { ...options, file: abs }) };
}

/**
 * Validates a parsed manifest. `file` is where it lives (for the location rules and for
 * resolving the template and file list); `repoRoot` is the repository private manifests
 * must stay out of.
 */
export function validateManifest(m, { file, repoRoot = REPO_ROOT } = {}) {
  const errors = checkSchema(loadSchema(), m);
  if (typeof m !== 'object' || m === null || Array.isArray(m)) return errors;
  const err = (p, message) => errors.push({ path: formatPath(p), message });
  const dir = file ? path.dirname(file) : null;
  const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
  const src = isObj(m.source) ? m.source : {};

  // Where the code comes from, and where the manifest may live.
  if (m.visibility === 'public') {
    if ('path' in src) err(['source', 'path'], 'a public suite must not point at a local path; use source.repo and source.commit');
    if (!('repo' in src)) err(['source', 'repo'], 'is required for a public suite');
    scanLocalPaths(m, [], err);
    if (isObj(m.packageManager) && !('install' in m.packageManager)) err(['packageManager', 'install'], 'is required for a public suite');
  } else if (m.visibility === 'private') {
    if ('repo' in src) err(['source', 'repo'], 'a private suite is pinned to a local checkout; use source.path, not source.repo');
    if (!('path' in src)) err(['source', 'path'], 'is required for a private suite');
    else if (typeof src.path === 'string' && !path.isAbsolute(expandHome(src.path))) err(['source', 'path'], `must be an absolute path or start with ~/ (got ${JSON.stringify(src.path)})`);
    if (isObj(m.packageManager) && 'install' in m.packageManager) err(['packageManager', 'install'], 'not allowed for a private suite: prepare never installs into a private checkout');
    if (file && isInside(repoRoot, file)) {
      err(['visibility'], `a private manifest must live outside the repository (found at ${path.relative(realpath(repoRoot), realpath(file))}); keep it in a private directory and pass its path`);
    }
  }

  // Arms: "stock" is the baseline; every other arm is its difference from stock.
  if (isObj(m.arms)) {
    if (!('stock' in m.arms)) err(['arms'], 'must contain a "stock" arm (the baseline, setting nothing)');
    for (const [name, arm] of Object.entries(m.arms)) {
      if (!isObj(arm)) continue;
      const sets = Object.keys(arm.env ?? {}).length + (arm.args ?? []).length;
      if (name === 'stock' && sets) err(['arms', 'stock'], 'the stock arm is the baseline and must not set env or args');
      if (name !== 'stock' && !sets) err(['arms', name], 'an arm must differ from stock: set env or args');
      checkArgs(arm.args, ['arms', name, 'args'], err);
      checkEnv(arm.env, ['arms', name, 'env'], err);
    }
  }
  if (isObj(m.run)) {
    checkArgs(m.run.args, ['run', 'args'], err);
    checkEnv(m.run.env, ['run', 'env'], err);
  }

  // Files the manifest points at, relative to its own directory.
  if (dir && isObj(m.overlay) && typeof m.overlay.template === 'string') {
    const t = path.resolve(dir, m.overlay.template);
    let text = null;
    try { text = fs.readFileSync(t, 'utf8'); } catch { err(['overlay', 'template'], `file not found: ${t}`); }
    if (text != null) {
      if (!text.includes(POOL_PLACEHOLDER)) err(['overlay', 'template'], `must contain the pool placeholder ${POOL_PLACEHOLDER} (prepare fills in the pool's location)`);
      if (m.visibility === 'public') {
        const line = text.split('\n').findIndex((l) => /['"`](\/home\/|\/Users\/|~\/)/.test(l));
        if (line >= 0) err(['overlay', 'template'], `line ${line + 1} contains a local user path; public templates get paths only through placeholders`);
      }
    }
  }
  if (dir && isObj(m.run) && typeof m.run.files === 'string') checkFileList(path.resolve(dir, m.run.files), err);

  return errors;
}

function checkArgs(args, p, err) {
  if (!Array.isArray(args)) return;
  args.forEach((a, i) => {
    if (typeof a !== 'string') return;
    if (MACHINE_ARG.test(a)) err([...p, i], `${a.split('=')[0]} is machine-dependent; the run environment supplies it, not the manifest`);
    for (const [, tok] of a.matchAll(/\{([A-Za-z]+)\}/g)) {
      if (!ARG_TOKENS.has(tok)) err([...p, i], `unknown placeholder {${tok}} (known: ${[...ARG_TOKENS].map((t) => `{${t}}`).join(', ')})`);
    }
  });
}

function checkEnv(env, p, err) {
  if (typeof env !== 'object' || env === null) return;
  for (const k of Object.keys(env)) {
    if (k in RESERVED_ENV) err([...p, k], `not allowed: ${RESERVED_ENV[k]}`);
    else if (SECRET_NAME.test(k)) err([...p, k], 'looks like a secret; manifests hold non-secret env only');
  }
}

function scanLocalPaths(v, p, err) {
  if (typeof v === 'string') {
    if (p[0] !== '$schema' && LOCAL_PATH.test(v)) err(p, `looks like a local path (${JSON.stringify(v)}); public manifests must not contain local paths`);
  } else if (Array.isArray(v)) v.forEach((x, i) => scanLocalPaths(x, [...p, i], err));
  else if (typeof v === 'object' && v !== null) for (const [k, x] of Object.entries(v)) scanLocalPaths(x, [...p, k], err);
}

/** Reads a file list: one relative path per line. Returns the entries, or null if unreadable. */
export function readFileList(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function checkFileList(file, err) {
  const lines = readFileList(file);
  if (!lines) return err(['run', 'files'], `file not found: ${file}`);
  if (!lines.length) return err(['run', 'files'], `${file} lists no files`);
  const seen = new Map();
  lines.forEach((l, i) => {
    const where = `${path.basename(file)} line ${i + 1}`;
    if (!l.trim()) err(['run', 'files'], `${where} is blank`);
    else if (l !== l.trim()) err(['run', 'files'], `${where} has leading or trailing spaces`);
    else if (path.isAbsolute(l) || l.startsWith('~')) err(['run', 'files'], `${where} is an absolute path; entries are relative to vitest.root`);
    else if (l.split('/').includes('..')) err(['run', 'files'], `${where} contains '..'`);
    else if (seen.has(l)) err(['run', 'files'], `${where} repeats line ${seen.get(l)}`);
    else seen.set(l, i + 1);
  });
}

function realpath(p) {
  try { return fs.realpathSync(p); } catch {}
  // The file may not exist (an in-memory manifest); resolve its nearest existing parent.
  const parent = path.dirname(p);
  return parent === p ? p : path.join(realpath(parent), path.basename(p));
}

export function isInside(root, p) {
  const rel = path.relative(realpath(root), realpath(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Lists JSON files in the git index of `repoRoot` (tracked or staged) that declare
 * "visibility": "private". Any hit is a failure: private manifests are never committed.
 */
export function findTrackedPrivateManifests(repoRoot = REPO_ROOT) {
  const r = spawnSync('git', ['grep', '--cached', '-l', '-z', '-E', '"visibility"[[:space:]]*:[[:space:]]*"private"', '--', '*.json'], { cwd: repoRoot, encoding: 'utf8' });
  if (r.status === 1) return [];
  if (r.status !== 0) throw new Error(`git grep failed in ${repoRoot}: ${r.stderr.trim()}`);
  return r.stdout.split('\0').filter(Boolean);
}

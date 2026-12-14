// Locations the harness works with: the repository, the cache, the pool, and the node and
// pnpm binaries every command runs with.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SCHEMA_PATH = path.join(REPO_ROOT, 'suites', 'schema.json');
export const SUITES_DIR = path.join(REPO_ROOT, 'suites');
export const DEFAULT_POOL = path.join(REPO_ROOT, 'packages', 'pool', 'src', 'pool.mjs');

export const expandHome = (p) => (p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

/** The harness cache: --cache, else MITOSE_HARNESS_CACHE, else $XDG_CACHE_HOME (or ~/.cache)/mitose-harness. */
export function cacheDir(option) {
  const base = option ?? process.env.MITOSE_HARNESS_CACHE ?? path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'mitose-harness');
  return path.resolve(expandHome(base));
}

/** The Node version the repository pins (.node-version), e.g. "24.22.2". */
export const pinnedNodeVersion = () => fs.readFileSync(path.join(REPO_ROOT, '.node-version'), 'utf8').trim().replace(/^v/, '');

const isExecutable = (p) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } };

/**
 * The pnpm launcher to run: the one next to this process's node if there is one (as in the
 * 13 Dec benchmark, which put that directory first on PATH), else the first on PATH.
 * Version-manager shims are skipped: they choose a tool by the current directory, and a
 * cloned suite's own tool config (e.g. an untrusted mise.toml) can make them fail or pick
 * another version. MITOSE_HARNESS_PNPM overrides the search.
 */
export function findPnpm() {
  if (process.env.MITOSE_HARNESS_PNPM) return process.env.MITOSE_HARNESS_PNPM;
  const dirs = [path.dirname(process.execPath), ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)];
  for (const dir of dirs) {
    const p = path.join(dir, 'pnpm');
    if (!isExecutable(p)) continue;
    let real;
    try { real = fs.realpathSync(p); } catch { continue; }
    if (/^(mise|asdf|rtx|volta|proto)$/.test(path.basename(real)) || /\/(shims)\//.test(p + '/')) continue;
    return p;
  }
  throw new Error('pnpm not found on PATH (version-manager shims are skipped); set MITOSE_HARNESS_PNPM');
}

/**
 * Binaries every command runs with: this process's node, and pnpm, first on PATH.
 * `pinned(version)` is the argv prefix that runs one exact pnpm version: corepack's
 * pnpm@<version> when pnpm is corepack's shim (pnpm refuses `pnpm with` under corepack),
 * else `pnpm with <version>`.
 */
export function tools() {
  const pnpm = findPnpm();
  let real = pnpm;
  try { real = fs.realpathSync(pnpm); } catch {}
  const corepack = /[/\\]corepack[/\\]/.test(real) ? path.join(path.dirname(pnpm), 'corepack') : null;
  return {
    node: process.execPath,
    pnpm,
    via: corepack ? 'corepack' : 'pnpm',
    pinned: (version) => (corepack && isExecutable(corepack) ? [corepack, `pnpm@${version}`] : [pnpm, 'with', version]),
    pathPrefix: [...new Set([path.dirname(process.execPath), path.dirname(pnpm)])],
  };
}

/**
 * The environment `prepare` installs with: inherited (an install may need the caller's
 * proxy or registry settings), NODE_ENV removed, pinned tools first. Runs never use it;
 * they start from cleanEnv() in env.mjs.
 * @param {{ pathPrefix: string[] }} t the tools
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
export function baseEnv(t, extra = {}) {
  const env = { ...process.env, PATH: [...t.pathPrefix, process.env.PATH ?? ''].join(path.delimiter), ...extra };
  delete env.NODE_ENV;
  // pnpm passes these to scripts it runs; drop the ones from `pnpm harness` itself.
  for (const k of Object.keys(env)) if (/^(npm_|PNPM_SCRIPT_SRC_DIR$)/.test(k)) delete env[k];
  return env;
}

/**
 * Where a suite's pieces are on this machine.
 * @param {object} m the manifest
 * @param {{ dir: string, cache: string }} where the manifest's directory and the harness cache
 * @returns {{ checkout: string, state: string, cwd: string, vitestRoot: string, overlay: string, template: string, fileList: string | null }}
 */
export function suitePaths(m, { dir, cache }) {
  const checkout = m.visibility === 'public'
    ? path.join(cache, 'checkouts', `${m.name}@${m.source.commit.slice(0, 12)}`)
    : path.resolve(expandHome(m.source.path));
  return {
    checkout,
    state: path.join(cache, 'state', m.name),
    cwd: path.resolve(checkout, m.cwd),
    vitestRoot: path.resolve(checkout, m.vitest.root ?? m.cwd),
    overlay: path.resolve(checkout, m.overlay.target),
    template: path.resolve(dir, m.overlay.template),
    fileList: m.run.files ? path.resolve(dir, m.run.files) : null,
  };
}

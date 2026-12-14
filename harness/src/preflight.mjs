// Checks, before anything runs, that a suite is prepared exactly as `prepare` would leave it
// now. Read-only: it never fixes anything, and each problem says what to do next.
import fs from 'node:fs';
import path from 'node:path';
import { git, installedVitest, overlayText, pinnedPnpmVersion } from './prepare.mjs';
import { pinnedNodeVersion, suitePaths } from './paths.mjs';

/**
 * @param {{ manifest: object, dir: string, file: string }} loaded
 * @param {{ cache: string, pool: string, tools: object, env: Record<string, string> }} options
 *   `env` is the clean base environment the pinned pnpm is asked for its version in
 * @returns {string[]} problems; empty when the suite is ready to run
 */
export function preflight({ manifest: m, dir, file }, { cache, pool, tools, env }) {
  const p = suitePaths(m, { dir, cache });
  const again = `run: pnpm harness prepare ${file}`;
  const problems = [];

  const nodeWant = pinnedNodeVersion();
  if (process.versions.node !== nodeWant) problems.push(`node ${process.versions.node} runs the harness, the repository pins ${nodeWant}; switch Node and rerun`);
  const missing = ['mitose_fork.node', 'rebirth.so'].filter((f) => !fs.existsSync(path.join(path.dirname(pool), '..', 'build', f)));
  if (missing.length) problems.push(`the pool is not built (missing build/${missing.join(', build/')}); run: pnpm build`);

  if (!fs.existsSync(path.join(p.state, 'prepared.json'))) return [...problems, `${m.name} has not been prepared in ${cache}; ${again}`];
  if (!fs.existsSync(p.checkout)) return [...problems, `the checkout ${p.checkout} is missing; ${again}`];

  const head = git(['rev-parse', 'HEAD'], p.checkout).out;
  if (head !== m.source.commit) problems.push(`the checkout is at ${head || '(no commit)'}, the manifest pins ${m.source.commit}; ${m.visibility === 'public' ? `${again} --fresh` : 'check out the pinned commit'}`);
  const dirty = git(['status', '--porcelain', '--untracked-files=no'], p.checkout).out;
  if (dirty) problems.push(`${dirty.split('\n').length} tracked files are modified in the checkout; ${m.visibility === 'public' ? `${again} --fresh` : 'restore them'}`);

  let want = null;
  try { want = overlayText(p, pool); } catch (e) { problems.push(`overlay template: ${e.message}`); }
  const have = fs.existsSync(p.overlay) ? fs.readFileSync(p.overlay, 'utf8') : null;
  if (want != null && have !== want) problems.push(`the overlay ${have == null ? 'is missing' : 'is out of date (the template, the pool path or the harness changed)'}; ${again}`);

  const vitest = installedVitest(p.vitestRoot, p.checkout);
  if (vitest?.version !== m.vitest.version) problems.push(`Vitest ${vitest?.version ?? '(not installed)'} is installed, the manifest pins ${m.vitest.version}; ${again}`);

  const pnpm = pinnedPnpmVersion(tools, m.packageManager.version, p.cwd, env);
  if (pnpm !== m.packageManager.version) problems.push(`the pinned pnpm launcher (${tools.pinned(m.packageManager.version).join(' ')}) answered ${pnpm ?? 'nothing'}, the manifest pins ${m.packageManager.version}; ${again}`);
  return problems;
}

/**
 * Whether the checkout's tracked files are still unmodified (checked again after a plan).
 * @returns {boolean}
 */
export function checkoutClean({ manifest: m, dir }, { cache }) {
  const r = git(['status', '--porcelain', '--untracked-files=no'], suitePaths(m, { dir, cache }).checkout);
  return r.ok && r.out === '';
}

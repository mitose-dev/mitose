// Run specs: the exact command, directory, environment, versions and config files of an
// arm, in a canonical form with a hash. `resolve` prints them, `run` runs them, and the
// harness checks that each arm's spec differs from stock's exactly as the manifest says.
import { createHash } from 'node:crypto';
import { RUN_ENV, cleanEnv } from './env.mjs';
import { readFileList } from './manifest.mjs';
import { suitePaths } from './paths.mjs';

/**
 * @typedef {{ wrapper: string[], workers: number, env: Record<string, string> }} RunEnvironment
 *   The machine-dependent part of a run; a manifest never sets it.
 * @typedef {{ cwd: string, argv: string[], env: Record<string, string>,
 *   versions: { node: string, pnpm: string, vitest: string },
 *   files: { overlay: string | null, reporter: string } }} RunSpec
 *   `files` holds sha256 digests of the overlay (null if not written yet) and the harness reporter.
 */

/** Arguments the harness adds to every arm. `--no-cache`: see DESIGN.md, "Cache policy". */
export const harnessArgs = (reporter) => ['--reporter=default', `--reporter=${reporter}`, '--no-cache'];

/**
 * Builds the canonical run spec of one arm.
 * @param {object} m the manifest
 * @param {string} armName
 * @param {{ dir: string, cache: string, tools: { pathPrefix: string[], pinned: (v: string) => string[] },
 *   nodeVersion: string, environment: RunEnvironment, callerEnv: Record<string, string | undefined>,
 *   reporter: string, digests: { overlay: string | null, reporter: string } }} ctx
 * @returns {RunSpec}
 */
export function buildSpec(m, armName, ctx) {
  const arm = m.arms[armName];
  if (!arm) throw new Error(`unknown arm "${armName}" (arms: ${Object.keys(m.arms).join(', ')})`);
  const p = suitePaths(m, ctx);
  const expand = (a) => a.replaceAll('{overlay}', p.overlay);
  // The run command's own `pnpm` is the manifest's exact version (DESIGN.md, "Tools").
  const [first, ...rest] = m.run.command;
  const command = first === 'pnpm' ? [...ctx.tools.pinned(m.packageManager.version), ...rest] : m.run.command;
  const argv = [
    ...ctx.environment.wrapper,
    ...command,
    ...(m.run.projects ?? []).flatMap((x) => ['--project', x]),
    ...(m.run.args ?? []).map(expand),
    ...(m.exclude ?? []).flatMap((e) => ['--exclude', e.files]),
    ...(arm.args ?? []).map(expand),
    ...harnessArgs(ctx.reporter),
    `--maxWorkers=${ctx.environment.workers}`,
    ...(p.fileList ? readFileList(p.fileList) ?? [] : []),
  ];
  const env = { ...cleanEnv(ctx.callerEnv, ctx.tools.pathPrefix), ...RUN_ENV, ...(m.run.env ?? {}), ...(arm.env ?? {}), ...ctx.environment.env };
  return {
    cwd: p.cwd,
    argv,
    env: sortKeys(env),
    versions: { node: ctx.nodeVersion, pnpm: m.packageManager.version, vitest: m.vitest.version },
    files: { ...ctx.digests },
  };
}

/**
 * How an arm should differ from stock, from its manifest entry ({overlay} expanded).
 * @param {object} m the manifest
 * @param {string} armName
 * @param {{ dir: string, cache: string }} where the manifest's directory and the harness cache
 * @returns {{ env: Record<string, string>, args: string[] }}
 */
export function expectedDifference(m, armName, { dir, cache }) {
  const overlay = suitePaths(m, { dir, cache }).overlay;
  const arm = m.arms[armName];
  return { env: { ...(arm.env ?? {}) }, args: (arm.args ?? []).map((a) => a.replaceAll('{overlay}', overlay)) };
}

const sortKeys = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/**
 * JSON with object keys sorted at every depth, so equal specs give equal text.
 * @param {unknown} v
 * @returns {string}
 */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.entries(sortKeys(v)).map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(',')}}`;
  return JSON.stringify(v);
}

/**
 * The spec's identity: sha256 of its canonical JSON, as hex.
 * @param {RunSpec} spec
 * @returns {string}
 */
export const specHash = (spec) => createHash('sha256').update(canonicalJson(spec)).digest('hex');

/**
 * Lists every way `spec` differs from `stock` beyond `expected` (the arm's manifest entry).
 * The arm's env must add or change exactly the expected keys and remove none; its argv must
 * be stock's with exactly the expected args inserted as one block; everything else is equal.
 * @param {RunSpec} stock
 * @param {RunSpec} spec
 * @param {{ env: Record<string, string>, args: string[] }} expected
 * @returns {string[]} problems, empty when the arm differs exactly as expected
 */
export function checkArmDiff(stock, spec, expected) {
  const problems = [];
  if (spec.cwd !== stock.cwd) problems.push(`cwd is ${spec.cwd}, stock's is ${stock.cwd}`);
  for (const k of ['versions', 'files']) {
    if (canonicalJson(spec[k]) !== canonicalJson(stock[k])) problems.push(`${k} differ from stock's: ${canonicalJson(spec[k])} vs ${canonicalJson(stock[k])}`);
  }
  for (const k of new Set([...Object.keys(stock.env), ...Object.keys(spec.env), ...Object.keys(expected.env)])) {
    const want = k in expected.env ? expected.env[k] : stock.env[k];
    if (spec.env[k] !== want) problems.push(`env ${k} is ${show(spec.env[k])}, expected ${show(want)}`);
  }
  if (!isStockWithInserted(stock.argv, spec.argv, expected.args)) {
    problems.push(`argv is not stock's with ${expected.args.length ? `"${expected.args.join(' ')}" inserted` : 'nothing changed'}`);
  }
  return problems;
}

const show = (v) => (v === undefined ? '(unset)' : JSON.stringify(v));

function isStockWithInserted(stock, argv, args) {
  if (argv.length !== stock.length + args.length) return false;
  for (let i = 0; i <= stock.length; i++) {
    if (args.every((a, j) => argv[i + j] === a) && [...argv.slice(0, i), ...argv.slice(i + args.length)].every((a, j) => a === stock[j])) return true;
  }
  return false;
}

/**
 * Replaces the per-run tokens with real paths, giving what the runner starts.
 * @param {RunSpec} spec
 * @param {{ run: string, state: string }} dirs
 * @returns {{ cwd: string, argv: string[], env: Record<string, string> }}
 */
export function materialize(spec, { run, state }) {
  const fill = (s) => s.replaceAll('{run}', run).replaceAll('{state}', state);
  return {
    cwd: spec.cwd,
    argv: spec.argv.map(fill),
    env: Object.fromEntries(Object.entries(spec.env).map(([k, v]) => [k, fill(v)])),
  };
}

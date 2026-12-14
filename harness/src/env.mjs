// The environment every run starts from. It is built from nothing, not copied from the
// caller: a stray `export MITOSE=1`, `CI=1` or `VITEST_MAX_WORKERS=2` in the calling shell
// would otherwise change what an arm runs. See harness/DESIGN.md, "Arm isolation".
import path from 'node:path';

/** Host settings taken from the caller when set: where tools keep their files, locale, time zone. */
export const HOST_VARS = ['HOME', 'USER', 'LOGNAME', 'LANG', 'TZ', 'TMPDIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'COREPACK_HOME'];
const isHostVar = (k) => HOST_VARS.includes(k) || /^LC_[A-Z]+$/.test(k);

/**
 * Set by the harness for every run, whatever the caller's shell says:
 *   COREPACK_ENABLE_AUTO_PIN=0         corepack must not write a packageManager field into the suite
 *   COREPACK_ENABLE_DOWNLOAD_PROMPT=0  never wait on a prompt
 *   UPDATE_SNAPSHOT=none               a run never writes snapshots into the checkout
 */
export const FIXED_ENV = Object.freeze({
  COREPACK_ENABLE_AUTO_PIN: '0',
  COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  UPDATE_SNAPSHOT: 'none',
});

/**
 * Per-run files, written with tokens: `{run}` is the run's own directory, `{state}` the
 * arm's Mitose state directory. The run spec keeps the tokens, so every run of an arm has
 * the same spec; the runner replaces them just before it starts the command.
 */
export const RUN_ENV = Object.freeze({
  MITOSE_STATS: '{run}/mitose-stats.json',
  MITOSE_HARNESS_REPORT: '{run}/report.json',
  MITOSE_HARNESS_STATE: '{state}',
});

/** What `prepare` writes for the overlay's '__MITOSE_STATE__': the arm's state directory, read at run time. */
export const STATE_EXPRESSION = 'process.env.MITOSE_HARNESS_STATE';

/** Env names that neither a manifest nor --env may set, with the reason. */
export const RESERVED_ENV = Object.freeze({
  NODE_ENV: 'tests always run with NODE_ENV unset',
  PATH: 'the harness sets PATH (pinned node and pnpm first)',
  ...Object.fromEntries([...Object.keys(FIXED_ENV), ...Object.keys(RUN_ENV)].map((k) => [k, 'the harness sets it for every run'])),
});

/**
 * PATH after the pinned tools: the standard system directories, not the caller's PATH, which
 * depends on how the harness was started (`pnpm harness` adds the repository's
 * node_modules/.bin) and may hold version-manager shims.
 */
export const SYSTEM_PATH = ['/usr/local/bin', '/usr/bin', '/bin'];

/**
 * The base environment of a run: the host settings found in `caller`, PATH (the pinned
 * tools, then SYSTEM_PATH), and FIXED_ENV. Nothing else from `caller` survives.
 * @param {Record<string, string | undefined>} caller the caller's environment (process.env)
 * @param {string[]} pathPrefix directories to put first on PATH
 * @returns {Record<string, string>}
 */
export function cleanEnv(caller, pathPrefix) {
  const env = {};
  for (const [k, v] of Object.entries(caller)) if (v !== undefined && isHostVar(k)) env[k] = v;
  env.PATH = [...pathPrefix, ...SYSTEM_PATH].join(path.delimiter);
  return { ...env, ...FIXED_ENV };
}

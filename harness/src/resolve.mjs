// Printing run specs for `pnpm harness resolve`: exactly what `run` starts, without running it.

const q = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

// A shell word for a spec value: the per-run tokens become shell variables.
const word = (s) => s.split(/(\{run\}|\{state\})/).filter(Boolean)
  .map((part) => (part === '{run}' ? '"$RUN_DIR"' : part === '{state}' ? '"$STATE_DIR"' : q(part))).join('');

const shownArgv = (argv, files, elide) => (elide && files ? [...argv.slice(0, -files).map(word), `<${files} files>`] : argv.map(word));

/**
 * One shell line that runs the spec as `run` does: in an empty environment (env -i) with
 * exactly the spec's variables, and fresh directories for the per-run tokens.
 * @param {import('./spec.mjs').RunSpec} spec
 * @param {{ files?: number, elide?: boolean }} [options] `files`: how many trailing argv entries are test files
 * @returns {string}
 */
export function shellLine(spec, { files = 0, elide = false } = {}) {
  const env = Object.entries(spec.env).map(([k, v]) => `${k}=${word(v)}`);
  return `RUN_DIR=$(mktemp -d) STATE_DIR=$(mktemp -d); cd ${q(spec.cwd)} && env -i ${env.join(' ')} ${shownArgv(spec.argv, files, elide).join(' ')}`;
}

/**
 * The human-readable form of one arm's spec.
 * @param {{ suite: string, arm: string, spec: import('./spec.mjs').RunSpec, hash: string,
 *   expected: { env: Record<string, string>, args: string[] }, files: number }} r
 * @param {{ elide?: boolean }} [options]
 * @returns {string}
 */
export function describe({ suite, arm, spec, hash, expected, files }, { elide = false } = {}) {
  const diff = [
    ...Object.entries(expected.env).map(([k, v]) => `env ${k}=${v}`),
    ...(expected.args.length ? [`args ${expected.args.join(' ')}`] : []),
  ];
  return [
    `${suite} / ${arm}`,
    `  spec     ${hash}`,
    `  cwd      ${spec.cwd}`,
    `  env      ${Object.entries(spec.env).map(([k, v]) => `${k}=${v}`).join('\n           ')}`,
    `  command  ${shownArgv(spec.argv, files, elide).join(' ')}`,
    `  versions node ${spec.versions.node}, pnpm ${spec.versions.pnpm}, vitest ${spec.versions.vitest}`,
    `  files    overlay ${spec.files.overlay ?? '(not written yet: run prepare)'}, reporter ${spec.files.reporter}`,
    `  vs stock ${diff.join('; ') || '(baseline)'}`,
    `  shell    ${shellLine(spec, { files, elide })}`,
  ].join('\n');
}

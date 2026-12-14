// Turns a manifest and an arm into the exact command, directory and environment, without
// running anything.
import path from 'node:path';
import { expandHome } from './paths.mjs';
import { readFileList } from './manifest.mjs';

/** Where a suite's pieces are on this machine. */
export function suitePaths(m, { dir, cache }) {
  const checkout = m.visibility === 'public'
    ? path.join(cache, 'checkouts', `${m.name}@${m.source.commit.slice(0, 12)}`)
    : path.resolve(expandHome(m.source.path));
  const state = path.join(cache, 'state', m.name);
  return {
    checkout,
    state,
    poolManifest: path.join(state, 'mitose-manifest.json'),
    cwd: path.resolve(checkout, m.cwd),
    vitestRoot: path.resolve(checkout, m.vitest.root ?? m.cwd),
    overlay: path.resolve(checkout, m.overlay.target),
    template: path.resolve(dir, m.overlay.template),
    fileList: m.run.files ? path.resolve(dir, m.run.files) : null,
  };
}

export const EMPTY_ENVIRONMENT = Object.freeze({ wrapper: [], args: [], env: {} });

/**
 * Resolves one arm. `environment` is the machine-dependent part (command wrapper, extra
 * args such as a worker count, extra env); a manifest never sets it.
 */
export function resolveArm(m, armName, { dir, cache, tools, environment = EMPTY_ENVIRONMENT }) {
  const arm = m.arms[armName];
  if (!arm) throw new Error(`unknown arm "${armName}" (arms: ${Object.keys(m.arms).join(', ')})`);
  const p = suitePaths(m, { dir, cache });
  const expand = (a) => a.replaceAll('{overlay}', p.overlay);
  const files = p.fileList ? readFileList(p.fileList) ?? [] : [];

  const argv = [
    ...environment.wrapper,
    ...m.run.command,
    ...(m.run.projects ?? []).flatMap((x) => ['--project', x]),
    ...(m.run.args ?? []).map(expand),
    ...(m.exclude ?? []).flatMap((e) => ['--exclude', e.files]),
    ...(arm.args ?? []).map(expand),
    ...environment.args,
    ...files,
  ];
  const env = { ...(m.run.env ?? {}), ...(arm.env ?? {}), ...environment.env };
  return {
    suite: m.name,
    visibility: m.visibility,
    arm: armName,
    cwd: p.cwd,
    argv,
    env,
    unset: ['NODE_ENV'],
    pathPrefix: tools.pathPrefix,
    fileCount: files.length,
    differsFromStock: { env: { ...(arm.env ?? {}) }, args: (arm.args ?? []).map(expand) },
    environment,
    overlay: p.overlay,
    poolManifest: p.poolManifest,
  };
}

const q = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** One shell line that runs the resolved command. `elide` replaces the file list with a count. */
export function shellLine(r, { elide = false } = {}) {
  const argv = elide && r.fileCount ? [...r.argv.slice(0, -r.fileCount).map(q), `<${r.fileCount} files>`] : r.argv.map(q);
  const env = [
    ...r.unset.map((k) => `-u ${k}`),
    `PATH=${r.pathPrefix.map(q).join(':')}:"$PATH"`,
    ...Object.entries(r.env).map(([k, v]) => `${k}=${q(v)}`),
  ];
  return `cd ${q(r.cwd)} && env ${env.join(' ')} ${argv.join(' ')}`;
}

export function describe(r, { elide = false } = {}) {
  const diff = [
    ...Object.entries(r.differsFromStock.env).map(([k, v]) => `env ${k}=${v}`),
    ...(r.differsFromStock.args.length ? [`args ${r.differsFromStock.args.join(' ')}`] : []),
  ];
  const argv = elide && r.fileCount ? [...r.argv.slice(0, -r.fileCount).map(q), `<${r.fileCount} files>`] : r.argv.map(q);
  return [
    `${r.suite} / ${r.arm}`,
    `  cwd      ${r.cwd}`,
    `  env      ${Object.entries(r.env).map(([k, v]) => `${k}=${v}`).join(' ') || '(none)'}`,
    `  unset    ${r.unset.join(' ')}`,
    `  PATH     ${r.pathPrefix.join(':')}:$PATH`,
    `  command  ${argv.join(' ')}`,
    `  vs stock ${diff.join('; ') || '(baseline)'}`,
    `  shell    ${shellLine(r, { elide })}`,
  ].join('\n');
}

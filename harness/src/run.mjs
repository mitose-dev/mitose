// `pnpm harness run`: executes a plan and writes the run directory (DESIGN.md, "Output").
//
//   <out>/run.json             the plan, written before the first run, never changed
//   <out>/runs/NNN/record.json one record per run, written when the run ends
//   <out>/runs/NNN/...         output.log, report.json, mitose-stats.json
//   <out>/state/<arm>/         the arm's Mitose state, kept across that arm's runs
//   <out>/end.json             written last; a directory without it is partial
import fs from 'node:fs';
import path from 'node:path';
import { execute } from './execute.mjs';
import { hostInfo, hostSample } from './host.mjs';
import { isInside } from './manifest.mjs';
import { REPO_ROOT } from './paths.mjs';
import { git } from './prepare.mjs';
import { materialize } from './spec.mjs';
import { summarize } from './summary.mjs';
import { countReport, judge } from './verdict.mjs';

/**
 * The run directory: `out` if given, else <cache>/results/<suite>/<UTC time>. Never inside
 * the repository: results are not committed.
 * @param {string | undefined} out
 * @param {string} cache
 * @param {string} suite
 * @param {Date} [now]
 * @returns {string}
 */
export function resultsDir(out, cache, suite, now = new Date()) {
  const dir = out ? path.resolve(out) : path.join(cache, 'results', suite, now.toISOString().replace(/\.\d+Z$/, 'Z').replaceAll(':', ''));
  if (isInside(REPO_ROOT, dir)) throw new Error(`results must not be written inside the repository (${dir}); pass --out with a directory outside it, or leave --out out to use the harness cache`);
  return dir;
}

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};
// Written whole or not at all: a reader never sees half a record.
function writeJson(file, value) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(`${file}.tmp`, file);
}
const seconds = (ms) => (ms == null ? '-' : `${(ms / 1000).toFixed(2)} s`);

/**
 * The plan as printed before anything runs (and by --plan). Names no file or test.
 * @param {{ suite: string, arms: string[], specs: Record<string, { hash: string, expected: { env: object, args: string[] } }>,
 *   runs: import('./plan.mjs').PlannedRun[], seed: number, warmups: number, rounds: number,
 *   environment: import('./spec.mjs').RunEnvironment, timeoutMs: number, out: string }} p
 * @returns {string}
 */
export function formatPlan(p) {
  const width = Math.max(...p.arms.map((a) => a.length));
  const diff = ({ env, args }) => [...Object.entries(env).map(([k, v]) => `env ${k}=${v}`), ...(args.length ? [`args ${args.join(' ')}`] : [])].join('; ') || '(baseline)';
  const rounds = [];
  for (const phase of ['warmup', 'measure']) {
    const byRound = Map.groupBy(p.runs.filter((r) => r.phase === phase), (r) => r.round);
    for (const [round, runs] of byRound) rounds.push(`    ${phase === 'warmup' ? 'warm-up' : 'round  '} ${String(round).padStart(2)}  ${runs.map((r) => r.arm).join(', ')}`);
  }
  return [
    `plan ${p.suite}: ${p.arms.length} arm${p.arms.length === 1 ? '' : 's'} x (${p.warmups} warm-up + ${p.rounds} measured) rounds = ${p.runs.length} runs, seed ${p.seed}`,
    `  workers ${p.environment.workers}; wrapper ${p.environment.wrapper.join(' ') || '(none)'}; env ${Object.entries(p.environment.env).map(([k, v]) => `${k}=${v}`).join(' ') || '(none)'}; timeout ${p.timeoutMs / 1000} s per run`,
    '  arms (spec hash, difference from stock)',
    ...p.arms.map((a) => `    ${a.padEnd(width)}  ${p.specs[a].hash.slice(0, 12)}  ${diff(p.specs[a].expected)}`),
    '  order',
    ...rounds,
    `  out ${p.out}`,
  ].join('\n');
}

/**
 * Runs every planned run in order and writes the run directory. Ctrl-C (or SIGTERM, SIGHUP)
 * kills the current run's process group, records that run as interrupted, and ends the plan
 * as partial; a second one exits at once.
 * @param {object} ctx
 * @param {{ manifest: object, file: string }} ctx.loaded
 * @param {Record<string, { spec: import('./spec.mjs').RunSpec, hash: string, expected: object }>} ctx.specs
 * @param {import('./plan.mjs').PlannedRun[]} ctx.runs
 * @param {object} ctx.planRecord fields of run.json beyond what runPlan adds
 * @param {string} ctx.out
 * @param {number} ctx.timeoutMs
 * @param {() => boolean} ctx.checkoutClean
 * @param {(line: string) => void} ctx.log
 * @returns {Promise<{ status: 'complete' | 'interrupted', records: object[] }>}
 */
export async function runPlan({ loaded, specs, runs, planRecord, out, timeoutMs, checkoutClean, log }) {
  const m = loaded.manifest;
  fs.mkdirSync(out, { recursive: true });
  if (fs.readdirSync(out).length) throw new Error(`${out} is not empty; a run directory is never reused, choose a new --out`);
  const width = Math.max(3, String(runs.length).length);
  const dirOf = (r) => path.join('runs', String(r.index).padStart(width, '0'));
  const head = git(['rev-parse', 'HEAD'], REPO_ROOT);
  writeJson(path.join(out, 'run.json'), {
    schemaVersion: 0,
    createdAt: new Date().toISOString(),
    harness: { commit: head.ok ? head.out : null, dirty: git(['status', '--porcelain'], REPO_ROOT).out !== '' },
    ...planRecord,
    host: hostInfo(),
    runs: runs.map((r) => ({ ...r, dir: dirOf(r) })),
  });

  const abort = new AbortController();
  const onSignal = (sig) => {
    if (abort.signal.aborted) process.exit(130);
    log(`\n${sig}: stopping after the current run is killed and recorded (again to exit at once)`);
    abort.abort(sig);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const s of signals) process.on(s, onSignal);

  const records = [];
  try {
    for (const r of runs) {
      if (abort.signal.aborted) break;
      const { spec, hash } = specs[r.arm];
      const dir = path.join(out, dirOf(r));
      fs.mkdirSync(dir, { recursive: true });
      const cmd = materialize(spec, { run: dir, state: path.join(out, 'state', r.arm) });
      const before = hostSample();
      const startedAt = new Date().toISOString();
      const res = await execute(cmd, { logFile: path.join(dir, 'output.log'), timeoutMs, signal: abort.signal });
      const after = hostSample();
      const report = readJson(path.join(dir, 'report.json'));
      const stats = readJson(path.join(dir, 'mitose-stats.json'));
      const { verdict, reasons } = res.interrupted
        ? { verdict: 'interrupted', reasons: [`interrupted by ${abort.signal.reason}; the process group was killed`] }
        : judge({ ...res, timeoutMs, report, stats, expected: m.expected, versions: spec.versions, mitose: spec.env.MITOSE === '1' });
      const record = {
        schemaVersion: 0,
        ...r,
        dir: dirOf(r),
        specHash: hash,
        startedAt,
        wallMs: res.wallMs,
        exit: res.exit,
        timedOut: res.timedOut,
        lingerMs: res.lingerMs,
        leftover: res.leftover,
        host: { before, after },
        report: report && { reason: report.reason, durationMs: report.durationMs, versions: report.versions, ...countReport(report) },
        mitose: stats && {
          forks: stats.forks,
          zygotes: stats.zygotes,
          forkModes: [...new Set(Object.values(stats.forkMode ?? {}))],
          warmCache: Object.values(stats.warmCache ?? {}),
        },
        verdict,
        reasons,
        files: { log: 'output.log', report: report ? 'report.json' : null, stats: stats ? 'mitose-stats.json' : null },
      };
      writeJson(path.join(dir, 'record.json'), record);
      records.push(record);
      const tests = record.report ? `${record.report.tests} tests` : 'no report';
      log(`  [${String(r.index).padStart(String(runs.length).length)}/${runs.length}] ${r.phase === 'warmup' ? 'warm-up' : 'measure'} ${String(r.round).padStart(2)}  ${r.arm.padEnd(24)} ${verdict.padEnd(11)} ${seconds(res.wallMs).padStart(8)}  ${tests}${reasons.length ? `; ${reasons.join('; ')}` : ''}`);
    }
  } finally {
    for (const s of signals) process.off(s, onSignal);
  }

  const status = abort.signal.aborted ? 'interrupted' : 'complete';
  const count = (v) => records.filter((x) => x.verdict === v).length;
  const clean = checkoutClean();
  writeJson(path.join(out, 'end.json'), {
    schemaVersion: 0,
    status,
    endedAt: new Date().toISOString(),
    runs: { planned: runs.length, recorded: records.length, passed: count('passed'), failed: count('failed'), interrupted: count('interrupted') },
    checkoutClean: clean,
  });

  const arms = [...new Set(runs.map((r) => r.arm))];
  const rows = summarize(records, arms);
  const w = Math.max(3, ...arms.map((a) => a.length));
  log(`\n${status === 'complete' ? 'done' : 'PARTIAL (interrupted)'}: ${records.length}/${runs.length} runs, ${count('passed')} passed, ${count('failed')} failed${clean ? '' : '; the checkout\'s tracked files changed during the plan'}`);
  log(`  ${'arm'.padEnd(w)}  measured  passed    median       min       max`);
  for (const s of rows) log(`  ${s.arm.padEnd(w)}  ${String(s.runs).padStart(8)}  ${String(s.passed).padStart(6)}  ${seconds(s.medianMs).padStart(8)}  ${seconds(s.minMs).padStart(8)}  ${seconds(s.maxMs).padStart(8)}`);
  log(`  records: ${out}`);
  return { status, records, checkoutClean: clean };
}

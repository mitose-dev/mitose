// The verdict of one run: passed only if Vitest, the harness reporter and (for Mitose arms)
// the pool's stats all agree that every expected test ran and nothing went wrong
// (DESIGN.md, "Verdict"). Reasons give counts, never file or test names, so they are safe
// to print for a private suite.

/** The fork mode a Mitose arm must report: the pool's default on Linux. */
export const EXPECTED_FORK_MODE = 'rebirth';

const OK_STATES = new Set(['passed', 'skipped']);

const countBy = (items) => {
  const c = {};
  for (const s of items) c[s] = (c[s] ?? 0) + 1;
  return c;
};
const describeCounts = (c) => Object.entries(c).sort().map(([s, n]) => `${s} ${n}`).join(', ');

/**
 * Counts of a harness report (harness/src/reporter.mjs): files and tests by state.
 * @param {{ modules: { state: string, tests: { state: string }[] }[], unhandledErrors: string[] }} report
 * @returns {{ files: number, tests: number, fileStates: Record<string, number>, testStates: Record<string, number>, unhandledErrors: number }}
 */
export function countReport(report) {
  const tests = report.modules.flatMap((m) => m.tests.map((t) => t.state));
  return {
    files: report.modules.length,
    tests: tests.length,
    fileStates: countBy(report.modules.map((m) => m.state)),
    testStates: countBy(tests),
    unhandledErrors: report.unhandledErrors.length,
  };
}

/**
 * Judges one finished run.
 * @param {object} run
 * @param {{ code: number | null, signal: string | null, error?: string }} run.exit
 * @param {boolean} run.timedOut
 * @param {number} run.timeoutMs
 * @param {number} run.leftover processes still alive after the grace period
 * @param {object | null} run.report the harness report, or null if none was written
 * @param {object | null} run.stats the pool's MITOSE_STATS, or null if none was written
 * @param {{ tests: number, files?: number }} run.expected the manifest's counts
 * @param {{ node: string, pnpm: string, vitest: string }} run.versions what the spec pins
 * @param {boolean} run.mitose whether the arm runs the Mitose pool (MITOSE=1 in its env)
 * @returns {{ verdict: 'passed' | 'failed', reasons: string[] }}
 */
export function judge({ exit, timedOut, timeoutMs, leftover, report, stats, expected, versions, mitose }) {
  const reasons = [];
  if (exit.error) reasons.push(`the command did not start: ${exit.error}`);
  if (timedOut) reasons.push(`timed out after ${timeoutMs / 1000} s; the process group was killed`);
  else if (exit.signal) reasons.push(`killed by ${exit.signal}`);
  else if (exit.code !== 0 && !exit.error) reasons.push(`exit code ${exit.code}`);
  if (leftover > 0) reasons.push(`${leftover} process${leftover === 1 ? '' : 'es'} outlived the run and were killed`);

  if (!report) reasons.push('the harness reporter wrote no report (Vitest did not reach the end of the run)');
  else {
    const c = countReport(report);
    if (c.unhandledErrors) reasons.push(`${c.unhandledErrors} unhandled error${c.unhandledErrors === 1 ? '' : 's'}`);
    if (report.reason !== 'passed') reasons.push(`Vitest ended the run as "${report.reason}"`);
    const badFiles = Object.fromEntries(Object.entries(c.fileStates).filter(([s]) => !OK_STATES.has(s)));
    const nBadFiles = Object.values(badFiles).reduce((a, b) => a + b, 0);
    if (nBadFiles) reasons.push(`${nBadFiles} file${nBadFiles === 1 ? '' : 's'} neither passed nor skipped (${describeCounts(badFiles)})`);
    const badTests = Object.fromEntries(Object.entries(c.testStates).filter(([s]) => !OK_STATES.has(s)));
    const nBadTests = Object.values(badTests).reduce((a, b) => a + b, 0);
    if (nBadTests) reasons.push(`${nBadTests} test${nBadTests === 1 ? '' : 's'} neither passed nor skipped (${describeCounts(badTests)})`);
    if (c.tests !== expected.tests) reasons.push(`${c.tests} tests, the manifest expects ${expected.tests}`);
    if (expected.files != null && c.files !== expected.files) reasons.push(`${c.files} files, the manifest expects ${expected.files}`);
    for (const [tool, want] of Object.entries(versions)) {
      const got = report.versions?.[tool];
      if (got !== want) reasons.push(`${tool} ${got ?? '(unknown)'} ran, the spec pins ${want}`);
    }
    if (mitose && stats && stats.forks !== c.files) reasons.push(`the pool forked ${stats.forks} children for ${c.files} files`);
  }

  if (mitose) {
    if (!stats) reasons.push('a Mitose arm, but the pool wrote no stats');
    else {
      const modes = Object.values(stats.forkMode ?? {});
      if (!modes.length || modes.some((mode) => mode !== EXPECTED_FORK_MODE)) {
        reasons.push(`fork mode ${[...new Set(modes)].join(', ') || '(none)'}, expected ${EXPECTED_FORK_MODE}`);
      }
    }
  } else if (stats) reasons.push('not a Mitose arm, but Mitose stats were written: the pool was loaded');

  return { verdict: reasons.length ? 'failed' : 'passed', reasons };
}

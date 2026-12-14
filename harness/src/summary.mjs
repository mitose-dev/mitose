// The end-of-plan summary printed by `run`: per arm, the measured runs and their wall times.
// It is a quick look only; the published statistics are computed from the run records (U10).

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/**
 * Summarizes the measured runs of each arm.
 * @param {{ arm: string, phase: string, verdict: string, wallMs: number | null }[]} records
 * @param {string[]} arms in display order
 * @returns {{ arm: string, runs: number, passed: number, medianMs: number | null, minMs: number | null, maxMs: number | null }[]}
 *   wall times are over the passed runs only
 */
export function summarize(records, arms) {
  return arms.map((arm) => {
    const runs = records.filter((r) => r.arm === arm && r.phase === 'measure');
    const walls = runs.filter((r) => r.verdict === 'passed').map((r) => r.wallMs);
    return {
      arm,
      runs: runs.length,
      passed: walls.length,
      medianMs: walls.length ? median(walls) : null,
      minMs: walls.length ? Math.min(...walls) : null,
      maxMs: walls.length ? Math.max(...walls) : null,
    };
  });
}

// The run plan: warm-up rounds, then measured rounds, each running every arm once in an
// order drawn from the seed (randomized multiple interleaved trials; DESIGN.md, "Run model").

import { createHash } from 'node:crypto';

/**
 * @typedef {{ index: number, phase: 'warmup' | 'measure', round: number, arm: string }} PlannedRun
 */

/**
 * The order of the arms in one round: the arms sorted by sha256 of "seed:phase:round:arm".
 * The same seed always gives the same order; each round is a permutation of `arms`.
 * @param {string[]} arms
 * @param {number} seed
 * @param {'warmup' | 'measure'} phase
 * @param {number} round 1-based
 * @returns {string[]}
 */
export function orderRound(arms, seed, phase, round) {
  const key = new Map(arms.map((a) => [a, createHash('sha256').update(`${seed}:${phase}:${round}:${a}`).digest('hex')]));
  return [...arms].sort((a, b) => (key.get(a) < key.get(b) ? -1 : 1));
}

/**
 * Every run, in order: `warmups` rounds, then `rounds` measured rounds.
 * @param {{ arms: string[], warmups: number, rounds: number, seed: number }} options
 * @returns {PlannedRun[]}
 */
export function planRuns({ arms, warmups, rounds, seed }) {
  const runs = [];
  for (const [phase, count] of [['warmup', warmups], ['measure', rounds]]) {
    for (let round = 1; round <= count; round++) {
      for (const arm of orderRound(arms, seed, phase, round)) runs.push({ index: runs.length + 1, phase, round, arm });
    }
  }
  return runs;
}

// Benchmark overlay for date-fns (pkgs/core). It takes the "main" project from the suite's
// own vitest.config.ts and switches the pool and isolation by env, so every arm runs the
// same project with the same settings:
//   MITOSE=1   the Mitose pool (otherwise the project's own pool, "forks")
//   ISOLATE=0  isolate: false (otherwise isolated, as stock Vitest; the suite's own
//              config turns isolation off for speed)
// The suite's own root-level fsModuleCache setting is kept: it is how the maintainers run
// the suite, and Vitest 5.0.5 turns it on by default. The harness warms it in its warm-up
// rounds; its keys do not depend on the pool, so every arm reads the same entries
// (harness/DESIGN.md, "Cache policy").
// `pnpm harness prepare` fills in the quoted placeholders and writes the result to
// pkgs/core/vitest.bench.config.ts in the checkout.
import { mkdirSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import suite from './vitest.config.ts';

const POOL = '__MITOSE_POOL__';
const STATE = '__MITOSE_STATE__';

const main = suite.test?.projects?.find((p) => typeof p === 'object' && p.test?.name === 'main');
if (!main) throw new Error('vitest.bench.config.ts: vitest.config.ts has no "main" project');

let pool = main.test.pool;
if (process.env.MITOSE === '1') {
  mkdirSync(STATE, { recursive: true });
  const { mitosePool } = await import(POOL);
  pool = mitosePool({ manifest: `${STATE}/mitose-manifest.json` });
}

export default defineConfig({
  test: { ...main.test, fsModuleCache: suite.test?.fsModuleCache, pool, isolate: process.env.ISOLATE !== '0' },
});

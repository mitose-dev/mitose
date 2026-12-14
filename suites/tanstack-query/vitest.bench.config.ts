// Benchmark overlay for TanStack Query: six packages, each as a project built from its own
// vite.config.ts, with absolute root, dir and setupFiles so they can run from the
// repository root. Type checking is off: it runs in the main process, outside what is
// compared. The pool and isolation are switched by env, so every arm is otherwise the same:
//   MITOSE=1   the Mitose pool (otherwise each package's own pool)
//   ISOLATE=0  isolate: false (otherwise each package's own setting)
// `pnpm harness prepare` fills in the quoted placeholders and writes the result to
// vitest.bench.config.ts at the root of the checkout.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vitest/config';
import queryCore from './packages/query-core/vite.config.ts';
import reactQuery from './packages/react-query/vite.config.ts';
import preactQuery from './packages/preact-query/vite.config.ts';
import vueQuery from './packages/vue-query/vite.config.ts';
import solidQuery from './packages/solid-query/vite.config.ts';
import svelteQuery from './packages/svelte-query/vite.config.ts';

const POOL = '__MITOSE_POOL__';
const STATE = '__MITOSE_STATE__';

let pool;
if (process.env.MITOSE === '1') {
  mkdirSync(STATE, { recursive: true });
  const { mitosePool } = await import(POOL);
  pool = mitosePool({ manifest: `${STATE}/mitose-manifest.json` });
}
const isolate = process.env.ISOLATE === '0' ? { isolate: false } : {};

const pkgs = { 'query-core': queryCore, 'react-query': reactQuery, 'preact-query': preactQuery, 'vue-query': vueQuery, 'solid-query': solidQuery, 'svelte-query': svelteQuery };
export default defineConfig({
  test: {
    projects: Object.entries(pkgs).map(([p, cfg]) => {
      const dir = path.resolve(import.meta.dirname, 'packages', p);
      const t = cfg.test ?? {};
      return {
        ...cfg,
        root: dir,
        test: {
          ...t,
          root: dir,
          dir: path.resolve(dir, t.dir ?? '.'),
          setupFiles: (t.setupFiles ?? []).map((f) => path.resolve(dir, f)),
          typecheck: { enabled: false },
          ...(pool ? { pool } : {}),
          ...isolate,
        },
      };
    }),
  },
});

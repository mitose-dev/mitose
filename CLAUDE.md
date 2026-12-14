# Mitose

Mitose is a Vitest custom pool that runs each test file in a copy-on-write fork of a warmed "zygote" process.
A native N-API addon does the fork; an `LD_PRELOAD` library (`rebirth.so`) keeps V8's worker threads safe across it.

## Repo map

- `packages/pool/`: package `mitose`. `src/pool.mjs` (the pool, runs in Vitest's main process), `src/zygote.mjs` (zygote and forked children), `src/frames.mjs` (socket framing), `native/fork.c` (fork addon), `native/rebirth.c` (V8 worker rebirth preload), `test/stress.mjs` (fork-safety stress test), `build.sh` (compiles into `build/`, git-ignored).
- `fixtures/basic/`: Vitest project compared against stock Vitest. `tests/` main suite, `crash/` fault injection, three configs (stock, Mitose, crash).
- `scripts/check-fixtures.mjs`: fixture parity check (`pnpm check:fixtures`), using `scripts/fixture-reporter.mjs`. `scripts/check-fixtures-fault.mjs` proves it catches a planted pool fault (`pnpm check:fixtures:fault`).
- `harness/`: package `@mitose/harness`, the benchmark harness CLI (`pnpm harness validate|prepare|resolve|run`), tests in `harness/test/` (`pnpm test:harness`). `harness/DESIGN.md` explains the runner: run order, arm isolation, cache policy, verdict, run directory layout.
- `suites/`: suite manifests (`schema.json`, `manifest.d.ts`, one directory per public suite with its overlay template). Private suites live outside the repo.
- `.depot/workflows/`: CI (later unit).

## Rules

- This repo is public. Never add code, file names, test names, results or paths from any private project. No secrets.
- Parity with stock Vitest is the bar. Any change to `packages/pool` is checked with `pnpm check:fixtures`, and with the benchmark harness once it exists.
- Use the Node version in `.node-version`. Run tests with `NODE_ENV` unset (`unset NODE_ENV`): `NODE_ENV=production` breaks React's `act()`.
- Build with `pnpm build` after `pnpm install`; the addon is compiled against the running Node's headers.
- Work is organized as units (U01 to U41) tracked outside the repo. Each prompt states its scope: don't widen it. Each unit ends with an evidence report.
- Creating remotes, pushing, dispatching CI and publishing to npm all need Thomas's explicit go, given in the current session.
- No em dashes in docs or commit messages.

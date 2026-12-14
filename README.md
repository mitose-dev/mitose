# Mitose

Mitose is a custom pool for [Vitest](https://vitest.dev). Instead of starting a fresh Node process for every test file, it starts one "zygote" process per project and environment, lets Vitest set up its worker runtime there once, and preloads the modules that test files keep importing. Each test file then runs in a copy-on-write `fork()` of that warmed zygote, so it starts with the same isolation as a new process but without paying for the setup again.

The fork is done by a small native N-API addon (`packages/pool/native/fork.c`). V8's background worker threads do not survive `fork()`, so an `LD_PRELOAD` library (`packages/pool/native/rebirth.c`, built as `rebirth.so`) quiesces them before the fork and restarts them in the child. If that is unavailable, the pool falls back to running V8 single-threaded.

## Status

Research prototype, under verification. Linux only. It is not published to npm and its behavior, options and output can change at any time. The goal of the current work is to show that it gives the same results as stock Vitest, and to measure what it saves.

## Layout

- `packages/pool`: the pool (package `mitose`): `src/` (pool, zygote, framing), `native/` (fork addon, rebirth preload), `test/stress.mjs` (fork-safety stress test), `build.sh`.
- `fixtures/basic`: a small Vitest project used to compare Mitose with stock Vitest. `tests/` is the main suite, `crash/` holds fault-injection files.
- `scripts/check-fixtures.mjs`: the fixture parity check.
- `harness/`: the benchmark harness (`pnpm harness`): validates suite manifests, prepares suites, prints the exact command for each arm, and runs the benchmark. See `harness/README.md` and `harness/DESIGN.md`.
- `suites/`: benchmark suite manifests and their overlay configs. See `suites/README.md`.
- `.depot/workflows/`: CI.

## Build and check

Requirements: Linux, the Node version in `.node-version`, pnpm (version in `package.json`), and gcc.

```sh
unset NODE_ENV            # NODE_ENV=production breaks React's act() in the fixture
pnpm install --frozen-lockfile
pnpm build                # compiles packages/pool/build/ against the running Node's headers
pnpm check:fixtures       # stock Vitest vs Mitose on fixtures/basic
pnpm test:stress          # 300 forks of a warmed process, 4 at a time
```

`pnpm check:fixtures` runs the main suite once under stock Vitest and twice under Mitose. The first Mitose run records which modules to preload, and the second uses that record. Each Mitose run is compared with stock on the exit code, the number of unhandled errors, and every test's state.

It then runs the crash suite under both pools and compares the exit code, the number of unhandled errors, and each file's state. Both logs must also report the process that dies in teardown (see `fixtures/basic/crash/README.md`).

The check fails on any difference, on a stock main suite that is not green, on a run that crashed, or if the fork mode is not `rebirth`. `pnpm check:fixtures:fault` plants a pool fault and passes only if the check catches it.

To use the pool in a Vitest config:

```ts
import { defineConfig } from 'vitest/config'
import { mitosePool } from 'mitose'

export default defineConfig({ test: { pool: mitosePool() } })
```

If a test file's process dies during teardown (for example in an environment's teardown), Mitose logs it and leaves the exit code alone, as stock Vitest does. Stock Vitest first waits out its 60 s stop timeout; Mitose does not wait. To fail the run instead, use `mitosePool({ teardownCrash: 'error' })`.

## License

MIT. See `LICENSE`.

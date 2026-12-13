# Crash suite

Fault injection, run by `vitest.crash.config.ts` under stock Vitest (`STOCK=1`, pool `forks`) and under Mitose. `scripts/check-fixtures.mjs` compares the two runs on three things: the exit code, the number of unhandled errors, and each file's state. It also checks that both logs report the process that dies in teardown.

## What stock Vitest 5.0.1 reports

| File | State | What happens |
| --- | --- | --- |
| `ok`, `more1`, `more2` | passed | Plain passing tests. |
| `segv` | pending | Its worker aborts mid-test (SIGABRT). |
| `teardown` | passed | Its test passes. Then its environment's teardown aborts the worker. |

The run exits 1 with one unhandled error, from `segv`: `[vitest-pool]: Worker forks emitted error.`, caused by `Worker exited unexpectedly with signal SIGABRT during started state while running test file .../crash/segv.test.ts`.

The death in `teardown` is not an unhandled error. Vitest runs the environment's teardown while the worker handles "stop", after it has stopped listening for the worker's exit. It then waits for the worker's "stopped" reply, which never comes, for its full 60 s stop timeout. After that it logs `Failed to terminate forks worker for test files .../crash/teardown.test.ts` and leaves the exit code alone. With `teardown.test.ts` run alone, stock exits 0 after the 60 s wait.

Mitose matches this without the wait. It logs `[mitose] child for crash/teardown.test.ts died during teardown (killed by SIGABRT)` as soon as the child is gone, and leaves the exit code alone. With the pool option `teardownCrash: 'error'`, it also fails the run.

## Why all five files once looked "passed"

The U02 check read per-file status from Vitest's JSON reporter, which reported all five files as passed.

- **A worker that dies is not a failed test.** Vitest reports the death as an unhandled error, which sets the exit code to 1. The test that was running stays `pending`.
- **The JSON reporter calls such a file "passed".** It marks a file `failed` only if the file's state is `fail` or one of its tests failed. Neither is true for `segv`. The report even says `success: true`.

The check now uses its own reporter (`scripts/fixture-reporter.mjs`). It records the unhandled errors and each file's state as Vitest's `TestModule.state()` returns it.

## The abort environment is a package

`teardown.test.ts` selects its environment with `// @vitest-environment abort`. Vitest 5.0.1 reads that comment only for bare names (`/@(?:vitest|jest)-environment\s+([\w-]+)\b/`), and loads the name as the package `vitest-environment-<name>`. So the environment lives in `vitest-environment-abort/`, installed as a `file:` dependency.

An earlier version pointed the comment at a file path (`./crash/abort-env.ts`). Vitest ignored that comment, so the file ran in the default `node` environment and the abort never happened.

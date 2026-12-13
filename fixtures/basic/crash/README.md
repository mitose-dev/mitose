# Crash suite

Fault injection, run by `vitest.crash.config.ts` under stock Vitest (`STOCK=1`, pool `forks`) and under Mitose. `scripts/check-fixtures.mjs` compares the two runs on three things: the exit code, the number of unhandled errors, and each file's state.

## What stock Vitest 5.0.1 reports

| File | State | Why |
| --- | --- | --- |
| `ok`, `more1`, `more2` | passed | Plain passing tests. |
| `segv` | pending | Its worker aborts mid-test (SIGABRT). |
| `teardown` | passed | The abort never runs (see below). |

The run exits 1 with one unhandled error: `[vitest-pool]: Worker forks emitted error.`, caused by `Worker exited unexpectedly with signal SIGABRT during started state while running test file .../crash/segv.test.ts`. Mitose gives the same result, except that the error message names its pool (`Worker mitose emitted error.`).

## Why all five files once looked "passed"

The U02 check read per-file status from Vitest's JSON reporter, which reported all five files as passed. `segv.test.ts` does run: the include glob matches it and the abort happens.

- **A worker that dies is not a failed test.** Vitest reports the death as an unhandled error, which sets the exit code to 1. The test that was running stays `pending`.
- **The JSON reporter calls such a file "passed".** It marks a file `failed` only if the file's state is `fail` or one of its tests failed. Neither is true here. The report even says `success: true`, and the default reporter prints `Test Files 4 passed (5)`.

The check now uses its own reporter (`scripts/fixture-reporter.mjs`). It records the unhandled errors and each file's state as Vitest's `TestModule.state()` returns it, so `segv.test.ts` shows up as `pending`.

## `teardown.test.ts` does not test what it says

It is meant to run in `./crash/abort-env.ts`, whose teardown calls `process.abort()`. But Vitest 5.0.1 reads the per-file environment comment with `/@(?:vitest|jest)-environment\s+([\w-]+)\b/`, which does not match a path starting with `./`. The comment is ignored and the file runs in the default `node` environment. Neither the environment's `setup` nor its `teardown` is called, in stock or under Mitose.

If it did run, stock Vitest would probably still report nothing: on stop, Vitest removes its listener for an unexpected worker exit before it sends "stop". This is left as an open item.

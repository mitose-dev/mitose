# Harness runner design

This document explains how `pnpm harness run` produces the numbers the Mitose RFC publishes, and why a skeptical reviewer can trust them. Each section gives the decision, the reason, and the source. Sources are numbered and listed at the end. Measurements made for this design are marked as such.

## Contents

1. [What is compared](#1-what-is-compared)
2. [Run model](#2-run-model)
3. [Arm isolation](#3-arm-isolation)
4. [Tools](#4-tools)
5. [Cache policy](#5-cache-policy)
6. [Measurement](#6-measurement)
7. [Verdict](#7-verdict)
8. [Failure handling](#8-failure-handling)
9. [Output](#9-output)
10. [Extension points](#10-extension-points)
11. [CLI](#11-cli)
12. [Where this design departs from the brief and from 13 Dec](#12-where-this-design-departs-from-the-brief-and-from-13-dec)
13. [Research notes](#13-research-notes)
14. [Sources](#14-sources)

## 1. What is compared

A **suite** is a real Vitest project at a pinned commit (`suites/README.md`). An **arm** is one way of running it, given in the manifest as its difference from `stock`:

| Arm | Difference from stock | Question it answers |
| --- | --- | --- |
| `stock` | none | the baseline: the suite as its maintainers run it |
| `no-isolate` | `--no-isolate` | the ceiling: no per-file isolation at all |
| `mitose` | `MITOSE=1` | Mitose in its steady state |
| `mitose-no-probe-cache` | `MITOSE=1 MITOSE_PROBE_CACHE=0` | what the probe cache saves |

A **run** is one execution of one arm's command. A **round** runs every selected arm once. A **phase** is `warmup` or `measure`. A **plan** is the ordered list of runs of one `harness run`; its results go to one **run directory**.

The principle behind every choice below: every measured run starts from the state a developer's next run would see. Every cache the suite, Vitest or the pool keeps is warm, and was warmed by the same arm, or holds nothing that depends on the arm. The arms differ only in what their manifest entry says.

## 2. Run model

**Order: randomized multiple interleaved trials (RMIT).** Each round runs every arm once, in an order drawn from a seed. The order of round *r* sorts the arms by `sha256("<seed>:<phase>:<r>:<arm>")`. The seed is a non-negative integer: random by default, printed with the plan, recorded in `run.json`, and given back with `--seed` to reproduce the order exactly.

- Why interleave. Running all of arm A, then all of B (what hyperfine does [1]) lets slow drift on the host (thermal state, background load, page cache) land on one arm. Abedi and Brecht show that consecutive trials reported two identical systems as different by up to 38% at 95% confidence [5, abstract and section 4.2].
- Why randomize. Interleaving in a fixed rotation still fails under periodic interference, and also gives each arm a fixed predecessor, so any carry-over (one arm heating the CPU or filling a cache for the next) becomes a bias. Abedi and Brecht: "it is critical that randomized multiple interleaved trials be used when comparing alternatives" [5, section 4.4]. Laaber et al. find that running the alternatives on the same host in randomized order needs fewer repetitions [6, sections 5.2.2 and 6.1.2].
- Why a hash, not a PRNG. Sorting by a SHA-256 of the seed and the position needs no random-number code to review. It is a permutation by construction, and it does not depend on the order in which arms are listed. The tests check every round is a permutation, the seed reproduces the plan, another seed changes it, and over 400 seeds each arm takes each position 75 to 125 times (100 expected).

**Warm-up: two rounds, discarded, in the same randomized order.**

- Measured for this design: Mitose reaches its steady state only on its third run from empty state. The first run has no preload manifest (probe cache `miss`). The second has a manifest and probes it (`stale: inputs changed`) and saves the result. The third and later runs reuse it (`hit`). One warm-up would put a probing run into the measured `mitose` samples and bias the result against Mitose. Every measured `mitose` run in the date-fns acceptance run reported `hit`.
- The other arms get the same two rounds: the plan treats every arm alike.
- The warm-up also fills the fs module cache and the OS page cache (section 5). Georges et al. discard the first invocation for this reason [7, section 4.1]. hyperfine warns when its first run is much slower, "caused by (filesystem) caches that were not filled until after the first run" [1, src/output/warnings.rs].
- Warm-up runs are full runs: they are judged and recorded, but marked `phase: "warmup"`, so a failing warm-up is visible.

**Measured rounds: 10 by default** (`--rounds`).

- Each run is one process with one measurement. In Kalibera and Jones's terms that is a single-level experiment: their repetition-count formula has nothing to optimize, and "more repetitions can always be added at that level" [2, sections 9.1 and 9.3].
- 10 is hyperfine's minimum run count [1, src/options.rs] and Laaber et al.'s lower bound of about 10 instances [6].
- It gives U10 enough samples per arm for a bootstrap interval on the median. Kalibera and Jones recommend a 20 to 30 repetition dimensioning experiment per platform [2, section 9.1]. U10 should run one per host class and raise `--rounds` where the intervals are too wide.
- Measured on date-fns at 8 workers: medians 4.66 s (stock), 1.80 s (mitose), 1.81 s (mitose-no-probe-cache) and 1.44 s (no-isolate). Min-to-max spread was under 5% for every arm.

**Printed and recorded before anything runs.** `harness run` prints the plan first. That covers the arms with their spec hashes and differences from stock, every round's order, the seed, the run settings and the output directory. It then writes `run.json` with the full specs before the first run. `--plan` prints it and stops, writing nothing.

## 3. Arm isolation

**Every run's environment is built from nothing** (`harness/src/env.mjs`), never copied from the caller. The U05 code copied the caller's whole environment, and research found many variables that silently change a run:

| Variable | Read by | Effect if it leaks |
| --- | --- | --- |
| `MITOSE`, `ISOLATE` | the overlays | turns stock into Mitose, or isolation off |
| the pool's other `MITOSE_*` settings (section 13) | the pool and zygote [16] | spares, stage 2, preload, fault injection, trace files |
| `CI` | TanStack Query's `vite.config.ts` (`coverage.enabled: !!process.env.CI`) and Vitest (snapshot mode) | coverage instrumentation on every arm of one host only |
| `CLAUDECODE`, `AI_AGENT`, `CURSOR_AGENT`, ... | std-env `isAgent`, read by Vitest 5 [15] | changes colors and coverage reporters |
| `VITEST_MAX_WORKERS` | Vitest's config resolution [15] | overrides `--maxWorkers` |
| `UPDATE_SNAPSHOT` | Vitest [15] | `all` rewrites snapshots in the checkout |
| `NODE_OPTIONS`, `NODE_COMPILE_CACHE`, `FORCE_COLOR`, `NODE_ENV` | Node, colors, React | heap limits, compile cache, output, `act()` breaks with `production` |
| `npm_*`, `INIT_CWD`, PATH entries | added by `pnpm harness` itself | the spec would change with how the harness was started |

The base environment holds exactly:

- **Host settings**, copied when the caller has them: `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `COREPACK_HOME`. These are where tools keep their files, plus locale and time zone. They are recorded in the spec, so a difference between hosts is visible.
- **`PATH`**: the directory of the pinned Node (with corepack and pnpm), then `/usr/local/bin:/usr/bin:/bin`. It is not the caller's PATH, which depends on how the harness was started (`pnpm harness` prepends the repository's `node_modules/.bin`) and may hold version-manager shims. A cloned suite's own `mise.toml` makes those shims fail (observed).
- **Fixed settings**:
  - `COREPACK_ENABLE_AUTO_PIN=0`: corepack must not add a `packageManager` field to a suite's `package.json` (date-fns has none) [17].
  - `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`: a run never waits on a prompt.
  - `UPDATE_SNAPSHOT=none`: a run never writes snapshots into the checkout, so run *n* cannot change the suite for run *n*+1, and a private checkout stays read-only. With every snapshot present at the pinned commit, this behaves exactly like a developer's default.
- **Per-run paths**, written as tokens: `MITOSE_STATS={run}/mitose-stats.json`, `MITOSE_HARNESS_REPORT={run}/report.json` and `MITOSE_HARNESS_STATE={state}`. `{run}` is the run's own directory, `{state}` the arm's Mitose state directory. Every arm gets all three, Mitose or not: a non-Mitose arm writing stats is then detectable (section 7).

On top of that come the manifest's `run.env`, the arm's `env`, and `--env` values, in that order. `--env` may not set a reserved name, nor a name any arm sets (that would erase the difference between arms).

**The canonical run spec.** For each arm the harness builds one spec (`harness/src/spec.mjs`):

- `cwd`;
- `argv`, the full command;
- `env`, complete and sorted, with the tokens left in;
- `versions`: Node, pnpm and Vitest as pinned;
- `files`: the SHA-256 of the overlay and of the harness reporter. A private suite's config is not in the repository, so the overlay digest is its only trace.

Its hash is the SHA-256 of its canonical JSON (keys sorted at every depth). Because the per-run paths stay as tokens, all runs of an arm share one spec and one hash. The runner replaces the tokens just before it starts the command. `resolve` prints the same specs and hashes `run` uses, from the same code.

**The proof that arms differ only as the manifest says.** Before planning, `checkArmDiff` compares each arm's spec with stock's. It does this generically, not by re-running the code that built them:

- `cwd`, `versions` and `files` must be equal.
- Every env key must equal stock's value, except the keys of the arm's manifest `env`, which must have exactly the manifest's values (nothing may be removed).
- `argv` must be stock's with exactly the arm's `args` inserted as one contiguous block.

Any other difference stops the harness before anything runs. Writing the test for this found a real gap: an arm that lost its own `MITOSE=1` was not caught until the expected keys were included in the comparison.

**Mitose state does not cross arms.** Each arm has its own state directory, `<run directory>/state/<arm>/`, holding the pool's preload manifest and its probe cache (`mitose-manifest.json` and `.probe.json`). It starts empty for every `harness run` and is kept across that arm's runs. Each run's `MITOSE_STATS` names a file in that run's own directory. The overlays get the state directory at run time: `prepare` now fills the `'__MITOSE_STATE__'` placeholder with `process.env.MITOSE_HARNESS_STATE`, not a fixed path, so no template had to change.

**Environment size.** Mytkowicz et al. showed that the size of the UNIX environment shifts the start of the stack and can bias results by several percent [3, section 4.2]. They ran with stack randomization off [3, section 3]. Linux with `randomize_va_space` not 0 subtracts a random offset of up to 8 KiB from the stack top on every exec (`arch_align_stack`, [14]), which is larger than the few bytes by which arm environments differ (for example `MITOSE=1`). That turns a fixed size effect into per-run noise, which the repetition covers. This is an inference: no published study tests the effect with ASLR on. So the environments are equal except for the arm's own variables, nothing is padded, and `randomize_va_space` is recorded with the host. The environment's byte size can be computed from the recorded spec.

## 4. Tools

- **Node**: the harness's own, which must be the version in `.node-version` (checked before running). Its directory comes first on PATH.
- **pnpm, pinned at run time** (defect 2). A leading `pnpm` in the run command is replaced with the launcher for the manifest's exact version: `corepack pnpm@<version>` when pnpm is corepack's shim, else `pnpm with <version>`. Before, date-fns's command ran whatever corepack's last-known-good pnpm was. Preflight asks that launcher for its version in the suite's directory.
- **What actually ran is recorded and checked.** The harness reporter records `process.versions.node`, `vitest.version`, and the pnpm version from `npm_config_user_agent`, which pnpm sets for the processes it starts (`pnpm/11.22.0 npm/? node/v24.22.2 linux x64`, observed). A run where any of them differs from the spec fails (section 7).

## 5. Cache policy

Everything that persists between runs, found in Vitest 5.0.1 and 5.0.5 [15], Mitose [16], pnpm [17] and the OS:

| State | Where | Depends on the arm? | Policy | Why |
| --- | --- | --- | --- | --- |
| Vitest results cache (durations, failures) | `node_modules/.vite/vitest/<hash>/results.json` | yes: durations of whichever arm ran last | **off** (`--no-cache`, every arm) | It sets the file order: failed first, then longest first [15, `BaseSequencer.sort`]. Shared across arms, arm B's order would come from arm A's durations. Off, every arm and every run uses Vitest's fallback order (unknown files first, then larger files first), identical across arms. A user's cache gives an order from their own durations; the fallback is a close proxy and applies equally. |
| Vitest fs module cache (transformed modules) | `node_modules/.vitest-cache` | no | **shared, kept warm** | Its key covers the config files, plugins, root, resolve options, environment name and `NODE_ENV`, not the pool or isolation [15, `generateCachePath`], so every arm reads the same entries. It is how the suites run: Vitest 5.0.5 turns it on by default, and date-fns enables it in its own config. Measured: without it, transforming took 55% of date-fns's tracked time on every run, a cost any user with the cache does not pay. |
| Vite deps optimizer cache | `node_modules/.vite/deps` | no | shared, untouched | Vitest disables the optimizer by default; the arms share one config. |
| Mitose preload manifest and probe cache | `<run directory>/state/<arm>/` | yes | **per arm, empty at the start of each plan, kept warm across the arm's runs** | Arms must not share learned state. A fresh start per plan makes every run directory self-contained and reproducible; the warm-up rounds bring it to steady state (section 2). |
| Mitose stats | `<run directory>/runs/NNN/mitose-stats.json` | yes | **per run** | Read by the verdict and by later units. |
| Mitose socket, probe result files | `$TMPDIR/mitose-<pid>-*.sock`, `mitose-probe-<pid>.json` | per process | nothing to do | Named by pid and removed by the pool. |
| Node compile cache of pnpm itself | `$TMPDIR/node-compile-cache` | no | shared, kept warm | pnpm 11.22.0 calls `module.enableCompileCache()` [17]. The arms run the same pnpm. |
| corepack's pnpm download | `~/.cache/node/corepack` | no | shared | Filled by `prepare`. |
| OS page cache | kernel | no | **kept warm, not dropped** | Dropping needs root, is impossible on CI hosts, and a developer's next run finds it warm. The warm-up rounds fill it for files every arm reads, and each Mitose arm's warm-ups fill it for the pool's own files. Free memory is recorded with every run. |

**Compared with 13 Dec.**

- 13 Dec ran with the results cache on and shared, so each run's file order came from the previous run's arm. It is now off.
- 13 Dec left date-fns's fs module cache out, while Vitest 5.0.5 had it on by default for TanStack Query, so the two suites were measured under different rules. Both now run with the cache their maintainers use.
- 13 Dec shared one Mitose state directory between both Mitose arms, so `mitose-no-probe-cache` read the manifest `mitose` wrote, and the reverse. Each arm now has its own.

## 6. Measurement

**Wall time** is the primary number.

- It runs from the `spawn` of the command to the exit of its first process, on `process.hrtime.bigint()`. That is libuv's `uv_hrtime`, which uses `CLOCK_MONOTONIC` on Linux [10]. The monotonic clock does not jump with wall-clock changes. NTP slewing is negligible over seconds.
- It includes corepack, pnpm and Node startup: what a developer waits for after typing the command. Those are the same for every arm, so they dilute ratios slightly but do not move differences.
- No shell is involved (the command is spawned directly), so there is no shell time to subtract, as with hyperfine's `--shell=none`, its 2.0 default [1].
- The harness reporter also records `durationMs`, from Vitest's `onInit` to the end of the run inside the Vitest process. That is the same run without process startup and teardown, for U10 to report the fixed overhead separately.

**Suspend detection.** The monotonic clock stops during a suspend [10], so a run spanning one would look short. Each run records `/proc/uptime` (boot time, which counts suspend) before and after. A gap between the uptime delta and `wallMs` shows a suspend.

**CPU time is not recorded in this unit.** The brief suggested `/proc` or a `wait4` rusage path. Both count only descendants that were waited for: `RUSAGE_CHILDREN` and `/proc/<pid>/stat` `cutime`/`cstime` include a grandchild only if every process in between waited for its children [11, 12]. An orphan's time goes to whoever reaps it: a subreaper, or PID 1 [11, `find_new_reaper`]. The Mitose pool kills its zygotes with SIGKILL as Vitest closes and does not wait for them, and each zygote is the parent that reaps every forked test child. So their CPU time never reaches the run's tree.

Measured for this design on date-fns, Mitose warm, 8 workers:

| Arm | Reaped-children CPU (`/proc/$$/stat` after the run) | cgroup CPU (systemd transient unit) |
| --- | --- | --- |
| stock | 39.2 s | 40.8 s |
| mitose | 5.0 s | 13.7 s and 15.3 s |

The two columns come from separate runs of the same command. Rusage would report Mitose using about a third of its real CPU time, a bias in Mitose's favor. Node cannot make the harness a subreaper (it exposes no `prctl`), and the brief rules out new dependencies. The correct tool is cgroup v2 `cpu.stat`, which "exists whether the controller is enabled or not" and counts every process in the cgroup [13]. Placing each run in its own cgroup belongs with U18's CPU limits (section 10).

**Host conditions** are recorded, never controlled, because CI hosts cannot be controlled. Barrett et al.'s Krun shows what control takes (reboots, fixed governor, turbo and hyper-threading off), and why it is out of reach here [8, section 3.5].

- In `run.json`, once per plan:
  - hostname, kernel, architecture, CPU model, logical CPUs, `os.availableParallelism()`, total memory;
  - the cpufreq governor and driver, and the `boost` or `intel_pstate/no_turbo` setting [14];
  - `randomize_va_space`;
  - time zone;
  - the harness's cgroup with its `cpu.max` and `memory.max` [13], which every run inherits.
- In every record, before and after the run: `/proc/loadavg` (1, 5 and 15 minutes) [12], `MemAvailable`, and `/proc/uptime`.

## 7. Verdict

A run **passes** only if all of these hold (`harness/src/verdict.mjs`):

1. The command started, was not killed by a signal, did not time out, and exited 0.
2. No process of its group outlived it by more than 5 s. Leftovers would compete with the next run for CPU.
3. The harness reporter wrote its report: Vitest reached the end of the run.
4. No unhandled errors. A worker that dies is an unhandled error, not a failed test.
5. Vitest's own end reason is `passed`.
6. Every file is `passed` or `skipped`, by `TestModule.state()`. Vitest's JSON reporter cannot be used: it calls a file whose worker died "passed" with `success: true` (the fixture check shows this; see `fixtures/basic/crash/README.md`).
7. Every test is `passed` or `skipped`, by `TestCase.result().state`.
8. The test count, and the file count if the manifest gives one, equal the manifest's `expected`. The test count is every test case Vitest reports, passed or skipped: date-fns is 3,166 passed and 1 skipped, which is 3,167.
9. The Node, pnpm and Vitest versions that ran equal the spec's.
10. Mitose invariants, for an arm whose env sets `MITOSE=1`:
    - the pool wrote its stats;
    - it forked exactly one child per file Vitest reports;
    - every zygote ran in fork mode `rebirth`, the pool's Linux default (`single-threaded` would mean the rebirth preload failed and the arm measured something else).
11. For any other arm: no stats file. The pool was never loaded, so nothing was forked.

A run that fails gets every reason, not just the first. Reasons give counts and states, never file or test names, so they are safe to print for a private suite. Names stay in `report.json`. The planted crash in the acceptance run fails with: exit code 1, 1 unhandled error, 3,059 tests against 3,167 expected, 252 files against 253, and 253 forks for 252 files.

## 8. Failure handling

- **Process group.** Every command starts in its own process group and session (`detached`), so the harness can signal everything it started, and a terminal's Ctrl-C reaches only the harness.
- **Timeout** (`--timeout`, default 600 s per run): SIGKILL to the whole group. The run fails with `timed out after N s`.
- **Lingering processes.** After the command's first process exits, the harness waits up to 5 s for the group to empty, recording `lingerMs`. Anything left is counted, killed, and fails the run.
- **Signals** (SIGINT, SIGTERM, SIGHUP): the current run's group is killed. That run is recorded with verdict `interrupted`, no further run starts, and `end.json` is written with `status: "interrupted"`. A second signal exits at once. Exit status is 130.
- **Harness killed outright** (SIGKILL, power loss): records already written are whole, because every JSON file is written to a temporary name and renamed. The missing `end.json` marks the run directory as partial.
- **A suite that is not ready** is refused before anything runs, with the step that fixes it. Preflight (`harness/src/preflight.mjs`) checks, read-only:
  - the pinned Node and a built pool;
  - `prepared.json` exists;
  - the checkout is at the pinned commit with no tracked file modified;
  - the overlay on disk is byte for byte what `prepare` would write now;
  - Vitest is the manifest's version;
  - the pinned pnpm launcher answers the manifest's version.
- **After the plan**, the checkout's tracked files are checked again. A change fails the plan's exit status, and `end.json` records it.
- Failed runs do not stop the plan; every run is recorded. The exit status is 0 only if every run passed and the checkout is unchanged, 1 otherwise, and 2 for a usage or spec error.

## 9. Output

A run directory is created per `harness run`: `--out <dir>` (new or empty), or by default `<cache>/results/<suite>/<UTC time>/`. It is refused if it would fall inside the repository: results are never committed. Nothing in it is ever rewritten. Files appear in this order:

```text
run.json                   the plan: written before the first run
runs/001/output.log        the command's stdout and stderr
runs/001/report.json       the harness reporter's output (per-file and per-test states)
runs/001/mitose-stats.json the pool's stats (Mitose arms only)
runs/001/record.json       the run record: written when the run ends
...
state/<arm>/               the arm's Mitose state (Mitose arms only)
end.json                   written last: status, counts, checkout check
```

`run.json` (`schemaVersion: 0`) holds:

- the harness commit and whether the tree was dirty;
- the suite name, visibility, commit and manifest SHA-256;
- the run settings, seed, warm-up and round counts, timeout, and expected counts;
- per arm (stock always included): the spec, its hash, its difference from stock, and whether the arm is selected;
- the host conditions;
- the planned runs (`index`, `phase`, `round`, `arm`, `dir`).

`record.json` (`schemaVersion: 0`; U09 replaces it with the final schema) holds:

- the planned run's fields and `specHash`;
- `startedAt`, `wallMs`, `exit`, `timedOut`, `lingerMs`, `leftover`;
- host samples before and after;
- a summary of the report: end reason, `durationMs`, versions, file and test counts by state, unhandled error count;
- a summary of the Mitose stats: forks, zygotes, fork modes, probe cache state;
- `verdict` and `reasons`;
- the names of the run's files.

A record exists only for a run that ended, so a reader never sees half a run. `report.json` (`schemaVersion: 0`) lists each file (project, path relative to the Vitest root, state) with each test's full name and state. It also has the unhandled errors (first line), Vitest's end reason, `durationMs`, and the versions that ran.

**Privacy.** Stdout carries the plan, one line per run and a summary. It shows arm names, hashes, counts, verdict reasons and times, never a file or test name. The command's own output goes to `output.log` inside the run directory. A private suite's names exist only in the run directory, which lives in the harness cache or `--out`, outside the repository.

## 10. Extension points

- **U07 (per-test parity).** Reads `runs/*/report.json`: per-test full names and states for every arm, from one reporter passed identically to all arms. It pairs runs through `run.json`.
- **U08 (memory sampler).** Plugs into `execute()` in `harness/src/execute.mjs`. The command's pid is its process group id, and every process it starts stays in that group unless it calls `setsid`. A sampler started after `spawn` and stopped at exit can walk `/proc` for that group every 100 ms. It would write `runs/NNN/memory.json` and add a summary to the record.
- **U09 (final record schema, Depot artifacts).**
  - Reads a run directory only after `end.json` exists, or treats it as partial.
  - Uploads the directory as is.
  - Replaces `schemaVersion: 0`. Every field it needs is in `run.json` and the records.
- **U10 (statistics).** Uses records with `phase: "measure"` and `verdict: "passed"`, grouped by arm. Rounds are blocks of a randomized design, so paired comparisons within a round are valid. It has the host samples to reject noisy runs and `durationMs` to separate fixed overhead.
- **U18 (CPU limits, containers).** A limit applied from outside the process goes through `--wrapper`, for example `taskset -c 0-7` or a command that runs its argument in a new cgroup. The wrapper is part of every arm's spec and hash. The same cgroup gives exact CPU time from its `cpu.stat` (section 6). That reading belongs in `execute()` next to the wall clock.
- **U23 (Depot matrix).** One `harness run` per host and suite, with `--workers` from the host. The host record, spec hashes and seed make runs from different machines comparable and traceable.

## 11. CLI

```text
pnpm harness validate [manifest...]
pnpm harness prepare <manifest> [--fresh] [--pool <pool.mjs>]
pnpm harness resolve <manifest> --workers <n> [run settings] [--arms <a,b>] [--json] [--elide-files]
pnpm harness run     <manifest> --workers <n> [run settings] [--arms <a,b>] [--warmups <n>]
                     [--rounds <n>] [--seed <n>] [--timeout <s>] [--out <dir>] [--plan]

run settings: --wrapper "<words>"   --env K=V (repeatable)
all commands: --cache <dir>
```

- `--workers` is required: the worker count depends on the machine, so neither a manifest nor a default may choose it. It becomes `--maxWorkers=<n>`.
- `resolve` and `run` take the same run settings and print the same specs and hashes.
- U05's `resolve -- <extra args>` is gone: `--workers` covers the only machine-dependent argument, and free-form arguments would let one plan's arms run different commands.
- `--arm` became `--arms` (a comma-separated list), to match `run`.

## 12. Where this design departs from the brief and from 13 Dec

- **CPU time through `/proc` or `wait4` (brief, research step 4).** Rejected with evidence (section 6). Those paths miss orphaned descendants and would undercount Mitose by about two thirds. CPU time waits for cgroups (U18).
- **Rotated rounds (13 Dec).** Replaced by randomized interleaving with a recorded seed (section 2): rotation is exposed to periodic interference and fixed carry-over [5].
- **One warm-up (common practice).** Two, because Mitose needs two runs to reach its steady state (measured, section 2).
- **Results cache on and shared (13 Dec).** Off for every arm (section 5).
- **fs module cache left out for date-fns (13 Dec, U05 overlay).** Kept, as the suite configures it. Vitest 5.0.5's default had it on for TanStack Query all along (section 5). This changes the date-fns overlay in `suites/date-fns/`.
- **One Mitose state directory per suite (U05).** One per arm per plan. The `'__MITOSE_STATE__'` placeholder is now filled with an environment read, so every prepared overlay must be prepared again. A private suite is re-prepared when it is next run.
- **The caller's PATH (U05).** Replaced by the pinned tools and the system directories (section 3).

## 13. Research notes

**Vitest 5.0.1 and 5.0.5 differences that matter** (read from the installed packages [15]):

| Topic | 5.0.1 | 5.0.5 |
| --- | --- | --- |
| `fsModuleCache` default | `false` | `true` (`resolved.fsModuleCache ??= true`) |
| Results cache | `ResultsCache`: `{ duration, failed }` per `project:file`, rewritten every run, plus an in-memory file-size cache | `results.json` version 1, per project `{ failed, duration, lastRun }`; partial runs keep earlier durations; atomic write; sizes read from disk |
| Sequencer fallback without results | file size from the stats cache | file size from `stat()` |
| Both | order: `groupOrder`, project, isolated first, then failed first, longest first; files without results first, then larger first. `--no-cache` turns the results cache off (no read, no write) and leaves the fs module cache alone. | |

Unchanged between the two:

- the `Reporter` hooks (`onInit`, `onTestRunStart`, `onTestModule*`, `onTestCase*`, `onTestRunEnd(testModules, unhandledErrors, reason)`), with `TestRunEndReason = 'passed' | 'interrupted' | 'failed'`;
- `TestModule.state()` (`queued`, `pending`, `passed`, `failed`, `skipped`);
- `TestCase.result().state`;
- `diagnostic()` durations;
- `vitest.version`;
- loading a reporter given as a CLI path, through `runner.import(path)` and its default export;
- the `VITEST_MAX_WORKERS` and `UPDATE_SNAPSHOT` overrides;
- std-env's `isCI` and `isAgent`.

**Mitose's settings** [16]:

- The **arm-defining** settings are `MITOSE=1` and `MITOSE_PROBE_CACHE=0`.
- The **per run** setting is `MITOSE_STATS`.
- **Test-only**: `MITOSE_FAULT` (`die-before-connect`, `fork-fail`; fires for worker 2 only, and not for spare children, U19).
- **Tuning and diagnostics**, which must be absent unless given with `--env` for every arm:
  - `MITOSE_SPARES` (default 4);
  - `MITOSE_STAGE2`, `MITOSE_APP`, `MITOSE_APP_CHUNK`, `MITOSE_APP_CONC`;
  - `MITOSE_NEUTRAL`, `MITOSE_NO_SHAPE`, `MITOSE_WARM_ORDER`;
  - `MITOSE_REBIRTH_SO`;
  - `MITOSE_DEBUG`, `MITOSE_TRACE`, `MITOSE_DIAG` (writes files to `$TMPDIR`).
- **Set by the pool for its zygotes**: `MITOSE_SOCKET`, `MITOSE_KEY`, `MITOSE_DIST`, `MITOSE_FORK_MODE`, `LD_PRELOAD`.

`MITOSE_STATS` holds:

- `forks`, `zygotes`, `spareHits`, `spareMisses`, `spareLost`, `forkFailures`, `childSignals`;
- per zygote key: `forkMode`, `rebirthWorkers`, `warmed`, `warmFailed`, `warmMs`, `warmCache` (`miss`, `stale: <why>`, `hit`), `bound`, `stage2`, `app`, `poisoned`;
- `quiesceUs`, `quiesceMaxUs`, `forkCost`, `lateBound`, `lateEnvWrites`, and `diag` with `MITOSE_DIAG`.

## 14. Sources

1. hyperfine v2.0.0, https://github.com/sharkdp/hyperfine: README; `src/benchmark/mod.rs` (warm-up L215-246); `src/benchmark/executor.rs` (shell calibration L239-276); `src/outlier_detection.rs` (threshold 1.4826 × 10); `src/benchmark/scheduler.rs` (commands run one after another); `src/options.rs` (at least 10 runs); `src/output/warnings.rs`; CHANGELOG v2.0.0 (`--shell=none` default); issue #21, "Interleaved benchmark execution", open since 2018.
2. T. Kalibera, R. Jones, "Rigorous Benchmarking in Reasonable Time", ISMM 2013, https://kar.kent.ac.uk/33611/, sections 6, 9 and 10; and the technical report "Quantifying performance changes with effect size confidence intervals", University of Kent 4-12, 2012 (arXiv:2007.10899).
3. T. Mytkowicz, A. Diwan, M. Hauswirth, P. F. Sweeney, "Producing Wrong Data Without Doing Anything Obviously Wrong!", ASPLOS 2009, doi:10.1145/1508244.1508275, sections 2, 3, 4.2 and 7.
4. C. Curtsinger, E. D. Berger, "STABILIZER: Statistically Sound Performance Evaluation", ASPLOS 2013, https://people.cs.umass.edu/~emery/pubs/stabilizer-asplos13.pdf, sections 1, 4, 5.1 and 7: re-randomizing layout makes its effect Gaussian; one-time randomization (as ASLR) does not re-randomize within a process. LLVM-based, not applicable to Node.
5. A. Abedi, T. Brecht, "Conducting Repeatable Experiments in Highly Variable Cloud Computing Environments", ICPE 2017, https://research.spec.org/icpe_proceedings/2017/proceedings/p287.pdf, sections 3 and 4.
6. C. Laaber, J. Scheuner, P. Leitner, "Software microbenchmarking in the cloud. How bad is it really?", EMSE 2019, https://research.chalmers.se/publication/511491/file/511491_Fulltext.pdf, sections 5.2.2 and 6.1.
7. A. Georges, D. Buytaert, L. Eeckhout, "Statistically Rigorous Java Performance Evaluation", OOPSLA 2007, https://dri.es/files/oopsla07-georges.pdf, section 4.1.
8. E. Barrett et al., "Virtual Machine Warmup Blows Hot and Cold", OOPSLA 2017, arXiv:1602.00602, sections 3.5 and 4.
9. L. Bulej et al., "Duet Benchmarking: Improving Measurement Accuracy in the Cloud", ICPE 2020, arXiv:2001.05811. It runs alternatives in parallel on separate vCPUs, which does not fit whole multi-core test runs, so it is not used.
10. clock_gettime(2), https://man7.org/linux/man-pages/man2/clock_gettime.2.html; libuv `uv__hrtime` (`src/unix/linux.c`, CLOCK_MONOTONIC), used by Node's `process.hrtime`.
11. getrusage(2) and wait4(2) (Linux man-pages); prctl(2) `PR_SET_CHILD_SUBREAPER`; Linux `kernel/exit.c` (`find_new_reaper`, `wait_task_zombie`).
12. proc_pid_stat(5) (fields 14 to 17: utime, stime, cutime, cstime of waited-for children); proc_loadavg(5).
13. Control Group v2, https://docs.kernel.org/admin-guide/cgroup-v2.html: `cpu.stat`, `cpu.max`, `memory.max`, `cgroup.procs` migration rules.
14. CPU Performance Scaling, https://docs.kernel.org/admin-guide/pm/cpufreq.html; `randomize_va_space` in https://docs.kernel.org/admin-guide/sysctl/kernel.html; Linux `arch/x86/kernel/process.c` (`arch_align_stack`).
15. Vitest 5.0.1 and 5.0.5, as installed by the date-fns and TanStack Query suites (`vitest/dist`). Read for this design:
    - the `Reporter`, `TestModule`, `TestCase`, `ModuleDiagnostic` and `CachedTestFileResult` types (`chunks/plugin.d.*.d.ts`);
    - `ResultsCache`, `BaseSequencer`, the fs module cache's `generateCachePath`, and config resolution (`fsModuleCache`, `UPDATE_SNAPSHOT`, `VITEST_MAX_WORKERS`);
    - the CLI options `--cache` and `--fsModuleCache`;
    - `loadCustomReporterModule`;
    - std-env's `isCI` and `isAgent`.
16. This repository: `packages/pool/src/pool.mjs` and `packages/pool/src/zygote.mjs`.
17. pnpm 11.22.0 `bin/pnpm.mjs` (`module.enableCompileCache?.()`); corepack environment variables, https://github.com/nodejs/corepack#environment-variables.

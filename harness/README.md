# Harness

`@mitose/harness` (private workspace package) prepares benchmark suites, resolves the exact command for each arm, and runs the benchmark. Suites and the manifest format are described in `suites/README.md`. How the runner works, and why each number can be trusted, is in [DESIGN.md](DESIGN.md).

```sh
unset NODE_ENV
pnpm harness validate                    # every suites/*/manifest.json, plus the tracked-private check
pnpm harness validate <manifest>...      # given manifests (a private one by its path)
pnpm harness prepare <manifest>          # clone, install, write the overlay, check Vitest
pnpm harness resolve <manifest> --workers 8 [--arms a,b] [--wrapper "<words>"] [--env K=V]
pnpm harness run <manifest> --workers 8 [--plan]   # 2 warm-up + 10 measured rounds, every arm
pnpm test:harness                        # harness tests (node --test)
```

## Run settings

What depends on the machine is never in a manifest. `resolve` and `run` take it the same way:

- `--workers <n>` (required): Vitest's `--maxWorkers`.
- `--wrapper "<words>"`: a prefix for the whole command, for example `taskset -c 0-7`.
- `--env K=V` (repeatable): extra environment for every arm. Names the harness sets, and names an arm sets, are refused.

## resolve

`resolve` runs nothing. For each arm (all by default, or `--arms a,b`) it prints the run spec `run` would use:

- the working directory;
- the complete environment;
- the command;
- the pinned versions;
- the overlay and reporter digests;
- the spec hash;
- how the arm differs from stock;
- one shell line that runs it in an empty environment (`env -i`).

`--json` prints the same as JSON; `--elide-files` replaces a long file list with its count. `{run}` and `{state}` in the spec stand for the run's own directory and the arm's Mitose state directory.

## run

`run` prints the plan (arms, spec hashes, round order, seed, output directory), checks the suite is prepared, then runs it. Each run gets one line: verdict, wall time, test count, and reasons if it failed. A summary per arm comes at the end. Options:

| Option | Default | |
| --- | --- | --- |
| `--arms a,b` | all | arms to run (each is still checked against stock) |
| `--warmups <n>` | 2 | warm-up rounds, recorded but not measured |
| `--rounds <n>` | 10 | measured rounds |
| `--seed <n>` | random | seed of the round order; printed, and reproduces the order |
| `--timeout <s>` | 600 | per run; the whole process group is killed |
| `--out <dir>` | `<cache>/results/<suite>/<UTC time>` | the run directory; new or empty, never inside the repository |
| `--plan` | | print the plan, run nothing |

Exit status: 0 when every run passed, 1 when any failed (or the checkout changed), 130 when interrupted, 2 for a usage or spec error.

Each run starts from a clean environment, not the caller's: an `export MITOSE=1` or `CI=1` in your shell does not change what an arm runs. A run passes only if:

- it exits 0;
- it leaves no stray process;
- it has no unhandled error;
- every file and test passed or was skipped;
- the counts equal the manifest's `expected`;
- the Node, pnpm and Vitest versions that ran are the pinned ones;
- for Mitose arms, the pool forked one child per file in fork mode `rebirth`, and for other arms it wrote no stats.

The run directory:

```text
run.json                    the plan, with each arm's full spec and the host
runs/NNN/record.json        one record per run (verdict, reasons, wall time, counts, host samples)
runs/NNN/report.json        per-file and per-test states from the harness reporter
runs/NNN/mitose-stats.json  the pool's stats (Mitose arms)
runs/NNN/output.log         the command's output
state/<arm>/                the arm's Mitose state, kept across its runs
end.json                    written last; without it the directory is partial
```

Stdout never shows a file or test name, so it is safe for a private suite. Names stay in the run directory.

## Cache

Public suites are cloned into the harness cache: `--cache <dir>`, else `$MITOSE_HARNESS_CACHE`, else `$XDG_CACHE_HOME/mitose-harness` (default `~/.cache/mitose-harness`).

- `checkouts/<name>@<commit12>/`: a shallow checkout at the pinned commit. `prepare` reuses it if HEAD and the tracked files still match; `--fresh` clones again.
- `state/<name>/`: `prepared.json` (what the last successful `prepare` found), and the previous overlay if `prepare` replaced a different one.
- `results/<name>/<UTC time>/`: run directories.

## Tools

Every command runs with the Node that runs the harness, which must be the version in `.node-version`, and with the `pnpm` found next to it or on `PATH`. Version-manager shims are skipped: a cloned suite's own tool config (for example an untrusted `mise.toml`) can make them fail or switch versions.

Installs and the run command both use exactly the manifest's pnpm version: `corepack pnpm@<version>` when pnpm is corepack's shim, else `pnpm with <version>`. `prepare` prints it as `run pnpm`. Each run records the pnpm version that actually ran. `MITOSE_HARNESS_PNPM` overrides the pnpm to use.

Runs get `PATH` set to the pinned Node's directory followed by `/usr/local/bin:/usr/bin:/bin`. Installs keep the caller's environment, since they may need proxy or registry settings, with `NODE_ENV` removed.

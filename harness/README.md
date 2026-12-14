# Harness

`@mitose/harness` (private workspace package) prepares benchmark suites and resolves the command for each arm. Suites and the manifest format are described in `suites/README.md`. The run loop comes in a later unit.

```sh
unset NODE_ENV
pnpm harness validate                    # every suites/*/manifest.json, plus the tracked-private check
pnpm harness validate <manifest>...      # given manifests (a private one by its path)
pnpm harness prepare <manifest>          # clone, install, write the overlay, check Vitest
pnpm harness resolve <manifest> [--arm <name>] [--wrapper "<words>"] [--env K=V] [-- <args>]
pnpm test:harness                        # validator tests (node --test)
```

`resolve` runs nothing. For each arm (all arms by default) it prints the working directory, the environment, the command, how the arm differs from stock, and one shell line that runs it. `--json` prints the same as JSON; `--elide-files` replaces a long file list with its count. The machine-dependent part goes in through `--wrapper` (a command prefix), `--env` and the arguments after `--`, for example `-- --maxWorkers=8`.

## Cache

Public suites are cloned into the harness cache: `--cache <dir>`, else `$MITOSE_HARNESS_CACHE`, else `$XDG_CACHE_HOME/mitose-harness` (default `~/.cache/mitose-harness`).

- `checkouts/<name>@<commit12>/`: a shallow checkout at the pinned commit. `prepare` reuses it if HEAD and the tracked files still match; `--fresh` clones again.
- `state/<name>/`: the pool's preload manifest (`mitose-manifest.json` and its probe cache), `prepared.json` (what the last successful `prepare` found), and the previous overlay if `prepare` replaced a different one.

## Tools

Every command runs with the Node that runs the harness, which must be the version in `.node-version`, and with the `pnpm` found next to it or on `PATH`. Version-manager shims are skipped: a cloned suite's own tool config (for example an untrusted `mise.toml`) can make them fail or switch versions. Both directories go first on `PATH`, and `NODE_ENV` is removed.

Installs use exactly the manifest's pnpm version (`corepack pnpm@<version>` when pnpm is corepack's shim, else `pnpm with <version>`). In the run command, `pnpm` is whatever that pnpm resolves to in the suite (a `packageManager` field switches to its version), as in the 13 Dec benchmark. `prepare` prints it as `run pnpm`. `MITOSE_HARNESS_PNPM` overrides the pnpm to use.

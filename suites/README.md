# Benchmark suites

Each suite is a real Vitest project that the benchmark runs under stock Vitest and under Mitose. A suite is described by a manifest; the harness (`harness/`, run as `pnpm harness`) validates it, prepares the suite, prints the exact command for each arm, and runs the benchmark.

- `schema.json`: the manifest schema (strict: unknown keys are errors). `manifest.d.ts` has matching types.
- `date-fns/`: date-fns core, the `main` project of `pkgs/core` (3,167 tests in 253 files).
- `tanstack-query/`: six TanStack Query packages (2,172 tests in 114 files).

Each public suite directory holds `manifest.json` and its overlay template.

## Manifest

| Field | Meaning |
| --- | --- |
| `name`, `description` | Lowercase name; free text. |
| `visibility` | `public` (cloned from a public repository; manifest committed here) or `private` (a local checkout; manifest kept outside this repository). |
| `source` | `repo` (https URL, public only) or `path` (local checkout, private only), plus the full 40-character `commit`. |
| `cwd` | Where the run command starts, relative to the checkout root. |
| `packageManager` | `name` (pnpm), exact `version`, and `install` arguments (public only; prepare never installs into a private checkout). |
| `vitest` | The exact `version` that must be installed, and optionally `root`, the directory Vitest runs in (default `cwd`). |
| `overlay` | `template` (relative to the manifest) and `target` (relative to the checkout root) of the benchmark config. |
| `run` | `command` (up to and including `vitest run`), optional `projects` (each passed as `--project`), `files` (a list file, one test file per line, relative to `vitest.root`), `args` and non-secret `env` for every arm. |
| `exclude` | Files left out, each `{ "files": "<glob>", "reason": "..." }`, passed as `--exclude`. |
| `expected` | `tests` (and optionally `files`) that a correct stock run reports. |
| `arms` | Each arm as its difference from stock: `env` and `args`. `stock` must be present and set nothing. |

In `args`, `{overlay}` stands for the overlay's absolute path.

What depends on the machine is not part of a manifest: the worker count, CPU pinning, and any command wrapper (for example one that pins CPUs). The run environment supplies them: `resolve` and `run` take `--workers`, `--wrapper` and `--env`, and the validator rejects `--maxWorkers` in a manifest. A manifest's `env` may not set `NODE_ENV`, `PATH`, or a variable the harness sets for every run (see `harness/DESIGN.md`).

The four arms of the benchmark:

| Arm | Difference from stock |
| --- | --- |
| `stock` | none |
| `no-isolate` | `--no-isolate` (the ceiling) |
| `mitose` | `MITOSE=1` |
| `mitose-no-probe-cache` | `MITOSE=1 MITOSE_PROBE_CACHE=0` |

## Overlays

An overlay is the suite's own config plus what the benchmark needs. It switches the pool with `MITOSE=1` and isolation with `ISOLATE=0`, so every arm runs the same config and the same files. Templates contain no paths of their own. `prepare` fills in the quoted placeholders and writes the result to `overlay.target`:

- `'__MITOSE_POOL__'` (required): file URL of the pool (`packages/pool/src/pool.mjs`, or `--pool`).
- `'__MITOSE_STATE__'`: the arm's Mitose state directory, which holds the pool's preload manifest and probe cache. It is filled with `process.env.MITOSE_HARNESS_STATE`, which the harness sets for each arm, so arms never share Mitose state. An overlay prepared before this was a fixed path; prepare the suite again.
- `'__MITOSE_CHECKOUT__'`: the checkout root.

The pool is imported only when `MITOSE=1`, so the stock arms never load Mitose code.

## Private suites

A private suite (one whose code, file names or results must not be published) keeps its manifest, file list and overlay template in a directory outside this repository and is loaded by path, e.g. `pnpm harness prepare <dir>/manifest.json`. The validator refuses a private manifest inside the repository. `pnpm harness validate` also fails if any JSON file in the git index declares `"visibility": "private"`.

`prepare` treats a private checkout as read-only. It checks, with read-only git commands, that HEAD is the pinned commit, that no tracked file is modified, and that every listed file exists at that commit. It reports a mismatch and never fixes one. The only file it writes there is the overlay, and only if `overlay.target` is git-ignored and untracked.

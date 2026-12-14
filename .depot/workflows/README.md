# Depot CI workflows

Workflows in this directory run on [Depot CI](https://depot.dev/docs), billed to the maintainer's Depot organization. They use GitHub Actions syntax.

## Manual runs only

Every workflow here is triggered by `workflow_dispatch` only. There are no `push`, `pull_request` or `pull_request_target` triggers, and none should be added.

This repository is public. An automatic trigger would let anyone with a fork or a pull request spend the maintainer's compute, and `pull_request_target` would run untrusted code with access to the base repository. So workflows use no secrets, run with `permissions: contents: read`, and start only when the maintainer runs them.

## Running a workflow

You need the [Depot CLI](https://depot.dev/docs/cli/installation), logged in to an organization that has the Depot Code Access GitHub App installed for this repository. Check access with:

```sh
depot ci migrate preflight --org <org-id>
```

Run a workflow against your local working tree (uncommitted and unpushed changes are uploaded as a patch):

```sh
depot ci run --workflow .depot/workflows/hello.yml --org <org-id>
```

`--follow` streams logs, but only for a single job. For a matrix, pass `--job`, or follow each job separately:

```sh
depot ci status <run-id> --org <org-id>
depot ci logs <job-id> --org <org-id> --follow
depot ci metrics --run <run-id> --org <org-id>
```

## Workflows

- `hello.yml`: smoke test. Runs on `depot-ubuntu-24.04` (x86) and `depot-ubuntu-24.04-arm`, sets up Node from `.node-version` and pnpm through corepack, and prints the runner's kernel, CPU, memory, transparent huge pages, cgroup limits, gcc and Node.
- `smoke.yml`: proves the fork path on both runners. Builds the pool, writes `scripts/env-report.mjs`'s machine facts and the addon's `rebirthStatus()`, then runs `pnpm check:fixtures`, `pnpm check:fixtures:fault` and `pnpm test:stress`. Each job uploads one artifact, `smoke-<runner>`, with every step's log, `env.json` and the stress result line (`stress.json`); a failed job also gets the fixture check's per-run outputs. A job takes about 5.5 min on x86 and 7 min on Arm.

To check a matrix run's result, read each job's `conclusion` from `depot ci metrics --run <run-id> --org <org-id> -o json` (`depot ci status` says "finished" for success and failure alike), then fetch the artifacts:

```sh
depot ci artifacts list <run-id> --org <org-id>
depot ci artifacts download <artifact-id> --org <org-id> --output-file smoke.zip
```

## Cost guards

Depot offers no spending or threshold alerts (checked in the docs and the dashboard, December 2026). It offers usage caps instead: a monthly limit per product, set in the organization's Settings, after which jobs do not start until the next billing period.

- Depot CI cap: 66,700 vCPU-minutes per month, about $200 at the list rate of $0.003 per vCPU-minute.
- Every job sets `timeout-minutes`, so a hung job cannot run for long.

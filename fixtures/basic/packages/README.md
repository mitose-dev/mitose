# Fixture packages

These are the original fixture packages, kept byte for byte. They are installed as `file:` dependencies, so they sit in `node_modules` and Vitest externalizes them: Node loads them, not Vite's module runner. That puts them on the code path where Mitose may preload them in the zygote, before any test file runs. Each one checks that a forked child sees what a stock Vitest worker would see.

| Package | What it does at load | Imported by | What it exercises |
| --- | --- | --- | --- |
| `expect-ext` | Calls the global `expect.extend` to add `toBeFoo`, like `@testing-library/jest-dom`. | `tests/setup.ts` | Needs Vitest's globals (`globals: true`) when it loads. The `capture-*` tests call `toBeFoo`. |
| `env-pkg` | Reads `process.env.APP_MODE` (`'unset'` when missing). | `capture-*` | The setup file sets `APP_MODE`. The package must see the value set by the setup file, so preloading it earlier would read `'unset'`. |
| `ssr-pkg` | Reads `process.env.SSR`. | `capture-*`, `late-env` | Must see the value Vitest sets for the run (`'1'`). `late-env` writes `SSR` inside a test body, after imports. That late write must not stop `ssr-pkg` from being preloaded. |
| `console-pkg` | Checks whether `console.timeStamp` exists, and binds `console.log` with `console.log.bind(console)`. | `capture-*` | The console it sees at load must be the one a test run has. In a Vitest run `timeStamp` is absent, so `hasTimeStamp` is `false`. The bound `log` must still work. |
| `state-pkg` | CommonJS (`"type": "commonjs"`), with a counter in module state: `exports.next = () => ++n`. | `gen-01` to `gen-60` | Each test file must get a fresh copy: `next()` returns 1 in every file. Being CommonJS, it goes through Node's `require` cache, not the ES module loader. |
| `region-pkg` | Reads `process.env.MT_REGION` (`'none'` when missing). Nothing in the fixture sets it. | `poison` | The value read at load must match the value in the run's environment. |
| `poison-pkg` | Exports `ok = 1` and does nothing else (the original file has trailing spaces, kept as is). | `poison` | A plain import in a file that also calls `vi.mock('../src/guard', ...)`. It must load as usual. It does not throw. |

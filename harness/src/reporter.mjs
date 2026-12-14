// Vitest reporter of the benchmark harness, passed to every arm with --reporter. It writes
// the outcome of the run, as Vitest itself sees it, to the file named by
// MITOSE_HARNESS_REPORT. Vitest's JSON reporter is not used: it calls a file whose worker
// died "passed". Here a file's state is TestModule.state(), each test's is
// TestCase.result().state, and unhandled errors (a dead worker is one) are listed.
//
// It also records what actually ran: Node, Vitest, and pnpm (from the user agent pnpm sets
// for the processes it starts), so the harness can check them against the run spec.
import fs from 'node:fs';
import path from 'node:path';

export default class HarnessReporter {
  onInit(vitest) {
    this.vitest = vitest;
    this.start = performance.now();
  }

  onTestRunEnd(testModules, unhandledErrors, reason) {
    const out = process.env.MITOSE_HARNESS_REPORT;
    if (!out) return;
    const root = this.vitest.config.root;
    const report = {
      schemaVersion: 0,
      reason,
      // From Vitest's onInit to the end of the run, inside the Vitest process: the run's wall
      // time without pnpm and Node startup or teardown.
      durationMs: performance.now() - this.start,
      versions: {
        node: process.versions.node,
        vitest: this.vitest.version,
        pnpm: process.env.npm_config_user_agent?.match(/^pnpm\/(\S+)/)?.[1] ?? null,
      },
      unhandledErrors: unhandledErrors.map((e) => String(e?.message ?? e).split('\n')[0]),
      modules: testModules.map((m) => ({
        project: m.project.name,
        file: path.relative(root, m.moduleId),
        state: m.state(),
        tests: Array.from(m.children.allTests(), (t) => ({ name: t.fullName, state: t.result().state })),
      })),
    };
    fs.writeFileSync(out, JSON.stringify(report));
  }
}

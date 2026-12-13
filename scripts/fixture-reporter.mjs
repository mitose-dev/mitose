// Vitest reporter for scripts/check-fixtures.mjs. Writes what the JSON reporter leaves out
// or gets wrong, to the file named by CHECK_FIXTURES_OUT:
//   - unhandled errors: a worker that dies is reported here, not as a failed test
//   - per-file state from Vitest's own TestModule.state(): the JSON reporter calls a file
//     "passed" whenever it has no failed test, including one whose worker died mid-test
//   - per-test state, and the reason the run ended
import fs from 'node:fs';
import path from 'node:path';

export default class FixtureReporter {
  onInit(vitest) {
    this.root = vitest.config.root;
  }

  onTestRunEnd(testModules, unhandledErrors, reason) {
    const out = process.env.CHECK_FIXTURES_OUT;
    if (!out) return;
    const files = {};
    for (const m of testModules) {
      const tests = {};
      for (const t of m.children.allTests()) tests[t.fullName] = t.result().state;
      files[path.relative(this.root, m.moduleId)] = { state: m.state(), tests };
    }
    const errors = unhandledErrors.map((e) => String(e?.message ?? e).split('\n')[0]);
    fs.writeFileSync(out, JSON.stringify({ reason, unhandledErrors: errors, files }, null, 2));
  }
}

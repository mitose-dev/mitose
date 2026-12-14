// Proves scripts/check-fixtures.mjs catches a misbehaving Mitose: runs it with
// MITOSE_FAULT=die-before-connect (the forked child for worker 2 exits before it connects,
// see packages/pool/src/zygote.mjs) and passes only when the check fails for that reason:
//   - check-fixtures exits non-zero
//   - every Mitose run (mitose-1, mitose-2, crash-mitose) reports a difference from stock
//   - nothing else went wrong: stock baselines fine, no run crashed or left no report
//
// Runs with MITOSE_SPARES=0: the fault fires only when a child is forked for its worker,
// not when the pool hands the worker a pre-forked spare. With spares, whether worker 2 gets
// a fresh fork depends on timing (on 2 cores almost every child is a spare), so the fault
// could miss a suite. The parity check itself (check-fixtures.mjs) keeps spares on.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FAULT = 'die-before-connect';
const MITOSE_RUNS = ['mitose-1', 'mitose-2', 'crash-mitose'];
const here = path.dirname(fileURLToPath(import.meta.url));
const summaryFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mitose-fault-')), 'summary.json');

console.log(`check-fixtures with MITOSE_FAULT=${FAULT} MITOSE_SPARES=0; it must fail\n`);
const env = { ...process.env, MITOSE_FAULT: FAULT, MITOSE_SPARES: '0', CHECK_FIXTURES_SUMMARY: summaryFile };
delete env.NODE_ENV;
const r = spawnSync(process.execPath, [path.join(here, 'check-fixtures.mjs')], { env, stdio: 'inherit' });

let summary = null;
try { summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8')); } catch {}
fs.rmSync(path.dirname(summaryFile), { recursive: true, force: true });

const wrong = [];
if (r.status === 0) wrong.push('check-fixtures exited 0: the planted fault was not caught');
else if (r.status !== 1) wrong.push(`check-fixtures ended with ${r.signal ? `signal ${r.signal}` : `exit ${r.status}`}, expected exit 1`);
if (!summary) wrong.push('check-fixtures wrote no summary');
else {
  for (const run of MITOSE_RUNS) {
    if (!summary.problems.some((p) => p.kind === 'difference' && p.run === run)) wrong.push(`no difference reported for ${run}`);
  }
  for (const p of summary.problems.filter((p) => p.kind !== 'difference')) wrong.push(`unrelated problem: [${p.kind}] ${p.detail}`);
}

console.log(`\ncheck-fixtures exit code with the fault: ${r.status ?? r.signal}`);
if (wrong.length) {
  console.log('FAIL: the planted fault was not caught as expected');
  for (const w of wrong) console.log(`  - ${w}`);
  process.exit(1);
}
console.log(`PASS: the planted fault was caught (${summary.problems.length} difference(s) across ${MITOSE_RUNS.join(', ')})`);

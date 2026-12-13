// Fork-safety stress test. MODE=none|st|rb (rb needs LD_PRELOAD=build/rebirth.so, st needs
// --single-threaded). Forks N children from a warmed parent, P at a time; each child does
// GC-heavy and JIT-heavy work plus async fs/crypto, then reports and exits. A child that
// does not finish within HANG_MS counts as a hang and is killed.
//
// Exits 1 unless all N children finished, with no crash and no hang.
// STRESS_FAULT=abort|hang plants a fault in every 50th child (from child 7) to prove that:
// abort calls process.abort(), hang never exits.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const native = require('../build/mitose_fork.node');
const MODE = process.env.MODE ?? 'none';
const N = Number(process.env.N ?? 60);
const P = Number(process.env.P ?? 4);
const HANG_MS = Number(process.env.HANG_MS ?? 20000);
const FAULT = process.env.STRESS_FAULT;
if (FAULT && FAULT !== 'abort' && FAULT !== 'hang') { console.log(`unknown STRESS_FAULT=${FAULT} (abort or hang)`); process.exit(2); }
const faulty = (i) => FAULT && i % 50 === 7;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mitose-stress-'));

if (MODE === 'rb') {
  const s = native.rebirthStatus();
  if (!s.ok) { console.log(JSON.stringify({ mode: MODE, error: s.reason })); process.exit(2); }
  native.enableRebirth();
}

// Warm the parent: a large live heap, compiled code, background tasks in flight.
const keep = [];
for (let i = 0; i < 200_000; i++) keep.push({ i, s: 'x' + i, a: [i, i + 1] });
function hot(n) { let t = 0; for (let i = 0; i < n; i++) t = (t + ((i * 2654435761) >>> 0)) % 1000003; return t; }
hot(2e6);

function childWork() {
  const t0 = performance.now();
  // GC: churn young and old generation (scavenges, concurrent marking, compaction).
  let live = [];
  for (let r = 0; r < 40; r++) {
    const batch = [];
    for (let i = 0; i < 20_000; i++) batch.push({ r, i, s: 'y' + i });
    live.push(batch);
    if (live.length > 10) live = live.slice(5);
  }
  // JIT: fresh functions hot enough for Maglev/TurboFan (concurrent compilation).
  let acc = 0;
  for (let k = 0; k < 20; k++) {
    const f = new Function('n', `let t=${k};for(let i=0;i<n;i++)t=(t*31+i)%1000003;return t`);
    acc += f(300_000);
  }
  acc += hot(1e6);
  return { acc, ms: performance.now() - t0 };
}

function v8Threads() {
  try {
    return fs.readdirSync('/proc/self/task').filter((t) => {
      try { return fs.readFileSync(`/proc/self/task/${t}/comm`, 'utf8').trim() === 'V8Worker'; } catch { return false; }
    }).length;
  } catch { return -1; }
}

async function child(i) {
  const w = childWork();
  if (faulty(i) && FAULT === 'abort') process.abort();
  if (faulty(i) && FAULT === 'hang') await new Promise(() => setInterval(() => {}, 1000));
  await fs.promises.readFile(import.meta.filename);
  await new Promise((res, rej) => crypto.pbkdf2('p', 's', 2000, 32, 'sha256', (e) => (e ? rej(e) : res())));
  if (process.env.WT) {
    // worker_threads in a child: its shutdown drains the platform's worker queue
    const { Worker } = await import('node:worker_threads');
    const wk = new Worker("let t=0;for(let i=0;i<3e6;i++)t+=i%7;require('node:worker_threads').parentPort.postMessage(t)", { eval: true });
    await new Promise((res) => wk.once('message', res));
    await wk.terminate();
  }
  const w2 = childWork();
  fs.writeFileSync(path.join(dir, `${i}.json`), JSON.stringify({ ms: w.ms + w2.ms, v8Workers: v8Threads() }));
  native.exit(0);
}

const results = [];
let hangs = 0, crashes = 0, unreadable = 0, quiesceUs = 0;
const t0 = performance.now();
for (let base = 0; base < N; base += P) {
  const pids = new Map();
  for (let i = base; i < Math.min(N, base + P); i++) {
    if (process.env.PREWORK) {
      // Fresh functions called enough to queue background (Sparkplug) compiles, so a
      // compile can finish while the fork waits for the workers to go idle.
      for (let k = 0; k < 400; k++) {
        const f = new Function('n', `let t=${i * 1000 + k};for(let j=0;j<n;j++)t=(t*7+j)%1000003;return t`);
        for (let c = 0; c < 8; c++) f(50);
      }
    }
    const pid = native.fork();
    if (pid === 0) { await child(i); }
    quiesceUs += native.lastFork().waitedUs;
    pids.set(i, pid);
  }
  const deadline = performance.now() + HANG_MS;
  for (const [i, pid] of pids) {
    const file = path.join(dir, `${i}.json`);
    while (!fs.existsSync(file) && performance.now() < deadline) {
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      if (!alive) break;
      await new Promise((r) => setTimeout(r, 5));
      native.reap();
    }
    if (fs.existsSync(file)) {
      // the file can be seen before it is fully written
      let r; for (let t = 0; t < 50 && !r; t++) { try { r = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { await new Promise((x) => setTimeout(x, 5)); } }
      if (r) results.push(r); else unreadable++;
    } else {
      let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
      if (alive) { hangs++; try { process.kill(pid, 'SIGKILL'); } catch {} } else crashes++;
    }
  }
  native.reap();
}
const ms = results.map((r) => r.ms).sort((a, b) => a - b);
const ok = results.length === N && hangs === 0 && crashes === 0 && unreadable === 0;
console.log(JSON.stringify({
  mode: MODE, fault: FAULT ?? null, children: N, finished: results.length, hangs, crashes, unreadable,
  medianChildWorkMs: Math.round(ms[ms.length >> 1] ?? 0),
  v8WorkersInChild: [...new Set(results.map((r) => r.v8Workers))],
  avgQuiesceUs: Math.round(quiesceUs / N),
  wallMs: Math.round(performance.now() - t0),
}));
fs.rmSync(dir, { recursive: true, force: true });
if (!ok) {
  console.log(`FAIL: ${N - results.length} of ${N} children did not finish (${crashes} crashed, ${hangs} hung, ${unreadable} unreadable)`);
  process.exit(1);
}
console.log(`PASS: all ${N} children finished`);

// Zygote: runs Vitest's own worker runtime once (environment setup + warm imports),
// never runs a test, and forks one child per test-file worker. Each child talks to
// the main process over its own Unix socket.
import net from 'node:net';
import { Console } from 'node:console';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import nodeCrypto, { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { writeFrame, readFrames } from './frames.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';

const require = createRequire(import.meta.url);
const native = require('../build/mitose_fork.node');
const SOCKET = process.env.MITOSE_SOCKET;
const KEY = process.env.MITOSE_KEY;
const FAULT = process.env.MITOSE_FAULT; // test-only fault injection

// Fork safety mode chosen by the pool. Rebirth's runtime checks run before anything else;
// if they fail the pool restarts this zygote with --single-threaded.
let rebirthWorkers = null;
let zygoteRunner = null; // Vitest's module runner, once the zygote's own empty collect made it
let appPreloaded = false;
let heldBack = [];  // stage 1: roots held back (env reads) or that failed to load
const ZT = process.env.MITOSE_TRACE;
const ztrace = (...a) => { if (ZT) fs.appendFileSync(ZT, `z${realPid()}\t@${Date.now()} ${a.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')}\n`); };
// Node caches process.pid on first read, so a process forked after that reads its parent's.
const realPid = () => { try { return Number(fs.readlinkSync('/proc/self')); } catch { return process.pid; } };
let neutralMocks = new Set(); // mocked by every file with an empty module: importers keep no bindings
let busy = null;

// ---- Fresh randomness after fork ------------------------------------------------------
// A fork copies every random-number state in the process, so without this each child
// would draw the same sequence: V8's Math.random cache and state, and Node's cached
// entropy behind crypto.randomUUID and crypto.randomInt. OpenSSL's generator (randomBytes,
// randomFillSync, getRandomValues) reseeds itself after fork, so it is the source here.
// A module that already drew randomness from its own pool while loading in the zygote
// keeps that pool (a known limit, listed in the RFC).
function reseedRandom() {
  const buf = new Uint32Array(1024);
  let i = buf.length;
  const random = function random() {
    if (i >= buf.length - 1) { nodeCrypto.randomFillSync(buf); i = 0; }
    const a = buf[i++] >>> 5; const b = buf[i++] >>> 6;
    return (a * 67108864 + b) / 9007199254740992;
  };
  Object.defineProperty(Math, 'random', { value: random, writable: true, configurable: true, enumerable: false });
  const uuid = nodeCrypto.randomUUID;
  nodeCrypto.randomUUID = function randomUUID(options) { return uuid({ ...options, disableEntropyCache: true }); };
  const randomIntNoCache = (min, max) => {
    const range = max - min;
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || range <= 0 || range > 2 ** 48 - 1) throw new RangeError('randomInt: invalid range');
    const limit = 2 ** 48 - (2 ** 48 % range);
    const b = Buffer.alloc(6);
    for (;;) { nodeCrypto.randomFillSync(b); const x = b.readUIntBE(0, 6); if (x < limit) return min + (x % range); }
  };
  const randomInt = nodeCrypto.randomInt;
  nodeCrypto.randomInt = function (min, max, cb) {
    if (typeof max === 'function' || max === undefined) { cb = max; max = min; min = 0; }
    if (typeof cb !== 'function') return randomIntNoCache(min, max);
    let v; try { v = randomIntNoCache(min, max); } catch (e) { return randomInt(min, max, cb); }
    process.nextTick(cb, null, v);
  };
  syncBuiltinESMExports(); // `import { randomUUID } from 'node:crypto'` sees the patched function
  const web = globalThis.crypto;
  if (web && typeof web.randomUUID === 'function') {
    try { Object.defineProperty(web, 'randomUUID', { value: () => uuid({ disableEntropyCache: true }), writable: true, configurable: true }); } catch {}
  }
}    // a running stage-2 preload; forks wait for it
if (process.env.MITOSE_FORK_MODE === 'rebirth') {
  const s = native.rebirthStatus();
  if (!s.ok) {
    process.stderr.write(`[mitose] fork-safe thread rebirth unavailable (${s.reason}); using --single-threaded\n`);
    process.exit(77);
  }
  native.enableRebirth();
  rebirthWorkers = s.workers;
}
// Keep the preload out of processes that tests start.
delete process.env.LD_PRELOAD;
delete process.env.MITOSE_FORK_MODE;

const { init, runBaseTests, setupEnvironment } = await import(
  pathToFileURL(`${process.env.MITOSE_DIST}/worker.js`).href
);

// The worker runtime posts through `out`; in a child it is swapped to the child's socket.
let out = null;
let isChild = false;
const handlers = new Set();
const dispatch = (msg) => { for (const h of handlers) h(msg); };

// Child-side recording of externalized modules, for the next run's warm list.
const fetchIds = new Map();
const externals = new Set();
const appModules = new Set(); // ids of source modules this child's file evaluated through Vitest
const mockedIds = new Set();
// For each mocked id, how many exports its mock had in this file (null: never evaluated).
function mockShapes() {
  const out = {};
  for (const id of mockedIds) {
    const node = zygoteRunner?.evaluatedModules?.getModuleById(zygoteRunner.mocker.getMockPath(id));
    out[id] = node?.exports && typeof node.exports === 'object' ? Object.keys(node.exports).length : null;
  }
  return out;
}  // module ids this child's setup files and test file mocked
let childTestFile = null;
// Env keys whose value this child changed before its test file finished loading (setup
// files, top-level code): those are values a preloaded module could have read differently.
// Writes inside test bodies come after the file's static imports ran, so they are kept
// apart (lateEnvWrites) and only reported.
const envWrites = new Set();
const lateEnvWrites = new Set();
let loadPhase = true;
let childRealEnv = null;      // the child's env object behind its write-tracing proxy
let wantSetupEnv = false;     // the pool asked this child for its setup-time env values
let setupSnapshot = null;     // { key: value | null } of load-phase writes, at collection
// MITOSE_DIAG=1: per-child counters (RPC waits by method, modules the child loaded itself)
const DIAG = process.env.MITOSE_DIAG === '1' || process.env.MITOSE_DIAG === '2';
const DIAG_LIST = process.env.MITOSE_DIAG === '2'; // also write each child's loaded files
const diag = { rpc: {}, childLoads: 0, forkedAt: 0, mockInvalidated: 0, mockedNow: [] };
const childLoadList = [];
const rpcStart = new Map();
function track(msg, outgoing) {
  if (!isChild || !msg || typeof msg !== 'object') return;
  if (DIAG) {
    if (outgoing && msg.t === 'q' && msg.i) rpcStart.set(msg.i, [msg.m, performance.now()]);
    else if (!outgoing && msg.t === 's' && rpcStart.has(msg.i)) {
      const [m, t0] = rpcStart.get(msg.i);
      rpcStart.delete(msg.i);
      const e = (diag.rpc[m] ??= { n: 0, ms: 0 });
      e.n++; e.ms += performance.now() - t0;
    }
  }
  if (outgoing) {
    if (msg.t === 'q' && msg.i && (msg.m === 'fetch' || msg.m === 'fetchWarmModules')) fetchIds.set(msg.i, msg.m);
    return;
  }
  if (msg.t !== 's' || !msg.i || !fetchIds.has(msg.i)) return;
  const method = fetchIds.get(msg.i);
  fetchIds.delete(msg.i);
  if (!msg.r) return;
  const results = method === 'fetch' ? [msg.r] : Object.values(msg.r);
  for (const r of results) {
    if (!r) continue;
    if (typeof r.externalize === 'string') { if (r.type !== 'builtin') externals.add(r.externalize); }
    else if (typeof r.id === 'string' && r.id !== childTestFile && !r.id.startsWith('mock:')) appModules.add(r.id);
  }
}

let stopping = false;
let synthetic = null; // { resolve } while the zygote runs its own empty collect
function post(msg) {
  if (synthetic && msg && msg.__vitest_worker_response__ && msg.type === 'testfileFinished') {
    synthetic.resolve(msg.error ?? null);
    return; // Vitest never asked for this run; don't tell it
  }
  track(msg, true);
  if (isChild && loadPhase && msg && msg.m === 'onCollected') {
    loadPhase = false;
    setupSnapshot = Object.fromEntries([...envWrites].map((k) => [k, childRealEnv?.[k] ?? null]));
    // In memory only, over the local socket: the values setup files wrote, so the zygote can
    // preload under the same environment the tests load under. Never written to disk.
    if (wantSetupEnv) writeFrame(out, { __mitose__: 'setup-env', values: setupSnapshot });
  }
  if (isChild && msg && msg.__vitest_worker_response__ && msg.type === 'stopped') {
    stopping = true;
    if (DIAG) diag.childMs = performance.now() - diag.forkedAt;
    if (DIAG_LIST) {
      const dir = path.join(os.tmpdir(), 'mitose-child-loads');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${realPid()}.txt`), childLoadList.join('\n'));
    }
    const setupHashes = setupSnapshot ? Object.fromEntries(Object.entries(setupSnapshot).map(([k, v]) => [k, sha(v === null ? '\u0000deleted' : v)])) : {};
    writeFrame(out, { __mitose__: 'record', externals: [...externals], appModules: [...appModules], mockedIds: [...mockedIds], mockShapes: mockShapes(), envWrites: [...envWrites], lateEnvWrites: [...lateEnvWrites], setupHashes, diag: DIAG ? diag : undefined });
    writeFrame(out, msg, () => native.exit(0));
    return;
  }
  writeFrame(out, msg);
}

init({
  post,
  on: (cb) => handlers.add(cb),
  off: (cb) => handlers.delete(cb),
  teardown() {},
  runTests: (state, traces) => runBaseTests('run', state, traces),
  collectTests: (state, traces) => runBaseTests('collect', state, traces),
  setup: setupEnvironment,
  onModuleRunner(runner) { zygoteRunner = runner; },
});

// The control connection to the pool. A stage-2 builder (a fork of this zygote) opens its
// own and from then on acts as a zygote itself.
let ctl;
let ctlGen = 0;
function connectControl(hello) {
  const gen = ++ctlGen;
  ctl = net.connect(SOCKET);
  out = ctl;
  writeFrame(ctl, hello);
  readFrames(ctl, (msg) => { if (gen === ctlGen) onControl(msg); });
  // The pool went away (run over, or it was killed): a zygote or builder must not linger.
  ctl.on('close', () => { if (gen === ctlGen && !isChild) native.exit(0); });
  ctl.on('error', () => {});
}
connectControl({ __mitose__: 'hello', role: 'zygote', key: KEY });
// Reap finished children and tell the pool how each one ended, so a child that dies
// before connecting, or during teardown, fails its file instead of hanging Vitest.
const childTokens = new Map(); // pid -> token
const reaper = setInterval(() => {
  for (const [pid, code, signal] of native.reapStatus()) {
    const token = childTokens.get(pid);
    childTokens.delete(pid);
    if (token) writeFrame(ctl, { __mitose__: 'child-exit', token, pid, code, signal });
  }
}, 100);
reaper.unref();

let setupContext = {};

async function onControl(msg) {
  // A fork returns inside this loop. If one socket read carried several control
  // frames, the child would go on to act on the zygote's remaining frames (and fork
  // again with another worker's token). Children ignore the zygote's control stream.
  if (isChild) return;
  if (msg && msg.__mitose__ === 'setup') {
    setupContext = msg.start?.context ?? {};
    return dispatch(msg.start);
  }
  if (msg && msg.__mitose__ === 'warm') return warm(msg.ids, msg.varying ?? [], msg.cached ?? null, msg.runContext ?? null);
  if (msg && msg.__mitose__ === 'fork') return fork(msg);
  if (msg && msg.__mitose__ === 'stage2') return startBuilder(msg);
  dispatch(msg); // RPC traffic for the setup phase
}

// ---- Run-shaped warming --------------------------------------------------------------
// Packages can read test-run state while they load: react-dom feature-detects
// console.timeStamp, jest-dom calls the global `expect`, others read process.env.SSR.
// So warming happens under the state Vitest's own runtime establishes before any test
// file runs, produced by Vitest's own functions where they can be found:
//   - test API globals (registerApiGlobally) when `globals: true`
//   - Vitest's intercepted console (createCustomConsole)
//   - process.env.SSR, as setupGlobalEnv sets it for this environment
// In each child Vitest's setup runs again and writes the same values.
const CLIENT_ENVIRONMENTS = new Set(['jsdom', 'happy-dom']);
let shaped = false;
async function applyRunShape() {
  if (shaped) return;
  shaped = true;
  const config = setupContext.config ?? {};
  const envName = setupContext.environment?.name ?? 'node';
  process.env.SSR = CLIENT_ENVIRONMENTS.has(envName) ? '' : '1';
  const internals = await findVitestInternals();
  if (config.globals && internals.registerApiGlobally) internals.registerApiGlobally();
  if (!config.disableConsoleIntercept) {
    globalThis.console = internals.createCustomConsole
      ? internals.createCustomConsole()
      : new Console({ stdout: process.stdout, stderr: process.stderr });
  }
}

// Vitest's chunk file names are hashed; find the two functions by their export.
async function findVitestInternals() {
  const found = {};
  const dir = path.join(process.env.MITOSE_DIST, 'chunks');
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const name of ['registerApiGlobally', 'createCustomConsole']) {
      if (!found[name] && text.includes(`export { ${name} }`)) {
        found[name] = (await import(pathToFileURL(path.join(dir, f)).href))[name];
      }
    }
    if (found.registerApiGlobally && found.createCustomConsole) break;
  }
  return found;
}

// ---- Input tracing --------------------------------------------------------------------
// The probe records which environment variables each warm root reads while it loads
// (`*` when it enumerates them). A root that reads a key some test-run code changes
// (`varying`, learned from children) would capture a value the test never sees, so it is
// not preloaded.
async function importAll(ids, failed, reads) {
  const ok = [];
  let current = null;
  const realEnv = process.env;
  if (reads) {
    const note = (k) => { if (current && typeof k === 'string') reads[current].add(k); };
    process.env = new Proxy(realEnv, {
      get(t, k) { note(k); return Reflect.get(t, k); },
      has(t, k) { note(k); return Reflect.has(t, k); },
      ownKeys(t) { note('*'); return Reflect.ownKeys(t); },
    });
  }
  try {
    for (const id of ids) {
      current = id;
      if (reads) reads[id] = new Set();
      try { await import(id); ok.push(id); } catch (e) { failed.push(`${id}: ${e && e.message}`); }
    }
  } finally {
    current = null;
    process.env = realEnv;
  }
  return ok;
}

// A failed ES module evaluation is cached, so trying the list in the zygote itself would
// poison every child. The list is tried in a throwaway fork instead.
async function probe(ids) {
  const file = path.join(os.tmpdir(), `mitose-probe-${realPid()}.json`);
  const pid = native.fork();
  if (pid === 0) {
    isChild = true;
    clearInterval(reaper);
    ctl.destroy();
    const failed = [];
    const reads = {};
    // Every file the list loads, so a cached result can be checked against them later.
    const loaded = new Set();
    registerHooks({
      load(url, context, nextLoad) {
        if (url.startsWith('file:')) loaded.add(url);
        return nextLoad(url, context);
      },
    });
    const ok = await importAll(ids, failed, reads);
    const out = {};
    for (const [id, keys] of Object.entries(reads)) out[id] = [...keys];
    const files = [...loaded].map((u) => fileURLToPath(u));
    fs.writeFileSync(file, JSON.stringify({ ok, failed, reads: out, files }));
    native.exit(0);
  }
  const [, code] = native.wait();
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ok: [], failed: [`probe exited ${code} without a result`], reads: {}, files: [] };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// '*' = the module listed the env's keys. In stage 1 the key set can differ from what tests
// see, so it binds; after the setup env is replayed the key sets match, and only the values
// it then reads (tracked one by one) matter.
const bindsTo = (keys, varying, keySetMatches = false) =>
  keys.filter((k) => k === '*' ? !keySetMatches && varying.size > 0 : varying.has(k));
const idsOfFailures = (failed) => failed.filter((f) => f.startsWith('/') || f.startsWith('file:')).map((f) => f.slice(0, f.indexOf(': ')));

// ---- Probe cache -----------------------------------------------------------------------
// The probe's result (the proven list, what failed, what was held back and why) is reused
// across runs while nothing it depended on changed:
//   - inputs: the candidate list, the varying keys, Node, its flags, Vitest, the run shape
//   - every file the proven list loaded (size and modification time)
//   - the values of the env vars those modules read (stored as a hash, never the values)
// A stale entry is simply re-probed. If a cached import throws anyway, the zygote exits
// with POISONED; the pool drops the entry and starts a fresh zygote that probes.
const POISONED = 78;
const sha = (v) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');

const inputKey = (ids, varying, noShape) => sha(inputsOf(ids, varying, noShape));

function inputsOf(ids, varying, noShape) {
  const config = setupContext.config ?? {};
  let vitest = null;
  try { vitest = JSON.parse(fs.readFileSync(path.join(process.env.MITOSE_DIST, '..', 'package.json'), 'utf8')).version; } catch {}
  return ({
    ids: [...ids].sort(), varying: [...varying].sort(), node: process.version, execArgv: process.execArgv, vitest,
    shape: noShape ? null : { globals: !!config.globals, console: !config.disableConsoleIntercept, env: setupContext.environment?.name ?? 'node' },
  });
}

function fileStamps(files) {
  return files.map((f) => {
    try { const st = fs.statSync(f); return [f, st.size, Math.round(st.mtimeMs)]; } catch { return [f, -1, -1]; }
  });
}

const envKeysOf = (reads) => [...new Set(Object.values(reads).flat())].filter((k) => k !== '*').sort();
const envHash = (keys) => sha(keys.map((k) => [k, process.env[k] ?? null]));

function staleReason(entry) {
  for (const [f, size, mtime] of entry.files) {
    let st;
    try { st = fs.statSync(f); } catch { return `missing ${f}`; }
    if (st.size !== size || Math.round(st.mtimeMs) !== mtime) return `changed ${f}`;
  }
  if (envHash(entry.envKeys) !== entry.envHash) return 'an env var the preloads read changed';
  return null;
}

// The zygote runs one empty "collect" through Vitest's real worker code, so Vitest itself
// creates the module runner (needed to preload source modules) and does its per-process setup.
async function syntheticCollect(runContext) {
  if (!runContext || zygoteRunner) return !!zygoteRunner;
  const error = await new Promise((resolve) => {
    synthetic = { resolve };
    dispatch({ __vitest_worker_request__: true, type: 'collect', context: { ...runContext, files: [], invalidates: [] } });
  });
  synthetic = null;
  return !error && !!zygoteRunner;
}

async function warm(ids, varyingList, cached, runContext) {
  if (process.env.MITOSE_APP !== '0' && runContext) {
    try { await syntheticCollect(runContext); } catch { /* app preload stays off */ }
  }
  const t0 = performance.now();
  // MITOSE_NO_SHAPE=1 turns both fixes off, to show what they prevent.
  const noShape = process.env.MITOSE_NO_SHAPE === '1';
  if (!noShape) await applyRunShape();
  const varying = new Set(noShape ? [] : varyingList);
  const key = inputKey(ids, varying, noShape);

  let cacheState = cached ? 'stale: inputs changed' : 'miss';
  if (cached && cached.inputKey === key) {
    const why = staleReason(cached);
    if (!why) {
      const failedNow = [];
      const ok = await importAll(cached.verified, failedNow, null);
      if (failedNow.length) {
        writeFrame(ctl, { __mitose__: 'poisoned', failed: failedNow }, () => native.exit(POISONED));
        return;
      }
      heldBack = [...Object.keys(cached.bound ?? {}), ...idsOfFailures(cached.failed ?? [])];
      writeFrame(ctl, {
        __mitose__: 'ready', ok: ok.length, failed: cached.failed, bound: cached.bound,
        warmedReads: cached.warmedReads, ms: performance.now() - t0, rebirthWorkers, cacheState: 'hit',
      });
      return;
    }
    cacheState = `stale: ${why}`;
  }

  const failed = [];
  const bound = {};
  let reads = {};
  let files = [];
  let candidates = ids;
  let verified = ids.length === 0;
  // Dropping a root can move a shared dependency's first load (and its reads) to a later
  // root, so repeat until one probe of the exact final list reads no varying key.
  for (let round = 0; round < 5 && !verified; round++) {
    const r = await probe(candidates);
    if (round === 0) failed.push(...r.failed);
    const drop = new Set();
    for (const id of r.ok) {
      const hit = bindsTo(r.reads[id] ?? [], varying);
      if (hit.length) { drop.add(id); bound[id] = hit; }
    }
    candidates = r.ok.filter((id) => !drop.has(id));
    reads = r.reads;
    files = r.files ?? [];
    verified = drop.size === 0;
  }
  if (!verified) candidates = []; // could not prove a clean list; preload nothing
  let zygoteLoads = null;
  if (DIAG) {
    zygoteLoads = [];
    registerHooks({ load(url, context, nextLoad) { zygoteLoads.push(url); return nextLoad(url, context); } });
  }
  const ok = await importAll(candidates, failed, null);
  if (DIAG) fs.writeFileSync(path.join(os.tmpdir(), `mitose-zygote-loads-${sha(KEY).slice(0, 8)}-${process.env.MITOSE_WARM_ORDER ?? 'manifest'}.txt`), [...candidates.map((c) => `ROOT ${c}`), ...zygoteLoads].join('\n'));
  const warmedReads = {};
  for (const id of ok) if (reads[id]?.length) warmedReads[id] = reads[id];
  heldBack = [...Object.keys(bound), ...idsOfFailures(failed)];
  const envKeys = envKeysOf(warmedReads);
  const cacheEntry = verified
    ? { inputKey: key, inputs: inputsOf(ids, varying, noShape), verified: ok, failed, bound, warmedReads, files: fileStamps(files), envKeys, envHash: envHash(envKeys) }
    : null;
  writeFrame(ctl, { __mitose__: 'ready', ok: ok.length, failed, bound, warmedReads, ms: performance.now() - t0, rebirthWorkers, cacheState, cacheEntry });
}

// ---- Stage 2 builder --------------------------------------------------------------------
// Stage 2 runs in a fork of this zygote so this one keeps serving forks meanwhile (forking a
// process in the middle of loading modules would copy half-finished imports into children).
// The builder connects to the pool as a zygote of its own; when its preload is ready the pool
// sends new forks to it. This zygote stays as the shallower checkpoint.
function startBuilder(msg) {
  const pid = native.fork();
  if (pid !== 0) { childTokens.set(pid, null); return; }
  childTokens.clear();
  reseedRandom();
  ztrace('builder-start', (msg.appIds ?? []).length);
  if (ctl) ctl.destroy(); // this process's copy only
  connectControl({ __mitose__: 'hello', role: 'zygote', key: KEY, stage: 2 });
  stage2(msg.env ?? {}, msg.varying ?? [], msg.appIds ?? [], msg.alwaysMocked ?? [], msg.neutral ?? []).catch((e) => {
    writeFrame(ctl, { __mitose__: 'stage2-ready', pid: realPid(), ok: 0, failed: [String(e?.message ?? e)], bound: {}, warmedReads: {}, app: { error: String(e?.message ?? e) }, ms: 0 });
  });
}

// ---- Stage 2: preload under the replayed setup environment ----------------------------
// The first child of a run sends the env values its setup files wrote (in memory). Applied
// here, the zygote's env matches what test files load under, so the roots held back in
// stage 1 for reading those keys are probed again and preloaded. Later children check by
// hash that their setup wrote the same values (pool.mjs).
async function stage2(env, varyingList, appIds, alwaysMocked, neutral = []) {
  const t0 = performance.now();
  for (const [k, v] of Object.entries(env)) {
    if (v === null) delete process.env[k];
    else process.env[k] = v;
  }
  const varying = new Set(varyingList);
  const bound = {};
  const failed = [];
  let reads = {};
  let candidates = heldBack;
  let verified = candidates.length === 0;
  for (let round = 0; round < 5 && !verified; round++) {
    const r = await probe(candidates);
    if (round === 0) failed.push(...r.failed);
    const drop = new Set();
    for (const id of r.ok) {
      const hit = bindsTo(r.reads[id] ?? [], varying, true);
      if (hit.length) { drop.add(id); bound[id] = hit; }
    }
    candidates = r.ok.filter((id) => !drop.has(id));
    reads = r.reads;
    verified = drop.size === 0;
  }
  if (!verified) candidates = [];
  const ok = await importAll(candidates, failed, null);
  const warmedReads = {};
  for (const id of ok) if (reads[id]?.length) warmedReads[id] = reads[id];
  // The builder is a valid checkpoint after every chunk of the preload: the first one
  // announces it (forks come here from then on), later forks get the deeper state.
  let announced = false;
  const onCheckpoint = (app, last) => {
    const frame = { pid: realPid(), ok: ok.length, failed, bound, warmedReads, app, ms: performance.now() - t0 };
    if (!announced) { announced = true; writeFrame(ctl, { __mitose__: 'stage2-ready', ...frame }); }
    if (last) writeFrame(ctl, { __mitose__: 'stage2-done', ...frame });
  };
  const app = await preloadApp(appIds, varying, alwaysMocked, neutral, onCheckpoint);
  if (isChild) return; // a child forked at a checkpoint resumes here: the preload is not its job
  if (!announced) onCheckpoint(app, true);
}

// Source modules (Vitest-evaluated, not node_modules) used by several files, evaluated once
// here through Vitest's runner. Children keep them unless a vi.mock in their file reaches
// them (see the mock hook in fork()). A module that throws, opens a handle other than a timer
// (socket, server, watcher...) or reads a per-file env var is dropped again, with everything
// that imports it, so children evaluate it fresh like stock Vitest.
const TIMER_HANDLES = new Set(['Timeout', 'Immediate']);
const handleKinds = () => process._getActiveHandles().map((h) => h?.constructor?.name ?? 'unknown');
// A mocked (or unsafe) module and everything that imports it, transitively, must evaluate
// again in the child: an importer holds the real module's bindings. (Vitest's
// _invalidateSubTreeById walks the other way, into a module's own imports.)
function invalidateUp(runner, ids, seen = new Set()) {
  const mods = runner.evaluatedModules;
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const node = mods.getModuleById(id);
    if (!node) continue;
    mods.invalidateModule(node);
    if (node.importers?.size) invalidateUp(runner, [...node.importers], seen);
  }
  return seen.size;
}

async function preloadApp(appIds, varying, alwaysMocked = [], neutral = [], onCheckpoint = null) {
  const t0 = performance.now();
  const runner = zygoteRunner;
  if (!runner || !appIds?.length || !runner.evaluatedModules) return { skipped: !runner ? 'no runner' : 'nothing to preload' };
  const setupFiles = new Set((setupContext.config?.setupFiles ?? []).map((f) => f));
  // Every file's setup mocks these with an empty module (server-only, client-only): register
  // the same empty mock here, so their importers load, and keep them in children.
  for (const id of neutral) runner.mocker.queueMock(id, id, () => ({}));
  neutralMocks = new Set(neutral);
  const rebind = alwaysMocked.filter((id) => !neutralMocks.has(id));
  const unsafe = new Map(); // id -> reason
  let evaluated = 0;
  let mockedEverywhere = 0;
  const realEnv = process.env;
  const reads = new Map();
  // Imports run several at a time; each one's env reads are attributed through its async
  // context (a shared dependency is attributed to the root that evaluated it first).
  const als = new AsyncLocalStorage();
  const note = (k) => { const cur = als.getStore(); if (cur && typeof k === 'string') reads.get(cur).add(k); };
  const tracking = new Proxy(realEnv, {
    get(t, k) { note(k); return Reflect.get(t, k); },
    has(t, k) { note(k); return Reflect.has(t, k); },
  });
  const ids = appIds.filter((id) => !setupFiles.has(id));
  const CHUNK = Math.max(1, Number(process.env.MITOSE_APP_CHUNK ?? 100));
  const CONC = Math.max(1, Number(process.env.MITOSE_APP_CONC ?? 8));
  const stats = (done) => ({ evaluated, kept: runner.evaluatedModules.idToModuleMap.size, mockedEverywhere, neutral: neutral.length, chunks: Math.ceil(done / CHUNK), conc: CONC, unsafe: Object.fromEntries([...unsafe].slice(0, 20)), unsafeCount: unsafe.size, ms: Math.round(performance.now() - t0) });
  for (let start = 0; start < ids.length; start += CHUNK) {
    let release;
    busy = new Promise((r) => { release = r; }); // forks wait for the chunk to finish
    const newUnsafe = [];
    const chunk = ids.slice(start, start + CHUNK);
    const before = handleKinds().filter((k) => !TIMER_HANDLES.has(k)).length;
    process.env = tracking;
    try {
      let next = 0;
      const lane = async () => {
        while (next < chunk.length) {
          const id = chunk[next++];
          reads.set(id, new Set());
          let reason = null;
          try { await als.run(id, () => runner.import(id)); evaluated++; } catch (e) { reason = `threw: ${String(e?.message ?? e).slice(0, 120)}`; }
          const hit = [...reads.get(id)].filter((k) => varying.has(k));
          if (hit.length) reason = `read ${hit.join(', ')}`;
          if (reason) { unsafe.set(id, reason); newUnsafe.push(id); }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONC, chunk.length) }, lane));
    } finally {
      process.env = realEnv;
    }
    // A handle (socket, server, watcher) opened while the chunk loaded cannot be pinned on
    // one module when imports overlap: the whole chunk is dropped (rare; conservative).
    const after = handleKinds().filter((k) => !TIMER_HANDLES.has(k)).length;
    if (after > before) for (const id of chunk) if (!unsafe.has(id)) { unsafe.set(id, 'a handle was opened while its chunk loaded'); newUnsafe.push(id); }
    // Make this state a valid checkpoint before any fork copies it:
    //  - modules mocked by every file (setup-file mocks) must not keep the builder's mock
    //    instances: drop them and their importers (again: this chunk may have added importers)
    //  - unsafe modules and their importers are dropped
    if (rebind.length) mockedEverywhere = Math.max(mockedEverywhere, rebind.filter((id) => runner.evaluatedModules.getModuleById(id)?.evaluated).length);
    if (rebind.length) invalidateUp(runner, rebind);
    if (newUnsafe.length) invalidateUp(runner, newUnsafe);
    appPreloaded = evaluated > 0;
    busy = null;
    release();
    const last = start + CHUNK >= ids.length;
    if (appPreloaded) onCheckpoint?.(stats(Math.min(start + CHUNK, ids.length)), last);
    await new Promise((r) => setImmediate(r)); // forks waiting on the chunk run here
    if (isChild) return stats(start + CHUNK);  // forked at this checkpoint: stop preloading
  }
  ztrace('preload-done', evaluated, unsafe.size);
  return stats(ids.length);
}

async function fork(msg) {
  ztrace('fork-req', String(msg.token).slice(0, 8), 'busy', !!busy, 'isChild', isChild);
  if (busy) await busy;
  if (isChild) return; // a fork that waited above must not run again inside a child
  const tFork = performance.now();
  let pid;
  for (let attempt = 1; ; attempt++) {
    try {
      if (FAULT === 'fork-fail' && msg.workerId === 2) throw new Error('injected fork failure');
      pid = native.fork();
      break;
    } catch (e) {
      if (attempt >= 3) {
        writeFrame(ctl, { __mitose__: 'fork-failed', token: msg.token, error: String(e && e.message) });
        return;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  if (ZT) ztrace(pid === 0 ? 'child-forked' : 'parent-forked', String(msg.token).slice(0, 8), 'forkMs', Math.round(performance.now() - tFork), pid === 0 ? '' : JSON.stringify(native.lastFork()));
  if (pid !== 0) { // zygote: stay pristine
    childTokens.set(pid, msg.token);
    if (rebirthWorkers != null) { const lf = native.lastFork(); writeFrame(ctl, { __mitose__: 'forkstat', waitedUs: lf.waitedUs, scanUs: lf.scanUs, forkUs: lf.forkUs }); }
    return;
  }
  // ---- child: a copy of the warmed zygote ----
  if (FAULT === 'die-before-connect' && msg.workerId === 2) native.exit(3);
  isChild = true;
  reseedRandom();
  clearInterval(reaper); // the reaper would steal exit statuses from the test's own children
  ctl.destroy(); // closes only this process's copy of the zygote's control socket
  if (DIAG) {
    diag.forkedAt = performance.now();
    registerHooks({ load(url, context, nextLoad) { diag.childLoads++; if (DIAG_LIST) childLoadList.push(url); return nextLoad(url, context); } });
  }
  // Per-assignment state. A spare (forked ahead of demand) gets it when a worker takes it.
  const assign = (a, env) => {
    env.VITEST_POOL_ID = String(a.poolId);
    env.VITEST_WORKER_ID = String(a.workerId);
    wantSetupEnv = !!a.wantSetupEnv;
  };
  if (!msg.spare) assign(msg, process.env);
  // One file per child, so Vitest's per-file module reset would only throw the preload away.
  if (appPreloaded && setupContext.config) setupContext.config.isolate = false;
  const mocker = zygoteRunner?.mocker;
  if (mocker) {
    // vi.mock / vi.unmock: record the id; with a preload, also drop every preloaded module
    // that imports it, directly or not, so they re-evaluate against the mock (Vitest itself
    // only drops the mocked module).
    const onMock = (id) => {
      mockedIds.add(id);
      if (appPreloaded && !neutralMocks.has(id)) { try { const n = invalidateUp(zygoteRunner, [id]); diag.mockInvalidated += n; if (DIAG) diag.mockedNow.push([id.split('/').slice(-3).join('/'), n]); } catch {} }
    };
    const mockPath = mocker.mockPath.bind(mocker);
    mocker.mockPath = (originalId, id, ...rest) => { onMock(id); return mockPath(originalId, id, ...rest); };
    const unmockPath = mocker.unmockPath.bind(mocker);
    mocker.unmockPath = (id) => { onMock(id); return unmockPath(id); };
    if (appPreloaded) {
      // Vitest resolves queued vi.mock calls inside the fetch of the next import, after the
      // runner has decided that module is cached. Resolve them first, so the invalidation
      // above lands before that decision.
      const Mocker = mocker.constructor;
      const info = zygoteRunner.getModuleInformation.bind(zygoteRunner);
      zygoteRunner.getModuleInformation = async (url, importer, cached) => {
        if (Mocker.pendingIds?.length) await mocker.resolveMocks();
        return info(url, importer, cached);
      };
    }
  }
  const realEnv = process.env;
  childRealEnv = realEnv;
  const noteWrite = (t, k, v) => { if (typeof k === 'string' && t[k] !== v) (loadPhase ? envWrites : lateEnvWrites).add(k); };
  process.env = new Proxy(realEnv, {
    set(t, k, v) { noteWrite(t, k, String(v)); return Reflect.set(t, k, v); },
    defineProperty(t, k, d) { noteWrite(t, k, String(d.value)); return Reflect.defineProperty(t, k, d); },
    deleteProperty(t, k) { if (typeof k === 'string' && k in t) (loadPhase ? envWrites : lateEnvWrites).add(k); return Reflect.deleteProperty(t, k); },
  });
  const sock = net.connect(SOCKET);
  ztrace('child-start', String(msg.token).slice(0, 8));
  if (ZT) sock.on('connect', () => ztrace('child-connected')).on('error', (e) => ztrace('child-sock-error', e.message));
  out = sock;
  writeFrame(sock, { __mitose__: 'hello', role: 'child', token: msg.token, pid: realPid() });
  readFrames(sock, (m) => {
    if (m && m.__mitose__ === 'assign') return assign(m, realEnv);
    if (m && m.__vitest_worker_request__ && (m.type === 'run' || m.type === 'collect')) childTestFile = m.context?.files?.[0]?.filepath ?? null;
    track(m, false);
    dispatch(m);
  });
  sock.on('close', () => { if (!stopping) native.exit(1); });
  sock.on('error', () => native.exit(1));
}

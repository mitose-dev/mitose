// Mitose spike: a Vitest custom pool. Every test file runs in a fork of a warmed
// "zygote" process instead of a fresh Node process.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { writeFrame, readFrames } from './frames.mjs';

const ZYGOTE_ENTRY = fileURLToPath(new URL('./zygote.mjs', import.meta.url));
const REBIRTH_SO = process.env.MITOSE_REBIRTH_SO ?? fileURLToPath(new URL('../build/rebirth.so', import.meta.url));
// Fork safety. V8's platform worker threads do not survive fork(), and the copied task
// queue still lists them as waiters, so a child deadlocks on its first background task.
// 'rebirth' (default on Linux): quiesce the workers at fork time and restart them in the
// child (native/rebirth.c), keeping V8's concurrent compiler and parallel GC.
// 'single-threaded': run V8 with no worker threads at all; always safe, slower.
const FORK_FLAGS = { rebirth: [], 'single-threaded': ['--single-threaded'] };
const REBIRTH_UNAVAILABLE = 77; // zygote exit code: rebirth failed its runtime checks
const POISONED = 78; // zygote exit code: a cached preload threw; re-probe in a fresh zygote
const isRequest = (m) => m && m.__vitest_worker_request__ === true;
const hashValue = (v) => createHash('sha256').update(v === null ? '\u0000deleted' : v).digest('hex');
const SIGNALS = {};
for (const [name, n] of Object.entries(os.constants.signals)) SIGNALS[n] ??= name; // first name wins: SIGABRT, not SIGIOT
const signalName = (n) => SIGNALS[n] ?? `signal ${n}`;
const describeExit = (e) => !e ? 'exit status unknown' : e.signal ? `killed by ${signalName(e.signal)}` : `exit code ${e.code}`;

export function mitosePool(options = {}) {
  // Vitest can evaluate the config module several times in one process (root and
  // inline projects); every evaluation must share one pool, one socket, one zygote set.
  const slot = Symbol.for('mitose.pool');
  const pool = (globalThis[slot] ??= new Pool(options));
  return {
    name: 'mitose',
    createPoolWorker(poolOptions) {
      pool.hookClose(poolOptions.project.vitest);
      return new MitoseWorker(poolOptions, pool);
    },
  };
}

class Pool {
  constructor(options) {
    this.options = options;
    this.id = Math.random().toString(36).slice(2, 6);
    if (process.env.MITOSE_DEBUG) process.stderr.write(`[mitose] new Pool ${this.id} pid=${process.pid}\n`);
    this.manifestPath = options.manifest ?? path.join(os.tmpdir(), 'mitose-manifest.json');
    this.minUses = options.minUses ?? 1;
    this.warmEnabled = options.warm !== false;
    // A test file's process that dies during teardown: 'warn' (default, as stock Vitest
    // does) logs it; 'error' also fails the run. See MitoseWorker.onChildGone.
    if (options.teardownCrash != null && options.teardownCrash !== 'warn' && options.teardownCrash !== 'error') {
      throw new TypeError(`[mitose] teardownCrash must be 'warn' or 'error', got ${JSON.stringify(options.teardownCrash)}`);
    }
    this.zygotes = new Map();
    this.pending = new Map();
    this.tokens = new Map(); // fork token -> worker, kept until the child has exited
    this.live = new Map();     // key -> Set(worker) with a connected child that can carry RPC
    this.borrowed = new Map(); // rpc id -> { sock, msg, worker }: zygote requests sent via a child
    this.pendingRpc = [];      // zygote requests waiting for a live child
    this.spareTokens = new Map(); // token -> { key, gen } for spares not connected yet
    this.borrowSeq = 0;
    this.app = new Map();      // key -> Map(source module id -> number of files)
    this.mocks = new Map();    // key -> Map(mocked id -> number of files)
    this.children = new Map(); // key -> number of files recorded this run
    this.shapes = new Map();   // key -> Map(mocked id -> 'empty' | 'exports')
    this.server = null;
    this.record = new Map(); // key -> Map(id -> number of files that loaded it)
    this.varying = new Map(); // key -> Set(env keys changed during test runs)
    // Setup-time env writes seen this run, as value hashes only: key -> Map(envKey -> Set(hash)).
    // Persisted is just which env keys were written with one value by every file (replayable).
    this.setupSeen = new Map();
    this.setupMismatch = new Map(); // key -> Set(envKey) written with different values
    this.stats = { forks: 0, zygotes: 0, warmed: {}, warmFailed: {}, warmMs: {}, forkMode: {}, rebirthWorkers: {}, quiesceUs: 0, quiesceMaxUs: 0, bound: {}, lateBound: [], lateEnvWrites: {}, warmCache: {}, poisoned: {}, forkFailures: 0, childSignals: [], stage2: {}, app: {} };
    process.once('exit', () => this.flush());
  }

  hookClose(vitest) {
    if (this.closeHooked) return;
    this.closeHooked = true;
    vitest.onClose?.(() => this.flush());
  }

  ensureServer() {
    if (this.server) return this.serverReady;
    this.socketPath = path.join(os.tmpdir(), `mitose-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
    this.server = net.createServer((sock) => this.onConnection(sock));
    this.serverReady = new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, resolve);
    });
    this.server.unref();
    return this.serverReady;
  }

  onConnection(sock) {
    let role = null;
    let target = null;
    readFrames(sock, (msg) => {
      if (role === null) {
        if (!msg || msg.__mitose__ !== 'hello') return sock.destroy();
        role = msg.role;
        if (role === 'zygote') trace('zygote-connect', msg.key?.slice(0, 20), 'stage', msg.stage ?? 1);
        if (role === 'zygote') {
          target = this.zygotes.get(msg.key);
          if (msg.stage === 2) {
            target.attachBuilder(sock);
            const z = target;
            target = { onFrame: (m) => z.onFrame(m, 'builder') };
          } else target.attachSocket(sock);
        } else if (this.spareTokens.has(msg.token)) {
          // An idle pre-forked child: kept until a worker takes it
          const info = this.spareTokens.get(msg.token);
          this.spareTokens.delete(msg.token);
          const z = this.zygotes.get(info.key);
          const spare = { token: msg.token, sock, pid: msg.pid, gen: info.gen, worker: null };
          trace('spare-connect', String(msg.token).slice(0, 8), info.gen);
          target = { onFrame: (m) => spare.worker?.onFrame(m) };
          sock.on('close', () => { if (!spare.worker) z?.dropSpare(spare); });
          z?.addSpare(spare);
        } else {
          target = this.pending.get(msg.token);
          trace('child-connect', String(msg.token).slice(0, 8), msg.pid, target ? 'ok' : 'NO WORKER');
          this.pending.delete(msg.token);
          target.attachChild(sock, msg.pid);
        }
        return;
      }
      target.onFrame(msg);
    });
    sock.on('error', () => {});
  }

  async attach(worker, startMsg) {
    const env = startMsg.context.environment;
    const key = JSON.stringify([worker.options.project.name, env.name, env.options ?? null]);
    let zygote = this.zygotes.get(key);
    if (!zygote) {
      zygote = new Zygote(this, key, worker, startMsg);
      this.zygotes.set(key, zygote);
      this.stats.zygotes++;
      await zygote.ready; // the zygote's own "started" reached this worker
    } else {
      await zygote.ready;
      worker.emitMessage({ type: 'started', __vitest_worker_response__: true });
    }
    worker.key = key;
    const spare = zygote.takeSpare();
    if (spare) {
      this.stats.forks++;
      this.stats.spareHits = (this.stats.spareHits ?? 0) + 1;
      this.tokens.set(spare.token, worker);
      worker.token = spare.token;
      spare.worker = worker;
      trace('assign', String(spare.token).slice(0, 8), spare.gen);
      writeFrame(spare.sock, { __mitose__: 'assign', poolId: startMsg.poolId, workerId: startMsg.workerId, wantSetupEnv: zygote.stage2 === 'want' });
      worker.attachChild(spare.sock, spare.pid);
      zygote.refill();
      return;
    }
    this.stats.spareMisses = (this.stats.spareMisses ?? 0) + 1;
    zygote.refill();
    const token = randomUUID();
    this.pending.set(token, worker);
    this.stats.forks++;
    this.tokens.set(token, worker);
    worker.token = token;
    // A child that never connects fails its file instead of leaving Vitest waiting.
    worker.connectTimer = setTimeout(() => {
      if (this.pending.get(token) === worker) {
        this.pending.delete(token);
        worker.fail(new Error(`[mitose] forked child for ${worker.file ?? 'a test file'} did not connect within 30 s`));
      }
    }, 30_000);
    worker.connectTimer.unref();
    zygote.sendFork({ __mitose__: 'fork', token, poolId: startMsg.poolId, workerId: startMsg.workerId, wantSetupEnv: zygote.stage2 === 'want' });
  }

  // Each finished child reports the external modules it loaded and the environment
  // variables its run changed. Changed keys are "varying": the next zygote will not
  // preload a module that reads one while loading.
  recordUse(key, ids, envWrites = [], file = null) {
    let m = this.record.get(key);
    if (!m) this.record.set(key, (m = new Map()));
    for (const id of ids) m.set(id, (m.get(id) ?? 0) + 1);
    let v = this.varying.get(key);
    if (!v) this.varying.set(key, (v = new Set(this.loadEntry(key).varying ?? [])));
    for (const k of envWrites) {
      if (v.has(k)) continue;
      v.add(k);
      // A key first seen changing in this run may have been read by a preloaded module.
      const z = this.zygotes.get(key);
      for (const [id, keys] of Object.entries(z?.warmedReads ?? {})) {
        if (keys.includes(k) || keys.includes('*')) {
          this.stats.lateBound.push({ file, key: k, module: id });
          z.logger?.warn(`[mitose] ${file ?? 'a test file'} changed process.env.${k}, which ${id} read when it was preloaded. ` +
            'That file may see a value stock Vitest would not give it; the next run will not preload the module.');
        }
      }
    }
    if (this.flushed) this.writeManifest(); // late records after Vitest closed
  }

  loadEntry(key) {
    try {
      const e = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8'))[key];
      return e && e.modules ? e : { modules: {}, varying: [], app: {}, mocks: {}, children: 0 };
    } catch { return { modules: {}, varying: [], app: {}, mocks: {}, children: 0 }; }
  }

  writeManifest() {
    if (!this.record.size && !this.varying.size) return;
    let all = {};
    try { all = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8')); } catch {}
    for (const key of new Set([...this.record.keys(), ...this.varying.keys()])) {
      const prev = all[key]?.modules ? all[key] : { modules: {}, varying: [] };
      prev.app = all[key]?.app; prev.mocks = all[key]?.mocks; prev.children = all[key]?.children; prev.shapes = all[key]?.shapes;
      const m = this.record.get(key);
      const v = this.varying.get(key);
      all[key] = {
        modules: m ? Object.fromEntries(m) : prev.modules,
        varying: [...new Set([...(prev.varying ?? []), ...(v ?? [])])].sort(),
        replayable: this.replayableAfterRun(key, prev.replayable ?? []),
        app: this.app.has(key) ? Object.fromEntries(this.app.get(key)) : prev.app ?? {},
        mocks: this.mocks.has(key) ? Object.fromEntries(this.mocks.get(key)) : prev.mocks ?? {},
        children: this.children.get(key) ?? prev.children ?? 0,
        shapes: this.shapes.has(key) ? Object.fromEntries(this.shapes.get(key)) : prev.shapes ?? {},
      };
    }
    fs.writeFileSync(this.manifestPath, JSON.stringify(all));
  }

  warmList(key) {
    if (!this.warmEnabled) return [];
    // Recorded order (roughly first use). The probe cache keys on a sorted copy instead.
    const ids = Object.entries(this.loadEntry(key).modules).filter(([, n]) => n >= this.minUses).map(([id]) => id);
    return process.env.MITOSE_WARM_ORDER === 'sorted' ? ids.sort() : ids;
  }

  get probeCachePath() { return `${this.manifestPath}.probe.json`; }
  get probeCacheEnabled() { return this.options.probeCache !== false && process.env.MITOSE_PROBE_CACHE !== '0'; }
  readProbeCache() { try { return JSON.parse(fs.readFileSync(this.probeCachePath, 'utf8')); } catch { return {}; } }
  loadProbeCache(key) { return this.readProbeCache()[key] ?? null; }
  saveProbeCache(key, entry) {
    const all = this.readProbeCache();
    all[key] = entry;
    fs.writeFileSync(this.probeCachePath, JSON.stringify(all));
  }
  dropProbeCache(key) {
    const all = this.readProbeCache();
    delete all[key];
    fs.writeFileSync(this.probeCachePath, JSON.stringify(all));
  }

  // A zygote (or stage-2 builder) has no Vitest worker of its own once ready, so its RPC
  // requests (module fetches) go out through a live child's channel; replies come back here.
  borrowRpc(sock, msg, key) {
    const w = [...(this.live.get(key) ?? [])][0];
    trace('borrow', msg.m, String(msg.i).slice(0, 8), w ? `via ${w.file}` : 'QUEUED');
    if (!w) { this.pendingRpc.push({ sock, msg, key }); return; }
    // A fresh id: the borrower's ids come from a random state it may share with the child
    // that owns this channel, and the reply is routed by id.
    if (msg.i == null) return w.emitMessage(msg);
    const bid = `mitose:${++this.borrowSeq}`;
    this.borrowed.set(bid, { sock, msg, key, worker: w });
    w.emitMessage({ ...msg, i: bid });
  }
  workerLive(w, on) {
    if (!this.live.has(w.key)) this.live.set(w.key, new Set());
    const set = this.live.get(w.key);
    if (on) {
      set.add(w);
      const waiting = this.pendingRpc.filter((p) => p.key === w.key);
      this.pendingRpc = this.pendingRpc.filter((p) => p.key !== w.key);
      for (const p of waiting) this.borrowRpc(p.sock, p.msg, p.key);
      return;
    }
    set.delete(w);
    for (const [id, b] of this.borrowed) {
      if (b.worker !== w) continue;
      this.borrowed.delete(id);
      this.borrowRpc(b.sock, b.msg, b.key); // re-send through another child
    }
  }

  appList(key) {
    const e = this.loadEntry(key);
    return Object.entries(e.app ?? {}).filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).map(([id]) => id);
  }
  neutralList(key) {
    const shapes = this.loadEntry(key).shapes ?? {};
    return this.alwaysMockedList(key).filter((id) => shapes[id] === 'empty');
  }
  alwaysMockedList(key) {
    const e = this.loadEntry(key);
    const n = e.children ?? 0;
    return n ? Object.entries(e.mocks ?? {}).filter(([, c]) => c >= n).map(([id]) => id) : [];
  }

  // Keys replayable next run: written with exactly one value this run, plus keys replayable
  // before that no file contradicted (children forked after a replay see no change to report).
  replayableAfterRun(key, prev) {
    const seen = this.setupSeen.get(key) ?? new Map();
    const bad = this.setupMismatch.get(key) ?? new Set();
    const keep = new Set(prev);
    for (const [k, hashes] of seen) { if (hashes.size === 1) keep.add(k); else bad.add(k); }
    for (const k of bad) keep.delete(k);
    return [...keep].sort();
  }

  // First child of a run reports its setup env values (in memory): replay the replayable ones
  // in the zygote and preload what stage 1 held back.
  onSetupEnv(key, values) {
    trace('setup-env', key.slice(0, 20));
    const z = this.zygotes.get(key);
    if (!z || z.stage2 !== 'want') return;
    const replayable = new Set(this.loadEntry(key).replayable ?? []);
    const env = Object.fromEntries(Object.entries(values).filter(([k]) => replayable.has(k)));
    const appIds = process.env.MITOSE_APP === '0' ? [] : this.appList(key);
    if (!Object.keys(env).length && !appIds.length) { z.stage2 = 'skip'; this.stats.stage2[key] = 'nothing to replay or preload yet'; return; }
    z.replayHashes = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, hashValue(v)]));
    z.stage2 = 'running';
    const varying = this.varyingList(key).filter((k) => !(k in env));
    z.send({ __mitose__: 'stage2', env, varying, appIds, alwaysMocked: this.alwaysMockedList(key), neutral: process.env.MITOSE_NEUTRAL === '0' ? [] : this.neutralList(key) });
  }

  // Later children: a replayed key their setup wrote with another value is a mismatch.
  checkSetupHashes(key, setupHashes = {}, file = null) {
    let seen = this.setupSeen.get(key);
    if (!seen) this.setupSeen.set(key, (seen = new Map()));
    const z = this.zygotes.get(key);
    for (const [k, h] of Object.entries(setupHashes)) {
      if (!seen.has(k)) seen.set(k, new Set());
      seen.get(k).add(h);
      const replayed = z?.replayHashes?.[k];
      if (replayed && replayed !== h) {
        if (!this.setupMismatch.has(key)) this.setupMismatch.set(key, new Set());
        this.setupMismatch.get(key).add(k);
        for (const [id, keys] of Object.entries(z.warmedReads2 ?? {})) {
          if (keys.includes(k)) {
            this.stats.lateBound.push({ file, key: k, module: id });
            z.logger?.warn(`[mitose] ${file ?? 'a test file'} set process.env.${k} to a different value than the one ${id} was preloaded with. ` +
              'That file may see a value stock Vitest would not give it; the next run will not replay this key.');
          }
        }
      }
    }
  }

  varyingList(key) {
    // Set per child after the fork, so always different from the zygote's values.
    return [...new Set([...(this.loadEntry(key).varying ?? []), 'VITEST_POOL_ID', 'VITEST_WORKER_ID'])];
  }

  flush() {
    if (this.flushed) return;
    this.flushed = true;
    this.writeManifest();
    if (process.env.MITOSE_STATS) fs.writeFileSync(process.env.MITOSE_STATS, JSON.stringify(this.stats));
    for (const z of this.zygotes.values()) { z.closing = true; z.retireSpares(() => true); z.kill(); }
    this.server?.close();
    try { fs.unlinkSync(this.socketPath); } catch {}
  }
}

// Module-graph requests a zygote or builder makes while it has no worker of its own.
const SERVED = new Set(['fetch', 'resolve', 'transform', 'fetchWarmModules', 'prewarmModuleGraph']);
// Vitest's createMethodsRPC (public in vitest/node), from the copy of Vitest running this
// project, so the handlers share its module graph and state.
const methodsByProject = new WeakMap();
function serverMethods(project) {
  if (!methodsByProject.has(project)) {
    methodsByProject.set(project, (async () => {
      try {
        const req = createRequire(path.join(project.vitest.config.root, 'package.json'));
        const { createMethodsRPC } = await import(pathToFileURL(req.resolve('vitest/node')).href);
        return createMethodsRPC(project, { collect: false, cacheFs: true });
      } catch (err) {
        trace('serverMethods failed', String(err?.message ?? err));
        return null; // falls back to borrowing a worker's channel
      }
    })());
  }
  return methodsByProject.get(project);
}

const SPARES = Math.max(0, Number(process.env.MITOSE_SPARES ?? 4));
const TRACE = process.env.MITOSE_TRACE;
const T0 = Date.now();
export function trace(...a) { if (TRACE) fs.appendFileSync(TRACE, `${Date.now() - T0}\t@${Date.now()} ${a.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')}\n`); }

class Zygote {
  constructor(pool, key, owner, startMsg) {
    this.pool = pool;
    this.key = key;
    this.owner = owner; // routes setup-phase RPC to the first worker's runner
    // After setup the zygote (and its stage-2 builder) has no Vitest worker of its own; its
    // module requests are answered here, with Vitest's own handlers for the project.
    this.methods = serverMethods(owner.options.project);
    this.sock = null;
    this.setupMsg = { __mitose__: 'setup', start: startMsg };
    this.queue = [this.setupMsg];
    this.useCache = pool.probeCacheEnabled;
    this.stage2 = process.env.MITOSE_STAGE2 === '0' ? 'off' : 'want';
    this.restarted = false;
    this.ready = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
    owner.viaZygote = this;
    const wanted = pool.options.forkMode ?? 'auto';
    this.spawn(wanted === 'auto' ? (process.platform === 'linux' ? 'rebirth' : 'single-threaded') : wanted);
  }
  spawn(mode) {
    this.mode = mode;
    this.pool.stats.forkMode[this.key] = mode;
    const o = this.owner.options;
    const env = { ...o.env, MITOSE_SOCKET: this.pool.socketPath, MITOSE_KEY: this.key, MITOSE_DIST: o.distPath, MITOSE_FORK_MODE: mode };
    if (mode === 'rebirth') env.LD_PRELOAD = [REBIRTH_SO, o.env?.LD_PRELOAD].filter(Boolean).join(':');
    this.proc = spawn(process.execPath, [...o.execArgv, ...FORK_FLAGS[mode], ZYGOTE_ENTRY], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const logger = o.project.vitest.logger;
    this.logger = logger;
    this.proc.stdout.pipe(logger.outputStream, { end: false });
    this.proc.stderr.pipe(logger.errorStream, { end: false });
    // never keep Vitest alive: the pool kills zygotes on exit
    this.proc.unref();
    this.proc.stdout.unref?.();
    this.proc.stderr.unref?.();
    this.proc.on('exit', (code, signal) => {
      if (code === REBIRTH_UNAVAILABLE && mode === 'rebirth' && !this.sock) {
        return this.spawn('single-threaded'); // setup frames are still queued
      }
      if (code === POISONED && !this.restarted) {
        // A cached preload threw: drop the cache entry, start a fresh zygote that probes.
        this.restarted = true;
        this.useCache = false;
        this.pool.dropProbeCache(this.key);
        this.pool.stats.warmCache[this.key] = 'poisoned, re-probed';
        this.sock = null;
        this.queue = [this.setupMsg];
        this.replaying = true; // the owner already saw "started"; don't send it twice
        return this.spawn(mode);
      }
      this.dead = true;
      this.reject(new Error(`mitose zygote exited (${code ?? signal})`));
    });
  }
  attachBuilder(sock) { this.builderSock = sock; }
  // ---- spares: idle pre-forked children, so a worker does not wait for a fork ----
  get forkGen() { return this.builderReady ? `builder@${this.checkpoint ?? 0}` : 'zygote'; }
  addSpare(spare) {
    this.sparesInFlight = Math.max(0, (this.sparesInFlight ?? 1) - 1);
    if (this.closing || spare.gen !== this.forkGen) { spare.sock.destroy(); return this.refill(); }
    (this.spares ??= []).push(spare);
  }
  dropSpare(spare) {
    this.spares = (this.spares ?? []).filter((s) => s !== spare);
    this.refill();
  }
  takeSpare() {
    const list = this.spares ?? [];
    while (list.length) {
      const s = list.shift();
      if (!s.sock.destroyed) return s;
    }
    return null;
  }
  retireSpares(pred) {
    const keep = [];
    for (const s of this.spares ?? []) (pred(s) ? s.sock.destroy() : keep.push(s));
    this.spares = keep;
  }
  refill() {
    const target = SPARES;
    if (!target || this.closing || this.dead || this.owner) return;
    while ((this.spares?.length ?? 0) + (this.sparesInFlight ?? 0) < target) {
      const token = randomUUID();
      this.pool.spareTokens.set(token, { key: this.key, gen: this.forkGen });
      this.sparesInFlight = (this.sparesInFlight ?? 0) + 1;
      this.sendFork({ __mitose__: 'fork', token, spare: true });
    }
  }
  async serveRpc(sock, msg) {
    const methods = await this.methods;
    const fn = methods && SERVED.has(msg.m) ? methods[msg.m] : null;
    if (!fn) return this.pool.borrowRpc(sock, msg, this.key); // not a module request: use a worker's channel
    trace('serve', msg.m);
    let r, e;
    try { r = await fn.apply(methods, msg.a ?? []); } catch (err) { e = err; }
    if (msg.i == null || sock.destroyed) return;
    writeFrame(sock, e ? { t: 's', i: msg.i, e } : { t: 's', i: msg.i, r });
  }
  // New forks go to the stage-2 builder once its preload is ready (the deeper checkpoint).
  sendFork(msg) {
    trace('fork', this.key.slice(0, 20), msg.token.slice(0, 8), this.builderReady ? 'builder' : 'zygote');
    if (this.builderReady && this.builderSock && !this.builderSock.destroyed) return writeFrame(this.builderSock, msg);
    this.send(msg);
  }
  attachSocket(sock) {
    this.sock = sock;
    for (const m of this.queue) writeFrame(sock, m);
    this.queue = [];
  }
  send(msg) { if (this.sock) writeFrame(this.sock, msg); else this.queue.push(msg); }
  onFrame(msg, from = 'zygote') {
    if (msg && msg.__mitose__ === 'forkstat') {
      this.pool.stats.quiesceUs += msg.waitedUs;
      this.pool.stats.quiesceMaxUs = Math.max(this.pool.stats.quiesceMaxUs, msg.waitedUs);
      const f = (this.pool.stats.forkCost ??= { n: 0, scanUs: 0, forkUs: 0, maxForkUs: 0 });
      f.n++; f.scanUs += msg.scanUs ?? 0; f.forkUs += msg.forkUs ?? 0; f.maxForkUs = Math.max(f.maxForkUs, msg.forkUs ?? 0);
      return;
    }
    if (msg && msg.__mitose__ === 'ready') {
      if (msg.rebirthWorkers != null) this.pool.stats.rebirthWorkers[this.key] = msg.rebirthWorkers;
      this.pool.stats.warmed[this.key] = msg.ok;
      this.pool.stats.warmFailed[this.key] = msg.failed;
      this.pool.stats.warmMs[this.key] = Math.round(msg.ms);
      this.pool.stats.bound[this.key] = msg.bound ?? {};
      this.warmedReads = msg.warmedReads ?? {};
      if (!this.replaying) this.pool.stats.warmCache[this.key] = msg.cacheState;
      // after a poisoned restart the fresh probe's result replaces the dropped entry
      if (msg.cacheEntry && (this.useCache || this.replaying) && this.pool.probeCacheEnabled) this.pool.saveProbeCache(this.key, msg.cacheEntry);
      if (this.owner) this.owner.viaZygote = null;
      this.owner = null;
      this.resolve();
      return this.refill();
    }
    if (msg && msg.__mitose__ === 'stage2-ready') trace('stage2-ready', from, msg.pid, msg.app);
    if (msg && msg.__mitose__ === 'stage2-ready') {
      this.stage2 = 'done';
      if (from === 'builder') {
        this.builderReady = true; this.builderPid = msg.pid;
        this.retireSpares((sp) => sp.gen !== this.forkGen);
        this.refill();
      }
      this.pool.stats.app[this.key] = msg.app ?? null;
      this.warmedReads2 = msg.warmedReads ?? {};
      this.pool.stats.stage2[this.key] = { ok: msg.ok, heldBack: Object.keys(msg.bound ?? {}).length, failed: msg.failed?.length ?? 0, ms: Math.round(msg.ms) };
      return;
    }
    if (msg && msg.__mitose__ === 'stage2-done') {
      trace('stage2-done', from, msg.app?.evaluated, msg.app?.ms);
      if (from === 'builder' && this.builderReady) {
        // the preload is complete: spares forked at earlier checkpoints are replaced
        this.checkpoint = 'done';
        this.retireSpares((sp) => sp.gen !== this.forkGen);
        this.refill();
      }
      this.pool.stats.app[this.key] = msg.app ?? null;
      this.pool.stats.stage2[this.key] = { ok: msg.ok, heldBack: Object.keys(msg.bound ?? {}).length, failed: msg.failed?.length ?? 0, ms: Math.round(msg.ms), readyMs: this.pool.stats.stage2[this.key]?.ms };
      return;
    }
    if (msg && (msg.__mitose__ === 'fork-failed' || msg.__mitose__ === 'child-exit') && this.pool.spareTokens.has(msg.token)) {
      // a spare that never connected
      this.pool.spareTokens.delete(msg.token);
      this.sparesInFlight = Math.max(0, (this.sparesInFlight ?? 1) - 1);
      this.pool.stats.spareLost = (this.pool.stats.spareLost ?? 0) + 1;
      return;
    }
    if (msg && msg.__mitose__ === 'fork-failed') {
      const w = this.pool.pending.get(msg.token);
      this.pool.pending.delete(msg.token);
      this.pool.stats.forkFailures++;
      w?.fail(new Error(`[mitose] fork failed for ${w.file ?? 'a test file'}: ${msg.error}`));
      return;
    }
    if (msg && msg.__mitose__ === 'child-exit') trace('child-exit', from, String(msg.token).slice(0, 8), msg.pid, msg.code, msg.signal);
    if (msg && msg.__mitose__ === 'child-exit') {
      const w = this.pool.tokens.get(msg.token);
      this.pool.tokens.delete(msg.token);
      if (msg.signal) this.pool.stats.childSignals.push({ file: w?.file ?? null, signal: msg.signal });
      if (!w) return;
      w.exitInfo = { code: msg.code, signal: msg.signal };
      if (this.pool.pending.get(msg.token) === w) {
        // died before it connected: nothing else will ever report it
        this.pool.pending.delete(msg.token);
        w.fail(new Error(`[mitose] forked child for ${w.file ?? 'a test file'} died before connecting (${describeExit(w.exitInfo)})`));
      }
      return;
    }
    if (msg && msg.__mitose__ === 'poisoned') {
      this.pool.stats.poisoned[this.key] = msg.failed;
      return;
    }
    if (!this.owner) {
      // RPC from a zygote that has no worker of its own any more (or from the builder)
      if (msg && typeof msg.m === 'string' && msg.t === 'q') this.serveRpc(from === 'builder' ? this.builderSock : this.sock, msg);
      return;
    }
    if (from === 'builder') return;
    const started = msg && msg.__vitest_worker_response__ && msg.type === 'started';
    if (!(started && this.replaying)) this.owner.emitMessage(msg);
    if (started) {
      if (msg.error) return this.reject(msg.error);
      this.startedSeen = true;
      this.trySendWarm();
      // Vitest sends the first file's "run" right after "started"; if it's slow, warm anyway.
      setTimeout(() => this.trySendWarm(true), 2000).unref();
    }
  }
  // "warm" carries the first file's run context, so the zygote can run its own empty collect.
  trySendWarm(force = false) {
    if (!this.startedSeen || this.warmSent || !this.owner) return;
    const run = this.owner.queue.find((m) => isRequest(m) && (m.type === 'run' || m.type === 'collect'));
    if (!run && !force) return;
    this.warmSent = true;
    this.send({
      __mitose__: 'warm',
      ids: this.pool.warmList(this.key),
      varying: this.pool.varyingList(this.key),
      cached: this.useCache ? this.pool.loadProbeCache(this.key) : null,
      runContext: run?.context ?? null,
    });
  }
  kill() {
    if (!this.dead) this.proc.kill('SIGKILL');
    if (this.builderPid) { try { process.kill(this.builderPid, 'SIGKILL'); } catch {} }
    this.builderSock?.destroy();
    this.sock?.destroy();
  }
}

class MitoseWorker {
  name = 'mitose';
  cacheFs = true;
  constructor(options, pool) {
    this.options = options;
    this.pool = pool;
    this.events = new EventEmitter();
    this.queue = [];
    this.sock = null;
    this.viaZygote = null;
    this.started = false;
    this.closed = false;
  }
  on(event, cb) { this.events.on(event, cb); }
  off(event, cb) { this.events.off(event, cb); }
  deserialize(data) { return data; }
  emitMessage(msg) { this.events.emit('message', msg); }
  async start() { await this.pool.ensureServer(); }

  send(msg) {
    if (isRequest(msg) && msg.type === 'start' && !this.started) {
      trace('start');
      this.started = true;
      this.pool.attach(this, msg).catch((err) => this.events.emit('error', err));
      return;
    }
    if (isRequest(msg) && msg.type === 'stop') { this.stopRequested = true; trace('stop', this.file); }
    if (isRequest(msg) && (msg.type === 'run' || msg.type === 'collect')) {
      const f = msg.context?.files?.[0];
      this.file = f ? path.relative(process.cwd(), f.filepath ?? f) : null;
      trace('run', this.file, this.sock ? 'sock' : 'queued');
    }
    // Answers to a zygote request that went out through this worker's channel
    if (msg && msg.t === 's' && this.pool.borrowed.has(msg.i)) {
      const b = this.pool.borrowed.get(msg.i);
      this.pool.borrowed.delete(msg.i);
      trace('borrow-reply', String(msg.i).slice(0, 8), msg.e ? 'ERR' : 'ok');
      return writeFrame(b.sock, { ...msg, i: b.msg.i });
    }
    if (isRequest(msg) && msg.type === 'stop') this.pool.workerLive(this, false);
    if (this.sock) return writeFrame(this.sock, msg);
    // During zygote setup only RPC answers go to the zygote; test requests wait for the child.
    if (this.viaZygote && !isRequest(msg)) return this.viaZygote.send(msg);
    this.queue.push(msg);
    if (this.viaZygote) this.viaZygote.trySendWarm();
  }

  attachChild(sock, pid) {
    clearTimeout(this.connectTimer);
    this.sock = sock;
    this.pid = pid;
    if (!this.stopRequested) this.pool.workerLive(this, true);
    sock.on('close', () => {
      trace('sock-close', this.file);
      this.closed = true;
      this.pool.workerLive(this, false);
      // Give the zygote's exit report a moment to arrive, for the signal in the message.
      setTimeout(() => this.onChildGone(), 150).unref();
    });
    for (const m of this.queue) writeFrame(sock, m);
    this.queue = [];
  }

  onChildGone() {
    if (this.stopRequested && !this.stoppedSeen) {
      // Vitest stops listening for exits once it asks a worker to stop, then waits up to
      // a minute for "stopped". Stock forks waits that minute out, then only logs that it
      // could not terminate the worker: no error, exit code unchanged. Mitose answers at
      // once and logs the death the same way. teardownCrash: 'error' also fails the run,
      // through process.exitCode (Vitest only ever sets it to 1), because an error sent
      // with "stopped" can arrive after Vitest has reported the run.
      const strict = this.pool.options.teardownCrash === 'error';
      this.options.project.vitest.logger.error(`[mitose] child for ${this.file ?? 'a test file'} died during teardown (${describeExit(this.exitInfo)})${strict ? '' : '; set teardownCrash: \'error\' to fail the run'}`);
      if (strict) process.exitCode = 1;
      this.stoppedSeen = true;
      return this.emitMessage({ type: 'stopped', __vitest_worker_response__: true });
    }
    if (this.stoppedSeen) return this.events.emit('exit', 0, null);
    const sig = this.exitInfo?.signal ? signalName(this.exitInfo.signal) : null;
    this.events.emit('exit', sig ? null : this.exitInfo?.code ?? null, sig);
  }

  // Fails a worker whose child never ran. Like a crashed process, it only emits "exit"
  // (Vitest reports "Worker exited unexpectedly" for the file); the reason goes to the log.
  fail(error) {
    this.failed = true;
    this.options.project.vitest.logger.error(error.message);
    const sig = this.exitInfo?.signal ? signalName(this.exitInfo.signal) : null;
    this.events.emit('exit', sig ? null : this.exitInfo?.code ?? null, sig);
  }

  onFrame(msg) {
    if (msg && msg.__vitest_worker_response__ && msg.type === 'stopped') { this.stoppedSeen = true; trace('stopped', this.file); }
    if (msg && msg.__vitest_worker_response__ && msg.type === 'testfileFinished') trace('finished', this.file);
    if (msg && msg.__mitose__ === 'setup-env') return this.pool.onSetupEnv(this.key, msg.values);
    if (msg && msg.__mitose__ === 'record') {
      this.pool.checkSetupHashes(this.key, msg.setupHashes, this.file);
      const bump = (map, ids) => {
        if (!map.has(this.key)) map.set(this.key, new Map());
        const m = map.get(this.key);
        for (const id of ids ?? []) m.set(id, (m.get(id) ?? 0) + 1);
      };
      bump(this.pool.app, msg.appModules);
      bump(this.pool.mocks, msg.mockedIds);
      if (!this.pool.shapes.has(this.key)) this.pool.shapes.set(this.key, new Map());
      const sh = this.pool.shapes.get(this.key);
      for (const [id, n] of Object.entries(msg.mockShapes ?? {})) {
        if (n == null) continue;
        if (n > 0) sh.set(id, 'exports');
        else if (!sh.has(id)) sh.set(id, 'empty');
      }
      this.pool.children.set(this.key, (this.pool.children.get(this.key) ?? 0) + 1);
    }
    if (msg && msg.__mitose__ === 'record' && msg.diag) {
      const d = (this.pool.stats.diag ??= { children: 0, childLoads: 0, childMs: 0, rpc: {} });
      d.children++; d.childLoads += msg.diag.childLoads; d.childMs += msg.diag.childMs ?? 0;
      d.mockInvalidated = (d.mockInvalidated ?? 0) + (msg.diag.mockInvalidated ?? 0);
      d.mockedTop ??= {};
      for (const [id, n] of msg.diag.mockedNow ?? []) { const e = (d.mockedTop[id] ??= { files: 0, invalidated: 0 }); e.files++; e.invalidated += n; }
      for (const [m, e] of Object.entries(msg.diag.rpc)) { const t = (d.rpc[m] ??= { n: 0, ms: 0 }); t.n += e.n; t.ms += e.ms; }
    }
    if (msg && msg.__mitose__ === 'record') {
      for (const k of msg.lateEnvWrites ?? []) this.pool.stats.lateEnvWrites[k] = (this.pool.stats.lateEnvWrites[k] ?? 0) + 1;
      return this.pool.recordUse(this.key, msg.externals, msg.envWrites, this.file);
    }
    this.emitMessage(msg);
  }

  async stop() {
    if (!this.sock || this.closed) return;
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { process.kill(this.pid, 'SIGKILL'); } catch {} resolve(); }, 2000);
      this.sock.once('close', () => { clearTimeout(t); resolve(); });
    });
  }
}

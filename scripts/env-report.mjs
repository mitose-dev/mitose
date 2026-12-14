// Machine facts for a test or benchmark run, written as JSON:
//
//   node scripts/env-report.mjs <out.json>
//
// Linux only. Every field is always present; a value that cannot be read is null (sockets
// is null on Arm, where lscpu reports clusters instead), and a cgroup limit file that does
// not exist is "absent" (in cgroup v2, a missing cpu.max or memory.max means no limit at
// that level). The runner label comes from MITOSE_RUNNER, set by the workflow; it is null
// on a workstation.
//
// No host name, user name or home path is recorded. From the environment, only CI run and
// job identifiers are read, never other variables.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2];
if (!out) {
  console.error('usage: node scripts/env-report.mjs <out.json>');
  process.exit(2);
}

const read = (file) => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return null; } };
const run = (cmd, args, opts = {}) => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, env: { ...process.env, LC_ALL: 'C' }, ...opts }).trim();
  } catch { return null; }
};
const num = (s) => (s == null || s === '' || Number.isNaN(Number(s)) ? null : Number(s));

// lscpu "Key:   value" lines.
const lscpu = new Map();
for (const line of (run('lscpu', []) ?? '').split('\n')) {
  const m = line.match(/^([^:]+):\s*(.*)$/);
  if (m && !lscpu.has(m[1].trim())) lscpu.set(m[1].trim(), m[2].trim());
}
const cpuinfoModel = (read('/proc/cpuinfo') ?? '').match(/^model name\s*:\s*(.+)$/m)?.[1] ?? null;

// /proc/meminfo values are in kB.
const meminfo = new Map();
for (const line of (read('/proc/meminfo') ?? '').split('\n')) {
  const m = line.match(/^(\w+):\s+(\d+)\s*kB$/);
  if (m) meminfo.set(m[1], Number(m[2]) * 1024);
}
const mem = (k) => meminfo.get(k) ?? null;

// "always [madvise] never" -> "madvise"
const thp = (file) => {
  const raw = read(`/sys/kernel/mm/transparent_hugepage/${file}`);
  return { selected: raw?.match(/\[([^\]]+)\]/)?.[1] ?? null, raw };
};

function cgroup() {
  const CGROUP2_SUPER_MAGIC = 0x63677270;
  let fsType = null;
  try { fsType = fs.statfsSync('/sys/fs/cgroup').type; } catch {}
  const lines = (read('/proc/self/cgroup') ?? '').split('\n').filter(Boolean);
  const limit = (file) => read(file) ?? 'absent';
  if (fsType === CGROUP2_SUPER_MAGIC) {
    const rel = lines.find((l) => l.startsWith('0::'))?.slice(3) ?? null;
    const dir = rel == null ? null : path.join('/sys/fs/cgroup', rel);
    const files = ['cpu.max', 'cpu.weight', 'cpuset.cpus.effective', 'memory.max', 'memory.high', 'memory.swap.max', 'pids.max'];
    return {
      version: 2,
      path: rel,
      controllers: read('/sys/fs/cgroup/cgroup.controllers'),
      limits: Object.fromEntries(files.map((f) => [f, dir ? limit(path.join(dir, f)) : 'absent'])),
    };
  }
  if (fsType != null) {
    // cgroup v1: one hierarchy per controller, "id:controller[,controller]:path".
    const where = (ctl) => {
      const l = lines.find((x) => x.split(':')[1]?.split(',').includes(ctl));
      return l ? path.join('/sys/fs/cgroup', ctl, l.split(':').slice(2).join(':')) : null;
    };
    const files = { memory: ['memory.limit_in_bytes', 'memory.memsw.limit_in_bytes'], cpu: ['cpu.cfs_quota_us', 'cpu.cfs_period_us', 'cpu.shares'], pids: ['pids.max'] };
    const limits = {};
    for (const [ctl, fl] of Object.entries(files)) for (const f of fl) limits[f] = where(ctl) ? limit(path.join(where(ctl), f)) : 'absent';
    return { version: 1, path: null, controllers: null, limits };
  }
  return { version: null, path: null, controllers: null, limits: {} };
}

// CI identifiers. Depot CI sets DEPOT_JOB_URL (.../orgs/<org>/workflows/<workflow>?job=<job>&attempt=<attempt>)
// and the GitHub Actions run variables.
function ci() {
  const e = process.env;
  const ids = {};
  for (const k of ['GITHUB_RUN_ID', 'GITHUB_RUN_NUMBER', 'GITHUB_RUN_ATTEMPT', 'GITHUB_JOB', 'GITHUB_WORKFLOW', 'GITHUB_SHA', 'GITHUB_REF', 'DEPOT_JOB_URL', 'DEPOT_MATRIX_JOB_INDEX', 'DEPOT_MATRIX_JOB_TOTAL']) {
    if (e[k] != null) ids[k] = e[k];
  }
  // Other Depot run, job or attempt IDs, if this version of Depot CI sets any.
  for (const k of Object.keys(e).sort()) {
    if (/^DEPOT_/.test(k) && /(RUN|JOB|WORKFLOW|ATTEMPT)/.test(k) && !/(TOKEN|SECRET|KEY|PASS|AUTH|CRED)/.test(k)) ids[k] ??= e[k];
  }
  let depot = null;
  if (e.DEPOT_JOB_URL) {
    try {
      const u = new URL(e.DEPOT_JOB_URL);
      depot = { workflowId: u.pathname.match(/\/workflows\/([^/]+)/)?.[1] ?? null, jobId: u.searchParams.get('job'), attemptId: u.searchParams.get('attempt') };
    } catch {}
  }
  return { ids, depot };
}

function vitestVersion() {
  try {
    const req = createRequire(path.join(ROOT, 'fixtures', 'basic', 'package.json'));
    return JSON.parse(fs.readFileSync(req.resolve('vitest/package.json'), 'utf8')).version;
  } catch { return null; }
}

// Untracked files count: Depot CI applies local changes as a patch on top of the base
// commit, so new files arrive untracked. Ignored files (node_modules, build) do not.
const gitStatus = run('git', ['status', '--porcelain'], { cwd: ROOT });
const report = {
  schema: 1,
  time: new Date().toISOString(),
  runner: process.env.MITOSE_RUNNER || null,
  kernel: { release: os.release(), version: os.version(), machine: os.machine() },
  cpu: {
    model: lscpu.get('Model name') ?? cpuinfoModel ?? os.cpus()[0]?.model ?? null,
    vendor: lscpu.get('Vendor ID') ?? null,
    architecture: lscpu.get('Architecture') ?? os.machine(),
    nproc: num(run('nproc', [])) ?? os.availableParallelism(),
    online: num(lscpu.get('CPU(s)')) ?? os.cpus().length,
    threadsPerCore: num(lscpu.get('Thread(s) per core')),
    coresPerSocket: num(lscpu.get('Core(s) per socket') ?? lscpu.get('Core(s) per cluster')),
    sockets: num(lscpu.get('Socket(s)')),
  },
  memory: { totalBytes: mem('MemTotal'), availableBytes: mem('MemAvailable'), swapTotalBytes: mem('SwapTotal'), swapFreeBytes: mem('SwapFree') },
  thp: { enabled: thp('enabled'), defrag: thp('defrag') },
  cgroup: cgroup(),
  vm: { maxMapCount: num(read('/proc/sys/vm/max_map_count')), overcommitMemory: num(read('/proc/sys/vm/overcommit_memory')) },
  versions: {
    gcc: run('gcc', ['-dumpfullversion']),
    node: process.version,
    pnpm: run('pnpm', ['-v'], { cwd: ROOT }),
    vitest: vitestVersion(),
  },
  git: { sha: run('git', ['rev-parse', 'HEAD'], { cwd: ROOT }), dirty: gitStatus == null ? null : gitStatus !== '' },
  ci: ci(),
};

fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');

const gib = (b) => (b == null ? '?' : `${(b / 2 ** 30).toFixed(1)} GiB`);
const c = report.cgroup;
console.log([
  `runner      ${report.runner ?? '(none)'}`,
  `kernel      ${report.kernel.release} ${report.kernel.machine}`,
  `cpu         ${report.cpu.model}, nproc ${report.cpu.nproc}, ${report.cpu.threadsPerCore ?? '?'} thread(s) per core`,
  `memory      ${gib(report.memory.totalBytes)}, swap ${gib(report.memory.swapTotalBytes)}`,
  `thp         enabled ${report.thp.enabled.selected}, defrag ${report.thp.defrag.selected}`,
  `cgroup      v${c.version ?? '?'} ${c.path ?? ''} ${Object.entries(c.limits).map(([k, v]) => `${k}=${v}`).join(' ')}`,
  `vm          max_map_count ${report.vm.maxMapCount}, overcommit_memory ${report.vm.overcommitMemory}`,
  `versions    gcc ${report.versions.gcc}, node ${report.versions.node}, pnpm ${report.versions.pnpm}, vitest ${report.versions.vitest}`,
  `git         ${report.git.sha}${report.git.dirty ? ' (dirty)' : ''}`,
  `ci          ${Object.entries(report.ci.ids).map(([k, v]) => `${k}=${v}`).join(' ') || '(none)'}`,
  `wrote       ${out}`,
].join('\n'));

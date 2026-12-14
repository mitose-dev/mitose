// Host conditions, recorded so later analysis (U10) can explain or reject noisy runs. They
// are recorded, never controlled: CI hosts cannot be controlled (DESIGN.md, "Host conditions").
import fs from 'node:fs';
import os from 'node:os';

const read = (file) => {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return null; }
};
const meminfo = (key) => Number(read('/proc/meminfo')?.match(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm'))?.[1] ?? NaN) || null;

/** The harness's own cgroup (v2), which every run inherits, and its CPU and memory limits. */
function cgroup() {
  const rel = read('/proc/self/cgroup')?.match(/^0::(.*)$/m)?.[1] ?? null;
  if (rel == null) return null;
  const dir = `/sys/fs/cgroup${rel}`;
  return { path: rel, cpuMax: read(`${dir}/cpu.max`), memoryMax: read(`${dir}/memory.max`) };
}

/**
 * What does not change during a plan: machine, kernel, CPU policy, limits.
 * @returns {object}
 */
export function hostInfo() {
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    kernel: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    cpuModel: cpus[0]?.model ?? null,
    logicalCpus: cpus.length,
    availableParallelism: os.availableParallelism(),
    memTotalKiB: meminfo('MemTotal'),
    governor: read('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor'),
    cpufreqDriver: read('/sys/devices/system/cpu/cpu0/cpufreq/scaling_driver'),
    boost: read('/sys/devices/system/cpu/cpufreq/boost'),
    intelNoTurbo: read('/sys/devices/system/cpu/intel_pstate/no_turbo'),
    randomizeVaSpace: read('/proc/sys/kernel/randomize_va_space'),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    cgroup: cgroup(),
  };
}

/**
 * What can change between runs, sampled just before and just after each one. `uptimeS`
 * counts suspended time and the monotonic clock does not, so a gap between the two
 * shows a suspend during the run.
 * @returns {{ loadavg: number[], memAvailableKiB: number | null, uptimeS: number | null }}
 */
export function hostSample() {
  return {
    loadavg: os.loadavg(),
    memAvailableKiB: meminfo('MemAvailable'),
    uptimeS: Number(read('/proc/uptime')?.split(' ')[0]) || null,
  };
}

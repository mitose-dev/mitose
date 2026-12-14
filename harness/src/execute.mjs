// Runs one command and times it. The command gets its own process group (and session), so
// a timeout or Ctrl-C can kill everything it started, and so the harness can see processes
// that outlive it (DESIGN.md, "Measurement" and "Failure handling").
import { spawn } from 'node:child_process';
import fs from 'node:fs';

/** How long processes may linger after the command exits before they are killed. */
export const LINGER_GRACE_MS = 5000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const groupAlive = (pgid) => {
  try { process.kill(-pgid, 0); return true; } catch { return false; }
};
const killGroup = (pgid) => {
  try { process.kill(-pgid, 'SIGKILL'); } catch {}
};

/** Number of processes in a process group, from /proc. */
function groupSize(pgid) {
  let n = 0;
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) === pgid) n++;
    } catch {}
  }
  return n;
}

/** Waits until the group is empty or `ms` passes. Returns true if it emptied. */
async function waitGroupGone(pgid, ms) {
  const end = Date.now() + ms;
  while (groupAlive(pgid)) {
    if (Date.now() >= end) return false;
    await sleep(10);
  }
  return true;
}

/**
 * Runs a materialized spec to completion, with stdout and stderr in `logFile`.
 * Wall time runs from spawn to the exit of the command's first process (the moment a shell
 * would return), on the monotonic clock. Afterwards the harness waits for the rest of the
 * process group to exit, and kills whatever is left after LINGER_GRACE_MS.
 * @param {{ argv: string[], cwd: string, env: Record<string, string> }} cmd
 * @param {{ logFile: string, timeoutMs: number, signal: AbortSignal }} options
 * @returns {Promise<{ wallMs: number | null, exit: { code: number | null, signal: string | null, error?: string },
 *   timedOut: boolean, interrupted: boolean, lingerMs: number | null, leftover: number }>}
 */
export async function execute({ argv, cwd, env }, { logFile, timeoutMs, signal }) {
  const log = fs.openSync(logFile, 'w');
  let timedOut = false;
  let interrupted = false;
  const t0 = process.hrtime.bigint();
  const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', log, log], detached: true });
  fs.closeSync(log);
  const exited = new Promise((resolve) => {
    child.once('error', (e) => resolve({ code: null, signal: null, error: e.message }));
    child.once('exit', (code, sig) => resolve({ code, signal: sig }));
  });
  const timer = setTimeout(() => { timedOut = true; killGroup(child.pid); }, timeoutMs);
  const onAbort = () => { interrupted = true; killGroup(child.pid); };
  signal.addEventListener('abort', onAbort, { once: true });
  const exit = await exited;
  const wallMs = exit.error ? null : Number(process.hrtime.bigint() - t0) / 1e6;
  clearTimeout(timer);
  signal.removeEventListener('abort', onAbort);
  if (exit.error) return { wallMs, exit, timedOut, interrupted, lingerMs: null, leftover: 0 };

  const tExit = Date.now();
  let leftover = 0;
  if (!(await waitGroupGone(child.pid, LINGER_GRACE_MS))) {
    leftover = groupSize(child.pid);
    killGroup(child.pid);
    await waitGroupGone(child.pid, LINGER_GRACE_MS);
  }
  return { wallMs, exit, timedOut, interrupted, lingerMs: leftover ? null : Date.now() - tExit, leftover };
}

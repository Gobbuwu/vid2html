import { loadAddon, unwrap, type JobInfo, type ProcessStats } from '../native/addon.js';

/** Limits the kernel enforces on a process and everything it starts. All are required and above 0. */
export interface JobLimits {
  /** Committed memory of all processes together. */
  jobMemoryMiB: number;
  /** Committed memory of any one process. */
  processMemoryMiB: number;
  maxProcesses: number;
  /** Wall-clock time until the whole job is terminated; move it with setDeadline(). */
  deadlineMs: number;
}

export interface JobSpawnOptions {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Receives stdout and stderr. */
  logPath: string;
  limits: JobLimits;
}

/** Quotes one argument the way CommandLineToArgvW and the MSVC runtime split it again. */
export function quoteArg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * A process running in its own Windows Job Object. It is created inside the job, so children cannot
 * escape it, and the job ends with this Node process at the latest (kill on job close).
 */
export class JobProcess {
  readonly pid: number;
  private readonly id: number;
  private closed = false;

  constructor(options: JobSpawnOptions) {
    const { limits } = options;
    const res = unwrap(loadAddon().spawnInJob(
      [options.file, ...options.args].map(quoteArg).join(' '),
      options.cwd,
      Object.entries(options.env).map(([k, v]) => `${k}=${v}`).sort((a, b) => (a.toUpperCase() < b.toUpperCase() ? -1 : 1)),
      options.logPath,
      limits.jobMemoryMiB, limits.processMemoryMiB, limits.maxProcesses, limits.deadlineMs
    ));
    this.id = res.id;
    this.pid = res.pid;
  }

  info(): JobInfo {
    return unwrap(loadAddon().getJobInfo(this.id));
  }

  /** Handles, memory and VRAM of every process in the job. */
  stats(): ProcessStats[] {
    return loadAddon().getProcessStats(this.info().pids);
  }

  /** Restarts the wall-clock limit; the timer is native, so a blocked event loop does not delay it. 0 turns it off. */
  setDeadline(ms: number): void {
    if (!this.closed) loadAddon().setJobDeadline(this.id, ms);
  }

  /** Waits until no process of the job is left. */
  async waitForExit(timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    // The job's process count reaches 0 a moment before the process handle is signaled.
    for (let i = this.info(); i.activeProcesses > 0 || !i.exited; i = this.info()) {
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 20));
    }
    return true;
  }

  kill(): void {
    if (!this.closed) loadAddon().killJob(this.id);
  }

  /** Kills what is left and frees the job. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    loadAddon().closeJob(this.id);
  }
}

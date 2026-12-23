import fs from 'node:fs';
import path from 'node:path';
import type { Telemetry } from '../ingest/stage1.js';
import { PROJECT_ROOT } from '../native/addon.js';
import { JobProcess } from '../verify/job.js';
import { fitMotions } from './easing.js';
import { parseSceneIR, sceneIrSchema, type SceneIR } from './schema.js';

export const WORKER_DIR = path.join(PROJECT_ROOT, 'ml_worker');
export const WORKER_PYTHON = path.join(WORKER_DIR, '.venv', 'Scripts', 'python.exe');

export interface Stage2Options {
  signal?: AbortSignal;
  /** File with the sound, if it is not the one that telemetry.json names. */
  audio?: string;
  /** Only these keyframes, such as `3,8-12`. The result is marked as partial. For tests. */
  keyframes?: string;
  /** Wall-clock limit of the worker. Default: workerLimitMs(). */
  timeoutMs?: number;
}

/**
 * A limit only for a worker that hangs: it has to be far above what a video takes. On the RTX 3060, five videos took
 * 9 to 34 s per minute of video, so twice the length of the video leaves room for a slower computer.
 */
export const workerLimitMs = (videoSeconds: number): number => Math.max(3600, Math.ceil(2 * videoSeconds)) * 1000;

/** The fitted movements in the form of `scene-ir.json`. */
export function motionsOf(telemetry: Telemetry): SceneIR['motions'] {
  return fitMotions(telemetry).map(({ box: { x, y, width, height }, curve, ...m }) => ({ ...m, box: [x, y, width, height], curve: [...curve] }));
}

/**
 * Stage 2: runs the ML worker on the telemetry of Stage 1, adds the easing curves, and leaves a checked
 * `scene-ir.json` and `assets/` in `outDir`. A worker that was stopped goes on where it was. The worker is a process of its own, so all of its VRAM is free afterwards.
 */
export async function runStage2(telemetryFile: string, outDir: string, { signal, audio, keyframes, timeoutMs: limit }: Stage2Options = {}): Promise<SceneIR> {
  signal?.throwIfAborted();
  if (!fs.existsSync(WORKER_PYTHON)) throw new Error(`The ML worker is not installed; see ${path.join(WORKER_DIR, 'requirements.txt')}`);
  const telemetry = JSON.parse(fs.readFileSync(telemetryFile, 'utf8')) as Telemetry;
  const timeoutMs = limit ?? workerLimitMs(telemetry.video.duration);
  fs.mkdirSync(outDir, { recursive: true });
  const irFile = path.join(outDir, 'scene-ir.json');
  const logPath = path.join(outDir, 'ml-worker.log');
  const job = new JobProcess({
    file: WORKER_PYTHON,
    args: [
      '-X', 'utf8', path.join(WORKER_DIR, 'run.py'), '--telemetry', path.resolve(telemetryFile), '--out', path.resolve(outDir),
      ...(audio === undefined ? [] : ['--audio', path.resolve(audio)]), ...(keyframes === undefined ? [] : ['--keyframes', keyframes])
    ],
    cwd: WORKER_DIR,
    env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !/^PYTHON/i.test(e[0]))),
    logPath,
    // CUDA reserves as much memory as the GPU has, on top of what the models need while they load.
    limits: { jobMemoryMiB: 24576, processMemoryMiB: 24576, maxProcesses: 8, deadlineMs: timeoutMs }
  });
  const kill = (): void => job.kill();
  signal?.addEventListener('abort', kill, { once: true });
  try {
    await job.waitForExit(timeoutMs + 10_000);
    signal?.throwIfAborted();
    const { exitCode, timedOut } = job.info();
    if (timedOut) throw new Error(`The ML worker took longer than ${Math.round(timeoutMs / 1000)} s (${logPath}). What it has done is kept: run the same command again to go on`);
    if (exitCode !== 0) throw new Error(`The ML worker failed: ${fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).at(-1) ?? `exit code ${exitCode}`} (${logPath})`);
  } finally {
    signal?.removeEventListener('abort', kill);
    job.close();
  }
  const ir = parseSceneIR(fs.readFileSync(irFile, 'utf8'));
  ir.motions = motionsOf(telemetry);
  const json = `${JSON.stringify(sceneIrSchema.parse(ir))}\n`;
  fs.writeFileSync(`${irFile}.tmp`, json);
  fs.renameSync(`${irFile}.tmp`, irFile);
  return ir;
}

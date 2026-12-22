import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ADDON_PATH, pinnedAdapter, PROJECT_ROOT } from '../native/addon.js';
import { JobProcess, type JobLimits } from './job.js';

const ELECTRON_VERSION = '45.0.0';

/**
 * Hard limits of the Electron job. Electron with a 1080p offscreen page commits about 0.5 GiB; the
 * rest is headroom for heavy pages while a runaway one still cannot take the machine down.
 */
const DEFAULT_LIMITS = { jobMemoryMiB: 4096, processMemoryMiB: 3072, maxProcesses: 16 } satisfies Partial<JobLimits>;

export interface OsrDaemonOptions {
  width: number;
  height: number;
  limits?: Partial<Omit<JobLimits, 'deadlineMs'>>;
  /** The whole job is terminated when starting, or answering one command, takes longer. */
  startTimeoutMs?: number;
  commandTimeoutMs?: number;
  /** Adapter for Chromium's GPU process, "high,low". Default: the pinned NVIDIA adapter. Tests only. */
  chromiumAdapterLuid?: string;
}

export type Region = [x: number, y: number, width: number, height: number];

export interface SeekResult {
  /** The time the page applied. */
  t: number;
  textureWidth: number;
  textureHeight: number;
  /** Pixels of each requested region, 4 bytes per pixel. */
  regions: { format: 'bgra' | 'rgba'; pixels: Buffer }[];
}

export interface OsrStatus {
  electron: string;
  adapterLuid: string;
  textures: { received: number; released: number };
  loads: number;
  /** Requests, navigations and pop-ups that were refused since the last load. */
  blocked: string[];
  cspReports: string[];
  processes: { pid: number; type: string }[];
}

function electronBinary(): string {
  const require = createRequire(path.join(PROJECT_ROOT, 'vendor', 'seek2mp4', 'package.json'));
  const { version } = require('electron/package.json') as { version: string };
  if (version !== ELECTRON_VERSION) throw new Error(`Electron ${ELECTRON_VERSION} is required, found ${version}`);
  return require('electron') as unknown as string;
}

function childEnvironment(extra: Record<string, string>): Record<string, string> {
  // A short allowlist: no NODE_OPTIONS, ELECTRON_*, proxy settings or secrets reach the renderer.
  const env: Record<string, string> = {};
  for (const name of ['SystemRoot', 'SystemDrive', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'NUMBER_OF_PROCESSORS']) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  env.PATH = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  return { ...env, ...extra };
}

/** A warm Electron 45 offscreen renderer inside a Job Object, offline, on the pinned NVIDIA adapter. */
export class OsrDaemon {
  private socket: net.Socket | undefined;
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve(value: unknown): void; reject(err: Error): void }>();
  private failure: Error | undefined;

  private constructor(
    readonly job: JobProcess,
    private readonly workDir: string,
    private readonly server: net.Server,
    private readonly commandTimeoutMs: number
  ) {}

  static async start(options: OsrDaemonOptions): Promise<OsrDaemon> {
    const adapter = pinnedAdapter();
    const startTimeoutMs = options.startTimeoutMs ?? 30_000;
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid2html-osr-'));
    const pipe = `\\\\.\\pipe\\vid2html-osr-${crypto.randomUUID()}`;
    const server = net.createServer();
    let job: JobProcess | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(pipe, resolve);
      });
      job = new JobProcess({
        file: electronBinary(),
        args: [
          `--use-adapter-luid=${options.chromiumAdapterLuid ?? adapter.luid}`,
          '--use-angle=d3d11',
          '--ignore-gpu-blocklist',
          '--enable-gpu-rasterization',
          '--force-color-profile=srgb',
          '--force-device-scale-factor=1',
          '--disable-lcd-text',
          '--disable-background-networking',
          '--disable-component-update',
          '--disable-domain-reliability',
          '--disable-sync',
          '--no-pings',
          '--host-resolver-rules=MAP * ~NOTFOUND',
          '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
          path.join(PROJECT_ROOT, 'src', 'verify', 'osr-main.cjs')
        ],
        cwd: workDir,
        env: childEnvironment({
          VID2HTML_ADAPTER_LUID: adapter.luid,
          VID2HTML_OSR_CONFIG: JSON.stringify({
            pipe,
            width: options.width,
            height: options.height,
            userDataDir: path.join(workDir, 'profile'),
            addonPath: ADDON_PATH,
            runtimePath: path.join(PROJECT_ROOT, 'src', 'runtime', 'seek-runtime.js'),
            frameTimeoutMs: 5000
          })
        }),
        logPath: path.join(workDir, 'electron.log'),
        limits: { ...DEFAULT_LIMITS, ...options.limits, deadlineMs: startTimeoutMs }
      });
      const daemon = new OsrDaemon(job, workDir, server, options.commandTimeoutMs ?? 15_000);
      await daemon.accept(startTimeoutMs);
      return daemon;
    } catch (err) {
      const log = path.join(workDir, 'electron.log');
      const tail = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').slice(-2000).trim() : '';
      job?.close();
      server.close();
      removeDir(workDir);
      throw new Error(`Electron OSR did not start: ${err instanceof Error ? err.message : String(err)}${tail ? `\n${tail}` : ''}`);
    }
  }

  private accept(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const poll = setInterval(() => {
        if (this.job.info().exited) done(new Error('Electron exited'));
      }, 100);
      const limit = setTimeout(() => done(new Error(`no connection within ${timeoutMs} ms`)), timeoutMs);
      const done = (err?: Error): void => {
        clearInterval(poll);
        clearTimeout(limit);
        this.job.setDeadline(0);
        if (err) reject(err);
        else resolve();
      };
      this.server.once('connection', (socket) => {
        this.server.close(); // one client only
        this.socket = socket;
        let pending = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          pending += chunk;
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) {
            const msg = JSON.parse(line) as { type?: string; id?: number; result?: unknown; error?: string };
            if (msg.type === 'ready') {
              done();
              continue;
            }
            const entry = this.waiting.get(msg.id ?? 0);
            this.waiting.delete(msg.id ?? 0);
            if (msg.error !== undefined) entry?.reject(new Error(msg.error));
            else entry?.resolve(msg.result);
          }
        });
        socket.on('error', () => {});
        socket.on('close', () => {
          const reason = this.job.info().timedOut ? 'was terminated: the command took too long' : 'exited';
          this.failure ??= new Error(`Electron OSR ${reason}`);
          for (const entry of this.waiting.values()) entry.reject(this.failure);
          this.waiting.clear();
          done(this.failure);
        });
      });
    });
  }

  private async request<T>(command: string, args: object = {}): Promise<T> {
    if (this.failure) throw this.failure;
    const id = this.nextId++;
    this.job.setDeadline(this.commandTimeoutMs);
    try {
      return await new Promise<T>((resolve, reject) => {
        this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
        this.socket?.write(JSON.stringify({ id, command, args }) + '\n');
      });
    } finally {
      if (this.waiting.size === 0) this.job.setDeadline(0);
    }
  }

  /** Loads (or reloads) a bundle folder. */
  load(dir: string): Promise<{ title: string }> {
    return this.request('load', { dir: path.resolve(dir) });
  }

  /** Seeks the page, waits for the frame that shows the new state and reads small regions of it. */
  async seek(t: number, regions: Region[] = []): Promise<SeekResult> {
    const res = await this.request<Omit<SeekResult, 'regions'> & { regions: { format: 'bgra' | 'rgba'; pixels: string }[] }>('seek', { t, regions });
    return { ...res, regions: res.regions.map((r) => ({ format: r.format, pixels: Buffer.from(r.pixels, 'base64') })) };
  }

  status(): Promise<OsrStatus> {
    return this.request('status');
  }

  /** Evaluates trusted test code in the page. */
  async evaluate(code: string): Promise<unknown> {
    return (await this.request<{ value: unknown }>('evaluate', { code })).value;
  }

  /** Ends Electron, then the job. Resolves with the number of processes the job had to kill. */
  async close(): Promise<number> {
    this.failure ??= new Error('Electron OSR is closed');
    this.socket?.write(JSON.stringify({ id: 0, command: 'close' }) + '\n');
    await this.job.waitForExit(5000);
    const left = this.job.info().activeProcesses;
    this.socket?.destroy();
    this.job.close();
    removeDir(this.workDir);
    return left;
  }
}

function removeDir(dir: string): void {
  // Files of just-ended processes can stay locked for a moment.
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {}
}

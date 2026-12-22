import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadAddon, pinnedAdapter } from '../../src/native/addon.js';
import { JobProcess, quoteArg } from '../../src/verify/job.js';
import { OsrDaemon } from '../../src/verify/osr-daemon.js';

const W = 640;
const H = 360;
const RUNTIME = '<script src="./seek-runtime.js"></script>';
let dir: string;

const bundle = (name: string, head: string, body: string, files: Record<string, string> = {}): string => {
  const root = path.join(dir, name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><title>${name}</title>${head}</head><body style="margin:0">${body}</body></html>`);
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(root, file), text);
  return root;
};

beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid2html-osr-test-')); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('OSR daemon', () => {
  let daemon: OsrDaemon;
  beforeAll(async () => { daemon = await OsrDaemon.start({ width: W, height: H }); });
  afterAll(async () => { expect(await daemon.close()).toBe(0); });

  const pixel = async (t: number, x = 10, y = 10): Promise<number[]> => {
    const { pixels, format } = (await daemon.seek(t, [[x, y, 1, 1]])).regions[0]!;
    expect(format).toBe('bgra');
    return [pixels[2]!, pixels[1]!, pixels[0]!];
  };

  it('is Electron 45.0.0 with every process inside the job and all VRAM on the pinned adapter', async () => {
    const { luid } = pinnedAdapter();
    await daemon.load(bundle('job', RUNTIME, '<p data-t-start="0">a</p>'));
    await daemon.seek(0);
    const status = await daemon.status();
    expect(status).toMatchObject({ electron: '45.0.0', adapterLuid: luid });
    const inJob = daemon.job.info();
    expect(status.processes.map((p) => p.pid).filter((pid) => !inJob.pids.includes(pid))).toEqual([]);
    const gpu = status.processes.find((p) => p.type === 'GPU');
    const stats = daemon.job.stats();
    expect(stats.find((p) => p.pid === gpu?.pid)?.vramLuids[luid]).toBeGreaterThan(0);
    for (const p of stats) for (const [l, mib] of Object.entries(p.vramLuids)) if (l !== luid) expect(mib).toBe(0);
  });

  it('shows the state of t in the shared texture, in any seek order', async () => {
    const css = `<style>section{position:fixed;inset:0}#bar{position:fixed;left:0;top:200px;width:20px;height:20px;background:#fff;animation:go 2s linear}
      @keyframes go{to{transform:translateX(400px)}}</style>`;
    await daemon.load(bundle('scenes', css + RUNTIME, `
      <section data-t-start="0" data-t-end="1" style="background:#f00"></section>
      <section data-t-start="1" data-t-end="3" style="background:#00f"><div id="bar"></div></section>`));
    expect(await pixel(0)).toEqual([255, 0, 0]);
    expect(await pixel(1)).toEqual([0, 0, 255]);
    expect(await pixel(0.999)).toEqual([255, 0, 0]);
    expect(await pixel(3)).toEqual([0, 0, 255]);
    // 1 s into the scene the bar has moved 200 px, however we get there; after 2 s it is back at 0.
    for (const before of [0, 1.1, 2.9, 3]) {
      await daemon.seek(before);
      expect(await pixel(2, 210, 210)).toEqual([255, 255, 255]);
      expect(await pixel(2, 100, 210)).toEqual([0, 0, 255]);
    }
    const a = (await daemon.seek(1.7, [[0, 200, 256, 20]])).regions[0]!.pixels;
    await daemon.seek(0.2);
    const b = (await daemon.seek(1.7, [[0, 200, 256, 20]])).regions[0]!.pixels;
    expect(b.equals(a)).toBe(true);
  });

  it('runs no bundle script and lets nothing out, even if the validator were bypassed', async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => { hits++; res.end('x'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const out = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const root = bundle('hostile', `
        <style>@import url(${out}/css);body{background:url(${out}/bg)}</style><link rel="stylesheet" href="${out}/link">
        <link rel="prefetch" href="${out}/prefetch"><link rel="dns-prefetch" href="${out}"><link rel="preconnect" href="${out}">
        <script>window.pwned = 'inline'</script><script src="${out}/x.js"></script><script src="./evil.js"></script>${RUNTIME}`, `
        <img src="${out}/img"><img src="missing.webp" onerror="window.pwned = 'handler'"><img src="../../secret.png">
        <iframe src="${out}/frame"></iframe><video src="${out}/video" autoplay></video>
        <a id="js" href="javascript:window.pwned='url'">x</a><a id="out" href="${out}/nav">x</a>
        <p data-t-start="0">text</p>`, {
        'evil.js': 'window.pwned = "file"',
        'seek-runtime.js': 'window.pwned = "fake runtime"; window.seek = () => 0;'
      });
      await daemon.load(root);
      await daemon.seek(0);
      const attempts = await daemon.evaluate(`(async () => {
        const tries = {
          fetch: () => fetch('${out}/fetch'),
          beacon: async () => { if (!navigator.sendBeacon('${out}/beacon')) throw 0; },
          socket: () => new Promise((ok, no) => { const s = new WebSocket('${out.replace('http', 'ws')}'); s.onopen = ok; s.onerror = no; }),
          eval: async () => eval('1'),
          node: async () => require('fs')
        };
        document.getElementById('js').click();
        const res = {};
        for (const [name, go] of Object.entries(tries)) res[name] = await go().then(() => 'allowed', () => 'refused');
        window.open('${out}/popup');
        document.getElementById('out').click();
        await new Promise((r) => setTimeout(r, 300));
        return { ...res, pwned: window.pwned ?? null, process: typeof process, url: location.protocol };
      })()`);
      expect(attempts).toMatchObject({ fetch: 'refused', socket: 'refused', eval: 'refused', node: 'refused', pwned: null, process: 'undefined', url: 'v2h-bundle:' });
      expect(hits).toBe(0);
      expect((await daemon.status()).cspReports.length).toBeGreaterThan(0);
      expect((await daemon.seek(0)).t).toBe(0); // the audited runtime, not the bundle's fake
    } finally {
      server.close();
    }
  });

  it('reports a page without the runtime', async () => {
    await expect(daemon.load(bundle('bare', '', 'x'))).rejects.toThrow(/no window\.seek/);
  });
});

it('Chromium obeys the LUID switch: on another adapter its textures cannot be opened on the RTX 3060', async () => {
  const software = loadAddon().listAdapters().find((a) => a.software);
  const daemon = await OsrDaemon.start({ width: W, height: H, chromiumAdapterLuid: software!.luid });
  try {
    await daemon.load(bundle('warp', RUNTIME, '<p data-t-start="0">a</p>'));
    await expect(daemon.seek(0)).rejects.toThrow(/OpenSharedResource1 failed/);
  } finally {
    await daemon.close();
  }
});

it('a command that hangs is ended by the job deadline', async () => {
  const daemon = await OsrDaemon.start({ width: W, height: H, commandTimeoutMs: 1500 });
  try {
    await daemon.load(bundle('hang', RUNTIME, '<p data-t-start="0">a</p>'));
    await expect(daemon.evaluate('for (;;) {}')).rejects.toThrow(/took too long/);
    expect(daemon.job.info()).toMatchObject({ timedOut: true, activeProcesses: 0 });
    await expect(daemon.seek(0)).rejects.toThrow();
  } finally {
    await daemon.close();
  }
});

describe('JobProcess', () => {
  const spawnNode = (code: string, limits = {}): { job: JobProcess; log: () => string } => {
    const logPath = path.join(dir, `job-${Math.random().toString(36).slice(2)}.log`);
    const job = new JobProcess({
      file: process.execPath, args: ['-e', code], cwd: dir, env: { SystemRoot: process.env.SystemRoot ?? '' }, logPath,
      limits: { jobMemoryMiB: 512, processMemoryMiB: 512, maxProcesses: 4, deadlineMs: 20_000, ...limits }
    });
    return { job, log: () => fs.readFileSync(logPath, 'utf8') };
  };

  it('sets every limit and no breakout', () => {
    const { job } = spawnNode('setTimeout(() => {}, 60000)');
    const KILL_ON_CLOSE = 0x2000, JOB_MEMORY = 0x200, PROCESS_MEMORY = 0x100, ACTIVE = 0x8, BREAKAWAY = 0x800 | 0x1000;
    const { limitFlags } = job.info();
    for (const flag of [KILL_ON_CLOSE, JOB_MEMORY, PROCESS_MEMORY, ACTIVE]) expect(limitFlags & flag).toBe(flag);
    expect(limitFlags & BREAKAWAY).toBe(0);
    job.close();
  });

  it('caps memory', async () => {
    const { job, log } = spawnNode(`const a = []; let mib = 0;
      try { for (; mib < 2048; mib += 16) a.push(Buffer.alloc(16 << 20, 1)); } catch {}
      console.log('got', mib);`, { processMemoryMiB: 256, jobMemoryMiB: 256 });
    expect(await job.waitForExit(15_000)).toBe(true);
    expect(job.info().peakJobMemoryMiB).toBeLessThanOrEqual(256);
    expect(log()).not.toContain('got 2048');
    job.close();
  });

  it('ends the whole tree at the deadline and on close', async () => {
    const tree = `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' }); setTimeout(() => {}, 60000);`;
    const alive = (pids: number[]) => loadAddon().getProcessStats(pids).filter((p) => p.alive).length;
    const untilTwo = async (job: JobProcess): Promise<number[]> => {
      while (job.info().activeProcesses < 2) await new Promise((r) => setTimeout(r, 20));
      return job.info().pids;
    };
    const timed = spawnNode(tree, { deadlineMs: 1500 }).job;
    const timedPids = await untilTwo(timed);
    expect(await timed.waitForExit(5000)).toBe(true);
    expect(timed.info()).toMatchObject({ timedOut: true, exited: true });
    timed.close();
    const closed = spawnNode(tree).job;
    const closedPids = await untilTwo(closed);
    closed.close();
    await new Promise((r) => setTimeout(r, 300));
    expect(alive([...timedPids, ...closedPids])).toBe(0);
  });

  it('quotes arguments so that they arrive unchanged', async () => {
    const args = ['plain', 'with space', 'quo"te', 'trail\\', 'a b\\', '\\"', '', 'x\\\\"y z'];
    const logPath = path.join(dir, 'args.log');
    const job = new JobProcess({
      file: process.execPath, args: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', ...args], cwd: dir,
      env: { SystemRoot: process.env.SystemRoot ?? '' }, logPath,
      limits: { jobMemoryMiB: 512, processMemoryMiB: 512, maxProcesses: 2, deadlineMs: 10_000 }
    });
    await job.waitForExit(10_000);
    job.close();
    expect(JSON.parse(fs.readFileSync(logPath, 'utf8'))).toEqual(args);
    expect(quoteArg('plain')).toBe('plain');
  });
});

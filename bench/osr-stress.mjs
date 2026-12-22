// T0.5 stress test: hot-reloads a changing bundle in one warm Electron OSR daemon and checks that
// every frame is right and that no handle or VRAM is lost.
//   node bench/osr-stress.mjs [iterations=100] [--report <file.json>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAddon, pinnedAdapter } from '../dist/native/addon.js';
import { judgeLeak } from '../dist/verify/leak.js';
import { OsrDaemon } from '../dist/verify/osr-daemon.js';

const argv = process.argv.slice(2);
const reportAt = argv.indexOf('--report');
const reportPath = reportAt >= 0 ? argv[reportAt + 1] : null;
const iterations = Number(argv[0]) > 0 ? Number(argv[0]) : 100;
const WARMUP = 10; // Chromium fills its caches and pools during the first reloads
const EVERY = Math.max(1, Math.round((iterations - WARMUP) / 18));
const WIDTH = 1920;
const HEIGHT = 1080;

const addon = loadAddon();
const adapter = pinnedAdapter();
const failures = [];
const expect = (ok, what) => { if (!ok) failures.push(what); };

const color = (i, scene) => [(i * 37 + scene * 90) & 255, (i * 91 + 40) & 255, (i * 53 + scene * 140) & 255];
const page = (i) => `<!doctype html><html><head><meta charset="utf-8"><title>stress ${i}</title>
<style>body{margin:0;font:40px sans-serif}section{position:fixed;inset:0;padding:200px}
.card{width:600px;height:300px;border-radius:24px;box-shadow:0 20px 60px #0008;animation:slide 1s linear}
@keyframes slide{from{transform:translateX(0)}to{transform:translateX(800px)}}</style>
<script src="./seek-runtime.js"></script></head><body>
${[0, 1].map((s) => `<section data-t-start="${s}" data-t-end="${s + 1}" style="background:rgb(${color(i, s)})">
<h1>Reload ${i}, scene ${s}</h1><div class="card" style="background:#fff">${'text '.repeat(40)}</div></section>`).join('\n')}
</body></html>`;

const bundle = fs.mkdtempSync(path.join(os.tmpdir(), 'vid2html-stress-'));
const hostBefore = addon.getProcessStats([process.pid])[0];
const started = performance.now();
const daemon = await OsrDaemon.start({ width: WIDTH, height: HEIGHT });
const samples = [];
let pids = [];

try {
  for (let i = 1; i <= iterations; i++) {
    fs.writeFileSync(path.join(bundle, 'index.html'), page(i));
    const { title } = await daemon.load(bundle);
    expect(title === `stress ${i}`, `reload ${i}: old page "${title}"`);
    const shots = [];
    for (const t of [0.25, 1.5, 0.25]) {
      const { regions } = await daemon.seek(t, [[4, 4, 1, 1], [200, 380, 128, 64]]);
      const [b, g, r] = regions[0].pixels;
      expect(String([r, g, b]) === String(color(i, Math.floor(t))), `reload ${i}, t=${t}: color ${[r, g, b]}`);
      shots.push(regions[1].pixels);
    }
    expect(shots[0].equals(shots[2]), `reload ${i}: seek(0.25) is not repeatable`);

    if (i >= WARMUP && (i - WARMUP) % EVERY === 0) {
      const stats = daemon.job.stats().filter((p) => p.alive);
      const sum = (key) => stats.reduce((a, p) => a + p[key], 0);
      const { textures } = await daemon.status();
      samples.push({
        iteration: i,
        processes: stats.length,
        handles: sum('handles'),
        gdi: sum('gdi'),
        user: sum('user'),
        vramDedicatedMiB: sum('vramDedicatedMiB'),
        vramSharedMiB: sum('vramSharedMiB'),
        privateMiB: sum('privateMiB'),
        openTextures: textures.received - textures.released
      });
      for (const p of stats) {
        for (const [luid, mib] of Object.entries(p.vramLuids)) {
          expect(luid === adapter.luid || mib === 0, `process ${p.pid} holds ${mib} MiB on adapter ${luid}`);
        }
      }
    }
  }
  const status = await daemon.status();
  expect(status.blocked.length === 0, `blocked requests: ${status.blocked}`);
  expect(status.loads === iterations, `${status.loads} loads`);
  pids = daemon.job.info().pids;
} finally {
  const job = daemon.job.info();
  const killed = await daemon.close();
  fs.rmSync(bundle, { recursive: true, force: true });
  expect(killed === 0, `${killed} processes had to be killed`);

  // Smallest leak each limit must catch, per reload: one handle or object, one 1080p BGRA frame
  // (7.9 MiB) of VRAM. Half of it is the threshold. Private memory is reported, not judged.
  const limits = { handles: 0.5, gdi: 0.5, user: 0.5, vramDedicatedMiB: 0.5, vramSharedMiB: 0.5 };
  const verdicts = {};
  if (samples.length >= 6) {
    for (const [key, unit] of Object.entries(limits)) {
      verdicts[key] = judgeLeak({ iterations: samples.map((s) => s.iteration), values: samples.map((s) => s[key]) }, unit);
      expect(!verdicts[key].leaked, `${key} leaks ${verdicts[key].perIteration.toFixed(2)} per reload`);
    }
  } else {
    failures.push(`only ${samples.length} samples`);
  }
  expect(samples.every((s) => s.openTextures === 0), 'unreleased shared textures');
  const after = addon.getProcessStats([process.pid, ...pids]);
  const hostAfter = after[0];
  const leftVram = after.slice(1).reduce((a, p) => a + p.vramDedicatedMiB + p.vramSharedMiB, 0);
  expect(leftVram === 0, `${leftVram} MiB VRAM still held after close`);
  expect(!after.slice(1).some((p) => p.alive), 'processes alive after close');

  const report = {
    ok: failures.length === 0, iterations, adapter, seconds: +((performance.now() - started) / 1000).toFixed(1),
    peakJobMemoryMiB: job.peakJobMemoryMiB, hostHandles: { before: hostBefore.handles, after: hostAfter.handles },
    verdicts, failures, samples
  };
  console.table(samples.map((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, +v.toFixed(1)]))));
  console.table(verdicts);
  console.log({ ok: report.ok, iterations, adapter: `${adapter.name} (${adapter.luid})`, seconds: report.seconds, peakJobMemoryMiB: Math.round(job.peakJobMemoryMiB), hostHandles: report.hostHandles, leftVram, failures });
  if (reportPath) {
    fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  }
  process.exitCode = report.ok ? 0 : 1;
}

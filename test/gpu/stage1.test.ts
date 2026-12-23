import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReferenceVideo } from '../../src/ingest/reference-video.js';
import { runStage1, type Telemetry } from '../../src/ingest/stage1.js';
import { runYtDlp } from '../../src/ingest/youtube.js';
import { loadAddon, pinnedAdapter } from '../../src/native/addon.js';

// ffmpeg only makes the test clips and checks the keyframes; vid2html itself needs none.
const run = promisify(execFile);
const ffmpeg = (...args: string[]): Promise<unknown> => run('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...args]);
/** Real camera footage that ships with Windows 11 (Settings, HDR calibration): 1080p, VP9. */
const FOOTAGE = 'C:/Windows/SystemResources/Windows.UI.SettingsAppThreshold/SystemSettings/Assets/SDRSample.mkv';

let dir: string;
const at = (name: string): string => path.join(dir, name);
const vram = (): number => loadAddon().getProcessStats([process.pid])[0]!.vramDedicatedMiB;

beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid2html-stage1-')); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('Stage 1 on a local MP4', () => {
  let telemetry: Telemetry;
  let out: string;
  const real = fs.existsSync(FOOTAGE);

  beforeAll(async () => {
    out = at('out');
    const font = "fontfile='C\\:/Windows/Fonts/consola.ttf'";
    const text = (s: string, x: number, y: number, from: number, size = 30): string => `drawtext=${font}:text='${s}':fontsize=${size}:fontcolor=white:x=${x}:y=${y}:enable='gte(t,${from})'`;
    const editor = ['color=0x1e1e1e:size=1280x720:rate=30:duration=4,drawbox=x=0:y=0:w=200:h=720:color=0x333333:t=fill',
      text('def main()', 240, 80, 0), text('   print(42)', 240, 120, 1), text('main()', 240, 180, 1.5)].join(',');
    const slide = ['color=white:size=1280x720:rate=30:duration=4,drawbox=x=0:y=0:w=1280:h=110:color=0x1d4ed8:t=fill',
      text('Quarterly results', 60, 30, 0, 52), "drawbox=x=160:y=400:w=160:h=200:color=0xf97316:t=fill:enable='gte(t,1.5)'"].join(',');
    const footage = real
      ? ['-t', '4', '-i', FOOTAGE]
      : ['-f', 'lavfi', '-i', "color=gray:size=1600x900:rate=30:duration=4,noise=alls=100:allf=0,gblur=sigma=3,eq=contrast=5,crop=1280:720:x='40+40*sin(n/9)':y='40+30*cos(n/7)'"];
    await ffmpeg('-f', 'lavfi', '-i', editor, ...footage, '-f', 'lavfi', '-i', slide,
      '-filter_complex', '[0]format=yuv420p,setsar=1[a];[1]scale=1280:720,fps=30,format=yuv420p,setsar=1[b];[2]format=yuv420p,setsar=1[c];[a][b][c]concat=n=3', '-c:v', 'libx264', '-crf', '21', at('mixed.mp4'));
    telemetry = await runStage1(at('mixed.mp4'), out);
  });

  it('finds the cuts and sends each shot to the right path', () => {
    expect(telemetry.shots.map((s) => s.class)).toEqual(['2d_structured', 'live_action', '2d_structured']);
    const starts = telemetry.shots.map((s) => s.start);
    [0, 4, 8].forEach((t, i) => expect(starts[i]).toBeCloseTo(t, 1));
    expect(telemetry.video).toMatchObject({ codec: 'h264', width: 1280, height: 720, fps: 30, frameCount: 360 });
    expect(telemetry.gpu.adapterLuid).toBe(pinnedAdapter().luid);
  });

  it('writes the same telemetry to disk, with a readable image per keyframe', async () => {
    expect(JSON.parse(fs.readFileSync(path.join(out, 'telemetry.json'), 'utf8'))).toEqual(telemetry);
    expect(telemetry.shots.every((s) => s.keyframes.length > 0)).toBe(true);
    expect(fs.readdirSync(path.join(out, 'keyframes')).sort()).toEqual(telemetry.keyframes.map((k) => path.basename(k.file)));
    const size = 1280 * 720 * 3;
    for (const k of telemetry.keyframes) {
      const s = telemetry.shots[k.shot]!;
      expect(k.time).toBeGreaterThanOrEqual(s.start);
      expect(k.time).toBeLessThan(s.end);
      const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', path.join(out, k.file), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer', maxBuffer: 1 << 24 });
      expect(stdout.length).toBe(size);
    }
  });

  it('has a keyframe of the finished code, and locates what changed', () => {
    const [editor, , slide] = telemetry.shots;
    expect(telemetry.keyframes[editor!.keyframes.at(-1)!]!.time).toBeGreaterThan(1.8);
    // Text lines from x=240, y=80 on; the box at 160,400 with 160x200.
    expect(editor!.dirty!.x).toBeGreaterThanOrEqual(224);
    expect(editor!.dirty!.y + editor!.dirty!.height).toBeLessThan(230);
    // The bar appears 1.5 s into the slide, and nothing else of that size changes.
    const bars = telemetry.motion.filter((m) => m.frame > slide!.firstFrame && m.regions[0]![2] * m.regions[0]![3] > 5000);
    expect(bars.map((m) => m.frame)).toEqual([slide!.firstFrame + 45]);
    [160, 400, 160, 200].forEach((v, i) => expect(Math.abs(bars[0]!.regions[0]![i]! - v)).toBeLessThanOrEqual(6));
  });

  it('goes on after a stop with the pictures that are missing, and gives the same', async () => {
    const files = (d: string): [string, string][] => fs.readdirSync(path.join(d, 'keyframes')).sort().map((f) => [f, createHash('sha256').update(fs.readFileSync(path.join(d, 'keyframes', f))).digest('hex')]);
    const again = at('stopped');
    const stop = new AbortController();
    const stopped = runStage1(at('mixed.mp4'), again, { signal: stop.signal, onProgress: (step) => { if (step === 'keyframes') stop.abort(new Error('Stopped')); } });
    await expect(stopped).rejects.toThrow('Stopped');
    expect(fs.existsSync(path.join(again, 'telemetry.json'))).toBe(false);
    const first = path.join(again, 'keyframes', '0001.png');
    fs.copyFileSync(path.join(out, 'keyframes', '0001.png'), first);
    const { mtimeMs } = fs.statSync(first);
    const steps: string[] = [];
    expect(await runStage1(at('mixed.mp4'), again, { onProgress: (step) => steps.push(step) })).toEqual(telemetry);
    expect(steps).toEqual(['keyframes']);
    expect(files(again)).toEqual(files(out));
    expect(fs.statSync(first).mtimeMs).toBe(mtimeMs);
    expect(fs.existsSync(path.join(again, 'telemetry.partial.json'))).toBe(false);
  });

  it('analyzes again if the video has changed since the stop', async () => {
    const copy = at('copy.mp4');
    const again = at('changed');
    fs.copyFileSync(at('mixed.mp4'), copy);
    const stop = new AbortController();
    await expect(runStage1(copy, again, { signal: stop.signal, onProgress: (step) => { if (step === 'keyframes') stop.abort(new Error('Stopped')); } })).rejects.toThrow('Stopped');
    fs.utimesSync(copy, new Date(), new Date(Date.now() + 5000));
    const steps: string[] = [];
    await runStage1(copy, again, { onProgress: (step) => steps.push(step) });
    expect(steps).toEqual(['analyze', 'keyframes']);
  });

  it('leaves no VRAM in use for Stage 2', () => expect(vram()).toBeLessThan(0.1));
});

describe('A presenter in the corner of a screencast', () => {
  it.runIf(fs.existsSync(FOOTAGE))('is reported as an inset and causes no keyframes', async () => {
    const font = "fontfile='C\\:/Windows/Fonts/consola.ttf'";
    const lines = Array.from({ length: 14 }, (_, k) => `drawtext=${font}:text='const value${k} = compute(${k}, input)':fontsize=26:fontcolor=white:x=60:y=${40 + k * 44}:enable='${k < 7 ? 'gte(t,0)' : 'gte(t,7)'}'`);
    await ffmpeg('-f', 'lavfi', '-i', `color=0x1e1e1e:size=1280x720:rate=30:duration=14,${lines.join(',')}`, '-stream_loop', '-1', '-t', '14', '-i', FOOTAGE,
      '-filter_complex', '[1]scale=480:270,fps=30,format=yuv420p,setsar=1[p];[0][p]overlay=780:430,format=yuv420p', '-t', '14', '-c:v', 'libx264', '-crf', '21', at('presenter.mp4'));
    const t = await runStage1(at('presenter.mp4'), at('presenter'));
    expect(t.shots.map((s) => s.class)).toEqual(['2d_structured']);
    expect(t.shots[0]!.insets).toHaveLength(1);
    const { box, start, end } = t.shots[0]!.insets[0]!;
    expect([start, end]).toEqual([0, t.shots[0]!.end]);
    expect(box.x).toBeGreaterThan(640);
    expect(box.x).toBeLessThanOrEqual(780);
    expect(box.x + box.width).toBeGreaterThanOrEqual(1260);
    // One keyframe for each half of the code, at the time it appears.
    expect(t.keyframes.map((k) => Math.floor(k.time))).toEqual([0, 7]);
  });
});

describe('yt-dlp', () => {
  it('downloads video and audio as separate files that Stage 1 can open', async () => {
    // A DASH manifest on localhost stands in for YouTube, which also serves separate streams.
    const site = at('site');
    fs.mkdirSync(site);
    await ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=854x480:rate=25:duration=4', '-f', 'lavfi', '-i', 'sine=duration=4', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac', '-f', 'dash', `${site.replaceAll('\\', '/')}/clip.mpd`);
    const server = http.createServer((req, res) => {
      const file = path.join(site, path.basename(new URL(req.url!, 'http://x').pathname));
      if (!fs.existsSync(file)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': file.endsWith('.mpd') ? 'application/dash+xml' : 'video/mp4' });
      res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(file));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/clip.mpd`;
      const got = await runYtDlp(url, at('100% dl'));
      expect(got.audio).not.toBeNull();
      expect(got.audio).not.toBe(got.video);
      expect(fs.statSync(got.audio!).size).toBeGreaterThan(1000);
      // A run that was stopped after the download does not repeat it.
      const { mtimeMs } = fs.statSync(got.video);
      expect(await runYtDlp(url, at('100% dl'))).toEqual(got);
      expect(fs.statSync(got.video).mtimeMs).toBe(mtimeMs);
      const video = ReferenceVideo.open(got.video);
      try { expect(video.info).toMatchObject({ codec: 'h264', width: 854, height: 480 }); } finally { video.close(); }
      await expect(runYtDlp(url.replace('clip', 'none'), at('dl2'))).rejects.toThrow(/yt-dlp failed: .*404/);
      await expect(runYtDlp(url, at('dl3'), { signal: AbortSignal.timeout(50) })).rejects.toThrow(/aborted|timeout/i);
    } finally {
      server.close();
    }
  });
});

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReferenceVideo } from '../../src/ingest/reference-video.js';
import { decodeTile, TILE_BYTES } from '../../src/ingest/tiles.js';
import { loadAddon, pinnedAdapter } from '../../src/native/addon.js';
import { judgeLeak } from '../../src/verify/leak.js';

// ffmpeg only makes the test clips and gives the reference pixels; vid2html itself needs none.
const run = promisify(execFile);
const ffmpeg = (...args: string[]): Promise<unknown> => run('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...args]);

let dir: string;
const at = (name: string): string => path.join(dir, name);
const vram = (): number => loadAddon().getProcessStats([process.pid])[0]!.vramDedicatedMiB;

// 854x480: the last tiles are cut off, and tiles are 32 pixels (2 pixels per shader thread).
const CODECS = {
  h264: ['-c:v', 'libx264', '-bf', '2', '-crf', '20'],
  hevc: ['-c:v', 'libx265', '-tag:v', 'hvc1', '-x265-params', 'log-level=error:keyint=25:min-keyint=25:bframes=4:open-gop=1'],
  av1: ['-c:v', 'libsvtav1', '-preset', '10', '-g', '25', '-svtav1-params', 'lp=2']
};
const codecs = Object.keys(CODECS) as (keyof typeof CODECS)[];

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid2html-reference-'));
  // A test pattern with a clock and moving parts, then the same picture held still.
  const pattern = ['-f', 'lavfi', '-i', 'testsrc2=size=854x480:rate=25:duration=3', '-vf', 'tpad=stop_mode=clone:stop_duration=1,format=yuv420p'];
  await Promise.all([
    ...codecs.map((c) => ffmpeg(...pattern, ...CODECS[c], at(`${c}.mp4`))),
    ffmpeg(...pattern.slice(0, 4), '-t', '1', '-pix_fmt', 'yuv420p10le', '-c:v', 'libx265', '-x265-params', 'log-level=error', at('hevc10.mp4')),
    // A blurred noise picture under a camera that moves 6 pixels right and 4 down per frame.
    ffmpeg('-f', 'lavfi', '-i', 'color=gray:size=1600x900:rate=30:duration=1', '-vf',
      "noise=alls=100:allf=0,gblur=sigma=2,eq=contrast=4,crop=1280:720:x='6*n':y='4*n',format=yuv420p", '-c:v', 'libx264', '-crf', '12', at('pan.mp4'))
  ]);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The shader's integer fields, computed on the CPU from ffmpeg's decoding of the same file. */
function* referenceTiles(yuv: Buffer, W: number, H: number, tile: number, fps: number): Generator<number[][]> {
  const size = (W * H * 3) / 2;
  const [tilesX, tilesY, step] = [Math.ceil(W / tile), Math.ceil(H / tile), tile / 16];
  const age = new Uint8Array(W * H);
  const anchor = new Uint8Array(W * H);
  const staticFrames = Math.max(3, Math.ceil(fps * 0.5));
  for (let f = 0; (f + 1) * size <= yuv.length; f++) {
    const cur = yuv.subarray(f * size, (f + 1) * size);
    const prev = f > 0 ? yuv.subarray((f - 1) * size, f * size) : cur;
    const out: number[][] = [];
    for (let ty = 0; ty < tilesY; ty++) {
      for (let tx = 0; tx < tilesX; tx++) {
        let n = 0, l1 = 0, changed = 0, still = 0, flat = 0, hard = 0, soft = 0, luma = 0;
        let [x0, y0, x1, y1] = [15, 15, 0, 0];
        for (let y = ty * tile; y < Math.min(H, (ty + 1) * tile); y++) {
          for (let x = tx * tile; x < Math.min(W, (tx + 1) * tile); x++) {
            const p = y * W + x;
            const c = W * H + (y >> 1) * W + (x & ~1);
            const v = cur[p]!;
            const dY = Math.abs(v - prev[p]!);
            const dU = Math.abs(cur[c]! - prev[c]!);
            const dV = Math.abs(cur[c + 1]! - prev[c + 1]!);
            const isChanged = dY > 6 || Math.max(dU, dV) > 6;
            if (f === 0 || isChanged || Math.abs(v - anchor[p]!) > 6) { age[p] = 0; anchor[p] = v; } else age[p] = Math.min(255, age[p]! + 1);
            const grad = Math.max(Math.abs(v - cur[x + 1 < W ? p + 1 : p]!), Math.abs(v - cur[y + 1 < H ? p + W : p]!));
            n++; l1 += 2 * dY + dU + dV; luma += v;
            if (age[p]! >= staticFrames) still++;
            if (grad === 0) flat++; else if (grad >= 48) hard++; else if (grad >= 4) soft++;
            if (isChanged) {
              changed++;
              const [i, j] = [Math.floor((x - tx * tile) / step), Math.floor((y - ty * tile) / step)];
              x0 = Math.min(x0, i); y0 = Math.min(y0, j); x1 = Math.max(x1, i); y1 = Math.max(y1, j);
            }
          }
        }
        const share = (v: number): number => Math.floor((v * 255) / n);
        out.push([
          Math.min(65535, Math.floor((l1 * 64) / n)), Math.ceil((changed * 255) / n), share(still),
          changed > 0 ? x0 | (y0 << 4) | (x1 << 8) | (y1 << 12) : 0, share(flat), share(hard), share(soft), Math.floor(luma / n)
        ]);
      }
    }
    yield out;
  }
}

describe('csAnalyzeMotion', () => {
  it.each(codecs)('matches a CPU reference bit for bit on every tile of an %s video', async (codec) => {
    const yuv = execFileSync('ffmpeg', ['-v', 'error', '-i', at(`${codec}.mp4`), '-f', 'rawvideo', '-pix_fmt', 'nv12', '-'], { maxBuffer: 1 << 28 });
    const video = ReferenceVideo.open(at(`${codec}.mp4`));
    try {
      expect(video.info).toMatchObject({ codec, width: 854, height: 480, fps: 25, hardware: true, adapterLuid: pinnedAdapter().luid, tileSize: 32, tilesX: 27, tilesY: 15 });
      const reference = referenceTiles(yuv, 854, 480, 32, 25);
      let frames = 0;
      let sawChange = false;
      let sawStatic = false;
      for await (const { time, tiles } of video.tiles()) {
        const got: number[][] = [];
        for (let i = 0; i < tiles.length; i += TILE_BYTES) {
          got.push([
            tiles.readUInt16LE(i), tiles[i + 2]!, tiles[i + 3]!, tiles.readUInt16LE(i + 4), tiles[i + 6]!, tiles[i + 7]!, tiles[i + 15]!, tiles[i + 14]!
          ]);
        }
        expect(got).toEqual(reference.next().value);
        expect(time).toBeCloseTo(frames / 25, 4);
        frames++;
        sawChange ||= got.some((t) => t[1]! > 100);
        sawStatic ||= got.every((t) => t[2] === 255);
      }
      expect(frames).toBe(100);
      expect(reference.next().done).toBe(true);
      expect([sawChange, sawStatic]).toEqual([true, true]);
    } finally {
      video.close();
    }
  });

  it('measures motion with NVOF', async () => {
    const video = ReferenceVideo.open(at('pan.mp4'));
    try {
      let frames = 0;
      for await (const { tiles } of video.tiles()) {
        if (frames++ === 0) continue;
        const { tilesX, tilesY } = video.grid;
        const inner = Array.from({ length: tilesX * tilesY }, (_, i) => i)
          .filter((i) => i % tilesX > 0 && i % tilesX < tilesX - 1 && i >= tilesX && i < tilesX * (tilesY - 1))
          .map((i) => decodeTile(tiles, i, video.grid));
        const median = (v: number[]): number => v.sort((a, b) => a - b)[v.length >> 1]!;
        // The picture moves against the camera.
        expect(median(inner.map((t) => t.flowX))).toBeCloseTo(-6, 0);
        expect(median(inner.map((t) => t.flowY))).toBeCloseTo(-4, 0);
        expect(median(inner.map((t) => t.moving))).toBe(1);
        expect(median(inner.map((t) => t.entropy))).toBeLessThan(0.1);
      }
      expect(frames).toBe(30);
    } finally {
      video.close();
    }
  });
});

describe('openReferenceVideo', () => {
  it.each(codecs)('reads any frame of an %s video by time', async (codec) => {
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', at(`${codec}.mp4`), '-vf', 'scale=in_color_matrix=bt601:flags=accurate_rnd+full_chroma_int+bilinear', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 28 });
    const size = 854 * 480 * 3;
    const video = ReferenceVideo.open(at(`${codec}.mp4`));
    try {
      // Around key frames (every 25), backwards, between two frames, the first and the last.
      for (const n of [60, 24, 23, 25, 26, 49, 48, 50, 0, 1, 74, 99]) {
        const image = await video.readFrame(n / 25 + (n % 2 ? 0.02 : 0));
        expect(image.time).toBeCloseTo(n / 25, 4);
        let error = 0;
        let other = 0;
        for (let i = 0; i < size; i += 7) {
          error += Math.abs(image.rgb[i]! - rgb[n * size + i]!);
          other += Math.abs(image.rgb[i]! - rgb[(n < 60 ? n + 5 : n - 5) * size + i]!);
        }
        expect(error / (size / 7)).toBeLessThan(2.5);
        if (n < 74) expect(other).toBeGreaterThan(error * 1.2); // it is not just any frame
      }
    } finally {
      video.close();
    }
  });

  // YouTube's files look like this. Media Foundation alone opens them, but returns no frames.
  it.each(['h264', 'hevc'] as const)('reads a fragmented %s MP4 with an edit list', async (codec) => {
    const file = at(`${codec}-fragmented.mp4`);
    await ffmpeg('-i', at(`${codec}.mp4`), '-c', 'copy', '-movflags', 'dash+delay_moov+skip_trailer', file);
    const data = fs.readFileSync(file);
    const elst = data.indexOf('elst');
    expect(elst).toBeGreaterThan(0);
    data.writeUInt32BE(4000, elst + 12); // ffmpeg leaves the duration of the edit at 0, YouTube fills it in
    fs.writeFileSync(file, data);
    const read = async (name: string): Promise<string[]> => {
      const video = ReferenceVideo.open(at(name));
      try {
        const frames: string[] = [];
        for await (const { time, tiles } of video.tiles()) frames.push(`${time.toFixed(3)} ${createHash('sha1').update(tiles).digest('hex')}`);
        const image = await video.readFrame(1);
        expect(image.time).toBeCloseTo(1, 4);
        return frames;
      } finally {
        video.close();
      }
    };
    const frames = await read(`${codec}-fragmented.mp4`);
    expect(frames).toHaveLength(100);
    expect(frames).toEqual(await read(`${codec}.mp4`));
  });

  it('refuses what NVDEC cannot turn into 8-bit NV12, and frees the VRAM', () => {
    fs.writeFileSync(at('broken.mp4'), 'not a video');
    expect(() => ReferenceVideo.open(at('hevc10.mp4'))).toThrow(/Only 8-bit 4:2:0 HEVC is supported, this video has 10 bits/);
    expect(() => ReferenceVideo.open(at('broken.mp4'))).toThrow(/Opening the video failed/);
    expect(vram()).toBeLessThan(0.1);
  });

  it.each(codecs)('returns all VRAM and handles of an %s video', async (codec) => {
    const handles: number[] = [];
    let held = Infinity;
    for (let i = 0; i < 14; i++) {
      const video = ReferenceVideo.open(at(`${codec}.mp4`));
      await loadAddon().analyzeReferenceVideo(video.info.id, 10);
      if (i % 2) await video.readFrame(1);
      held = Math.min(held, vram());
      video.close(); // throws when the D3D11 device is still referenced
      expect(vram()).toBeLessThan(0.1); // CUDA itself keeps 16 KiB for the process
      if (i >= 2) handles.push(loadAddon().getProcessStats([process.pid])[0]!.handles);
    }
    expect(held).toBeGreaterThan(20);
    expect(judgeLeak({ iterations: handles.map((_, i) => i), values: handles }, 0.5).leaked).toBe(false);
  });
});

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pinnedAdapter } from '../../src/native/addon.js';
import { scoreOf, sumTiles, worstPlaces } from '../../src/verify/frame-diff.js';
import { judgeLeak } from '../../src/verify/leak.js';
import { OsrDaemon, type Region } from '../../src/verify/osr-daemon.js';

const W = 854; // 6 pixels at the right fill no 8x8 window
const H = 480;
const FPS = 25;
const RUNTIME = '<script src="./seek-runtime.js"></script>';
/** Like a presenter in the corner. */
const MASK: Region = [600, 300, 200, 150];

let dir: string;
let daemon: OsrDaemon;
const video = (): string => path.join(dir, 'video.mp4');
/** Of Electron's main process, which has the decoder and the shader. */
const main = () => daemon.job.stats().find((p) => p.pid === daemon.job.pid)!;

function bundle(name: string, body: string): string {
  const root = path.join(dir, name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><title>${name}</title>${RUNTIME}</head><body style="margin:0;background:#1e1e1e;color:#fff">${body}</body></html>`);
  return root;
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid2html-diff-'));
  // An editor whose side bar turns blue after 2 s, with moving noise where the presenter is.
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=0x1e1e1e:size=${W}x${H}:rate=${FPS}:duration=4`, '-f', 'lavfi', '-i', `testsrc2=size=200x150:rate=${FPS}:duration=4`,
    '-filter_complex', `[0]drawbox=x=0:y=0:w=160:h=${H}:color=0x333333:t=fill,drawbox=x=0:y=0:w=160:h=${H}:color=0x2060c0:t=fill:enable='gte(t,2)',drawtext=fontfile='C\\:/Windows/Fonts/consola.ttf':text='const answer = 42':fontsize=32:fontcolor=white:x=200:y=100[a];[a][1]overlay=600:300`,
    '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', '-colorspace', 'bt470bg', '-color_range', 'tv', video()]);
  daemon = await OsrDaemon.start({ width: W, height: H });
});
afterAll(async () => {
  expect(await daemon.close()).toBe(0);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** What the shader has to compute, tile by tile, from the decoded video and the pixels of the page. */
function reference(nv12: Buffer, rgb: (x: number, y: number) => [number, number, number], tile: number, [mx, my, mw, mh]: Region) {
  const luma = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b;
  const tiles: { ssim: number; error: number; windows: number }[] = [];
  for (let ty = 0; ty < Math.ceil(H / tile); ty++) {
    for (let tx = 0; tx < Math.ceil(W / tile); tx++) {
      const t = { ssim: 0, error: 0, windows: 0 };
      for (let y0 = ty * tile; y0 < (ty + 1) * tile; y0 += 8) {
        for (let x0 = tx * tile; x0 < (tx + 1) * tile; x0 += 8) {
          if (x0 + 8 > W || y0 + 8 > H || (x0 < mx + mw && x0 + 8 > mx && y0 < my + mh && y0 + 8 > my)) continue;
          const v: number[] = [];
          const p: number[] = [];
          for (let y = y0; y < y0 + 8; y++) for (let x = x0; x < x0 + 8; x++) {
            v.push(Math.min(255, Math.max(0, ((nv12[y * W + x]! - 16) * 255) / 219)));
            p.push(luma(...rgb(x, y)));
          }
          const mean = (a: number[]): number => a.reduce((s, n) => s + n, 0) / 64;
          const [a, b] = [mean(v), mean(p)];
          const cov = (c: number[], mc: number, d: number[], md: number): number => mean(c.map((n, i) => (n - mc) * (d[i]! - md)));
          t.windows++;
          t.error += v.reduce((s, n, i) => s + (n - p[i]!) ** 2, 0);
          t.ssim += ((2 * a * b + 6.5025) * (2 * cov(v, a, p, b) + 58.5225)) / ((a * a + b * b + 6.5025) * (cov(v, a, v, a) + cov(p, b, p, b) + 58.5225));
        }
      }
      tiles.push(t);
    }
  }
  return tiles;
}

describe('csVerifyFrameDiff', () => {
  it('gives the SSIM and the squared error of a CPU reference on every tile, without the masked part', async () => {
    const t = 1;
    await daemon.load(bundle('editor', '<div style="position:fixed;inset:0 auto 0 0;width:160px;background:#444"></div><p style="position:fixed;left:203px;top:90px;margin:0;font:32px Consolas">const answer = 41</p>'));
    const info = await daemon.openVideo(video());
    expect(info).toMatchObject({ width: W, height: H, tileSize: 32, tilesX: 27, tilesY: 15, bt709: false, adapterLuid: pinnedAdapter().luid });

    const size = (W * H * 3) / 2;
    const nv12 = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', video(), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'nv12', '-'], { maxBuffer: size * 2 });
    const blocks: Region[] = [];
    for (let y = 0; y < H; y += 128) for (let x = 0; x < W; x += 128) blocks.push([x, y, Math.min(128, W - x), Math.min(128, H - y)]);
    const { regions } = await daemon.seek(t, blocks);
    const rgb = (x: number, y: number): [number, number, number] => {
      const k = Math.floor(y / 128) * Math.ceil(W / 128) + Math.floor(x / 128);
      const { pixels } = regions[k]!;
      const at = ((y % 128) * blocks[k]![2] + (x % 128)) * 4;
      return [pixels[at + 2]!, pixels[at + 1]!, pixels[at]!];
    };
    const expected = reference(nv12, rgb, info.tileSize, MASK);
    const { time, tiles } = await daemon.compare(t, { masks: [MASK] });
    expect(time).toBeCloseTo(t, 4);
    expect(tiles.length).toBe(expected.length * 16);
    expected.forEach((e, i) => {
      const got = sumTiles(tiles.subarray(i * 16, i * 16 + 16));
      expect(got.windows).toBe(e.windows);
      expect(Math.abs(got.ssim - e.ssim)).toBeLessThan(0.002 * Math.max(1, e.windows));
      expect(Math.abs(got.error - e.error)).toBeLessThanOrEqual(e.windows + 0.0005 * e.error);
    });
    const total = expected.reduce((a, e) => ({ ssim: a.ssim + e.ssim, error: a.error + e.error, windows: a.windows + e.windows }));
    const score = scoreOf(sumTiles(tiles));
    expect(score.ssim).toBeCloseTo(scoreOf(total).ssim, 3);
    expect(score.psnr).toBeCloseTo(scoreOf(total).psnr, 2);
    expect(score.ssim).toBeGreaterThan(0.5);
    expect(score.ssim).toBeLessThan(0.99);
    // The moving noise under the mask would cost a lot.
    expect(scoreOf(sumTiles((await daemon.compare(t)).tiles)).ssim).toBeLessThan(score.ssim - 0.02);
  });

  it('follows the time of the video and the page, and shows the worst places', async () => {
    await daemon.load(bundle('states', `<div data-t-end="2" style="position:fixed;inset:0 auto 0 0;width:160px;background:#333"></div>
      <div data-t-start="2" style="position:fixed;inset:0 auto 0 0;width:160px;background:#2060c0"></div>`));
    const grid = await daemon.openVideo(video());
    const ssim = async (t: number): Promise<number> => scoreOf(sumTiles((await daemon.compare(t, { masks: [MASK] })).tiles)).ssim;
    const [before, after] = [await ssim(1), await ssim(3)];
    expect(Math.min(before, after)).toBeGreaterThan(0.94); // only the text is missing
    expect(await ssim(1)).toBe(before); // any order, and a frame that is still in VRAM

    await daemon.load(bundle('no-bar', ''));
    const { tiles } = await daemon.compare(3, { masks: [MASK] });
    const places = worstPlaces(tiles, grid);
    expect(places).toHaveLength(3);
    const bar = places.find((p) => p.box[0] === 0)!;
    expect(bar.ssim).toBeLessThan(0.8);
    const { crops } = await daemon.compare(3, { masks: [MASK], crops: [[8, 8, 64, 32], ...places.map((p) => p.box)] });
    const mean = (rgb: Buffer): number[] => [0, 1, 2].map((c) => rgb.filter((_, i) => i % 3 === c).reduce((a, v) => a + v, 0) / (rgb.length / 3));
    [0x20, 0x60, 0xc0].forEach((v, c) => expect(Math.abs(mean(crops[0]!.video)[c]! - v)).toBeLessThan(4));
    expect(mean(crops[0]!.page)).toEqual([0x1e, 0x1e, 0x1e]);
    places.forEach(({ box, page }, i) => {
      expect(crops[i + 1]!.video).toHaveLength(box[2] * box[3] * 3);
      expect(page.every((v) => Math.abs(v - 0x1e) <= 1)).toBe(true);
    });
  });

  it('gives a full score only to the same picture, and none if everything is masked', async () => {
    await daemon.openVideo(video());
    const all = scoreOf(sumTiles((await daemon.compare(1, { masks: [[0, 0, W, H]] })).tiles));
    expect(all.windows).toBe(0);
    await expect(daemon.compare(1, { crops: [[W - 10, 0, 20, 20]] })).rejects.toThrow(/outside the picture/);
    await expect(daemon.compare(1, { masks: [[0, 0, 0, 5]] })).rejects.toThrow(/mask is empty/);
    await daemon.closeVideo();
    await expect(daemon.compare(1)).rejects.toThrow(/no video is open/);
  });

  it('refuses a video of another size', async () => {
    const small = path.join(dir, 'small.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:size=640x360:rate=5:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', small]);
    await expect(daemon.openVideo(small)).rejects.toThrow(/the video has 640x360 pixels, the page 854x480/);
  });

  it('returns the VRAM of the video, and loses nothing over many loops', async () => {
    const page = bundle('leak', '<p style="margin:0;font:32px Consolas">const answer = 42</p>');
    const handles: number[] = [];
    const left: number[] = [];
    for (let i = 0; i < 12; i++) {
      await daemon.load(page);
      await daemon.openVideo(video());
      const held = main().vramDedicatedMiB;
      for (const t of [0.5, 1.5, 2.5, 3.5]) {
        await daemon.seek(t, [[0, 0, 8, 8]]); // opens a frame on another D3D11 device than compare()
        await daemon.compare(t, { crops: [[0, 0, 64, 64]] });
      }
      await daemon.closeVideo(); // fails if the D3D11 device is still referenced
      left.push(main().vramDedicatedMiB);
      expect(left.at(-1)).toBeLessThan(held);
      handles.push(main().handles);
    }
    const iterations = handles.slice(3).map((_, i) => i);
    expect(judgeLeak({ iterations, values: handles.slice(3) }, 0.5).leaked).toBe(false);
    // One 854x480 frame has 1.6 MiB.
    expect(judgeLeak({ iterations, values: left.slice(3) }, 0.5).leaked).toBe(false);
    const { textures } = await daemon.status();
    expect(textures.received - textures.released).toBe(0);
  });
});

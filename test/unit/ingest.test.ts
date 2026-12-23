import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { encodePng } from '../../src/ingest/png.js';
import { runStage1 } from '../../src/ingest/stage1.js';
import { workerLimitMs } from '../../src/ir/stage2.js';
import { downloadYouTube, findProgram, readResults, youtubeId, ytDlpArgs } from '../../src/ingest/youtube.js';

/** Undoes the PNG row filters 0 to 2. */
function decodePng(png: Buffer, width: number, height: number): Buffer {
  const at = png.indexOf('IDAT');
  const raw = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)));
  const stride = width * 3;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    expect(filter).toBeLessThanOrEqual(2);
    for (let i = 0; i < stride; i++) {
      const back = filter === 1 ? (i >= 3 ? out[y * stride + i - 3]! : 0) : filter === 2 && y > 0 ? out[(y - 1) * stride + i]! : 0;
      out[y * stride + i] = raw[y * (stride + 1) + 1 + i]! + back;
    }
  }
  return out;
}

describe('encodePng', () => {
  it('is lossless', async () => {
    const [w, h] = [31, 17];
    const noise = Buffer.from(Array.from({ length: w * h * 3 }, (_, i) => (i * 7919 + (i >> 3) * 31) & 255));
    const smooth = Buffer.from(Array.from({ length: w * h * 3 }, (_, i) => Math.floor(i / (w * 3)) * 5 + (i % (w * 3))));
    for (const rgb of [noise, smooth, Buffer.alloc(w * h * 3, 255)]) expect(decodePng(await encodePng(rgb, w, h), w, h).equals(rgb)).toBe(true);
  });

  it('checks the size', async () => {
    await expect(encodePng(Buffer.alloc(10), 2, 2)).rejects.toThrow(/expected 12 bytes/);
  });
});

describe('youtubeId', () => {
  it.each([
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com/watch?list=PL123&v=dQw4w9WgXcQ&t=10', 'https://youtu.be/dQw4w9WgXcQ?si=x',
    'https://m.youtube.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/live/dQw4w9WgXcQ',
    'http://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', ' https://music.youtube.com/watch?v=dQw4w9WgXcQ '
  ])('reads %s', (link) => expect(youtubeId(link)).toBe('dQw4w9WgXcQ'));

  it.each([
    'dQw4w9WgXcQ', '--exec=calc', 'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ', 'https://evil.example/https://youtu.be/dQw4w9WgXcQ',
    'https://www.youtube.com/playlist?list=PL123', 'https://www.youtube.com/watch?v=short', 'https://youtu.be/dQw4w9WgXcQ%22', 'file:///C:/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/@channel', ''
  ])('refuses %s', async (link) => {
    expect(youtubeId(link)).toBeNull();
    await expect(downloadYouTube(link, os.tmpdir())).rejects.toThrow(/Not a link/);
  });
});

describe('yt-dlp', () => {
  it('is called without user configuration, and with the link after the options', () => {
    const args = ytDlpArgs('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'C:\\out', 'C:\\out\\r.jsonl');
    expect(args[0]).toBe('--ignore-config');
    expect(args).toContain('--no-playlist');
    expect(args.slice(-2)).toEqual(['--', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
  });

  it('reports separate, combined and missing audio', () => {
    const line = (o: object): string => JSON.stringify({ id: 'x', title: 'T "1"', duration: 3.5, webpage_url: 'u', ...o });
    const video = line({ filepath: 'v.mp4', vcodec: 'avc1.64', acodec: 'none' });
    const audio = line({ filepath: 'a.m4a', vcodec: 'none', acodec: 'mp4a.40.2' });
    expect(readResults(`${video}\r\n${audio}\r\n`)).toEqual({ id: 'x', title: 'T "1"', url: 'u', duration: 3.5, video: 'v.mp4', audio: 'a.m4a' });
    expect(readResults(video).audio).toBeNull();
    expect(readResults(line({ filepath: 'b.mp4', vcodec: 'avc1', acodec: 'mp4a' })).audio).toBe('b.mp4');
    expect(() => readResults(audio)).toThrow(/no video/);
  });

  it('is found in PATH only', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid2html-path-'));
    try {
      fs.writeFileSync(path.join(dir, 'tool.exe'), '');
      expect(findProgram('tool', { PATH: `;.;"${dir}"` })).toBe(path.join(dir, 'tool.exe'));
      expect(() => findProgram('tool', { PATH: '.' })).toThrow(/not in PATH/);
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });
});

it('Stage 1 refuses a missing file and other sites before it touches the GPU', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid2html-stage1-'));
  try {
    await expect(runStage1(path.join(dir, 'no.mp4'), dir)).rejects.toThrow(/No such video file/);
    await expect(runStage1('https://example.com/v.mp4', dir)).rejects.toThrow(/Not a link/);
    expect(fs.existsSync(path.join(dir, 'telemetry.json'))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

it('the time limit of Stage 2 grows with the video, and is never less than an hour', () => {
  expect([0, 600, 1800].map(workerLimitMs)).toEqual([3600_000, 3600_000, 3600_000]);
  expect(workerLimitMs(4.5 * 3600)).toBe(9 * 3600_000);
  expect(workerLimitMs(24 * 3600)).toBeLessThan(2 ** 32); // the job object takes 32 bits
});

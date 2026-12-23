import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SceneIR } from '../../src/ir/schema.js';
import { writeBundle } from '../../src/synthesis/bundle.js';
import { synthesize } from '../../src/synthesis/synthesize.js';
import { VlmError, type ChatMessage, type Vlm } from '../../src/synthesis/vlm.js';
import { runStage4 } from '../../src/verify/stage4.js';

const [W, H] = [1280, 720];
let dir: string;
let video: string;

/** A second of camera pictures, then a dark editor. */
const ir: SceneIR = {
  version: 3, source: { input: 'talk.mp4', title: null }, video: { width: W, height: H, fps: 25, duration: 4 }, partial: false,
  shots: [
    { class: 'live_action', diagram: false, start: 0, end: 1, keyframes: [0], insets: [], boards: [] },
    { class: '2d_structured', diagram: false, start: 1, end: 4, keyframes: [1, 2], insets: [], boards: [] }
  ],
  keyframes: [{ time: 0.5, shot: 0, asset: 'assets/keyframe-0001.webp' }, { time: 1.2, shot: 1, asset: null }, { time: 3, shot: 1, asset: null }],
  documents: [{ kind: 'code', lines: [{ text: 'const answer = 42', box: [200, 100, 300, 30] }], views: [{ keyframe: 1, x: 0, y: 0, scale: 1 }] }],
  elements: [], states: [], motions: [], transcript: null
};

/** Gives these answers, one after the other. */
function mock(...answers: string[]): Vlm & { asked: ChatMessage[][] } {
  const asked: ChatMessage[][] = [];
  return {
    asked,
    async chat(messages: ChatMessage[]) {
      asked.push(messages);
      const text = answers[asked.length - 1];
      if (text === undefined) throw new VlmError('the server is gone');
      return { text, complete: true };
    }
  } as Vlm & { asked: ChatMessage[][] };
}

async function bundle(name: string) {
  const outDir = path.join(dir, name);
  const { html, parts } = await synthesize(ir);
  writeBundle(outDir, { html, ir, assetRoot: dir });
  return { video, outDir, ir, parts, page: () => fs.readFileSync(path.join(outDir, 'index.html'), 'utf8') };
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid2html-stage4-'));
  video = path.join(dir, 'video.mp4');
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'keyframe-0001.webp'), 'not compared');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${W}x${H}:rate=25:duration=1`, '-f', 'lavfi', '-i', `color=0x1e1e1e:size=${W}x${H}:rate=25:duration=3`,
    '-filter_complex', `[1]drawtext=fontfile='C\\:/Windows/Fonts/consola.ttf':text='const answer = 42':fontsize=32:fontcolor=white:x=200:y=100[b];[0][b]concat=n=2`,
    '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', video]);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('Stage 4', () => {
  it('checks the 2D shots only, and changes nothing without a model', async () => {
    const { page, ...options } = await bundle('check');
    const before = page();
    const { report } = await runStage4({ ...options, vlm: null });
    expect(report.shots).toMatchObject([{ shot: 1, passed: false, repairs: [] }]);
    expect(report.shots[0]!.ssim).toBeLessThan(0.3);
    expect(report.loops).toMatchObject([{ loop: 0, shots: 1, frames: 2 }]);
    expect(report.text).toMatchObject({ f1: 1, read: 4 });
    expect(report.blockedRequests).toEqual([]);
    expect(page()).toBe(before);
  });

  it('keeps a repair that helps, and stops when the shot passes', async () => {
    const { page, ...options } = await bundle('good');
    const vlm = mock('0 {background:#1e1e1e;color:#fff}');
    const { report, parts } = await runStage4({ ...options, vlm });
    expect(vlm.asked).toHaveLength(1);
    // The place of the text on the page, and in the video as Stage 2 found it.
    expect(vlm.asked[0]![1]!.text).toMatch(/; page: left 0 top \d+ 1280x\d+; video: left 200 top 100 300x30, text 30 high/);
    expect(vlm.asked[0]![1]!.images!.length).toBeGreaterThanOrEqual(2);
    expect(report.shots[0]).toMatchObject({ passed: true, repairs: [{ loop: 1, used: true }] });
    expect(report.shots[0]!.ssim).toBeGreaterThan(0.95);
    expect(report.shots[0]!.firstSsim).toBeLessThan(0.3);
    expect(parts[1]!.style).toBe('background:#1e1e1e;color:#fff');
    expect(page()).toContain('style="background:#1e1e1e;color:#fff"');
  });

  it('takes back repairs that do not help or hide the text, and asks no more often than allowed', async () => {
    const { page, ...options } = await bundle('bad');
    const before = page();
    const vlm = mock('0 {background:#1e1e1e;color:#1e1e1e}', '0 {background:#fff}', '<script>alert(1)</script>', 'never asked for');
    const { report, parts } = await runStage4({ ...options, vlm, maxLoops: 3 });
    expect(vlm.asked).toHaveLength(3);
    expect(report.shots[0]!.repairs).toMatchObject([
      { loop: 1, used: false, why: '4 words cannot be read any more' }, { loop: 2, used: false, why: expect.stringMatching(/similarity went from/) }, { loop: 3, used: false, ssim: null }
    ]);
    expect(vlm.asked[1]!.at(-1)!.text).toContain('4 words cannot be read');
    expect(report.shots[0]).toMatchObject({ passed: false, ssim: report.shots[0]!.firstSsim });
    expect(report.text.f1).toBe(1);
    expect(parts).toEqual(options.parts);
    expect(page()).toBe(before);
  });

  it('keeps the lines of an answer that help, and drops the others', async () => {
    const { page, ...options } = await bundle('lines');
    // The second line makes the text unreadable, so the answer as a whole is no good.
    const { report } = await runStage4({ ...options, vlm: mock('So:\n0 {background:#1e1e1e;color:#fff}\n1 {color:#1e1e1e}'), maxLoops: 1 });
    expect(report.shots[0]).toMatchObject({ passed: true, repairs: [{ loop: 1, used: true, kept: '1 of 2' }] });
    expect(report.loops).toMatchObject([{ pages: 1 }, { loop: 1, pages: 3, frames: 6 }]);
    expect(report.text.f1).toBe(1);
    expect(page()).toContain('background:#1e1e1e;color:#fff');
    expect(page()).not.toContain('style="color:#1e1e1e"');
  });

  it('asks nothing with 0 loops, ends with a result if the server goes away, and waits for the graphics memory', async () => {
    const { page, ...options } = await bundle('gone');
    const silent = mock();
    await runStage4({ ...options, vlm: silent, maxLoops: 0 });
    expect(silent.asked).toHaveLength(0);
    let waits = 0;
    const { report } = await runStage4({ ...options, vlm: mock('0 {background:#808080}'), untilGpuIsFree: async () => { waits++; } });
    expect(waits).toBe(2); // Electron was closed while the model worked
    expect(report.shots[0]!.repairs).toMatchObject([{ used: true }]);
    expect(page()).toContain('background:#808080');
  });
});

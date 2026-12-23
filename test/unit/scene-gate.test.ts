import { describe, expect, it } from 'vitest';
import { findCuts, gateScenes, liveScore, pickKeyframes } from '../../src/ingest/scene-gate.js';
import type { FrameStats } from '../../src/ingest/tiles.js';

const FPS = 30;
/** Values measured on a UI recording and on camera footage. */
const UI = { l1: 0.02, changed: 0, static: 0.99, flat: 0.9, hard: 0.02, soft: 0.02, moving: 0, entropy: 0 };
const CAMERA = { l1: 4, changed: 0.2, static: 0.4, flat: 0.35, hard: 0.002, soft: 0.25, moving: 0.6, entropy: 0.3 };

function clip(...parts: { seconds: number; base: Partial<FrameStats>; luma: number | ((i: number) => number); each?: (i: number) => Partial<FrameStats> }[]): FrameStats[] {
  const frames: FrameStats[] = [];
  for (const { seconds, base, luma, each } of parts) {
    for (let i = 0; i < seconds * FPS; i++) {
      const cut = i === 0 && frames.length > 0 ? { l1: 60, changed: 0.9 } : {};
      const l = typeof luma === 'number' ? luma : luma(i);
      frames.push({ ...UI, flowX: 0, flowY: 0, regions: [], ...base, ...each?.(i), ...cut, time: frames.length / FPS, thumbnail: new Uint8Array(100).fill(l) });
    }
  }
  return frames;
}

describe('gateScenes', () => {
  it('splits at cuts and classifies each shot', () => {
    const shots = gateScenes(clip({ seconds: 4, base: UI, luma: 230 }, { seconds: 3, base: CAMERA, luma: 90 }, { seconds: 4, base: UI, luma: 30 }), 11);
    expect(shots.map((s) => [s.class, s.startTime, s.endTime])).toEqual([['2d_structured', 0, 4], ['live_action', 4, 7], ['2d_structured', 7, 11]]);
    expect(shots.map((s) => [s.first, s.end])).toEqual([[0, 120], [120, 210], [210, 330]]);
  });

  it('splits a dissolve between the classes, which has no cut', () => {
    const shots = gateScenes(clip({ seconds: 5, base: UI, luma: 100 }, { seconds: 5, base: CAMERA, luma: 100 }), 10);
    expect(shots.map((s) => s.class)).toEqual(['2d_structured', 'live_action']);
    expect(Math.abs(shots[1]!.startTime - 5)).toBeLessThanOrEqual(1);
  });

  it('does not take steady fast motion for cuts', () => {
    expect(findCuts(clip({ seconds: 4, base: { ...UI, changed: 0.6 }, luma: (i) => Math.abs(((i * 9) % 480) - 240) }))).toEqual([]);
  });

  it('covers the whole video, whatever its length', () => {
    expect(gateScenes([], 0)).toEqual([]);
    const one = gateScenes(clip({ seconds: 1 / FPS, base: UI, luma: 1 }), 0);
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ first: 0, end: 1, startTime: 0 });
    expect(one[0]!.endTime).toBeGreaterThan(0);
  });
});

describe('liveScore', () => {
  const camera = { persistence: 0.4, flowEntropy: 0.3, soft: 0.25, sharpness: 0.01, flatness: 0.35 };
  it('sends a still photograph to the live path, and scrolling text or flat motion graphics to 2D', () => {
    expect(liveScore(camera)).toBe(1);
    expect(liveScore({ ...camera, persistence: 1, flowEntropy: 0 })).toBeGreaterThanOrEqual(0.5);
    expect(liveScore({ persistence: 0.6, flowEntropy: 0.05, soft: 0.06, sharpness: 0.4, flatness: 0.8 })).toBeLessThan(0.5);
    expect(liveScore({ persistence: 0.3, flowEntropy: 0.4, soft: 0.05, sharpness: 0.2, flatness: 0.85 })).toBeLessThan(0.5);
  });
});

describe('pickKeyframes', () => {
  const pick = (frames: FrameStats[]) => pickKeyframes(frames, gateScenes(frames, frames.length / FPS));

  it('takes each new state of a 2D shot once it has settled, and nothing for a still picture', () => {
    expect(pick(clip({ seconds: 20, base: UI, luma: 200 }))).toEqual([{ frame: 9, shot: 0, reason: 'settled' }]);
    // The picture changes over 1 s in small steps, 6 s in.
    const steps = clip({ seconds: 12, base: UI, luma: (i) => 200 - 2 * Math.min(30, Math.max(0, i - 180)), each: (i) => (i > 180 && i <= 210 ? { changed: 0.1 } : {}) });
    const picks = pick(steps);
    expect(picks.map((p) => p.reason)).toEqual(['settled', 'settled']);
    expect(picks[1]!.frame).toBeGreaterThan(210);
    expect(picks[1]!.frame).toBeLessThan(225);
  });

  it('keeps sampling a 2D shot that never settles, and takes its last picture', () => {
    const picks = pick(clip({ seconds: 13, base: { ...UI, changed: 0.05 }, luma: (i) => 40 + (i >> 2) }));
    expect(picks.map((p) => p.reason)).toEqual(['interval', 'interval', 'interval', 'final']);
    expect(picks.at(-1)!.frame).toBe(13 * FPS - 1);
  });

  it('takes the calmest frame of every 10 s of live action', () => {
    const picks = pick(clip({ seconds: 20, base: CAMERA, luma: 90, each: (i) => (i === 100 || i === 400 ? { l1: 0.1 } : {}) }));
    expect(picks).toEqual([{ frame: 100, shot: 0, reason: 'representative' }, { frame: 400, shot: 0, reason: 'representative' }]);
  });
});

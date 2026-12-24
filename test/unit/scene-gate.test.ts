import { describe, expect, it } from 'vitest';
import { findCuts, gateScenes, liveScore, pickKeyframes, type KeyframePick, type Shot } from '../../src/ingest/scene-gate.js';
import { InsetFinder } from '../../src/ingest/insets.js';
import type { FrameStats, Grid } from '../../src/ingest/tiles.js';

const FPS = 30;
/** Values measured on a UI recording and on camera footage. */
const UI = { l1: 0.02, changed: 0, static: 0.99, flat: 0.9, hard: 0.02, soft: 0.02, moving: 0, entropy: 0 };
const CAMERA = { l1: 4, changed: 0.2, static: 0.4, flat: 0.35, hard: 0.002, soft: 0.25, moving: 0.6, entropy: 0.3 };

function clip(...parts: { seconds: number; base: Partial<FrameStats>; luma: number | ((i: number) => number); each?: (i: number) => Partial<FrameStats>; tiles?: (i: number) => Partial<FrameStats> }[]): FrameStats[] {
  const frames: FrameStats[] = [];
  for (const { seconds, base, luma, each, tiles } of parts) {
    for (let i = 0; i < seconds * FPS; i++) {
      const cut = i === 0 && frames.length > 0 ? { l1: 60, changed: 0.9 } : {};
      const l = typeof luma === 'number' ? luma : luma(i);
      frames.push({ ...UI, flowX: 0, flowY: 0, regions: [], ...base, ...each?.(i), ...cut, time: frames.length / FPS, thumbnail: new Uint8Array(100).fill(l), changedTiles: new Uint8Array(100), hardTiles: new Uint8Array(100), ...tiles?.(i) });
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
    const picks = pick(clip({ seconds: 13, base: { ...UI, changed: 0.05 }, luma: (i) => 40 + (i >> 1) }));
    expect(picks.map((p) => p.reason)).toEqual(['interval', 'interval', 'interval', 'final']);
    expect(picks.at(-1)!.frame).toBe(13 * FPS - 1);
  });

  it('keeps the order of time when the last still picture is just before a pick', () => {
    // Text appears line by line, holds still for three frames, and fades out while the interval ends.
    const typed = (seconds: number, still: number) => clip({
      seconds, base: { ...UI, changed: 0.05 }, luma: 30,
      each: (i) => (i >= still && i < still + 3 ? { changed: 0 } : {}),
      tiles: (i) => ({ hardTiles: new Uint8Array(100).fill(i < still + 3 ? 40 : 0, 0, Math.min(90, 1 + i)) })
    });
    const picks = pick(typed(2.3, 56));
    expect(picks).toEqual([{ frame: 58, shot: 0, reason: 'final' }, { frame: 60, shot: 0, reason: 'interval' }]);
    // The same with an earlier pick in the shot.
    const long = pick(typed(7.3, 206));
    expect(long.map((p) => [p.frame, p.reason])).toEqual([[60, 'interval'], [208, 'final'], [210, 'interval']]);
  });

  it('leaves out the last still picture when the pick just after it shows the same and more', () => {
    const picks = pick(clip({
      seconds: 2.3, base: { ...UI, changed: 0.05 }, luma: 30, each: (i) => (i === 58 ? { changed: 0 } : {}),
      tiles: (i) => ({ hardTiles: new Uint8Array(100).fill(40, 0, i <= 58 ? 40 : 43) })
    }));
    expect(picks).toEqual([{ frame: 60, shot: 0, reason: 'interval' }]);
  });

  it('counts a screen once when it puts the last still picture before a pick', () => {
    const half = (from: number): Uint8Array => new Uint8Array(100).fill(40, from, from + 40);
    // Shot 1 shows A, then B while the interval ends. After another screen, B comes back, and in the last shot A.
    const blank = { seconds: 3, base: UI, luma: 200 };
    const picks = pick(clip(
      { seconds: 2.3, base: { ...UI, changed: 0.05 }, luma: 30, each: (i) => (i === 58 ? { changed: 0 } : {}), tiles: (i) => ({ hardTiles: half(i <= 58 ? 0 : 50) }) },
      blank, { seconds: 3, base: UI, luma: 30, tiles: () => ({ hardTiles: half(50) }) },
      blank, { seconds: 3, base: UI, luma: 30, tiles: () => ({ hardTiles: half(0) }) }
    ));
    expect(picks.map((p) => [p.shot, p.repeats])).toEqual([[0, undefined], [0, undefined], [1, undefined], [2, 1], [3, 2], [4, 0]]);
    expect(picks.slice(0, 2).map((p) => p.frame)).toEqual([58, 60]);
  });

  /** Tiles 0-39 have the first text, and 50-89 the second; at `mix` 0..1 of a fade each is there in part. */
  const faded = (mix: number): Uint8Array => new Uint8Array(100).map((_, k) => Math.round(40 * (k < 40 ? 1 - mix : k >= 50 && k < 90 ? mix : 0)));

  it('takes the last picture of a shot from before the fade to the next one, and keeps new content', () => {
    // A page scrolls slowly for 1.5 s, so it is never still. In the last 12 frames the picture changes more and more to another one.
    const [n, change] = [1.5 * FPS, 12];
    const page = (k: number): number => (k % 7 < 3 ? 40 : 90);
    const next = (k: number): number => (k % 5 < 2 ? 200 : 60);
    const other = (k: number): number => (k < 50 ? 230 : 20);
    const lastOf = (to: (k: number) => number): KeyframePick => {
      const mix = (i: number): number => Math.max(0, i - (n - change) + 1) / (change + 1);
      const frames = clip({
        seconds: 1.5, base: { ...UI, changed: 0.05, l1: 1.2 }, luma: 0, each: (i) => (i >= n - change ? { changed: 0.4, l1: 6 } : {}),
        tiles: (i) => ({ hardTiles: faded(mix(i)), thumbnail: new Uint8Array(100).map((_, k) => page(k) + mix(i) * (to(k) - page(k))) })
      }, { seconds: 3, base: UI, luma: 0, tiles: () => ({ thumbnail: new Uint8Array(100).map((_, k) => next(k)) }) });
      return pick(frames).filter((p) => p.shot === 0).at(-1)!;
    };
    expect(lastOf(next)).toEqual({ frame: n - change - 1, shot: 0, reason: 'final' }); // the next shot shines through
    expect(lastOf(other)).toEqual({ frame: n - 1, shot: 0, reason: 'final' }); // something that the next shot does not show
  });

  it('does not take a slow fade for a still picture', () => {
    // Each step is too small to count as a change. The new text is there after 2 s.
    const mix = (i: number): number => Math.min(1, Math.max(0, i - 60) / 60);
    const picks = pick(clip({ seconds: 8, base: UI, luma: (i) => 40 + Math.round(100 * mix(i)), tiles: (i) => ({ hardTiles: faded(mix(i)) }) }));
    expect(picks.map((p) => p.reason)).toEqual(['settled', 'settled']);
    expect(picks[1]!.frame).toBeGreaterThanOrEqual(119);
  });

  it('takes the calmest frame of the last second of a screen that never settles', () => {
    const frames = clip({ seconds: 4, base: { ...UI, changed: 0.05, l1: 2 }, luma: (i) => 40 + 2 * (i % 60), each: (i) => (i === 45 ? { l1: 0.5 } : {}) });
    expect(pick(frames)[0]).toEqual({ frame: 45, shot: 0, reason: 'interval' });
  });

  it('takes the calmest frame of every 10 s of live action', () => {
    const picks = pick(clip({ seconds: 20, base: CAMERA, luma: 90, each: (i) => (i === 100 || i === 400 ? { l1: 0.1 } : {}) }));
    expect(picks).toEqual([{ frame: 100, shot: 0, reason: 'representative' }, { frame: 400, shot: 0, reason: 'representative' }]);
  });

  /** Outlines in the first `n` tiles from `from` on. */
  const text = (from: number, n: number, hard = 40): Uint8Array => new Uint8Array(100).map((_, i) => (i >= from && i < from + n ? hard : 0));
  const screen = (hardTiles: Uint8Array, thumbnail = new Uint8Array(100).fill(30)) => ({ seconds: 5, base: UI, luma: 30, tiles: () => ({ hardTiles, thumbnail }) });
  /** Joins screens without a cut between them, as when a page is replaced inside a window. */
  const screens = (...parts: ReturnType<typeof screen>[]): FrameStats[] =>
    clip(...parts).map((f, i) => (i > 0 && i % (5 * FPS) === 0 ? { ...f, changed: 0.1 } : f));

  it('takes a new keyframe for new text, but not for selected text', () => {
    expect(pick(screens(screen(text(0, 40)), screen(text(0, 40, 30), text(0, 40, 60).map((v) => v || 30))))).toHaveLength(1);
    expect(pick(screens(screen(text(0, 40)), screen(text(0, 50))))).toHaveLength(2);
  });

  it('points back to the earlier keyframe when a screen returns', () => {
    const picks = pick(screens(screen(text(0, 40)), screen(text(50, 40)), screen(text(0, 40)), screen(text(50, 40))));
    expect(picks.map((p) => p.repeats)).toEqual([undefined, undefined, 0, 1]);
  });
});

describe('InsetFinder', () => {
  const grid: Grid = { width: 960, height: 480, tileSize: 48, tilesX: 20, tilesY: 10 };
  /** A person in the right half from row 4 on, with a shirt that hardly changes, on a still screen. */
  const person = (x: number, y: number): boolean => x >= 12 && x < 18 && y >= 4;
  function tiles(camera: { soft: number; hard: number; entropy: number }): Buffer {
    const buf = Buffer.alloc(20 * 10 * 16);
    for (let i = 0; i < 200; i++) {
      const [x, y] = [i % 20, Math.floor(i / 20)];
      const live = person(x, y);
      const shirt = live && y >= 8 && x >= 14 && x < 16;
      const byte = (v: number): number => Math.round(v * 255);
      buf.writeUInt32LE(((byte(live ? 0.4 : 1) << 24) | (byte(live && !shirt ? 0.3 : 0) << 16) | (live ? 512 : 0)) >>> 0, i * 16);
      buf.writeUInt32LE(((byte(live ? camera.hard : 0.05) << 24) | (byte(live ? 0.35 : 0.9) << 16) | 0xff00) >>> 0, i * 16 + 4);
      buf.writeUInt32LE(((byte(live ? camera.soft : 0.02) << 24) | (50 << 16) | (byte(live ? 0.5 : 0) << 8) | byte(live ? camera.entropy : 0)) >>> 0, i * 16 + 12);
    }
    return buf;
  }
  const shotsOf = (seconds: number, kind: Shot['class']): Shot[] => gateScenes(clip({ seconds, base: UI, luma: 30 }), seconds).map((s) => ({ ...s, class: kind }));
  function find(buf: Buffer, seconds = 20) {
    const finder = new InsetFinder(grid);
    for (let i = 0; i < seconds * 10; i++) finder.add(i / 10, buf);
    return finder.find(shotsOf(seconds, '2d_structured'));
  }

  it('finds a presenter in the corner, with the plain shirt inside the outline', () => {
    const insets = find(tiles({ soft: 0.2, hard: 0.002, entropy: 0.22 }));
    const mask = insets.maskAt(12)!;
    for (let i = 0; i < 200; i++) if (person(i % 20, Math.floor(i / 20))) expect(mask[i]).toBe(1);
    expect(mask[0]).toBe(0);
    const list = insets.list(0, 20);
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual({ start: 0, end: 20, box: { x: 528, y: 144, width: 384, height: 336 } });
  });

  it('leaves scrolling text alone, and videos without frames', () => {
    expect(find(tiles({ soft: 0.06, hard: 0.05, entropy: 0.05 })).maskAt(5)).toBeNull();
    expect(new InsetFinder(grid).find([]).maskAt(0)).toBeNull();
  });

  it('does not take the live shot after a cut for an inset', () => {
    const finder = new InsetFinder(grid);
    const still = tiles({ soft: 0.2, hard: 0.002, entropy: 0.22 }).fill(0);
    for (let i = 0; i < 100; i++) finder.add(i / 10, i < 43 ? still : tiles({ soft: 0.2, hard: 0.002, entropy: 0.22 }));
    const [shot] = shotsOf(10, '2d_structured');
    const insets = finder.find([{ ...shot!, endTime: 4.3 }, { ...shot!, startTime: 4.3, class: 'live_action' }]);
    expect([0, 4, 4.2, 5, 9].map((t) => insets.maskAt(t))).toEqual([null, null, null, null, null]);
  });

  it('ignores the presenter when it looks for new states', () => {
    const insets = find(tiles({ soft: 0.2, hard: 0.002, entropy: 0.22 }));
    const inside = new Uint8Array(200).map((_, i) => (person(i % 20, Math.floor(i / 20)) ? 80 : 0));
    const frames = clip({ seconds: 20, base: { ...UI, changed: 0.05 }, luma: 30, tiles: (i) => ({
      thumbnail: new Uint8Array(200).fill(30), changedTiles: inside, hardTiles: inside.map((v) => (v > 0 ? 20 + (i % 60) : 10)) }) });
    const shots = gateScenes(frames, 20);
    expect(pickKeyframes(frames, shots).length).toBeGreaterThan(2);
    expect(pickKeyframes(frames, shots, insets).map((p) => p.reason)).toEqual(['settled']);
  });
});

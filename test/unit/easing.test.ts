import { describe, expect, it } from 'vitest';
import { easeAt, fitEasing, fitMotions, NAMED_CURVES, type Curve, type VelocitySample } from '../../src/ir/easing.js';
import type { TelemetryRegion, TelemetryShot } from '../../src/ingest/stage1.js';

interface Move { curve: Curve; dx?: number; dy?: number; duration?: number; fps?: number; phase?: number; start?: number; noise?: (i: number) => number }

/** What Stage 1 measures of a CSS transition: the movement per frame, as a velocity rounded to 0.1 px/s. */
function measure({ curve, dx = 0, dy = 0, duration = 0.5, fps = 30, phase = 0.3, start = 1, noise = () => 0 }: Move): VelocitySample[] {
  const step = 1 / fps;
  const from = start + phase * step;
  const at = (time: number): number => easeAt(curve, (time - from) / duration);
  const samples: VelocitySample[] = [];
  for (let i = 1; start + (i - 1) * step < from + duration; i++) {
    const time = start + i * step;
    const moved = at(time) - at(time - step);
    const speed = (d: number): number => Number(((d * moved) / step + (d === 0 ? 0 : noise(i))).toFixed(1));
    samples.push({ time, step, vx: speed(dx), vy: speed(dy) });
  }
  return samples;
}

/** Largest vertical distance between two curves. */
const distance = (a: Curve, b: Curve): number => Math.max(...Array.from({ length: 101 }, (_, i) => Math.abs(easeAt(a, i / 100) - easeAt(b, i / 100))));

describe('easeAt', () => {
  it('follows the CSS curves', () => {
    for (const curve of Object.values(NAMED_CURVES)) expect([easeAt(curve, 0), easeAt(curve, 1)]).toEqual([0, 1]);
    expect(easeAt(NAMED_CURVES.linear, 0.37)).toBeCloseTo(0.37, 6);
    // Reference values, as Chromium's getComputedTiming().progress gives them.
    expect(easeAt(NAMED_CURVES['ease-in'], 0.5)).toBeCloseTo(0.3153, 3);
    expect(easeAt(NAMED_CURVES['ease-out'], 0.5)).toBeCloseTo(0.6846, 3);
    expect(easeAt(NAMED_CURVES['ease-in-out'], 0.5)).toBeCloseTo(0.5, 6);
    expect(easeAt(NAMED_CURVES.ease, 0.5)).toBeCloseTo(0.8024, 3);
  });

  it('solves curves with a vertical or flat tangent', () => {
    for (const curve of [[0, 1, 0, 1], [1, 0, 1, 0], [1, 0, 0, 1], [0, 0, 0, 0]] as Curve[]) {
      let last = 0;
      for (let i = 1; i <= 100; i++) {
        const y = easeAt(curve, i / 100);
        expect(y).toBeGreaterThanOrEqual(last - 1e-9);
        last = y;
      }
    }
  });
});

describe('fitEasing', () => {
  const names = Object.keys(NAMED_CURVES) as (keyof typeof NAMED_CURVES)[];
  it.each(names.flatMap((name) => [30, 60].flatMap((fps) => [0, 0.3, 0.8].map((phase) => [name, fps, phase] as const))))('recognizes %s at %i fps, %f frames late', (name, fps, phase) => {
    const fit = fitEasing(measure({ curve: NAMED_CURVES[name], dx: 300, fps, phase }))!;
    expect(fit.name).toBe(name);
    expect(fit.curve).toEqual(NAMED_CURVES[name]);
    expect(fit.start).toBeCloseTo(1 + phase / fps, 1);
    expect(Math.abs(fit.duration - 0.5)).toBeLessThan(1 / fps);
    expect(fit.dx).toBeCloseTo(300, 0);
  });

  it.each([
    ['the Material curve', [0.4, 0, 0.2, 1]], ['a steep ease-out', [0.16, 1, 0.3, 1]], ['a steep ease-in', [0.7, 0, 0.84, 0]],
    ['an overshoot', [0.34, 1.56, 0.64, 1]], ['a step back first', [0.36, 0, 0.66, -0.56]]
  ] as [string, Curve][])('recovers %s', (_, curve) => {
    const fit = fitEasing(measure({ curve, dx: 200, dy: -400, duration: 0.6, fps: 60 }))!;
    expect(fit.name).toBeNull();
    expect(distance(fit.curve, curve)).toBeLessThan(0.02);
    expect([fit.dx, fit.dy].map(Math.round)).toEqual([200, -400]);
  });

  it('tolerates noise in the flow', () => {
    const noise = (i: number): number => ((i * 7919) % 13) * 5 - 30; // up to 30 px/s
    const fit = fitEasing(measure({ curve: NAMED_CURVES['ease-in-out'], dy: 500, fps: 60, noise }))!;
    expect(distance(fit.curve, NAMED_CURVES['ease-in-out'])).toBeLessThan(0.03);
    expect(fit.error).toBeLessThan(0.02);
  });

  it('gives the same numbers each time', () => {
    const samples = measure({ curve: [0.3, 0.2, 0.1, 0.9], dx: 123 });
    expect(fitEasing(samples)).toEqual(fitEasing(structuredClone(samples)));
  });

  it('refuses what has no easing curve', () => {
    expect(fitEasing([])).toBeNull();
    expect(fitEasing(measure({ curve: NAMED_CURVES.ease, dx: 3 }))).toBeNull(); // too small
    expect(fitEasing(measure({ curve: NAMED_CURVES.ease, dx: 300, duration: 0.05 }))).toBeNull(); // too short
    const there = measure({ curve: NAMED_CURVES.ease, dx: 300 });
    expect(fitEasing([...there, ...there.map((s) => ({ ...s, time: s.time + 1, vx: -s.vx }))])).toBeNull(); // and back
  });
});

describe('fitMotions', () => {
  const FPS = 30;
  const shot = (firstFrame: number, endFrame: number): TelemetryShot => ({
    class: '2d_structured', liveScore: 0, start: firstFrame / FPS, end: endFrame / FPS, firstFrame, endFrame, dirty: null, insets: [], keyframes: [],
    features: { persistence: 1, flowEntropy: 0, soft: 0, sharpness: 0, flatness: 1 }
  });
  const time = Array.from({ length: 200 }, (_, i) => i / FPS);
  const frames = { time, l1: [], changed: [], static: [], flowEntropy: [] };
  const box = [100, 50, 400, 300] as const;
  const other = [1000, 700, 60, 60] as const;
  /** Regions per frame of movements that begin at the given frames. */
  function telemetry(...moves: (Move & { at: number; box: readonly [number, number, number, number] })[]) {
    const byFrame = new Map<number, TelemetryRegion[]>();
    for (const m of moves) measure({ ...m, start: 0 }).forEach((s, i) => byFrame.set(m.at + i, [...(byFrame.get(m.at + i) ?? []), [...m.box, s.vx, s.vy]]));
    return { frames, shots: [shot(0, 100), shot(100, 200)], motion: [...byFrame].sort((a, b) => a[0] - b[0]).map(([frame, regions]) => ({ frame, regions })) };
  }

  it('separates movements by place and time', () => {
    const got = fitMotions(telemetry(
      { at: 10, box, curve: NAMED_CURVES['ease-out'], dy: -300 }, { at: 12, box: other, curve: NAMED_CURVES.linear, dx: 90 },
      { at: 60, box, curve: NAMED_CURVES['ease-in'], dy: 300 }, { at: 120, box, curve: NAMED_CURVES['ease-in-out'], dx: 300 }
    ));
    expect(got.map((m) => [m.shot, m.name, Math.round(m.dx), Math.round(m.dy)])).toEqual([
      [0, 'ease-out', 0, -300], [0, 'linear', 90, 0], [0, 'ease-in', 0, 300], [1, 'ease-in-out', 300, 0]
    ]);
    expect(got[0]!.box).toEqual({ x: 100, y: 50, width: 400, height: 300 });
  });

  it('skips the jump at a cut', () => {
    const t = telemetry({ at: 101, box, curve: NAMED_CURVES.ease, dx: 300 });
    t.motion.unshift({ frame: 100, regions: [[0, 0, 1920, 1080, -4000, 3000]] });
    expect(fitMotions(t).map((m) => m.name)).toEqual(['ease']);
  });

  it('bridges a duplicated frame, and leaves out erratic movement', () => {
    const t = telemetry({ at: 10, box, curve: NAMED_CURVES.linear, dx: 600, duration: 1 });
    t.motion = t.motion.filter((m) => m.frame !== 20);
    expect(fitMotions(t)).toHaveLength(1);
    t.motion.forEach((m, i) => { m.regions[0]![4] = i % 9 === 0 ? 4000 : 25; });
    expect(fitMotions(t)).toEqual([]);
  });
});

import type { Telemetry } from '../ingest/stage1.js';
import type { Box } from '../ingest/tiles.js';

/** The arguments of CSS `cubic-bezier()`: x in 0..1, y also outside it for a curve that overshoots. */
export type Curve = readonly [x1: number, y1: number, x2: number, y2: number];

/** The keywords of CSS, which are shorter than the numbers they stand for. */
export const NAMED_CURVES = {
  linear: [0, 0, 1, 1],
  ease: [0.25, 0.1, 0.25, 1],
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1]
} as const satisfies Record<string, Curve>;
export type CurveName = keyof typeof NAMED_CURVES;

/** The movement between the frame before and the frame at `time`, as a velocity in pixels per second. */
export interface VelocitySample {
  /** Seconds. */
  time: number;
  /** Seconds since the frame before. */
  step: number;
  vx: number;
  vy: number;
}

export interface EasingFit {
  /** Seconds. Both may lie between two frames. */
  start: number;
  duration: number;
  /** The whole movement in pixels. */
  dx: number;
  dy: number;
  curve: Curve;
  /** Set if a CSS keyword describes the movement about as well as the fitted numbers. */
  name: CurveName | null;
  /** Root mean square error of the progress, where 1 is the whole movement. */
  error: number;
}

/** Fewer frames than this fit almost any curve, so they prove none. */
const MIN_FRAMES = 7;
/** Less movement than this is lost in the noise of the optical flow. */
const MIN_PIXELS = 8;
/** A keyword replaces the fitted numbers if its error is this small, or close to theirs. */
const NAME_ERROR = 0.006;
const NAME_RATIO = 1.25;
const MIN_Y = -1;
const MAX_Y = 2;

const clamp = (v: number, low: number, high: number): number => (v < low ? low : v > high ? high : v);
const round = (v: number, digits: number): number => Number(v.toFixed(digits)) + 0; // no -0

/** One coordinate of the curve from (0, 0) to (1, 1) with the control values a and b. */
const bezier = (t: number, a: number, b: number): number => ((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t * t + 3 * a * t;

/** The progress of a CSS `cubic-bezier()` at `x`, the share of the duration that has passed. */
export function easeAt([x1, y1, x2, y2]: Curve, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let low = 0;
  let high = 1;
  let t = x;
  // Newton's method, or bisection where a step would leave the bracket. x(t) never falls, as x1 and x2 are in 0..1.
  for (let i = 0; i < 40; i++) {
    const off = bezier(t, x1, x2) - x;
    if (Math.abs(off) < 1e-9) break;
    if (off > 0) high = t; else low = t;
    const slope = (3 * (1 - 3 * x2 + 3 * x1) * t + 2 * (3 * x2 - 6 * x1)) * t + 3 * x1;
    const next = t - off / slope;
    t = next > low && next < high ? next : (low + high) / 2;
  }
  return bezier(t, y1, y2);
}

/** x1, y1, x2, y2, then how far into the first and before the end of the last frame step the movement began and ended. */
type Params = number[];
const LOW: Params = [0, MIN_Y, 0, MIN_Y, 0, 0];
const HIGH: Params = [1, MAX_Y, 1, MAX_Y, 0.95, 0.95];
/** Pulls the ends to the frame times where the samples do not tell them. */
const END_WEIGHT = 0.004;

interface Profile {
  /** Frame times, from the last one before the movement to the last one of it. */
  time: number[];
  /** Progress at each time, 0 to 1. */
  progress: number[];
}

function ends({ time }: Profile, p: Params): [start: number, end: number] {
  const n = time.length - 1;
  return [time[0]! + p[4]! * (time[1]! - time[0]!), time[n]! - p[5]! * (time[n]! - time[n - 1]!)];
}

/** Differences to the profile, then the pull on the ends. */
function residuals(profile: Profile, p: Params): number[] {
  const [start, end] = ends(profile, p);
  const curve = [p[0]!, p[1]!, p[2]!, p[3]!] as const;
  const out = profile.time.map((t, i) => easeAt(curve, (t - start) / (end - start)) - profile.progress[i]!);
  out.push(END_WEIGHT * p[4]!, END_WEIGHT * p[5]!);
  return out;
}

const sumSquares = (r: number[]): number => r.reduce((s, v) => s + v * v, 0);
const rms = (profile: Profile, p: Params): number => Math.sqrt(sumSquares(residuals(profile, p).slice(0, -2)) / profile.time.length);

/** Solves the symmetric system a * x = b by elimination, or gives null if it is singular. */
function solve(a: number[][], b: number[]): number[] | null {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r]![c]!) > Math.abs(m[pivot]![c]!)) pivot = r;
    if (Math.abs(m[pivot]![c]!) < 1e-14) return null;
    [m[c], m[pivot]] = [m[pivot]!, m[c]!];
    for (let r = c + 1; r < n; r++) {
      const f = m[r]![c]! / m[c]![c]!;
      for (let k = c; k <= n; k++) m[r]![k]! -= f * m[c]![k]!;
    }
  }
  const x: number[] = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let v = m[r]![n]!;
    for (let k = r + 1; k < n; k++) v -= m[r]![k]! * x[k]!;
    x[r] = v / m[r]![r]!;
  }
  return x;
}

/** Levenberg-Marquardt within the bounds, over the parameters listed in `free`. No randomness, so equal input gives equal output. */
function refine(profile: Profile, from: Params, free: number[]): { p: Params; cost: number } {
  let p = from;
  let r = residuals(profile, p);
  let cost = sumSquares(r);
  let damping = 1e-3;
  for (let round = 0; round < 60 && damping < 1e8; round++) {
    const slopes = free.map((k) => {
      const h = p[k]! + 1e-5 > HIGH[k]! ? -1e-5 : 1e-5;
      const moved = residuals(profile, p.map((v, i) => (i === k ? v + h : v)));
      return moved.map((v, i) => (v - r[i]!) / h);
    });
    const normal = slopes.map((a) => slopes.map((b) => a.reduce((s, v, i) => s + v * b[i]!, 0)));
    const down = slopes.map((a) => -a.reduce((s, v, i) => s + v * r[i]!, 0));
    const step = solve(normal.map((row, i) => row.map((v, j) => (i === j ? v * (1 + damping) + 1e-9 : v))), down);
    if (!step) { damping *= 10; continue; }
    const next = [...p];
    free.forEach((k, i) => { next[k] = clamp(p[k]! + step[i]!, LOW[k]!, HIGH[k]!); });
    const nextR = residuals(profile, next);
    const nextCost = sumSquares(nextR);
    if (nextCost >= cost) { damping *= 4; continue; }
    const done = cost - nextCost < 1e-12;
    [p, r, cost, damping] = [next, nextR, nextCost, Math.max(damping / 5, 1e-9)];
    if (done) break;
  }
  return { p, cost };
}

/**
 * Fits a CSS `cubic-bezier()` to one movement. The velocities are summed up along its main direction, so the
 * curve follows the measured positions and one noisy frame does not bend it. Null if there is too little movement
 * to tell, or if it does not lead anywhere, such as a pointer that circles.
 */
export function fitEasing(samples: readonly VelocitySample[]): EasingFit | null {
  if (samples.length < MIN_FRAMES) return null;
  const dx = samples.reduce((s, v) => s + v.vx * v.step, 0);
  const dy = samples.reduce((s, v) => s + v.vy * v.step, 0);
  const distance = Math.hypot(dx, dy);
  const path = samples.reduce((s, v) => s + Math.hypot(v.vx, v.vy) * v.step, 0);
  if (distance < MIN_PIXELS || distance < path / 2) return null;

  const profile: Profile = { time: [samples[0]!.time - samples[0]!.step], progress: [0] };
  let at = 0;
  for (const v of samples) {
    at += ((v.vx * dx + v.vy * dy) / (distance * distance)) * v.step;
    profile.time.push(v.time);
    profile.progress.push(at);
  }

  const named = (Object.entries(NAMED_CURVES) as [CurveName, Curve][])
    .map(([name, curve]) => ({ name, ...refine(profile, [...curve, 0, 0], [4, 5]) }))
    .sort((a, b) => a.cost - b.cost);
  // The two best keywords and two curves that overshoot are the starting points of the free fit.
  const starts: Params[] = [named[0]!.p, named[1]!.p, [0.34, 1.4, 0.64, 1, 0, 0], [0.36, 0, 0.66, -0.4, 0, 0]];
  const best = starts.map((s) => refine(profile, s, [0, 1, 2, 3, 4, 5])).reduce((a, b) => (b.cost < a.cost ? b : a));

  const bestError = rms(profile, best.p);
  const nameError = rms(profile, named[0]!.p);
  const useName = nameError <= Math.max(NAME_ERROR, bestError * NAME_RATIO);
  const p = useName ? named[0]!.p : best.p;
  const [start, end] = ends(profile, p);
  return {
    start: round(start, 4), duration: round(end - start, 4), dx: round(dx, 1), dy: round(dy, 1),
    curve: [round(p[0]!, 3), round(p[1]!, 3), round(p[2]!, 3), round(p[3]!, 3)],
    name: useName ? named[0]!.name : null,
    error: round(useName ? nameError : bestError, 4)
  };
}

/** One movement on the screen. */
export interface Motion extends EasingFit {
  /** Index into the shots. */
  shot: number;
  /** Everything the movement touched. */
  box: Box;
}

/** Slower than this is coding noise, in pixels per second. A slow start still belongs to the curve. */
const MIN_SPEED = 5;
/** A thinner region is a scroll bar or a text cursor, in pixels. */
const MIN_SIDE = 24;
/** Frames without movement that end it. One is skipped, because a duplicated frame shows no movement. */
const MAX_GAP = 2;
/** A longer one is a person scrolling or dragging, or several movements in a row. */
const MAX_SECONDS = 3;
/** Above this, the movement has no single easing curve. */
const MAX_ERROR = 0.02;

interface Track {
  samples: VelocitySample[];
  last: number;
  region: Box;
  box: Box;
}

const overlap = (a: Box, b: Box): number =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

const union = (a: Box, b: Box): Box => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
};

/**
 * The eased movements of the 2D shots: follows each changed region of Stage 1 from frame to frame and fits a curve
 * to its velocities. Movements that no curve describes are left out.
 */
export function fitMotions({ shots, frames, motion }: Pick<Telemetry, 'shots' | 'frames' | 'motion'>): Motion[] {
  const found: Motion[] = [];
  let shot = 0;
  let open: Track[] = [];
  const close = (track: Track): void => {
    const first = track.samples[0]!;
    if (track.samples.at(-1)!.time - first.time > MAX_SECONDS) return;
    const fit = fitEasing(track.samples);
    if (fit && fit.error <= MAX_ERROR) found.push({ shot, box: track.box, ...fit });
  };
  for (const { frame, regions } of motion) {
    if (frame >= shots[shot]!.endFrame) {
      open.forEach(close);
      open = [];
      while (frame >= shots[shot]!.endFrame) shot++;
    }
    open = open.filter((t) => frame - t.last <= MAX_GAP || (close(t), false));
    // The first frame of a shot differs from the one before by the cut, not by a movement.
    if (frame === 0 || frame === shots[shot]!.firstFrame) continue;
    const time = frames.time[frame]!;
    for (const [x, y, width, height, vx, vy] of regions) {
      if (Math.hypot(vx, vy) < MIN_SPEED || Math.min(width, height) < MIN_SIDE) continue;
      const box = { x, y, width, height };
      const shared = (t: Track): number => overlap(t.region, box) / Math.min(t.region.width * t.region.height, width * height);
      const track = open.filter((t) => t.last < frame && shared(t) >= 0.5).sort((a, b) => shared(b) - shared(a))[0];
      const previous = track ? track.last : frame - 1;
      const sample = { time, step: time - frames.time[frame - 1]!, vx, vy };
      if (!track) { open.push({ samples: [sample], last: frame, region: box, box }); continue; }
      for (let f = previous + 1; f < frame; f++) track.samples.push({ time: frames.time[f]!, step: frames.time[f]! - frames.time[f - 1]!, vx: 0, vy: 0 });
      track.samples.push(sample);
      track.last = frame;
      track.region = box;
      track.box = union(track.box, box);
    }
  }
  open.forEach(close);
  return found.sort((a, b) => a.start - b.start || a.box.y - b.box.y || a.box.x - b.box.x);
}

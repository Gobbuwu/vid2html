import type { Insets } from './insets.js';
import type { FrameStats } from './tiles.js';

/** Where Stage 3 sends a shot: semantic DOM, or a compact timeline block with keyframes. */
export type SceneClass = '2d_structured' | 'live_action';

/** What the decision is based on. Shares are of the picture, 0..1. */
export interface ShotFeatures {
  /** Static-pixel persistence: median share of pixels that kept their value for half a second. */
  persistence: number;
  /** Flow entropy of the moving parts: 0 when neighbors move alike (scrolling), higher for bodies and hands. */
  flowEntropy: number;
  /** Share of soft luma steps, the texture that lenses and sensors leave everywhere. */
  soft: number;
  /** Hard luma steps among all steps: text and UI edges are 1 pixel wide, camera edges are not. */
  sharpness: number;
  /** Share of pixels equal to their neighbors: panels and page backgrounds. */
  flatness: number;
}

export interface Shot {
  /** Frame range [first, end) and times in seconds; `endTime` is the start of the next shot. */
  first: number;
  end: number;
  startTime: number;
  endTime: number;
  class: SceneClass;
  /** 0 = certainly 2D, 1 = certainly live action; the class changes at 0.5. */
  liveScore: number;
  features: ShotFeatures;
}

export type KeyframeReason = 'settled' | 'interval' | 'final' | 'representative';

export interface KeyframePick {
  frame: number;
  shot: number;
  reason: KeyframeReason;
  /** Index of an earlier pick with the same content, if the screen went back to it. */
  repeats?: number;
}

const median = (v: number[]): number => {
  if (v.length === 0) return 0;
  return [...v].sort((a, b) => a - b)[v.length >> 1]!;
};
const mean = (v: number[]): number => (v.length === 0 ? 0 : v.reduce((a, b) => a + b, 0) / v.length);
/** 0 up to `from`, 1 from `to`, linear between. */
const ramp = (x: number, from: number, to: number): number => Math.min(1, Math.max(0, (x - from) / (to - from)));

/** Mean luma step between the thumbnails of two frames. */
function thumbnailDelta(a: FrameStats, b: FrameStats): number {
  let sum = 0;
  for (let i = 0; i < a.thumbnail.length; i++) sum += Math.abs(a.thumbnail[i]! - b.thumbnail[i]!);
  return sum / a.thumbnail.length;
}

/** Seconds per frame, from the time stamps: some containers name no frame rate. */
export function frameInterval(frames: FrameStats[]): number {
  return median(frames.slice(1).map((f, i) => f.time - frames[i]!.time)) || 1 / 30;
}

/** Shortest shot in seconds. Flashes and quick wipes stay inside their neighbor. */
const MIN_SHOT = 0.5;

/**
 * Frames that start a new shot. A cut replaces much of the picture at once and stands out from the
 * frames around it; a fast pan or scroll also changes much, but keeps doing so.
 */
export function findCuts(frames: FrameStats[]): number[] {
  const delta = frames.map((f, i) => (i === 0 ? 0 : thumbnailDelta(f, frames[i - 1]!)));
  const minGap = Math.max(1, Math.round(MIN_SHOT / frameInterval(frames)));
  const candidates = frames
    .map((_, i) => i)
    .filter((i) => {
      if (i === 0 || frames[i]!.changed < 0.25 || delta[i]! < 4) return false;
      const around = [...delta.slice(Math.max(1, i - 12), Math.max(1, i - 3)), ...delta.slice(i + 4, i + 13)];
      return delta[i]! >= 3 * median(around);
    })
    .sort((a, b) => delta[b]! - delta[a]!);
  const cuts: number[] = [];
  for (const i of candidates) {
    if (i >= minGap && frames.length - i >= minGap && cuts.every((c) => Math.abs(c - i) >= minGap)) cuts.push(i);
  }
  return cuts.sort((a, b) => a - b);
}

export function measureShot(frames: FrameStats[], first: number, end: number): ShotFeatures {
  const shot = frames.slice(first, end);
  // Persistence restarts at a cut and needs half a second to build up. Shorter shots have none.
  const settled = shot.filter((f) => f.time - shot[0]!.time > 0.55);
  const inner = shot.slice(1); // the first frame's deltas and flow belong to the cut
  const moving = inner.reduce((a, f) => a + f.moving, 0);
  const soft = mean(shot.map((f) => f.soft));
  const hard = mean(shot.map((f) => f.hard));
  return {
    persistence: settled.length > 0 ? median(settled.map((f) => f.static)) : 1 - median(inner.map((f) => f.changed)),
    flowEntropy: moving > 0 ? inner.reduce((a, f) => a + f.moving * f.entropy, 0) / moving : 0,
    soft,
    sharpness: hard / (hard + soft + 1e-3),
    flatness: mean(shot.map((f) => f.flat))
  };
}

/**
 * 0 (2D) to 1 (live action). Camera texture without hard edges or flat areas is the strongest sign
 * and enough alone, so that a photograph filling the screen is not rebuilt as DOM. Motion adds to it:
 * in live footage the picture rarely holds still, and neighboring blocks move differently.
 */
export function liveScore(f: ShotFeatures): number {
  const camera = ramp(f.soft, 0.02, 0.08) * (1 - ramp(f.sharpness, 0.05, 0.13)) * (1 - ramp(f.flatness, 0.64, 0.76));
  const motion = (1 - ramp(f.persistence, 0.9, 0.98)) * ramp(f.flowEntropy, 0.06, 0.16);
  return 0.75 * camera + 0.25 * motion;
}

const classOf = (score: number): SceneClass => (score >= 0.5 ? 'live_action' : '2d_structured');

/** Splits [first, end) where the class changes without a cut, as in a dissolve. */
function splitByClass(frames: FrameStats[], first: number, end: number): number[] {
  const interval = frameInterval(frames);
  const window = Math.round(1 / interval);
  if (end - first < 3 * window) return [];
  const labels: SceneClass[] = [];
  for (let i = first; i + window <= end; i += window) {
    const score = liveScore(measureShot(frames, i, i + window));
    const last = labels.at(-1);
    // Between 0.35 and 0.65 a window is undecided and follows the one before.
    labels.push(score >= 0.65 ? 'live_action' : score <= 0.35 ? '2d_structured' : (last ?? classOf(score)));
  }
  const splits: number[] = [];
  let runStart = 0;
  for (let k = 1; k < labels.length; k++) {
    if (labels[k] === labels[k - 1]) continue;
    const longEnough = k - runStart >= 2 && labels[k + 1] === labels[k];
    if (!longEnough) { labels[k] = labels[k - 1]!; continue; }
    // The transition itself is where the picture changes most.
    const at = first + k * window;
    let best = at;
    for (let i = Math.max(first + 1, at - window); i < Math.min(end - 1, at + window); i++) if (frames[i]!.l1 > frames[best]!.l1) best = i;
    splits.push(best);
    runStart = k;
  }
  return splits;
}

/** Cuts the video into shots and classifies each one. `duration` closes the last shot. */
export function gateScenes(frames: FrameStats[], duration: number): Shot[] {
  if (frames.length === 0) return [];
  const cuts = [0, ...findCuts(frames), frames.length];
  const bounds = new Set(cuts);
  for (let i = 0; i + 1 < cuts.length; i++) for (const s of splitByClass(frames, cuts[i]!, cuts[i + 1]!)) bounds.add(s);
  const sorted = [...bounds].sort((a, b) => a - b);
  const last = frames.at(-1)!.time + frameInterval(frames);
  return sorted.slice(0, -1).map((first, k) => {
    const end = sorted[k + 1]!;
    const features = measureShot(frames, first, end);
    const score = liveScore(features);
    return {
      first, end,
      startTime: frames[first]!.time,
      endTime: end < frames.length ? frames[end]!.time : Math.max(duration, last),
      class: classOf(score), liveScore: score, features
    };
  });
}

/** A frame that changes less than this share of the picture counts as still: a cursor, a caret, a letter. */
const QUIET = 0.003;
const SETTLE = 0.3; // seconds without change before the new state counts as settled
const MIN_GAP = 2; // seconds between keyframes of one 2D shot
const MAX_GAP = 5; // ... while the picture never settles
const LIVE_SPAN = 10; // seconds of live action per keyframe
/** Mean luma steps between two pictures. A slow fade changes each pixel too little to count in one frame, but it adds up. */
const DRIFT = 1;
const FADE = 1.2; // the longest seconds that a fade to the next shot is looked for
/** A fade starts where the change grows by this much and stays there. */
const FADE_RISE = 1.7;
/** In a fade, at most this share of the change is something else than the next shot shining through. With motion or a new text it is more. */
const FADE_REST = 0.25;

/** A mouse cursor touches up to 4 tiles, and leaves the ones where it was. */
const CURSOR = 4;
/** This share of the tiles can lose content without a new state. Selected text has less contrast, and a closed menu shows nothing new. */
const MAX_LOST = 0.03;

/**
 * Whether frame b shows nothing that frame a does not. Outlines decide, not brightness: selecting text
 * recolors many tiles, but adds no text. Brightness counts only where neither frame has outlines.
 */
function sameContent(a: FrameStats, b: FrameStats, hiddenA: Uint8Array | null, hiddenB: Uint8Array | null): boolean {
  const n = a.hardTiles.length;
  let added = 0;
  let lost = 0;
  for (let i = 0; i < n; i++) {
    if (hiddenB?.[i]) continue;
    const x = a.hardTiles[i]!;
    const y = b.hardTiles[i]!;
    if (hiddenA?.[i]) added += y >= 4 ? 1 : 0;
    else if (y >= x + 4 && y >= 1.5 * x) added++;
    else if (x >= y + 4 && x >= 1.5 * y) lost++;
    else if (x < 4 && y < 4 && Math.abs(a.thumbnail[i]! - b.thumbnail[i]!) >= 8) lost++;
  }
  // Something that moved is gone from its old place; a short new word is not, and counts from 2 tiles on.
  return added <= (lost > 0 ? CURSOR : 1) && lost <= Math.max(CURSOR, MAX_LOST * n);
}

/**
 * 2D shots get a keyframe for every new state, once it has settled, and one of their last picture,
 * which holds the finished code or slide. Live shots get their calmest frame, one per 10 seconds.
 * Insets do not count: a presenter who moves in the corner is no new state of the screen.
 */
export function pickKeyframes(frames: FrameStats[], shots: Shot[], insets?: Insets): KeyframePick[] {
  const picks: KeyframePick[] = [];
  const screens: number[] = []; // indices of the 2D picks that show something for the first time
  shots.forEach((s, shot) => {
    if (s.class === 'live_action') picks.push(...pickLive(frames, s, shot));
    else pick2d(frames, s, shot, picks, screens, insets);
  });
  return picks;
}

function pickLive(frames: FrameStats[], s: Shot, shot: number): KeyframePick[] {
  const n = Math.max(1, Math.ceil((s.endTime - s.startTime) / LIVE_SPAN));
  const size = (s.end - s.first) / n;
  return Array.from({ length: n }, (_, k) => {
    const from = Math.floor(s.first + size * (k + 0.2));
    const to = Math.max(from + 1, Math.floor(s.first + size * (k + 0.8)));
    let frame = from;
    for (let i = from; i < to; i++) if (frames[i]!.l1 < frames[frame]!.l1) frame = i;
    return { frame, shot, reason: 'representative' as const };
  });
}

/** Whether picture c is a mix of the pictures a and b. */
function isMix(a: Uint8Array, b: Uint8Array, c: Uint8Array): boolean {
  let [ab, bb, change, rest] = [0, 0, 0, 0];
  for (let k = 0; k < a.length; k++) {
    ab += (c[k]! - a[k]!) * (b[k]! - a[k]!);
    bb += (b[k]! - a[k]!) ** 2;
  }
  if (bb === 0) return false;
  const share = ab / bb;
  for (let k = 0; k < a.length; k++) {
    change += Math.abs(c[k]! - a[k]!);
    rest += Math.abs(c[k]! - a[k]! - share * (b[k]! - a[k]!));
  }
  return rest <= FADE_REST * change;
}

/** The first frame of the fade in which the frames [first, end) end, or `end` if they do not end in one. */
function fadeStart(frames: FrameStats[], first: number, end: number): number {
  const from = Math.max(first + 1, end - Math.round(FADE / frameInterval(frames.slice(first, end))));
  const starts = (['changed', 'l1'] as const).map((key) => {
    const least = key === 'l1' ? DRIFT : 0.05;
    let tail = Infinity;
    let start = end;
    for (let i = end - 1; i >= from; i--) {
      tail = Math.min(tail, frames[i]![key]);
      if (tail < least) break;
      // One frame can be a cut that is too near to another one.
      if (end - i >= 3 && tail >= FADE_RISE * median(frames.slice(Math.max(first, i - 6), i).map((f) => f[key]))) start = i;
    }
    return start;
  });
  const start = Math.min(...starts);
  if (start === end) return end;
  // A page that slides in or a zoom also changes much until the cut, but its last picture is worth keeping.
  const mixed = [1, 3, 5].some((k) => end + k < frames.length && isMix(frames[start - 1]!.thumbnail, frames[end + k]!.thumbnail, frames[end - 1]!.thumbnail));
  return mixed ? start : end;
}

function pick2d(frames: FrameStats[], s: Shot, shot: number, picks: KeyframePick[], screens: number[], insets?: Insets): void {
  const maskOf = (i: number): Uint8Array | null => insets?.maskAt(frames[i]!.time) ?? null;
  const changedAt = (i: number): number => {
    const mask = maskOf(i);
    const { changed, changedTiles } = frames[i]!;
    return mask ? changedTiles.reduce((a, c, k) => (mask[k] ? a : a + c), 0) / (255 * mask.length) : changed;
  };
  /** How much the picture is another one than at frame a, also if no step between them was large. */
  const drift = (a: number, b: number): number => {
    const mask = maskOf(b);
    const [x, y] = [frames[a]!.thumbnail, frames[b]!.thumbnail];
    let [sum, n] = [0, 0];
    for (let k = 0; k < x.length; k++) if (!mask?.[k]) { sum += Math.abs(x[k]! - y[k]!); n++; }
    return n > 0 ? sum / n : 0;
  };
  const same = (a: number, b: number): boolean => sameContent(frames[a]!, frames[b]!, maskOf(a), maskOf(b));
  let last: number | null = null; // frame of this shot's latest pick
  let before: number | null = null; // ... and of the one before it
  let pickedAt = -Infinity; // when the latest pick was made; its frame can be a calmer one from just before
  const pick = (frame: number, reason: KeyframeReason, now = 0): void => {
    if (last !== null && same(last, frame)) return;
    const repeats = screens.findLast((k) => same(picks[k]!.frame, frame));
    if (repeats === undefined) screens.push(picks.length);
    picks.push({ frame, shot, reason, ...(repeats === undefined ? {} : { repeats }) });
    before = last;
    last = frame;
    pickedAt = now;
  };
  let quietFrom = s.first;
  let settledAt = -Infinity; // the last time the picture was still
  for (let i = s.first; i < s.end; i++) {
    const { time } = frames[i]!;
    if (i > s.first && (changedAt(i) >= QUIET || drift(quietFrom, i) > DRIFT)) quietFrom = i;
    const gap = time - pickedAt;
    const settled = time - frames[quietFrom]!.time >= SETTLE;
    if (settled) settledAt = time;
    if (settled && gap >= MIN_GAP) pick(i, 'settled', time);
    else if (last === null ? time - s.startTime >= MIN_GAP : Math.min(gap, time - settledAt) >= MAX_GAP) {
      // The calmest picture of the last second, because the screen may be changing to another one right now.
      let calm = i;
      for (let k = i - 1; k > Math.max(s.first, last ?? 0) && time - frames[k]!.time < 1; k--) if (frames[k]!.l1 < frames[calm]!.l1) calm = k;
      pick(calm, 'interval', time);
    }
  }
  // The last picture before the shot ends, but not one that is already part of a transition, where two pictures mix.
  const end = fadeStart(frames, s.first, s.end);
  let final = end - 1;
  for (let i = end - 1; i > s.first && frames[end - 1]!.time - frames[i]!.time < 0.5; i--) {
    if (changedAt(i) < QUIET && drift(Math.max(s.first, i - 3), i) <= DRIFT) { final = i; break; }
  }
  // It can be just before the latest pick, if the end of the shot moves. Keyframes have to be in the order of their times.
  let late: KeyframePick | null = null;
  if (last !== null && final < last) {
    if (same(last, final)) return;
    late = picks.pop()!;
    if (screens.at(-1) === picks.length) screens.pop();
    last = before;
  }
  pick(final, 'final');
  if (late) pick(late.frame, late.reason);
}

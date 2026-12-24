import type { SceneDocument, SceneIR } from '../ir/schema.js';

/**
 * Picks out of `scene-ir.json` what a reader of the page needs, by shot. Positions, word timings, the places that a
 * page was scrolled to and the guessed captions of icons stay behind: they are about 90% of that file.
 *
 * Every line of text is in exactly one shot, the one that shows it first. A later shot that shows the same document
 * again only names it (`again`).
 */

/** Seconds of the video. */
export interface Span { start: number; end: number }

export interface ScreenLine extends Span {
  text: string;
  /** Columns before the text. */
  indent: number;
  /** Index into `documents` of scene-ir.json. */
  doc: number;
  /** Row and column, if it is in a table. */
  cell?: [number, number] | undefined;
}

export interface ScreenBlock {
  doc: number;
  kind: SceneDocument['kind'];
  /** Numbers of its lines in `ShotContent.lines`: from `first` up to and without `end`. */
  first: number;
  end: number;
}

/** The handwriting on it is not read, so the page says what the picture is for. */
export const BOARD = 'the finished board, written by hand';

export interface ShotImage extends Span { asset: string; alt: string }
export interface Speech extends Span { text: string }

/**
 * One moment of a 2D shot, for the model. Shown several moments at once, a real model wrote the page once for each.
 * Lines that are not on this screen get the default template.
 */
export interface Screen {
  /** Index into `keyframes`: an early one that shows many different lines of the shot. */
  keyframe: number;
  /** What the model can place, each as numbers of `ShotContent.lines`: a line of text, or all the code of a document. */
  items: number[][];
}

/** A ticked box, or a selected item, for as long as the screen shows it so. */
export interface ScreenState extends Span {
  state: SceneIR['states'][number]['state'];
  label: string;
  column?: string;
  /** Left edge on the screen, for the order of columns. */
  x: number;
}

export interface ShotContent extends Span {
  index: number;
  class: SceneIR['shots'][number]['class'];
  diagram: boolean;
  lines: ScreenLine[];
  blocks: ScreenBlock[];
  /** Documents from earlier shots that are on the screen again. */
  again: number[];
  images: ShotImage[];
  states: ScreenState[];
  speech: Speech[];
  /** Indices into `keyframes`. */
  keyframes: number[];
  /** Null if there is no text. */
  screen: Screen | null;
}

type View = SceneDocument['views'][number];
type Line = SceneDocument['lines'][number];

/** Whether the middle of the line is on the screen in this view, at a time when the line exists. */
function shows(ir: SceneIR, view: View, { box: [x, y, w, h], from = 0, to = Infinity }: Line): boolean {
  const { time } = ir.keyframes[view.keyframe]!;
  const cx = (x + w / 2) * view.scale + view.x;
  const cy = (y + h / 2) * view.scale + view.y;
  return time >= from && time < to && cx >= 0 && cy >= 0 && cx <= ir.video.width && cy <= ir.video.height;
}

/** From the first of these keyframes of a shot until the one after the last. The ends of the shot belong to them. */
function hull(ir: SceneIR, shot: number, keyframes: number[]): Span {
  const { start, end, keyframes: all } = ir.shots[shot]!;
  const first = all.indexOf(Math.min(...keyframes));
  const next = all[all.indexOf(Math.max(...keyframes)) + 1];
  return { start: first <= 0 ? start : ir.keyframes[all[first]!]!.time, end: next === undefined ? end : ir.keyframes[next]!.time };
}

const SENTENCE_END = /[.?!…。！？]["'”’)\]]*$/u;

/** The speech by shot. A sentence is not torn apart: it belongs to the shot in which it begins. */
export function splitSpeech(ir: SceneIR): Speech[][] {
  const byShot: Speech[][] = ir.shots.map(() => []);
  const shotAt = (t: number): number => Math.max(0, ir.shots.findLastIndex((s) => s.start <= t));
  if (ir.shots.length === 0) return byShot;
  for (const segment of ir.transcript?.segments ?? []) {
    let current: Speech = { start: segment.start, end: segment.end, text: '' };
    let shot = shotAt(segment.words[0]?.[1] ?? segment.start);
    let cut = 0; // the text before it is in `byShot`
    let read = 0; // the text before it belongs to words that were passed
    const finish = (to: number): void => {
      const text = segment.text.slice(cut, to).trim();
      if (text !== '') byShot[shot]!.push({ ...current, text });
      cut = to;
    };
    segment.words.forEach(([word, start, end], i) => {
      const before = segment.words[i - 1];
      const at = segment.text.indexOf(word, read);
      if (at < 0) return; // the words are not spelled as in the text; it stays in one piece here
      if (before && SENTENCE_END.test(before[0]) && shotAt(start) !== shot) {
        finish(at);
        shot = shotAt(start);
        current = { start, end, text: '' };
      }
      read = at + word.length;
      current.end = end;
    });
    finish(segment.text.length);
  }
  return byShot;
}

/** The states of one shot. Each keyframe without a selection ends it. */
function statesOf(ir: SceneIR, shot: number): ScreenState[] {
  const all = ir.shots[shot]!.keyframes;
  return ir.states.flatMap(({ state, label, column, box, keyframes }, i) => {
    const same = (s: SceneIR['states'][number]): boolean => s.label === label && s.column === column && s.state !== state;
    // A checkbox that is out of sight for a moment, or not recognized once, is still as it was.
    const isOther = (k: number): boolean => state === 'selected' || state === 'highlighted' || ir.states.some((s, j) => j !== i && same(s) && s.keyframes.includes(k));
    const runs: number[][] = [];
    for (const k of keyframes.filter((k) => all.includes(k))) {
      const last = runs.at(-1);
      if (last && !all.slice(all.indexOf(last.at(-1)!) + 1, all.indexOf(k)).some(isOther)) last.push(k);
      else runs.push([k]);
    }
    return runs.map((run) => ({ state, label, ...(column === undefined ? {} : { column }), x: box[0], ...hull(ir, shot, run) }));
  });
}

export function projectScenes(ir: SceneIR): ShotContent[] {
  const speech = splitSpeech(ir);
  const shots = ir.shots.map((s, index): ShotContent => ({
    index, class: s.class, diagram: s.diagram, start: s.start, end: s.end, lines: [], blocks: [], again: [], images: [], states: statesOf(ir, index), speech: speech[index]!, keyframes: s.keyframes, screen: null
  }));
  /** For each shot, the numbers of its lines that each keyframe shows. */
  const visible = shots.map(() => new Map<number, Set<number>>());
  const shotOf = (view: View): number => ir.keyframes[view.keyframe]!.shot;

  ir.documents.forEach((d, doc) => {
    const seenIn = [...new Set(d.views.map(shotOf))];
    const spans = new Map(seenIn.map((s) => [s, hull(ir, s, d.views.filter((v) => shotOf(v) === s).map((v) => v.keyframe))]));
    const byShot = new Map<number, ScreenLine[]>();
    const sources = new Map<ScreenLine, Line>();
    for (const line of d.lines) {
      const view = d.views.find((v) => shows(ir, v, line)) ?? d.views.find((v) => ir.keyframes[v.keyframe]!.time >= (line.from ?? 0)) ?? d.views[0]!;
      const shot = shotOf(view);
      const span = spans.get(shot)!;
      const start = Math.max(span.start, line.from ?? 0);
      const end = Math.min(span.end, line.to ?? Infinity);
      const list = byShot.get(shot) ?? [];
      const item: ScreenLine = { text: line.text, indent: line.indent ?? 0, doc, ...(line.cell ? { cell: line.cell } : {}), ...(start < end ? { start, end } : span) };
      sources.set(item, line);
      list.push(item);
      byShot.set(shot, list);
    }
    const introduced = Math.min(...byShot.keys());
    for (const [s, lines] of byShot) {
      const { lines: all, blocks } = shots[s]!;
      for (const v of d.views) {
        if (shotOf(v) !== s) continue;
        const on = visible[s]!.get(v.keyframe) ?? new Set<number>();
        lines.forEach((l, i) => { if (shows(ir, v, sources.get(l)!)) on.add(all.length + i); });
        visible[s]!.set(v.keyframe, on);
      }
      blocks.push({ doc, kind: d.kind, first: all.length, end: all.length + lines.length });
      all.push(...lines);
    }
    for (const s of seenIn) if (s > introduced) shots[s]!.again.push(doc);
  });

  shots.forEach((shot, s) => {
    // While a page scrolls, its text can be in two documents for a moment. A text that is there twice counts against the moment.
    const score = (on: Set<number>): number => 2 * new Set([...on].map((n) => shot.lines[n]!.text)).size - on.size;
    const moments = [...visible[s]!].filter(([, on]) => on.size > 0).sort((a, b) => a[0] - b[0]);
    // A line that went away unseen has no end, so later moments collect lines that are gone: take the first good one.
    const enough = 0.6 * Math.max(...moments.map(([, on]) => score(on)));
    const best = moments.find(([, on]) => score(on) >= enough);
    if (!best) return;
    const [keyframe, on] = best;
    const items = shot.blocks.flatMap((b) => {
      const numbers = Array.from({ length: b.end - b.first }, (_, i) => b.first + i);
      if (b.kind === 'code') return numbers.some((n) => on.has(n)) ? [numbers] : [];
      return numbers.filter((n) => on.has(n)).map((n) => [n]);
    });
    shot.screen = { keyframe, items };
  });

  // Pictures of live action, finished boards, the photos on 2D screens, and one picture of a presenter in the corner.
  const shown = new Set<string>();
  const add = (shot: number, asset: string | null, alt: string, span: Span): void => {
    if (asset === null || shown.has(asset)) return;
    shown.add(asset);
    shots[shot]!.images.push({ asset, alt, ...span });
  };
  ir.shots.forEach((s, i) => {
    for (const k of s.keyframes) add(i, ir.keyframes[k]!.asset, '', hull(ir, i, s.keyframes.filter((o) => ir.keyframes[o]!.asset === ir.keyframes[k]!.asset)));
    for (const { asset, start, end } of s.boards) add(i, asset, BOARD, { start, end });
    for (const inset of s.insets) add(i, inset.asset, 'camera picture in the corner', { start: Math.max(s.start, inset.start), end: Math.min(s.end, inset.end) });
  });
  for (const e of ir.elements) {
    if (e.kind !== 'image') continue;
    const { shot } = ir.keyframes[e.keyframes[0]!]!;
    add(shot, e.asset, e.label, hull(ir, shot, e.keyframes.filter((k) => ir.keyframes[k]!.shot === shot)));
  }
  return shots;
}

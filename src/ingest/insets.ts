import { liveScore, type Shot } from './scene-gate.js';
import { boundingBox, decodeTile, type Box, type Grid } from './tiles.js';

/** Tiles are summed over pieces of one second, and pieces of one shot join into windows. */
const PIECE = 1;
/** Pieces per window. Gestures and pauses average out, and a short scroll stays below BUSY. */
const WINDOW = 5;
/** A tile that changes in this share of a window's frames is busy. */
const BUSY = 0.25;
const MIN_TILES = 8;
/** Camera texture alone gives 0.75, so an inset also has to move like live footage. */
const MIN_SCORE = 0.8;

/** A camera picture inside a 2D shot, such as the presenter in the corner of a screencast. */
export interface Inset {
  /** Seconds. */
  start: number;
  end: number;
  box: Box;
}

interface Piece {
  start: number;
  end: number;
  frames: number;
  sums: Float32Array;
}

interface Window {
  start: number;
  end: number;
  /** 1 for each tile of a camera picture. */
  mask: Uint8Array;
}

/** Sums per tile: busy frames, soft, hard, flat, static, moving, moving * entropy. */
const SUMS = 7;

/** Tiles that touch each other (8 neighbors) and pass `test`, as lists of indices. */
function components(test: (i: number) => boolean, { tilesX, tilesY }: Grid): number[][] {
  const seen = new Uint8Array(tilesX * tilesY);
  const found: number[][] = [];
  for (let start = 0; start < seen.length; start++) {
    if (seen[start] || !test(start)) continue;
    const tiles = [start];
    seen[start] = 1;
    for (let k = 0; k < tiles.length; k++) for (const j of neighbors(tiles[k]!, tilesX, tilesY)) if (!seen[j] && test(j)) { seen[j] = 1; tiles.push(j); }
    found.push(tiles);
  }
  return found;
}

function neighbors(i: number, tilesX: number, tilesY: number): number[] {
  const cx = i % tilesX;
  const cy = Math.floor(i / tilesX);
  const out: number[] = [];
  for (let y = Math.max(0, cy - 1); y <= Math.min(tilesY - 1, cy + 1); y++) for (let x = Math.max(0, cx - 1); x <= Math.min(tilesX - 1, cx + 1); x++) out.push(y * tilesX + x);
  return out;
}

/** Adds the tiles between the first and last one of each row: plain clothes hardly change, but belong to the person. */
function fillRows(tiles: number[], { tilesX }: Grid): number[] {
  const rows = new Map<number, [number, number]>();
  for (const i of tiles) {
    const y = Math.floor(i / tilesX);
    const [from, to] = rows.get(y) ?? [i, i];
    rows.set(y, [Math.min(from, i), Math.max(to, i)]);
  }
  return [...rows.values()].flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, k) => from + k));
}

/** Collects the tiles while the frames stream by, because those of a whole video do not fit in memory. */
export class InsetFinder {
  private readonly pieces: Piece[] = [];
  private readonly n: number;

  constructor(private readonly grid: Grid) {
    this.n = grid.tilesX * grid.tilesY;
  }

  add(time: number, tiles: Buffer): void {
    let piece = this.pieces.at(-1);
    if (piece) piece.end = time;
    if (!piece || time - piece.start >= PIECE) {
      piece = { start: time, end: time, frames: 0, sums: new Float32Array(this.n * SUMS) };
      this.pieces.push(piece);
    }
    const { sums } = piece;
    piece.frames++;
    for (let i = 0; i < this.n; i++) {
      const t = decodeTile(tiles, i, this.grid);
      const at = i * SUMS;
      sums[at]! += t.changed >= 2 / 255 ? 1 : 0;
      sums[at + 1]! += t.soft;
      sums[at + 2]! += t.hard;
      sums[at + 3]! += t.flat;
      sums[at + 4]! += t.static;
      sums[at + 5]! += t.moving;
      sums[at + 6]! += t.moving * t.entropy;
    }
  }

  /** The insets of the 2D shots. Pieces with a cut inside belong to neither shot. */
  find(shots: Shot[]): Insets {
    const windows = shots.filter((s) => s.class === '2d_structured').map((s): Window[] => {
      const inside = this.pieces.filter((p) => p.start >= s.startTime && p.end <= s.endTime);
      const count = Math.max(1, Math.round(inside.length / WINDOW));
      const groups = Array.from({ length: count }, (_, k) => inside.slice(Math.round((k * inside.length) / count), Math.round(((k + 1) * inside.length) / count)));
      return groups.map((g, k) => ({
        start: k === 0 ? s.startTime : g[0]!.start,
        end: k === count - 1 ? s.endTime : groups[k + 1]![0]!.start,
        mask: this.maskOf(g)
      }));
    });
    return new Insets(windows, this.grid);
  }

  private maskOf(pieces: Piece[]): Uint8Array {
    const mask = new Uint8Array(this.n);
    const { grid } = this;
    const count = pieces.reduce((a, p) => a + p.frames, 0);
    if (count === 0) return mask;
    const sums = new Float32Array(this.n * SUMS);
    for (const p of pieces) for (let i = 0; i < sums.length; i++) sums[i]! += p.sums[i]!;
    for (const busy of components((i) => sums[i * SUMS]! >= BUSY * count, grid)) {
      if (busy.length < MIN_TILES) continue;
      const tiles = fillRows(busy, grid);
      // The outline against the screen is a hard edge that says nothing about the picture inside.
      const all = new Set(tiles);
      const inner = tiles.filter((i) => neighbors(i, grid.tilesX, grid.tilesY).every((j) => all.has(j)));
      if (inner.length === 0) continue;
      const mean = (k: number): number => inner.reduce((a, i) => a + sums[i * SUMS + k]!, 0) / (inner.length * count);
      const [soft, hard, moving] = [mean(1), mean(2), mean(5)];
      const score = liveScore({
        persistence: mean(4), flowEntropy: moving > 0 ? mean(6) / moving : 0,
        soft, sharpness: hard / (hard + soft + 1e-3), flatness: mean(3)
      });
      // One tile more on each side, for hands and hair that leave the outline now and then.
      if (score >= MIN_SCORE) for (const i of tiles) for (const j of neighbors(i, grid.tilesX, grid.tilesY)) mask[j] = 1;
    }
    return mask;
  }
}

export class Insets {
  private readonly windows: Window[];
  /** What to leave out during each window, null if there is no inset. */
  private readonly hidden: (Uint8Array | null)[];

  /** `shots` holds the windows of each 2D shot, in order. */
  constructor(shots: Window[][], private readonly grid: Grid) {
    this.windows = shots.flat();
    // An inset may appear or fade in the middle of a window, which then does not look live as a whole.
    this.hidden = shots.flatMap((windows) => windows.map((w, k) => {
      const near = windows.slice(Math.max(0, k - 1), k + 2);
      const mask = w.mask.map((_, i) => (near.some((v) => v.mask[i]) ? 1 : 0));
      return mask.includes(1) ? mask : null;
    }));
  }

  /** 1 for each tile that shows a camera picture around `time`; null if there is none. */
  maskAt(time: number): Uint8Array | null {
    let [low, high] = [0, this.windows.length];
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.windows[mid]!.end <= time) low = mid + 1; else high = mid;
    }
    return low < this.windows.length && this.windows[low]!.start <= time ? this.hidden[low]! : null;
  }

  /** The insets of the 2D shot from `from` to `to`, one entry for as long as each stays in place. */
  list(from: number, to: number): Inset[] {
    const open: Inset[] = [];
    const { tilesX, tileSize, width, height } = this.grid;
    for (const { start, end, mask } of this.windows) {
      if (start < from || end > to) continue;
      for (const tiles of components((i) => mask[i] === 1, this.grid)) {
        const box = boundingBox(tiles.map((i) => {
          const x = (i % tilesX) * tileSize;
          const y = Math.floor(i / tilesX) * tileSize;
          return { x, y, width: Math.min(tileSize, width - x), height: Math.min(tileSize, height - y) };
        }))!;
        const same = open.find((o) => start - o.end <= 2 * WINDOW * PIECE && overlap(o.box, box) > 0.5);
        if (same) { same.end = end; same.box = boundingBox([same.box, box])!; } else open.push({ start, end, box });
      }
    }
    return open;
  }
}

/** Shared area, as a share of the smaller box. */
function overlap(a: Box, b: Box): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? (w * h) / Math.min(a.width * a.height, b.width * b.height) : 0;
}

/** Whether most of a region lies on tiles of a camera picture. */
export function insideInset(box: Box, mask: Uint8Array, { tilesX, tileSize }: Grid): boolean {
  let inside = 0;
  let all = 0;
  for (let y = Math.floor(box.y / tileSize); y * tileSize < box.y + box.height; y++) {
    for (let x = Math.floor(box.x / tileSize); x * tileSize < box.x + box.width; x++) { all++; inside += mask[y * tilesX + x]!; }
  }
  return inside >= 0.75 * all;
}

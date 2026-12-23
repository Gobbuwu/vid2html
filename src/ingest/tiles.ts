/** Bytes per tile that csAnalyzeMotion.hlsl writes. The bit layout is documented there. */
export const TILE_BYTES = 16;

/** Pixels, right and bottom exclusive. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A dirty region, with the mean motion of its moving parts in pixels per frame. */
export interface Region extends Box {
  flowX: number;
  flowY: number;
}

export interface Grid {
  width: number;
  height: number;
  tileSize: number;
  tilesX: number;
  tilesY: number;
}

export interface Tile {
  /** Mean L1 delta to the previous frame, 0..255. */
  l1: number;
  /** Shares of the tile's pixels, 0..1. `changed` is 0 only if no pixel changed. */
  changed: number;
  static: number;
  flat: number;
  /** Pixels on a luma step of 48 or more (text and UI edges), and on one of 4 to 47 (camera texture). */
  hard: number;
  soft: number;
  /** Bounding box of the changed pixels, to 1/16 of the tile size. */
  dirty: Box | null;
  /** Mean motion of the moving parts in pixels per frame, and their share of the tile. */
  flowX: number;
  flowY: number;
  moving: number;
  /** Entropy of the flow directions, 0 (all alike) to 1 (all 16 bins equally full). */
  entropy: number;
  luma: number;
}

/** Decodes tile `index` (row by row) of one frame's `tilesX * tilesY * 16` bytes. */
export function decodeTile(tiles: Buffer, index: number, grid: Grid): Tile {
  const at = index * TILE_BYTES;
  const x = tiles.readUInt32LE(at);
  const y = tiles.readUInt32LE(at + 4);
  const w = tiles.readUInt32LE(at + 12);
  const changed = ((x >>> 16) & 255) / 255;
  let dirty: Box | null = null;
  if (changed > 0) {
    const unit = grid.tileSize / 16;
    const left = (index % grid.tilesX) * grid.tileSize;
    const top = Math.floor(index / grid.tilesX) * grid.tileSize;
    const x0 = left + (y & 15) * unit;
    const y0 = top + ((y >>> 4) & 15) * unit;
    const x1 = Math.min(left + (((y >>> 8) & 15) + 1) * unit, grid.width);
    const y1 = Math.min(top + (((y >>> 12) & 15) + 1) * unit, grid.height);
    dirty = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }
  return {
    l1: (x & 0xffff) / 256,
    changed,
    static: (x >>> 24) / 255,
    flat: ((y >>> 16) & 255) / 255,
    hard: (y >>> 24) / 255,
    soft: (w >>> 24) / 255,
    dirty,
    flowX: tiles.readInt16LE(at + 8) / 32,
    flowY: tiles.readInt16LE(at + 10) / 32,
    entropy: (w & 255) / 255,
    moving: ((w >>> 8) & 255) / 255,
    luma: (w >>> 16) & 255
  };
}

/** One frame, reduced from its tiles. Shares are of the whole picture, 0..1. */
export interface FrameStats {
  time: number;
  l1: number;
  changed: number;
  static: number;
  flat: number;
  hard: number;
  soft: number;
  moving: number;
  /** Mean flow entropy inside the moving tiles: high where neighboring blocks move differently. */
  entropy: number;
  /** Mean motion of the moving parts in pixels per frame. */
  flowX: number;
  flowY: number;
  /** Dirty regions: touching dirty tiles merged into one box each, largest first. */
  regions: Region[];
  /** Mean luma of every tile, a thumbnail of the frame. */
  thumbnail: Uint8Array;
  /** Changed share of every tile, 0..255. */
  changedTiles: Uint8Array;
  /** Hard luma steps (outlines of text and shapes) in every tile, 0..255. */
  hardTiles: Uint8Array;
}

/** A tile whose changed pixels are fewer than this share holds coding noise, not a change. */
const DIRTY_MIN = 2 / 255;

interface DirtyTile {
  box: Box;
  /** Moving pixels, the weight of the flow. */
  motion: number;
  flowX: number;
  flowY: number;
}

export function reduceFrame(time: number, tiles: Buffer, grid: Grid): FrameStats {
  const { tilesX, tilesY, tileSize } = grid;
  const n = tilesX * tilesY;
  if (tiles.length !== n * TILE_BYTES) throw new Error(`expected ${n * TILE_BYTES} bytes of tiles, got ${tiles.length}`);
  const s: FrameStats = {
    time, l1: 0, changed: 0, static: 0, flat: 0, hard: 0, soft: 0, moving: 0, entropy: 0, flowX: 0, flowY: 0, regions: [],
    thumbnail: new Uint8Array(n), changedTiles: new Uint8Array(n), hardTiles: new Uint8Array(n)
  };
  const dirty: (DirtyTile | null)[] = new Array(n);
  let area = 0;
  let motion = 0;
  for (let i = 0; i < n; i++) {
    const t = decodeTile(tiles, i, grid);
    const w = Math.min(tileSize, grid.width - (i % tilesX) * tileSize) * Math.min(tileSize, grid.height - Math.floor(i / tilesX) * tileSize);
    area += w;
    s.l1 += w * t.l1;
    s.changed += w * t.changed;
    s.static += w * t.static;
    s.flat += w * t.flat;
    s.hard += w * t.hard;
    s.soft += w * t.soft;
    const m = w * t.moving;
    motion += m;
    s.entropy += m * t.entropy;
    s.flowX += m * t.flowX;
    s.flowY += m * t.flowY;
    s.thumbnail[i] = t.luma;
    s.changedTiles[i] = Math.round(t.changed * 255);
    s.hardTiles[i] = Math.round(t.hard * 255);
    dirty[i] = t.dirty && t.changed >= DIRTY_MIN ? { box: t.dirty, motion: m, flowX: t.flowX, flowY: t.flowY } : null;
  }
  for (const k of ['l1', 'changed', 'static', 'flat', 'hard', 'soft'] as const) s[k] /= area;
  s.moving = motion / area;
  if (motion > 0) for (const k of ['entropy', 'flowX', 'flowY'] as const) s[k] /= motion;
  s.regions = mergeRegions(dirty, tilesX, tilesY);
  return s;
}

const union = (a: Box, b: Box): Box => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
};

/** Connected components (8 neighbors) of the dirty tiles, as bounding boxes, largest first. */
function mergeRegions(dirty: (DirtyTile | null)[], tilesX: number, tilesY: number): Region[] {
  const seen = new Uint8Array(dirty.length);
  const regions: Region[] = [];
  for (let start = 0; start < dirty.length; start++) {
    if (!dirty[start] || seen[start]) continue;
    let box = dirty[start]!.box;
    let motion = 0;
    let flowX = 0;
    let flowY = 0;
    const stack = [start];
    seen[start] = 1;
    while (stack.length > 0) {
      const i = stack.pop()!;
      const tile = dirty[i]!;
      box = union(box, tile.box);
      motion += tile.motion;
      flowX += tile.motion * tile.flowX;
      flowY += tile.motion * tile.flowY;
      const cx = i % tilesX;
      const cy = Math.floor(i / tilesX);
      for (let y = Math.max(0, cy - 1); y <= Math.min(tilesY - 1, cy + 1); y++) {
        for (let x = Math.max(0, cx - 1); x <= Math.min(tilesX - 1, cx + 1); x++) {
          const j = y * tilesX + x;
          if (dirty[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
        }
      }
    }
    regions.push({ ...box, flowX: motion > 0 ? flowX / motion : 0, flowY: motion > 0 ? flowY / motion : 0 });
  }
  return regions.sort((a, b) => b.width * b.height - a.width * a.height);
}

export function boundingBox(boxes: Box[]): Box | null {
  return boxes.length > 0 ? boxes.reduce(union) : null;
}

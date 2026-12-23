import { describe, expect, it } from 'vitest';
import { boundingBox, decodeTile, reduceFrame, TILE_BYTES, type Grid } from '../../src/ingest/tiles.js';

const grid: Grid = { width: 100, height: 60, tileSize: 32, tilesX: 4, tilesY: 2 }; // the last column is 4 wide, the last row 28 high

interface Fields { l1?: number; changed?: number; still?: number; box?: [number, number, number, number]; flow?: [number, number]; moving?: number; entropy?: number; luma?: number }

function frame(tiles: Record<number, Fields>): Buffer {
  const b = Buffer.alloc(grid.tilesX * grid.tilesY * TILE_BYTES);
  for (const [i, t] of Object.entries(tiles)) {
    const at = Number(i) * TILE_BYTES;
    b.writeUInt32LE(((t.l1 ?? 0) | ((t.changed ?? 0) << 16) | ((t.still ?? 0) << 24)) >>> 0, at);
    const [x0, y0, x1, y1] = t.box ?? [0, 0, 0, 0];
    b.writeUInt32LE(x0 | (y0 << 4) | (x1 << 8) | (y1 << 12), at + 4);
    b.writeInt16LE(t.flow?.[0] ?? 0, at + 8);
    b.writeInt16LE(t.flow?.[1] ?? 0, at + 10);
    b.writeUInt32LE(((t.entropy ?? 0) | ((t.moving ?? 0) << 8) | ((t.luma ?? 0) << 16)) >>> 0, at + 12);
  }
  return b;
}

describe('decodeTile', () => {
  it('unpacks every field', () => {
    const t = decodeTile(frame({ 5: { l1: 640, changed: 51, still: 204, box: [1, 2, 3, 4], flow: [-64, 48], moving: 255, entropy: 51, luma: 200 } }), 5, grid);
    expect(t).toMatchObject({ l1: 2.5, changed: 0.2, static: 0.8, flowX: -2, flowY: 1.5, moving: 1, entropy: 0.2, luma: 200 });
    expect(t.dirty).toEqual({ x: 32 + 2, y: 32 + 4, width: 6, height: 6 });
  });

  it('cuts boxes at the picture edge and has none without a change', () => {
    expect(decodeTile(frame({ 7: { changed: 1, box: [0, 0, 15, 15] } }), 7, grid).dirty).toEqual({ x: 96, y: 32, width: 4, height: 28 });
    expect(decodeTile(frame({ 7: { box: [0, 0, 15, 15] } }), 7, grid).dirty).toBeNull();
  });
});

describe('reduceFrame', () => {
  it('weights tiles by their visible area', () => {
    const s = reduceFrame(1.5, frame({ 3: { changed: 255, box: [0, 0, 15, 15] } }), grid);
    expect(s.time).toBe(1.5);
    expect(s.changed).toBeCloseTo((4 * 32) / (100 * 60), 6);
  });

  it('merges touching tiles, keeps others apart and averages the flow by motion', () => {
    const full = { changed: 255, box: [0, 0, 15, 15] as [number, number, number, number], moving: 255 };
    const s = reduceFrame(0, frame({ 0: { ...full, flow: [32, 0] }, 5: { ...full, flow: [96, 0], moving: 0 }, 3: { ...full, flow: [0, 64] } }), grid);
    expect(s.regions).toEqual([
      { x: 0, y: 0, width: 64, height: 60, flowX: 1, flowY: 0 },
      { x: 96, y: 0, width: 4, height: 32, flowX: 0, flowY: 2 }
    ]);
  });

  it('ignores tiles with a single noisy pixel and rejects a wrong size', () => {
    expect(reduceFrame(0, frame({ 0: { changed: 1, box: [3, 3, 3, 3] } }), grid).regions).toEqual([]);
    expect(() => reduceFrame(0, Buffer.alloc(16), grid)).toThrow(/bytes of tiles/);
  });
});

it('boundingBox covers every box', () => {
  expect(boundingBox([])).toBeNull();
  expect(boundingBox([{ x: 4, y: 8, width: 2, height: 2 }, { x: 1, y: 9, width: 2, height: 10 }])).toEqual({ x: 1, y: 8, width: 5, height: 11 });
});

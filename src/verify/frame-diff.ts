import type { Region } from './osr-daemon.js';

/** The numbers that shaders/csVerifyFrameDiff.hlsl computes: a frame of the video against the rendered page. */

export interface DiffGrid {
  width: number;
  height: number;
  /** Pixels per tile side. */
  tileSize: number;
  tilesX: number;
  tilesY: number;
  /** The YCbCr matrix of the video; else BT.601. */
  bt709: boolean;
}

export interface Score {
  /** Mean over the 8x8 windows outside the masks, on luma. 1 is equal. */
  ssim: number;
  /** In dB, on luma. Infinity if equal. */
  psnr: number;
  /** Windows that count. 0 if everything is masked; then the other two say nothing. */
  windows: number;
}

/** Sums that can be added over tiles and frames. */
export interface DiffSums { ssim: number; error: number; windows: number }

const TILE_BYTES = 16;
/** Tiles of one crop, across and down: 384x240 pixels of a 1080p picture. */
const CROP_TILES = [8, 5] as const;
export const WORST_CROPS = 3;

const tileSums = (tiles: Buffer, i: number): DiffSums => {
  const windows = tiles.readUInt16LE(i * TILE_BYTES + 8);
  return { ssim: tiles.readUInt32LE(i * TILE_BYTES) / 2 ** 20 - windows, error: tiles.readUInt32LE(i * TILE_BYTES + 4), windows };
};

export function addSums(sums: Iterable<DiffSums>): DiffSums {
  const all = { ssim: 0, error: 0, windows: 0 };
  for (const s of sums) {
    all.ssim += s.ssim;
    all.error += s.error;
    all.windows += s.windows;
  }
  return all;
}

export const sumTiles = (tiles: Buffer): DiffSums => addSums(Array.from({ length: tiles.length / TILE_BYTES }, (_, i) => tileSums(tiles, i)));

export const scoreOf = ({ ssim, error, windows }: DiffSums): Score => ({
  ssim: windows === 0 ? 0 : ssim / windows,
  psnr: 10 * Math.log10((255 ** 2 * 64 * windows) / error),
  windows
});

export type Color = [r: number, g: number, b: number];

export interface WorstPlace {
  box: Region;
  ssim: number;
  /** Mean colors. */
  video: Color;
  page: Color;
}

function rgbOf(y: number, cb: number, cr: number, bt709: boolean): Color {
  const [kr, kb] = bt709 ? [0.2126, 0.0722] : [0.299, 0.114];
  const r = y + (cr - 128) * (2 - 2 * kr);
  const b = y + (cb - 128) * (2 - 2 * kb);
  return [r, (y - kr * r - kb * b) / (1 - kr - kb), b].map((v) => Math.min(255, Math.max(0, Math.round(v)))) as Color;
}

/** The places that take most from the SSIM of a frame, at most three. They do not overlap. */
export function worstPlaces(tiles: Buffer, { width, height, tileSize, tilesX, tilesY, bt709 }: DiffGrid): WorstPlace[] {
  const loss = Array.from({ length: tilesX * tilesY }, (_, i) => {
    const { ssim, windows } = tileSums(tiles, i);
    return windows - ssim;
  });
  const across = Math.min(CROP_TILES[0], tilesX);
  const down = Math.min(CROP_TILES[1], tilesY);
  const inside = (tx: number, ty: number): number[] => Array.from({ length: across * down }, (_, k) => (ty + Math.floor(k / across)) * tilesX + tx + (k % across));
  const taken = new Set<number>();
  const found: WorstPlace[] = [];
  while (found.length < WORST_CROPS) {
    let best: number[] | null = null;
    let most = 0;
    for (let ty = 0; ty + down <= tilesY; ty++) {
      for (let tx = 0; tx + across <= tilesX; tx++) {
        const list = inside(tx, ty);
        if (list.some((i) => taken.has(i))) continue;
        const sum = list.reduce((a, i) => a + loss[i]!, 0);
        if (sum > most) [best, most] = [list, sum];
      }
    }
    if (!best) break;
    best.forEach((i) => taken.add(i));
    const [x, y] = [(best[0]! % tilesX) * tileSize, Math.floor(best[0]! / tilesX) * tileSize];
    const mean = (at: number): number => {
      let sum = 0;
      let windows = 0;
      for (const i of best) {
        const n = tileSums(tiles, i).windows;
        sum += n * tiles[i * TILE_BYTES + at]!;
        windows += n;
      }
      return sum / windows;
    };
    found.push({
      box: [x, y, Math.min(across * tileSize, width - x), Math.min(down * tileSize, height - y)],
      ssim: scoreOf(addSums(best.map((i) => tileSums(tiles, i)))).ssim,
      video: rgbOf(mean(10), mean(12), mean(13), bt709),
      page: rgbOf(mean(11), mean(14), mean(15), bt709)
    });
  }
  return found;
}

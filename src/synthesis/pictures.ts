import fs from 'node:fs';
import path from 'node:path';
import { decodePng, encodePng } from '../ingest/png.js';
import type { PromptPictures } from './prompts.js';

/** At most this many moments of a shot are shown to the model. */
const MOMENTS = 4;

/** `count` items spread evenly over the list, with the first and the last. */
export function spread<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items];
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]!);
}

/** `#rgb` where that is nearly the same color, else `#rrggbb`. The eye and the SSIM see small steps better in dark colors. */
function shortColor(rgb: readonly number[]): string {
  const short = rgb.map((v) => Math.round(v / 17));
  const isClose = short.every((s, i) => Math.abs(17 * s - rgb[i]!) <= 1 + 0.1 * rgb[i]!);
  return `#${isClose ? short.map((s) => s.toString(16)).join('') : rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * CSS with the main color of a screen, and light text if it is dark. Without it a dark editor becomes black text on
 * white, which has next to nothing in common with the video. `masks` (x, y, width, height) are camera pictures.
 */
export function screenStyle({ rgb, width, height }: Picture, masks: readonly (readonly [number, number, number, number])[] = []): string {
  const counts = new Map<number, { n: number; sum: [number, number, number] }>();
  for (let y = 0; y < height; y += 4) {
    for (let x = 0; x < width; x += 4) {
      if (masks.some(([l, t, w, h]) => x >= l && x < l + w && y >= t && y < t + h)) continue;
      const at = (y * width + x) * 3;
      const [r, g, b] = [rgb[at]!, rgb[at + 1]!, rgb[at + 2]!];
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3); // shades that differ by coding noise are one color
      const c = counts.get(key) ?? { n: 0, sum: [0, 0, 0] };
      c.n++;
      c.sum[0] += r;
      c.sum[1] += g;
      c.sum[2] += b;
      counts.set(key, c);
    }
  }
  const main = [...counts.values()].reduce<{ n: number; sum: number[] } | null>((a, c) => (a && a.n >= c.n ? a : c), null);
  if (!main) return '';
  const [r, g, b] = main.sum.map((v) => Math.round(v / main.n)) as [number, number, number];
  if (Math.min(r, g, b) >= 250) return ''; // the page is white anyway
  const dark = 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
  return `background:${shortColor([r, g, b])}${dark ? ';color:#ddd' : ''}`;
}

export interface Picture { rgb: Buffer; width: number; height: number }

/** The picture at half its width and height, which costs the model a quarter of the time. The text is known from the OCR. */
export function halve({ rgb, width, height }: Picture): Picture {
  const half = { width: width >> 1, height: height >> 1 };
  const out = Buffer.alloc(half.width * half.height * 3);
  let at = 0;
  for (let y = 0; y < half.height; y++) {
    for (let x = 0; x < half.width; x++) {
      const a = (2 * y * width + 2 * x) * 3;
      const b = a + width * 3;
      for (let c = 0; c < 3; c++) out[at++] = (rgb[a + c]! + rgb[a + c + 3]! + rgb[b + c]! + rgb[b + c + 3]! + 2) >> 2;
    }
  }
  return { ...half, rgb: out };
}

/** What the model sees of a shot, from the keyframes of Stage 1. */
export async function shotPicture(keyframes: { file: string; time: number }[], dir: string): Promise<PromptPictures> {
  const seen = new Set<string>();
  const picked = spread(keyframes.filter((k) => !seen.has(k.file) && seen.add(k.file)), MOMENTS);
  const images: Buffer[] = [];
  for (const { file } of picked) {
    const { rgb, width, height } = halve(decodePng(fs.readFileSync(path.join(dir, file))));
    images.push(await encodePng(rgb, width, height));
  }
  return { images, times: picked.map((k) => k.time) };
}

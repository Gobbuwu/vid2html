import fs from 'node:fs';
import path from 'node:path';
import { decodePng, encodePng } from '../ingest/png.js';
import type { PromptPictures } from './prompts.js';

/** At most this many moments of a shot are shown to the model, in one picture of the size of the video. */
const MOMENTS = 4;

/** `count` items spread evenly over the list, with the first and the last. */
export function spread<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items];
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]!);
}

interface Picture { rgb: Buffer; width: number; height: number }

/** Pictures of the same size, each at half of it, two in a row. */
export function contactSheet(pictures: Picture[]): Picture {
  const { width, height } = pictures[0]!;
  const w = width >> 1;
  const h = height >> 1;
  const sheet = { width: 2 * w, height: Math.ceil(pictures.length / 2) * h };
  const rgb = Buffer.alloc(sheet.width * sheet.height * 3);
  pictures.forEach((p, n) => {
    if (p.width !== width || p.height !== height) throw new Error('the keyframes have different sizes');
    const left = (n % 2) * w;
    const top = (n >> 1) * h;
    for (let y = 0; y < h; y++) {
      let out = ((top + y) * sheet.width + left) * 3;
      for (let x = 0; x < w; x++) {
        const a = (2 * y * width + 2 * x) * 3;
        const b = a + width * 3;
        for (let c = 0; c < 3; c++) rgb[out++] = (p.rgb[a + c]! + p.rgb[a + c + 3]! + p.rgb[b + c]! + p.rgb[b + c + 3]! + 2) >> 2;
      }
    }
  });
  return { ...sheet, rgb };
}

/** What the model sees of a shot, from the keyframes of Stage 1. */
export async function shotPicture(keyframes: { file: string; time: number }[], dir: string): Promise<PromptPictures> {
  const seen = new Set<string>();
  const picked = spread(keyframes.filter((k) => !seen.has(k.file) && seen.add(k.file)), MOMENTS);
  const times = picked.map((k) => k.time);
  const files = picked.map((k) => fs.readFileSync(path.join(dir, k.file)));
  if (files.length <= 1) return { images: files, times };
  const sheet = contactSheet(files.map(decodePng));
  return { images: [await encodePng(sheet.rgb, sheet.width, sheet.height)], times };
}

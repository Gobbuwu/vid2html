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

interface Picture { rgb: Buffer; width: number; height: number }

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

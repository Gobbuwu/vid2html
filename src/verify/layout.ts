import type { SceneIR } from '../ir/schema.js';
import { MAX_ELEMENTS, type ElementPlace } from '../synthesis/repair.js';

/** Where the elements of a page are, and where the video has the same text: what the model needs to move them. */

/** An element of a section as the page shows it at the present time. */
export interface PageElement {
  /** Pixels: x, y, width, height. All 0 if it is hidden. */
  box: [number, number, number, number];
  /** Its visible text, line by line. */
  lines: string[];
  /** It has other elements inside, which show the same lines. */
  isOuter: boolean;
}

/** Code for the page: the elements of a section in the order in which src/synthesis/repair.ts numbers them. */
export const collectElements = (section: number): string => `(() => {
  const found = [];
  const visit = (parent) => {
    for (const el of parent.children) {
      if (el.hasAttribute('data-seen')) continue;
      const tag = el.tagName.toLowerCase();
      if (tag !== 'span' && tag !== 'br') found.push(el);
      if (tag !== 'svg') visit(el);
    }
  };
  visit(document.querySelectorAll('section[data-scene]')[${section}]);
  return found.slice(0, ${MAX_ELEMENTS}).map((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { box: [x + scrollX, y + scrollY, width, height].map(Math.round), lines: (el.innerText ?? '').split('\\n').map((l) => l.trim()).filter((l) => l !== ''), isOuter: el.querySelector(':not(span):not(br)') !== null };
  });
})()`;

/** Finds the text of each element among the lines of this keyframe. Of two equal lines, the first is for the first element. */
export function placeElements(ir: SceneIR, keyframe: number, elements: PageElement[]): ElementPlace[] {
  const { time } = ir.keyframes[keyframe]!;
  const boxes = new Map<string, [number, number, number, number][]>();
  for (const { lines, views } of ir.documents) {
    for (const view of views.filter((v) => v.keyframe === keyframe)) {
      for (const { text, box: [x, y, w, h], from = 0, to = Infinity } of lines) {
        const box = [x * view.scale + view.x, y * view.scale + view.y, w * view.scale, h * view.scale] as [number, number, number, number];
        if (time < from || time >= to || box[0] < 0 || box[1] < 0 || box[0] > ir.video.width || box[1] > ir.video.height) continue;
        const key = text.trim();
        boxes.set(key, [...(boxes.get(key) ?? []), box]);
      }
    }
  }
  const used = new Map<string, number>();
  return elements.map(({ box, lines, isOuter }) => {
    const seen = new Map(used);
    const found = lines.flatMap((line) => {
      const all = boxes.get(line);
      const n = seen.get(line) ?? 0;
      seen.set(line, n + 1);
      if (!isOuter) used.set(line, n + 1);
      return all?.[n] ? [all[n]] : [];
    });
    if (found.length === 0) return { page: box, video: null };
    const [left, top] = [Math.min(...found.map((b) => b[0])), Math.min(...found.map((b) => b[1]))];
    const [right, bottom] = [Math.max(...found.map((b) => b[0] + b[2])), Math.max(...found.map((b) => b[1] + b[3]))];
    const heights = found.map((b) => b[3]).sort((a, b) => a - b);
    return { page: box, video: { box: [left, top, right - left, bottom - top].map(Math.round) as [number, number, number, number], lineHeight: Math.round(heights[heights.length >> 1]!) } };
  });
}

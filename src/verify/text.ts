import type { ShotContent } from '../synthesis/project.js';

/** How well the text of the rendered page agrees with the text that Stage 2 read from the screen. */
export interface TextScore {
  precision: number;
  recall: number;
  f1: number;
  /** Words of Stage 2, words on the page, and words that are in both. */
  read: number;
  shown: number;
  equal: number;
}

const wordsOf = (text: string): string[] => text.split(/\s+/).filter((w) => w !== '');

/** Exact words, however often each occurs. The order does not count. */
export function compareText(read: string, shown: string): Pick<TextScore, 'read' | 'shown' | 'equal'> {
  const left = new Map<string, number>();
  const [a, b] = [wordsOf(read), wordsOf(shown)];
  for (const w of a) left.set(w, (left.get(w) ?? 0) + 1);
  let equal = 0;
  for (const w of b) {
    const n = left.get(w) ?? 0;
    if (n === 0) continue;
    left.set(w, n - 1);
    equal++;
  }
  return { read: a.length, shown: b.length, equal };
}

/** Adds up shots. Without any text on both sides the score is 1. */
export function textScore(counts: Pick<TextScore, 'read' | 'shown' | 'equal'>[]): TextScore {
  const sum = (key: 'read' | 'shown' | 'equal'): number => counts.reduce((n, c) => n + c[key], 0);
  const [read, shown, equal] = [sum('read'), sum('shown'), sum('equal')];
  const share = (n: number): number => (n === 0 ? (read + shown === 0 ? 1 : 0) : equal / n);
  return { precision: share(shown), recall: share(read), f1: read + shown === 0 ? 1 : (2 * equal) / (read + shown), read, shown, equal };
}

/** The text that Stage 2 read on a shot and that no earlier shot has. */
export const textOfShot = (shot: ShotContent): string => shot.lines.map((l) => l.text).join('\n');

/**
 * Code for the page: seeks to every time and collects the text that is visible then. The result has one entry for
 * each `[section, times]`: all text of the section that was visible at one of the times, once, in the order of the
 * page. Speech, states and descriptions are not text of the screen; copies of earlier documents belong to their first shot.
 * Text that nobody could read does not count: otherwise a repair could hide the text to look more like the video.
 */
export const collectText = (shots: { section: number | null; times: number[] }[]): string => `(() => {
  const sections = document.querySelectorAll('section[data-scene]');
  return ${JSON.stringify(shots)}.map(({ section, times }) => {
    if (section === null) return '';
    const nodes = [];
    const walker = document.createTreeWalker(sections[section], NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.data.trim() !== '' && !n.parentElement.closest('.speech,.state,figcaption,[data-seen]')) nodes.push(n);
    const seen = new Set();
    const rgba = (color) => { const v = (color.match(/[\\d.]+/g) ?? []).map(Number); return color.startsWith('rgb') ? [...v, 1].slice(0, 4) : [0, 0, 0, 0]; };
    const readable = (el) => {
      const style = getComputedStyle(el);
      const color = rgba(style.color);
      if (color[3] < 0.3 || parseFloat(style.fontSize) < 6) return false;
      let back = [255, 255, 255];
      for (let e = el; e; e = e.parentElement) {
        const b = rgba(getComputedStyle(e).backgroundColor);
        if (b[3] > 0.5) { back = b; break; }
      }
      return [0, 1, 2].some((i) => Math.abs(color[i] - back[i]) >= 32);
    };
    for (const t of times) {
      window.seek(t);
      for (const n of nodes) {
        if (seen.has(n) || !n.parentElement.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        const { width, height, right, bottom } = range.getBoundingClientRect();
        if (width > 0 && height >= 6 && right + scrollX > 0 && bottom + scrollY > 0 && readable(n.parentElement)) seen.add(n);
      }
    }
    return nodes.filter((n) => seen.has(n)).map((n) => n.data).join('\\n');
  });
})()`;

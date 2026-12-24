import { defaultTreeAdapter as tree, html as spec, parseFragment, serialize, type DefaultTreeAdapterMap } from 'parse5';
import type { ScreenLine, ShotContent, Span } from './project.js';
import { assertValidHtml } from './validator.js';

/**
 * The inside of one shot's <section>. The model does not write the text of the screen. It writes elements with
 * `data-lines="3-9"`, and this module puts the OCR lines with these numbers in, so the text is verbatim, and an
 * answer is short even if the screen is full of code. Without a model, `defaultTemplate()` takes its place.
 */

type Node = DefaultTreeAdapterMap['childNode'];
type Parent = DefaultTreeAdapterMap['parentNode'];
type Element = DefaultTreeAdapterMap['element'];

/** The answer of the model cannot be used. The message is written for the model, which gets one more try. */
export class FragmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FragmentError';
  }
}

const SVG_ELEMENTS = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan']);
const ELEMENTS = new Set([
  'header', 'nav', 'main', 'article', 'section', 'aside', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'div', 'span', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote', 'pre', 'code', 'kbd', 'samp', 'strong', 'em', 'b', 'i', 'small', 'br', 'hr',
  'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'button', 'label', 'figure', 'figcaption', 'img', ...SVG_ELEMENTS
]);
const SVG_ATTRIBUTES = new Set([
  'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'transform',
  'fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'text-anchor', 'font-size'
]);
const ATTRIBUTES = new Set(['data-lines', 'data-t-start', 'data-t-end', 'style', 'alt', 'aria-label', 'colspan', 'rowspan', 'src']);
/** Elements in which lines of text cannot stand directly. */
const NO_TEXT = new Set(['table', 'thead', 'tbody', 'tfoot', 'dl', 'img', 'br', 'hr', 'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);
const TABLE = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr']);
/** Elements in which a <pre> may stand. */
const CODE_PARENTS = new Set(['div', 'main', 'section', 'article', 'aside', 'header', 'footer', 'figure', 'li', 'td', 'blockquote']);
/** Elements that get one child for each line. */
const ITEMS: Record<string, string> = { ul: 'li', ol: 'li', tr: 'td' };

/** Characters of its own words that a model may add to a 2D shot, in <figcaption>, and to a live shot. */
const MAX_CAPTION = 400;
const MAX_LIVE_TEXT = 1500;
const MAX_LABEL = 120;
const MAX_HEADING_LINES = 3;

const attr = (el: Element, name: string): string | undefined => el.attrs.find((a) => a.name === name)?.value;
function setAttr(el: Element, name: string, value: string | null): void {
  el.attrs = el.attrs.filter((a) => a.name !== name);
  if (value !== null) el.attrs.push({ name, value });
}
const element = (tag: string): Element => tree.createElement(tag, spec.NS.HTML, []);
const isElement = (node: Node): node is Element => 'tagName' in node;
const textNode = (value: string): Node => ({ nodeName: '#text', value, parentNode: null });
function append(parent: Parent, ...nodes: Node[]): void {
  for (const node of nodes) {
    // parse5 writes neighboring texts one after the other, so they need not be joined.
    node.parentNode = parent;
    parent.childNodes.push(node);
  }
}

/** Seconds in as few characters as they need. */
export const formatTime = (t: number, digits = 2): string => String(Number(t.toFixed(digits)));

/** `data-t-start` and `data-t-end` where they differ from those of the parent. */
export function timesOf(span: Span, parent: Span): { name: string; value: string }[] {
  const digits = formatTime(span.start, 1) === formatTime(span.end, 1) ? 3 : 1;
  return [
    ...(span.start > parent.start ? [{ name: 'data-t-start', value: formatTime(span.start, digits) }] : []),
    ...(span.end < parent.end ? [{ name: 'data-t-end', value: formatTime(span.end, digits) }] : [])
  ];
}

const same = (a: Span, b: Span): boolean => a.start === b.start && a.end === b.end;

/** The lines as text, one per row. Lines with times of their own are in a <span>. */
function lineNodes(lines: ScreenLine[], parent: Span): Node[] {
  // Indentation that all of them share says nothing.
  const indent = Math.min(...lines.map((l) => l.indent));
  const nodes: Node[] = [];
  for (let i = 0; i < lines.length;) {
    let end = i + 1;
    while (end < lines.length && same(lines[end]!, lines[i]!)) end++;
    const text = lines.slice(i, end).map((l) => ' '.repeat(l.indent - indent) + l.text).join('\n') + (end < lines.length ? '\n' : '');
    const times = timesOf(lines[i]!, parent);
    if (times.length === 0) nodes.push(textNode(text));
    else {
      const span = element('span');
      span.attrs.push(...times);
      append(span, textNode(text));
      nodes.push(span);
    }
    i = end;
  }
  return nodes;
}

/** Numbers such as `1-4 7,9`, counted from 1, as indices. */
function readNumbers(value: string, count: number): number[] {
  const out: number[] = [];
  for (const part of value.split(/[\s,;]+/).filter((p) => p !== '')) {
    const m = /^(\d{1,5})(?:(?:-|–|\.\.)(\d{1,5}))?$/.exec(part);
    if (!m) throw new FragmentError(`data-lines="${value.slice(0, 60)}" is not a list of line numbers such as "1-4,7"`);
    const first = Number(m[1]);
    const last = Number(m[2] ?? m[1]);
    if (first < 1 || last < first || last > count) throw new FragmentError(`data-lines="${value.slice(0, 60)}": the lines go from 1 to ${count}`);
    for (let n = first; n <= last; n++) out.push(n - 1);
  }
  return out;
}

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
const quote = (s: string): string => `"${s.length > 60 ? `${s.slice(0, 60)}…` : s}"`;

/** Indices as numbers that count from 1, such as `1-4,7`. */
function writeNumbers(numbers: readonly number[]): string {
  const ranges: [number, number][] = [];
  for (const n of numbers) {
    const last = ranges.at(-1);
    if (last && last[1] === n - 1) last[1] = n;
    else ranges.push([n, n]);
  }
  return ranges.map(([a, b]) => (a === b ? `${a + 1}` : `${a + 1}-${b + 1}`)).join();
}

/** A table with a cell for each place up to the last one of a row that has text. */
function tableTemplate(lines: readonly ScreenLine[], numbers: readonly number[]): string {
  const cells = new Map<number, Map<number, number[]>>();
  for (const n of numbers) {
    const [row, column] = lines[n]!.cell!;
    const inRow = cells.get(row) ?? new Map<number, number[]>();
    inRow.set(column, [...(inRow.get(column) ?? []), n]);
    cells.set(row, inRow);
  }
  const columns = [...new Set(numbers.map((n) => lines[n]!.cell![1]))].sort((a, b) => a - b);
  return `<table>${[...cells.values()].map((row) => {
    const last = Math.max(...row.keys());
    return `<tr>${columns.filter((c) => c <= last).map((c) => (row.has(c) ? `<td data-lines="${writeNumbers(row.get(c)!)}"></td>` : '<td></td>')).join('')}</tr>`;
  }).join('')}</table>`;
}

/** One element per document, or per picture of a live shot. Tables in it are elements of their own. */
export function defaultTemplate(shot: ShotContent, open: ReadonlySet<number> = new Set(shot.lines.keys())): string {
  return shot.blocks.map((block) => {
    const numbers = Array.from({ length: block.end - block.first }, (_, i) => block.first + i).filter((n) => open.has(n));
    if (numbers.length === 0) return '';
    if (block.kind === 'code') return `<pre><code data-lines="${writeNumbers(numbers)}"></code></pre>`;
    if (block.kind === 'frame') return `<nav data-lines="${writeNumbers(numbers)}"></nav>`;
    const parts: number[][] = [];
    for (const n of numbers) {
      const last = parts.at(-1);
      const [cell, before] = [shot.lines[n]!.cell, last && shot.lines[last.at(-1)!]!.cell];
      // The rows of the next table count from 0 again.
      if (last && (cell && before ? cell[0] >= before[0] : !cell && !before)) last.push(n);
      else parts.push([n]);
    }
    const html = parts.map((part) => (new Set(part.map((n) => shot.lines[n]!.cell?.[1])).size > 1 ? tableTemplate(shot.lines, part) : `<p data-lines="${writeNumbers(part)}"></p>`)).join('');
    return parts.length > 1 ? `<div>${html}</div>` : html; // one element, so that a later shot can refer to it
  }).join('');
}

/** What all cells of a row, or all rows of a table, say about the time is said once. */
function raiseTimes(parent: Parent): void {
  for (const node of parent.childNodes) {
    if (!isElement(node)) continue;
    raiseTimes(node);
    if (!TABLE.has(node.tagName)) continue;
    const parts = node.childNodes.filter(isElement).filter((c) => c.childNodes.length > 0);
    for (const name of ['data-t-start', 'data-t-end']) {
      const value = parts[0] && attr(parts[0], name);
      if (value === undefined || attr(node, name) !== undefined || !parts.every((c) => attr(c, name) === value)) continue;
      for (const c of parts) setAttr(c, name, null);
      node.attrs.push({ name, value });
    }
  }
}

export interface FillOptions {
  /** Documents that later shots refer to; their elements get `data-doc`. */
  referenced: ReadonlySet<number>;
  /** What the numbers in `data-lines` stand for, if not for the lines of the shot: see `Screen.items`. */
  items?: readonly number[][];
}

/**
 * Checks a template and fills in the text. Throws an HtmlValidationError for scripts, handlers and base64, and a
 * FragmentError for everything else that is wrong. Lines and pictures that the template leaves out are added after
 * it, so nothing that was on the screen is lost.
 */
export function fillTemplate(template: string, shot: ShotContent, { referenced, items }: FillOptions): string {
  assertValidHtml(template);
  const root = parseFragment(template);
  const { lines } = shot;
  const live = shot.class === 'live_action';
  const used = new Set<number>();
  const code = new Set(shot.blocks.flatMap((b) => (b.kind === 'code' ? [b.doc] : [])));
  let numbering = items;
  let repeated = 0;
  /** The document whose lines an element has; null if they are from several, or if no later shot refers to it. */
  const docOf = new Map<Parent, number | null>();
  const usedImages = new Set<string>();
  let ownText = 0;

  /** The next line with this text, preferably one that is not on the page yet. */
  const find = (text: string): number | undefined => {
    const all = [...lines.keys()].filter((i) => squash(lines[i]!.text) === text);
    return all.find((i) => !used.has(i)) ?? all[0];
  };

  const put = (el: Element, numbers: number[]): void => {
    const tag = el.tagName;
    const svg = el.namespaceURI === spec.NS.SVG;
    if (NO_TEXT.has(tag)) throw new FragmentError(`<${tag}> cannot have data-lines; put it on the elements inside, such as <td> or <text>`);
    const fresh = [...new Set(numbers)].filter((n) => !used.has(n));
    el.childNodes = [];
    repeated += numbers.length - fresh.length;
    if (/^h[1-6]$/.test(tag) && fresh.length > MAX_HEADING_LINES) throw new FragmentError(`<${tag} data-lines="…"> has ${fresh.length} lines; a heading is one line, and the rest goes in a <p>`);
    if (fresh.length === 0) return;
    if (!/^(?:pre|code)$/.test(tag) && fresh.length > 1 && fresh.some((n) => code.has(lines[n]!.doc))) {
      if (!CODE_PARENTS.has(tag)) throw new FragmentError(`code goes in <pre><code>, not in <${tag}>`);
      // Text beside the code stays text.
      for (const isCode of [false, true]) {
        const some = fresh.filter((n) => code.has(lines[n]!.doc) === isCode);
        if (some.length === 0) continue;
        const inner = element(isCode ? 'code' : 'p');
        put(inner, some);
        if (isCode) {
          const pre = element('pre');
          append(pre, inner);
          append(el, pre);
        } else append(el, inner);
      }
      return;
    }
    fresh.forEach((n) => used.add(n));
    const mine = fresh.map((n) => lines[n]!);
    const span = { start: Math.min(...mine.map((l) => l.start)), end: Math.max(...mine.map((l) => l.end)) };
    setAttr(el, 'data-t-start', null);
    setAttr(el, 'data-t-end', null);
    el.attrs.push(...timesOf(span, shot));
    const docs = new Set(mine.map((l) => l.doc));
    docOf.set(el, docs.size === 1 && referenced.has(mine[0]!.doc) ? mine[0]!.doc : null);
    if (svg) {
      if (!mine.every((l) => same(l, span))) throw new FragmentError(`<${tag} data-lines="…"> in an <svg> takes one line`);
      append(el, textNode(mine.map((l) => l.text).join(' ')));
    } else if (ITEMS[tag] !== undefined) {
      for (const line of mine) {
        const item = element(ITEMS[tag]!);
        item.attrs.push(...timesOf(line, span));
        append(item, textNode(line.text));
        append(el, item);
      }
    } else append(el, ...lineNodes(mine, span));
  };

  /** Text that the model wrote out. It has to be on the screen. */
  const copied = (text: string, svg: boolean): Node[] => {
    const numbers = text.split('\n').map(squash).filter((t) => t !== '').map((t) => {
      const n = find(t);
      if (n === undefined) throw new FragmentError(`the text ${quote(t)} is not a line of the screen; use data-lines, and <figcaption> for a description`);
      return n;
    });
    numbers.forEach((n) => used.add(n));
    if (svg) return [textNode(numbers.map((n) => lines[n]!.text).join(' '))];
    return lineNodes(numbers.map((n) => lines[n]!), shot);
  };

  const visit = (parent: Parent, inCaption: boolean): void => {
    const children = parent.childNodes;
    parent.childNodes = [];
    for (const node of children) {
      if (!isElement(node)) {
        if (node.nodeName !== '#text' || !('value' in node) || node.value.trim() === '') continue; // comments and spaces between elements
        if (live || inCaption) {
          const text = node.value.replace(/\s+/g, ' ');
          ownText += text.length;
          append(parent, textNode(text));
        } else {
          docOf.set(parent, null);
          append(parent, ...copied(node.value, 'namespaceURI' in parent && parent.namespaceURI === spec.NS.SVG));
        }
        continue;
      }
      const tag = node.tagName;
      if (!ELEMENTS.has(tag)) throw new FragmentError(`<${tag}> is not allowed`);
      const svg = SVG_ELEMENTS.has(tag);
      node.attrs = node.attrs.filter((a) => ATTRIBUTES.has(a.name) || (svg && SVG_ATTRIBUTES.has(a.name)));
      for (const { name, value } of node.attrs) {
        if (/url\s*\(|\\|@/i.test(value) && name !== 'alt' && name !== 'aria-label') throw new FragmentError(`url(), @ and \\ are not allowed in ${name}`);
        if ((name === 'style' || name === 'alt' || name === 'aria-label') && value.length > (name === 'alt' && live ? MAX_CAPTION : MAX_LABEL)) throw new FragmentError(`the ${name} of <${tag}> is too long`);
      }
      const from = attr(node, 'data-t-start');
      const to = attr(node, 'data-t-end');
      if (from !== undefined || to !== undefined) {
        const [a, b] = [from, to].map((v, i) => (v === undefined ? (i === 0 ? shot.start : shot.end) : /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN)) as [number, number];
        // The model sees rounded times.
        if (!(a < b && a >= shot.start - 0.1 && b <= shot.end + 0.1)) throw new FragmentError(`data-t-start="${from ?? ''}" data-t-end="${to ?? ''}" is not a time within ${formatTime(shot.start)} to ${formatTime(shot.end)}`);
      }
      if (tag === 'img') {
        const src = (attr(node, 'src') ?? '').replace(/^\.\//, '');
        const image = shot.images.find((i) => i.asset === src);
        if (!image) throw new FragmentError(`there is no picture ${quote(src)}`);
        if (usedImages.has(src)) continue;
        usedImages.add(src);
        node.attrs = [{ name: 'src', value: src }, { name: 'alt', value: attr(node, 'alt') || image.alt }, ...timesOf(image, shot)];
        append(parent, node);
        continue;
      }
      setAttr(node, 'src', null);
      const numbers = attr(node, 'data-lines');
      setAttr(node, 'data-lines', null);
      const hasOwn = (el: Element): boolean => el.childNodes.some((c) => isElement(c) && (attr(c, 'data-lines') !== undefined || hasOwn(c)));
      if (numbers !== undefined && !hasOwn(node)) {
        const read = readNumbers(numbers, numbering?.length ?? lines.length);
        put(node, numbering ? read.flatMap((n) => numbering![n]!) : read);
      }
      else visit(node, inCaption || tag === 'figcaption');
      const isEmpty = node.childNodes.length === 0 && !svg && tag !== 'br' && tag !== 'hr' && tag !== 'td' && tag !== 'th';
      if (!isEmpty) append(parent, node);
    }
  };
  visit(root, false);
  // A few repeated lines are left out without a word. Many mean that the model wrote the same screen again and again.
  if (repeated > 5 && repeated > used.size / 4) throw new FragmentError(`${repeated} line numbers are used more than once; write each part of the screen once, not once for each picture`);
  // Markup is what costs tokens here; the text has to be there anyway.
  const markup = serialize(root).length - [...used].reduce((n, i) => n + lines[i]!.text.length + lines[i]!.indent, 0) - ownText;
  const limit = 1500 + 60 * lines.length;
  if (markup > limit) throw new FragmentError(`there are ${markup} characters of tags and styles; ${limit} is the limit`);
  if (ownText > (live ? MAX_LIVE_TEXT : MAX_CAPTION)) throw new FragmentError(`the description has ${ownText} characters; ${live ? MAX_LIVE_TEXT : MAX_CAPTION} is the limit`);

  // A <section> around everything would only repeat the one that the compiler writes.
  const [only] = root.childNodes;
  if (root.childNodes.length === 1 && only && isElement(only) && only.tagName === 'section' && only.attrs.length === 0) {
    root.childNodes = [];
    append(root, ...only.childNodes);
  }

  const open = new Set([...lines.keys()].filter((n) => !used.has(n)));
  if (open.size > 0) {
    numbering = undefined;
    const rest = parseFragment(defaultTemplate(shot, open));
    visit(rest, false);
    append(root, ...rest.childNodes);
  }
  // `data-doc` goes on the outermost element that has lines of one document only, not on each of its parts.
  const nameDocs = (parent: Parent): { doc: number | null; el: Parent } | null => {
    if (docOf.has(parent)) return { doc: docOf.get(parent)!, el: parent };
    const parts = parent.childNodes.flatMap((c) => (isElement(c) ? nameDocs(c) ?? [] : []));
    // A row outside of its table is no row.
    if (parts.length <= 1) return parts[0] && isElement(parent as Node) && TABLE.has((parent as Element).tagName) ? { doc: parts[0].doc, el: parent } : parts[0] ?? null;
    if (parent !== root && parts.every((p) => p.doc === parts[0]!.doc)) return { doc: parts[0]!.doc, el: parent };
    for (const { doc, el } of parts) if (doc !== null && isElement(el as Node)) setAttr(el as Element, 'data-doc', String(doc));
    return { doc: null, el: parent };
  };
  const whole = nameDocs(root);
  if (whole && whole.doc !== null) setAttr(whole.el as Element, 'data-doc', String(whole.doc));

  for (const image of shot.images) {
    if (usedImages.has(image.asset)) continue;
    const img = element('img');
    img.attrs.push({ name: 'src', value: image.asset }, { name: 'alt', value: image.alt }, ...timesOf(image, shot));
    append(root, img);
  }
  raiseTimes(root);
  const html = serialize(root);
  assertValidHtml(html);
  return html;
}

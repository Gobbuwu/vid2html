import path from 'node:path';
import { parseFragment, serialize, type DefaultTreeAdapterMap } from 'parse5';
import type { SceneIR } from '../ir/schema.js';
import { compactHtml } from './compact.js';
import { formatTime, timesOf } from './fragment.js';
import type { ScreenState, ShotContent, Span } from './project.js';
import type { PagePart } from './repair.js';
import { assertValidHtml } from './validator.js';

/** Puts the shots together to `index.html`. */

const HOW_TO_READ = 'A video as text. data-t-start and data-t-end are seconds of the video; without them, those of the element around it count. p.speech is what is said from then on.';
const HOW_TO_READ_2D = ' In data-scene="2d", other text is the text on the screen, listed once, where it first appears.';
const HOW_TO_READ_SEE = ' data-see="3" means that the element with data-doc="3" from an earlier place is on the screen again.';
const HOW_TO_READ_LIVE = ' In data-scene="live", filmed by a camera, each picture starts a new shot, and what follows it belongs to it.';
const HOW_TO_READ_TEXT = ' Its text was read in the picture.';
const HOW_TO_READ_MODEL = ' Its text, figcaption and alt texts are descriptions by a model.';
const HOW_TO_READ_BOXES = ' In class="state", \u2611 is a ticked box, \u2610 an empty one, \u229f a partly ticked one, and ? one that was not recognized.';
const HOW_TO_READ_BOARDS = ' A picture of a finished board shows everything that was written on it by hand; that text is only in the picture.';
const BOXES: Partial<Record<ScreenState['state'], string>> = { checked: '\u2611', unchecked: '\u2610', mixed: '\u229f' };

const CSS = 'body{margin:0;font:16px sans-serif}section{display:flow-root;white-space:pre-line;min-height:100vh}pre{white-space:pre}.speech{font-style:italic}img{max-width:100%}'
  // Speech has no end times: the next one takes its place.
  + '.speech:has(~.speech[data-active]){display:none}';
/** In a timeline, only the shots have times, on their first picture: hides what is before the present shot, and after it. */
const CSS_TIMELINE = '.shots>:has(~img[data-active]),.shots>img[hidden]~*{display:none}';

const escapeText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s: string): string => escapeText(s).replace(/"/g, '&quot;');

const isLink = (input: string): boolean => /^https?:\/\//i.test(input);

export function videoTitle({ title, input }: SceneIR['source']): string {
  if (title) return title;
  return isLink(input) ? 'Video' : path.win32.parse(input).name;
}

const timesText = (span: Span, parent: Span): string => timesOf(span, parent).map(({ name, value }) => ` ${name}="${value}"`).join('');

/** What is ticked and what is selected. The compiler writes it, like the speech, so no answer of a model can change it. */
export function statesHtml(shot: ShotContent): string[] {
  const out: string[] = [];
  const boxes = new Map<string, ScreenState[]>();
  for (const s of shot.states) {
    if (!BOXES[s.state]) continue;
    const key = `${s.column === undefined ? 'list' : 'table'} ${s.start} ${s.end}`;
    boxes.set(key, [...(boxes.get(key) ?? []), s]);
  }
  for (const [key, some] of boxes) {
    const times = timesText(some[0]!, shot);
    if (key.startsWith('list')) {
      out.push(`<p class="state"${times}>${some.map((s) => `${BOXES[s.state]} ${escapeText(s.label)}`).join('\n')}</p>`);
      continue;
    }
    const left = new Map<string, number>();
    for (const { column, x } of some) left.set(column!, Math.min(x, left.get(column!) ?? Infinity));
    const columns = [...left.keys()].sort((a, b) => left.get(a)! - left.get(b)!);
    const rows: { label: string; cells: Map<string, string> }[] = [];
    for (const s of some) {
      // Two rows can have the same name.
      let row = rows.find((r) => r.label === s.label && !r.cells.has(s.column!));
      if (!row) rows.push(row = { label: s.label, cells: new Map() });
      row.cells.set(s.column!, BOXES[s.state]!);
    }
    // The end tags of cells and rows are optional in HTML, and would be half of the tokens.
    out.push(`<table class="state"${times}><tr><td>${columns.map((c) => `<th>${escapeText(c)}`).join('')}${
      rows.map((r) => `\n<tr><th>${escapeText(r.label)}${columns.map((c) => `<td>${r.cells.get(c) ?? '?'}`).join('')}`).join('')}</table>`);
  }
  for (const [state, name] of [['selected', 'Selected'], ['highlighted', 'Highlighted']] as const) {
    for (const s of shot.states.filter((s) => s.state === state).sort((a, b) => a.start - b.start)) out.push(`<p class="state"${timesText(s, shot)}>${name}: ${escapeText(s.label)}</p>`);
  }
  return out;
}

/** Speech that starts this soon after its shot needs no time of its own. */
const SOON = 0.5;

function speechHtml(shot: ShotContent): string[] {
  return shot.speech.map(({ start, text }) => {
    const time = start - shot.start < SOON ? '' : ` data-t-start="${formatTime(start, 1)}"`;
    return `<p class="speech"${time}>${escapeText(text)}</p>`;
  });
}

const seeAttribute = ({ again }: ShotContent): string => (again.length > 0 ? ` data-see="${again.join(' ')}"` : '');

/** The section of one shot. `content` is a checked fragment, `style` checked CSS declarations. */
export function sectionHtml({ shot, content, style }: PagePart): string {
  return compactHtml(`<section data-scene="${shot.class === 'live_action' ? 'live' : '2d'}" data-t-start="${formatTime(shot.start)}" data-t-end="${formatTime(shot.end)}"${seeAttribute(shot)}${style === '' ? '' : ` style="${escapeAttr(style)}"`}>\n${
    [content, ...statesHtml(shot), ...speechHtml(shot)].filter((s) => s !== '').join('\n')}\n</section>`);
}

type Element = DefaultTreeAdapterMap['element'];
const isImage = (node: DefaultTreeAdapterMap['childNode']): node is Element => 'tagName' in node && node.tagName === 'img';

/**
 * One shot of a timeline: its picture, and then what belongs to it. Null for a shot that does not fit in one, because
 * its text and its pictures change at different times.
 */
function timelineEntry({ shot, content }: PagePart, first: boolean): string | null {
  if (shot.class !== 'live_action') return null;
  const root = parseFragment(content);
  const images = root.childNodes.filter(isImage);
  if (images.length === 0 || (images.length > 1 && (images.length < root.childNodes.length || shot.again.length > 0))) return null;
  images.forEach((img, i) => {
    img.attrs = img.attrs.filter((a) => a.name !== 'data-t-end'); // the next picture takes its place
    if (i === 0) img.attrs = [...img.attrs.filter((a) => a.name !== 'data-t-start'), ...(first ? [] : [{ name: 'data-t-start', value: formatTime(shot.start, 1) }])];
  });
  root.childNodes = [...images, ...root.childNodes.filter((n) => !isImage(n))];
  return [serialize(root), ...(shot.again.length > 0 ? [`<p${seeAttribute(shot)}></p>`] : []), ...speechHtml(shot)].join('');
}

/** Nothing on the screen was recognized, and nothing is said. */
const isEmpty = ({ shot, content }: PagePart): boolean => content === '' && shot.again.length === 0 && shot.states.length === 0 && shot.speech.length === 0;

/** The parts of the page. `shots` are the indices of those in it. */
export interface PageSection { shots: number[]; html: string }

/**
 * A section for each 2D shot, and one for each row of live shots. In a video with fast cuts, the tags of a section
 * for each live shot cost more than what is in it. A shot without any content has no section, except at the end of the
 * video: there the last screen with content would stay.
 */
export function pageSections(parts: readonly PagePart[]): PageSection[] {
  const out: PageSection[] = [];
  let row: { parts: PagePart[]; html: string[] } | null = null;
  const finish = (): void => {
    if (!row) return;
    const [from, to] = [row.parts[0]!.shot, row.parts.at(-1)!.shot];
    out.push({
      shots: row.parts.map((p) => p.shot.index),
      html: compactHtml(`<section class="shots" data-scene="live" data-t-start="${formatTime(from.start)}" data-t-end="${formatTime(to.end)}">\n${row.html.join('\n')}\n</section>`)
    });
    row = null;
  };
  for (const part of parts) {
    if (isEmpty(part) && part !== parts.at(-1)) {
      finish();
      continue;
    }
    const entry = timelineEntry(part, row === null);
    if (entry === null) {
      finish();
      out.push({ shots: [part.shot.index], html: sectionHtml(part) });
      continue;
    }
    row ??= { parts: [], html: [] };
    row.parts.push(part);
    row.html.push(entry);
  }
  finish();
  return out;
}

export interface PageOptions {
  /** A model described the live shots. */
  described?: boolean;
}

export function pageHtml(ir: SceneIR, sections: string[], { described = false }: PageOptions = {}): string {
  const title = videoTitle(ir.source);
  const language = ir.transcript?.language;
  const body = sections.join('\n');
  const howToRead = [
    [true, HOW_TO_READ], [body.includes('data-scene=2d'), HOW_TO_READ_2D], [body.includes(' data-see='), HOW_TO_READ_SEE],
    [body.includes('data-scene=live'), HOW_TO_READ_LIVE + (described ? HOW_TO_READ_MODEL : HOW_TO_READ_TEXT)],
    [ir.states.some((s) => BOXES[s.state]), HOW_TO_READ_BOXES], [ir.shots.some((s) => s.boards.length > 0), HOW_TO_READ_BOARDS]
  ].flatMap(([is, text]) => (is ? [text] : [])).join('');
  // The speech itself is in the sections. A second copy here would double what it costs to read.
  const about = JSON.stringify({
    '@context': 'https://schema.org', '@type': 'VideoObject', name: title, duration: `PT${formatTime(ir.video.duration, 1)}S`,
    ...(language === undefined ? {} : { inLanguage: language }), ...(isLink(ir.source.input) ? { url: ir.source.input } : {})
  }).replace(/</g, '\\u003c');
  const html = `<!doctype html>
<html${language === undefined ? '' : ` lang="${language}"`}><head><meta charset="utf-8"><title>${escapeText(title)}</title>
<meta name="description" content="${escapeAttr(howToRead)}">
<style>${CSS}${body.includes('class=shots') ? CSS_TIMELINE : ''}</style>
<script type="application/ld+json" id="transcript">${about}</script>
<script src="./seek-runtime.js"></script></head><body>
${body}
</body></html>
`;
  assertValidHtml(html, { allowCompilerScripts: true });
  return html;
}

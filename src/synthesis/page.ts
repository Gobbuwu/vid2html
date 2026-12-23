import path from 'node:path';
import type { SceneIR } from '../ir/schema.js';
import { formatTime, timesOf } from './fragment.js';
import type { ScreenState, ShotContent, Span } from './project.js';
import { assertValidHtml } from './validator.js';

/** Puts the shots together to `index.html`. */

const HOW_TO_READ = 'A video as text. Each section is one shot; data-t-start and data-t-end are seconds of the video. '
  + 'p.speech is what is said. In a section with data-scene="2d", other text is the text on the screen, listed once, where it first appears; '
  + 'data-see="3" means that the screen shows the element with data-doc="3" from an earlier section again. '
  + 'figcaption, alt texts and the text of data-scene="live" are descriptions by a model.';

const HOW_TO_READ_BOXES = ' In class="state", \u2611 is a ticked box, \u2610 an empty one, \u229f a partly ticked one, and ? one that was not recognized.';
const HOW_TO_READ_BOARDS = ' A picture of a finished board shows everything that was written on it by hand; that text is only in the picture.';
const BOXES: Partial<Record<ScreenState['state'], string>> = { checked: '\u2611', unchecked: '\u2610', mixed: '\u229f' };

const CSS = 'body{margin:0;font:16px sans-serif}section{display:flow-root;white-space:pre-line;min-height:100vh}pre{white-space:pre}.speech{font-style:italic}img{max-width:100%}';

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

/** The section of one shot. `content` is a checked fragment, `style` checked CSS declarations. */
export function sectionHtml(shot: ShotContent, content: string, style = ''): string {
  const speech = shot.speech.map((s) => `<p class="speech"${timesText(s, shot)}>${escapeText(s.text)}</p>`);
  const see = shot.again.length > 0 ? ` data-see="${shot.again.join(' ')}"` : '';
  return `<section data-scene="${shot.class === 'live_action' ? 'live' : '2d'}" data-t-start="${formatTime(shot.start)}" data-t-end="${formatTime(shot.end)}"${see}${style === '' ? '' : ` style="${escapeAttr(style)}"`}>\n${
    [content, ...statesHtml(shot), ...speech].filter((s) => s !== '').join('\n')}\n</section>`;
}

export function pageHtml(ir: SceneIR, sections: string[]): string {
  const title = videoTitle(ir.source);
  const language = ir.transcript?.language;
  // The speech itself is in the sections. A second copy here would double what it costs to read.
  const about = JSON.stringify({
    '@context': 'https://schema.org', '@type': 'VideoObject', name: title, duration: `PT${formatTime(ir.video.duration, 1)}S`,
    ...(language === undefined ? {} : { inLanguage: language }), ...(isLink(ir.source.input) ? { url: ir.source.input } : {})
  }).replace(/</g, '\\u003c');
  const html = `<!doctype html>
<html${language === undefined ? '' : ` lang="${language}"`}><head><meta charset="utf-8"><title>${escapeText(title)}</title>
<meta name="description" content="${escapeAttr(HOW_TO_READ + (ir.states.some((s) => BOXES[s.state]) ? HOW_TO_READ_BOXES : '') + (ir.shots.some((s) => s.boards.length > 0) ? HOW_TO_READ_BOARDS : ''))}">
<style>${CSS}</style>
<script type="application/ld+json" id="transcript">${about}</script>
<script src="./seek-runtime.js"></script></head><body>
${sections.join('\n')}
</body></html>
`;
  assertValidHtml(html, { allowCompilerScripts: true });
  return html;
}

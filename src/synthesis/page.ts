import path from 'node:path';
import type { SceneIR } from '../ir/schema.js';
import { formatTime, timesOf } from './fragment.js';
import type { ShotContent } from './project.js';
import { assertValidHtml } from './validator.js';

/** Puts the shots together to `index.html`. */

const HOW_TO_READ = 'A video as text. Each section is one shot; data-t-start and data-t-end are seconds of the video. '
  + 'p.speech is what is said. In a section with data-scene="2d", other text is the text on the screen, listed once, where it first appears; '
  + 'data-see="3" means that the screen shows the element with data-doc="3" from an earlier section again. '
  + 'figcaption, alt texts and the text of data-scene="live" are descriptions by a model.';

const CSS = 'body{margin:0;font:16px sans-serif}section{display:flow-root;white-space:pre-line;min-height:100vh}pre{white-space:pre}.speech{font-style:italic}img{max-width:100%}';

const escapeText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s: string): string => escapeText(s).replace(/"/g, '&quot;');

const isLink = (input: string): boolean => /^https?:\/\//i.test(input);

export function videoTitle({ title, input }: SceneIR['source']): string {
  if (title) return title;
  return isLink(input) ? 'Video' : path.win32.parse(input).name;
}

/** The section of one shot. `content` is a checked fragment, `style` checked CSS declarations. */
export function sectionHtml(shot: ShotContent, content: string, style = ''): string {
  const speech = shot.speech.map((s) => {
    const times = timesOf(s, shot).map(({ name, value }) => ` ${name}="${value}"`).join('');
    return `<p class="speech"${times}>${escapeText(s.text)}</p>`;
  });
  const see = shot.again.length > 0 ? ` data-see="${shot.again.join(' ')}"` : '';
  return `<section data-scene="${shot.class === 'live_action' ? 'live' : '2d'}" data-t-start="${formatTime(shot.start)}" data-t-end="${formatTime(shot.end)}"${see}${style === '' ? '' : ` style="${escapeAttr(style)}"`}>\n${
    [content, ...speech].filter((s) => s !== '').join('\n')}\n</section>`;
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
<meta name="description" content="${escapeAttr(HOW_TO_READ)}">
<style>${CSS}</style>
<script type="application/ld+json" id="transcript">${about}</script>
<script src="./seek-runtime.js"></script></head><body>
${sections.join('\n')}
</body></html>
`;
  assertValidHtml(html, { allowCompilerScripts: true });
  return html;
}

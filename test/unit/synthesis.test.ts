import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { parseSceneIR, type SceneIR } from '../../src/ir/schema.js';
import { assetsOf } from '../../src/synthesis/bundle.js';
import { compactHtml } from '../../src/synthesis/compact.js';
import { fillTemplate } from '../../src/synthesis/fragment.js';
import { projectScenes } from '../../src/synthesis/project.js';
import { buildPrompt } from '../../src/synthesis/prompts.js';
import { shotsForModel, synthesize } from '../../src/synthesis/synthesize.js';
import { estimateTokens, MAX_TOKENS_PER_MINUTE } from '../../src/synthesis/tokens.js';
import { validateHtml } from '../../src/synthesis/validator.js';
import { VlmError, type ChatMessage, type Vlm } from '../../src/synthesis/vlm.js';
import { sampleIR } from './scene-sample.js';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const GOOD_2D = '<nav data-lines="1"></nav><main><pre><code data-lines="2-5"></code></pre><table><tr data-lines="6-7"></tr></table></main>';
/** The same by the numbers of the first screen, on which the code is one item. */
const GOOD_SCREEN = '<nav data-lines="1"></nav><main><pre><code data-lines="2"></code></pre></main>';
const GOOD_LIVE = '<p>A person at a desk.</p><img src="assets/keyframe-0001.webp" alt="A desk">';

/** A model that gives these answers one after the other, and then the last one again. */
function mockVlm(...answers: string[]): Vlm & { asked: ChatMessage[][] } {
  const asked: ChatMessage[][] = [];
  return { asked, chat: async (messages) => (asked.push(messages), { text: answers[Math.min(asked.length, answers.length) - 1]!, complete: true }) };
}
const only = (ir: SceneIR, shot: number) => projectScenes(ir)[shot]!;
const fill = (template: string, shot = 1): string => fillTemplate(template, only(sampleIR(), shot), { referenced: new Set([0, 1]) });
const words = (s: string): string => s.replace(/\s+/g, ' ');

/** What the page shows at a time, without what is said. */
async function player(html: string): Promise<(t: number) => string> {
  const { default: fs } = await import('node:fs');
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  dom.window.eval(fs.readFileSync(new URL('../../src/runtime/seek-runtime.js', import.meta.url), 'utf8'));
  return (t) => {
    (dom.window as unknown as { seek(t: number): void }).seek(t);
    const { document } = dom.window;
    const gone = new Set([...document.querySelectorAll('[hidden],.speech')]);
    for (const e of document.querySelectorAll('.shots>*')) if (dom.window.getComputedStyle(e).display === 'none') gone.add(e);
    const copy = document.body.cloneNode(true) as HTMLElement;
    const [all, copies] = [[...document.body.querySelectorAll('*')], [...copy.querySelectorAll('*')]];
    all.forEach((e, i) => { if (gone.has(e)) copies[i]!.remove(); });
    copy.querySelectorAll('img').forEach((i) => i.replaceWith(`[${/[^/]*(?=\.webp)/.exec(i.src)?.[0]}]`));
    return words(copy.textContent!).trim();
  };
}

it('the sample is a correct scene-ir.json', () => {
  expect(parseSceneIR(JSON.stringify(sampleIR()))).toEqual(sampleIR());
});

describe('projectScenes', () => {
  it('puts each line in the shot that shows it first, and only names the document after that', () => {
    const shots = projectScenes(sampleIR());
    expect(shots.map((s) => s.lines.map((l) => l.text.slice(0, 14)))).toEqual([
      [], ['File Edit View', 'function can(u', 'return "<scrip', 'return user.ro', '}', 'Role', 'Rights'], ['export default']
    ]);
    expect(shots.map((s) => s.again)).toEqual([[], [], [0, 1]]);
  });

  it('gives lines the time in which they exist, and documents the time in which they are shown', () => {
    const { lines } = only(sampleIR(), 1);
    expect(lines.map((l) => [l.start, l.end])).toEqual([[10, 20], [10, 30], [10, 20], [20, 30], [10, 30], [30, 40], [30, 40]]);
  });

  it('describes the moment that shows most, with the code of a file as one item', () => {
    expect(projectScenes(sampleIR()).map((s) => s.screen)).toEqual([null, { keyframe: 2, items: [[0], [1, 2, 3, 4]] }, { keyframe: 5, items: [[0]] }]);
  });

  it('keeps a sentence in the shot in which it begins', () => {
    expect(projectScenes(sampleIR()).map((s) => s.speech)).toEqual([
      [{ start: 0.5, end: 10.9, text: 'Hello there. Now the code.' }], [{ start: 12, end: 14, text: 'It is short.' }], [{ start: 42, end: 50, text: 'Bye.' }]
    ]);
  });

  it('loses no speech if the words are spelled differently from the text', () => {
    const ir = sampleIR();
    ir.transcript!.segments[0]!.words[3] = ['teh', 9.9, 10.1];
    expect(projectScenes(ir).flatMap((s) => s.speech).map((s) => s.text).join(' ')).toBe('Hello there. Now the code. It is short. Bye.');
  });

  it('lists a picture once', () => {
    expect(projectScenes(sampleIR()).map((s) => s.images.map((i) => [i.asset, i.start, i.end]))).toEqual([
      [['assets/keyframe-0001.webp', 0, 5], ['assets/keyframe-0002.webp', 5, 10]], [['assets/inset-0001.webp', 10, 40]], []
    ]);
  });

  it('works without shots, text and sound', () => {
    expect(projectScenes({ ...sampleIR(), shots: [], keyframes: [], documents: [], elements: [], motions: [] })).toEqual([]);
    expect(projectScenes({ ...sampleIR(), transcript: null }).flatMap((s) => s.speech)).toEqual([]);
  });
});

describe('fillTemplate', () => {
  it('puts the verbatim text in, with its indentation and times', () => {
    expect(fill(GOOD_2D)).toBe('<nav data-t-end="20" data-doc="0">File Edit View</nav><main><pre><code data-t-end="30" data-doc="1">function can(user) {\n'
      + '<span data-t-end="20">  return "&lt;script&gt;alert(1)&lt;/script&gt;" &amp;&amp; user.a &lt; 3\n</span><span data-t-start="20">  return user.role === "admin"\n</span>}</code></pre>'
      + '<table data-t-start="30"><tbody><tr><td>Role</td><td>Rights</td></tr></tbody></table></main><img src="assets/inset-0001.webp" alt="camera picture in the corner">');
  });

  it('adds the lines that the model left out, and takes no line twice', () => {
    const html = fill('<h1 data-lines="6"></h1><p data-lines="6,1"></p>');
    expect(html).toContain('<h1 data-t-start="30">Role</h1>');
    for (const { text } of only(sampleIR(), 1).lines) {
      const count = new JSDOM(html).window.document.body.textContent!.split(text).length - 1;
      expect([text, count]).toEqual([text, 1]);
    }
  });

  it('takes text that the model copied exactly, and refuses text that is not on the screen', () => {
    expect(fill('<h1>Role</h1>')).toContain('<h1><span data-t-start="30">Role</span></h1>');
    expect(() => fill('<h1>Roles</h1>')).toThrow(/"Roles" is not a line/);
    expect(fill('<figure><figcaption>A table of roles.</figcaption></figure>')).toContain('<figcaption>A table of roles.</figcaption>');
    expect(() => fill(`<figcaption>${'long '.repeat(100)}</figcaption>`)).toThrow(/description/);
  });

  it.each([
    ['<p data-lines="0"></p>', /from 1 to 7/], ['<p data-lines="3-99"></p>', /from 1 to 7/], ['<p data-lines="all"></p>', /line numbers/],
    ['<table data-lines="1"></table>', /cannot have data-lines/], ['<style>p{color:red}</style>', /<style> is not allowed/], ['<a href="https://x.test">Role</a>', /<a> is not allowed/],
    ['<div style="background:url(https://x.test/a.png)"></div>', /url\(\)/], ['<img src="https://x.test/a.png" alt="">', /no picture/], ['<img src="assets/icon-0001.webp" alt="">', /no picture/],
    ['<p data-t-start="soon"></p>', /not a time/], ['<p data-t-start="5"></p>', /not a time/], ['<p data-t-start="30" data-t-end="20"></p>', /not a time/],
    ['<hr style="color:red">'.repeat(100), /characters of tags/]
  ])('refuses %.60s', (template, message) => {
    expect(() => fill(template)).toThrow(message);
  });

  it('names a document once, on the element that has all of it', () => {
    expect(fill('<section><h2 data-lines="2"></h2><div><pre><code data-lines="3-5"></code></pre></div></section><p data-lines="6,7"></p>'))
      .toMatch(/^<section data-doc="1"><h2 data-t-end="30">function can\(user\) {<\/h2><div><pre><code data-t-end="30">/);
    expect(fill('<main><p data-lines="1"></p><pre><code data-lines="2-5"></code></pre></main>'))
      .toMatch(/^<main><p data-t-end="20" data-doc="0">File Edit View<\/p><pre><code data-t-end="30" data-doc="1">/);
  });

  it('puts code in <pre><code> even if the model does not', () => {
    expect(fill('<div data-lines="1-5"></div>')).toContain('<div><p data-t-end="20" data-doc="0">File Edit View</p><pre><code data-t-end="30" data-doc="1">function can');
    expect(() => fill('<p data-lines="2-5"></p>')).toThrow(/code goes in <pre><code>/);
  });

  it('refuses the mistakes that a real model made: long headings, and the same screen once for each picture', () => {
    expect(() => fill('<h3 data-lines="1-5"></h3>')).toThrow(/a heading is one line/);
    expect(() => fill('<div data-lines="1-7"></div>'.repeat(2))).toThrow(/7 line numbers are used more than once/);
    expect(fill('<div data-lines="1-7"></div><h1 data-lines="6"></h1>')).not.toContain('<h1');
  });

  it('drops attributes and comments that have no use', () => {
    expect(fill('<!-- x --><h2 class="a" id="b" tabindex="1" data-lines="6"></h2>')).toContain('<h2 data-t-start="30">Role</h2>');
  });

  it('gives an <svg> its text', () => {
    expect(fill('<svg viewBox="0 0 9 9" onfoo-x><rect width="9" height="9"/><text x="1" y="2" data-lines="6"></text></svg>'.replace(' onfoo-x', '')))
      .toContain('<svg viewBox="0 0 9 9"><rect width="9" height="9"></rect><text x="1" y="2" data-t-start="30">Role</text></svg>');
  });
});

describe('synthesize', () => {
  it('uses the answers of the model', async () => {
    const vlm = mockVlm(GOOD_LIVE, GOOD_SCREEN);
    const { html, shots } = await synthesize(sampleIR(), { vlm });
    // The third shot shows one text only, so there is nothing to ask.
    expect(shots).toEqual([0, 1, 2].map((shot) => ({ shot, by: shot < 2 ? 'model' : 'template', refused: [] })));
    expect(vlm.asked).toHaveLength(2);
    expect(html).toContain('<section data-scene=live data-t-start=0 data-t-end=10>\n<p>A person at a desk.</p><img src=assets/keyframe-0001.webp alt="A desk" data-t-end=5><img src=assets/keyframe-0002.webp data-t-start=5>\n<p class=speech data-t-start=0.5>Hello there. Now the code.\n</section>');
    expect(html).toContain('<section data-scene=2d data-t-start=40 data-t-end=60 data-see="0 1">');
    expect(html).toContain('<main><pre><code data-t-end=30 data-doc=1>function can(user) {\n<span data-t-end=20>  return');
    expect(html).toContain('<p data-t-start=30>Role\nRights');
  });

  it.each<[string, string, RegExp]>([
    ['a script', `${GOOD_2D}<script>alert(1)</script>`, /<script>/],
    ['the script of the compiler', `${GOOD_2D}<script src="./seek-runtime.js"></script>`, /<script>/],
    ['a script in an <svg>', `${GOOD_2D}<svg><script>alert(1)</script></svg>`, /<script>/],
    ['an event handler', '<nav onclick="alert(1)" data-lines="1"></nav>', /event handler/],
    ['a base64 picture', `${GOOD_2D}<img src="${PNG}" alt="">`, /data: URI/],
    ['base64 in a style', `<div style="background:url(${PNG})">${GOOD_2D}</div>`, /data: URI/],
    ['a script link', '<button formaction="javascript:alert(1)" data-lines="1"></button>', /script URL/]
  ])('refuses %s, asks once more, and then does without the model', async (_, bad, reason) => {
    const vlm = mockVlm(bad);
    const { html, shots } = await synthesize(sampleIR(), { vlm });
    expect(shots[2]!.refused).toEqual([]);
    for (const s of shots.slice(0, 2)) {
      expect(s.by).toBe('template');
      expect(s.refused).toHaveLength(2);
      expect(s.refused[0]).toMatch(reason);
    }
    expect(vlm.asked).toHaveLength(4);
    expect(vlm.asked[1]!.at(-1)!.text).toMatch(reason);
    expect(validateHtml(html, { allowCompilerScripts: true }).ok).toBe(true);
    expect(html).not.toContain('base64');
    expect(html).not.toContain('<script>');
    expect(html).toContain('return user.role === "admin"');
  });

  it('takes the second answer if that one is good', async () => {
    const vlm = mockVlm(GOOD_LIVE, `${GOOD_SCREEN}<script>x</script>`, GOOD_SCREEN);
    const { shots } = await synthesize(sampleIR(), { vlm });
    expect(shots.map((s) => [s.by, s.refused.length])).toEqual([['model', 0], ['model', 1], ['template', 0]]);
  });

  it('refuses an answer that was cut off', async () => {
    const { shots } = await synthesize(sampleIR(), { vlm: { chat: async () => ({ text: '<p>A desk', complete: false }) } });
    expect(shots.map((s) => s.refused[0])).toEqual(['it is too long and was cut off', 'it is too long and was cut off', undefined]);
  });

  it('passes on that the server is gone', async () => {
    await expect(synthesize(sampleIR(), { vlm: { chat: async () => { throw new Error('gone'); } } })).rejects.toThrow('gone');
  });

  it('refuses a partial scene-ir.json', async () => {
    await expect(synthesize({ ...sampleIR(), partial: true })).rejects.toThrow(/only some keyframes/);
  });

  it.each([['with', true], ['without']])('has all text once, and no positions or word times, %s a model', async (_, model?) => {
    const ir = sampleIR();
    const { html } = await synthesize(ir, model ? { vlm: mockVlm(GOOD_LIVE, GOOD_SCREEN) } : {});
    const text = words(new JSDOM(html).window.document.body.textContent!);
    for (const { text: line } of [...ir.documents.flatMap((d) => d.lines), { text: 'Hello there. Now the code.' }, { text: 'It is short.' }, { text: 'Bye.' }]) {
      expect(text.split(words(line)).length - 1, line).toBe(1);
    }
    expect(html).not.toMatch(/351|1152|0\.82|0\.42|A guessed caption|icon-0001|9\.9|C:\\/);
    expect(html).toContain('<title>talk &amp; more</title>');
  });

  it('stays small for a long video with much text', async () => {
    const ir = longIR();
    const { html, tokens, tokensPerMinute } = await synthesize(ir);
    const text = ir.documents.flatMap((d) => d.lines.map((l) => l.text)).join('\n') + ir.transcript!.segments.map((s) => s.text).join('\n');
    expect(JSON.stringify(ir).length).toBeGreaterThan(3 * html.length);
    expect(tokens).toBeLessThan(1.25 * estimateTokens(text) + 500);
    expect(tokensPerMinute).toBeLessThan(MAX_TOKENS_PER_MINUTE / 2);
  });

  it('works with seek(): the page shows what the screen showed', async () => {
    const { html } = await synthesize(sampleIR(), { vlm: mockVlm(GOOD_LIVE, GOOD_SCREEN) });
    const at = await player(html);
    expect(at(3)).toBe('A person at a desk.[keyframe-0001]');
    expect(at(15)).toBe('File Edit Viewfunction can(user) { return "<script>alert(1)</script>" && user.a < 3 }[inset-0001]');
    expect(at(25)).toBe('function can(user) { return user.role === "admin" }[inset-0001]');
    expect(at(35)).toBe('Role Rights[inset-0001]');
    expect(at(60)).toBe('File Edit Viewfunction can(user) { return user.role === "admin" } export default can'); // the editor again, and a new line
  });
});

describe('ticked boxes and selected items', () => {
  type State = SceneIR['states'][number];
  const box: State['box'] = [0, 0, 20, 20];
  const cell = (state: State['state'], label: string, column: string, x: number, keyframes = [2, 3, 4]): State => ({ state, label, column, box: [x, 0, 20, 20], keyframes });
  const statesIn = async (states: State[], vlm?: Vlm): Promise<string[]> => {
    const { html } = await synthesize({ ...sampleIR(), states }, vlm ? { vlm } : {});
    expect(validateHtml(html, { allowCompilerScripts: true }).violations).toEqual([]);
    return [...new JSDOM(html).window.document.querySelectorAll('.state')].map((e) => e.outerHTML.replace(/\n(?=<\/p>)/, ''));
  };

  it('are a table with a mark in each cell, and ? where none was recognized', async () => {
    const got = await statesIn([cell('mixed', 'Edit', 'Admin', 300), cell('checked', 'Edit', 'Viewer <b>', 100), cell('unchecked', 'Delete', 'Viewer <b>', 100)]);
    expect(got).toHaveLength(1);
    const { document } = new JSDOM(got[0]).window;
    expect([...document.querySelectorAll('tr')].map((r) => [...r.children].map((c) => c.textContent!.trim()))).toEqual([['', 'Viewer <b>', 'Admin'], ['Edit', '☑', '⊟'], ['Delete', '☐', '?']]);
    expect(document.querySelector('table')!.attributes).toHaveLength(1); // for the whole shot, so without times
  });

  it('have the times at which they were seen', async () => {
    const got = await statesIn([
      { state: 'selected', label: 'ABAC', box, keyframes: [2, 4] }, { state: 'selected', label: '<script>x</script>', box, keyframes: [3] }, { state: 'highlighted', label: 'Boards', box, keyframes: [2, 3, 4, 5] },
      { state: 'checked', label: 'Tests', box, keyframes: [2, 4] }, { state: 'unchecked', label: 'Deploy', box, keyframes: [2] }, { state: 'checked', label: 'Deploy', box, keyframes: [4] }
    ]);
    expect(got).toEqual([
      '<p class="state">☑ Tests</p>', // not recognized once in between
      '<p class="state" data-t-end="20">☐ Deploy</p>', // it changed somewhere in between
      '<p class="state" data-t-start="30">☑ Deploy</p>',
      '<p class="state" data-t-end="20">Selected: ABAC</p>', '<p class="state" data-t-start="20" data-t-end="30">Selected: &lt;script&gt;x&lt;/script&gt;</p>', '<p class="state" data-t-start="30">Selected: ABAC</p>',
      '<p class="state">Highlighted: Boards</p>', '<p class="state">Highlighted: Boards</p>'
    ]);
  });

  it('do not depend on the model, and cost nothing where there are none', async () => {
    const states: State[] = [{ state: 'selected', label: 'ABAC', box, keyframes: [2] }];
    expect(await statesIn(states, mockVlm(GOOD_LIVE, GOOD_SCREEN))).toEqual(await statesIn(states));
    const { html } = await synthesize(sampleIR());
    expect(html).not.toMatch(/class="?state|☑/);
  });
});

describe('a board that someone writes on', () => {
  const withBoards = (): SceneIR => {
    const ir = sampleIR();
    ir.shots[1]!.insets[0]!.asset = null;
    ir.shots[1]!.boards = [{ start: 10, end: 25, keyframe: 3, asset: 'assets/board-0001.webp' }, { start: 25, end: 40, keyframe: 4, asset: 'assets/board-0002.webp' }];
    return ir;
  };

  it('is on the page as one picture for each time it was finished, with its time', async () => {
    const { html } = await synthesize(withBoards(), { vlm: null });
    const images = [...new JSDOM(html).window.document.querySelectorAll('section:nth-of-type(2) img')];
    expect(images.map((i) => [i.getAttribute('src'), i.getAttribute('data-t-start'), i.getAttribute('data-t-end')])).toEqual([['assets/board-0001.webp', null, '25'], ['assets/board-0002.webp', '25', null]]);
    expect(images.every((i) => /board/.test(i.getAttribute('alt')!))).toBe(true);
    expect(assetsOf(withBoards())).toEqual(expect.arrayContaining(['assets/board-0001.webp', 'assets/board-0002.webp']));
  });

  it('is explained at the top of the page, only if there is one', async () => {
    expect((await synthesize(withBoards(), { vlm: null })).html).toMatch(/finished board shows/);
    expect((await synthesize(sampleIR(), { vlm: null })).html).not.toMatch(/finished board/);
  });
});

describe('the shots for the model', () => {
  it('are live action and diagrams that have something to arrange', () => {
    const ir = sampleIR();
    expect([...shotsForModel(ir)]).toEqual([0]);
    ir.shots[1]!.diagram = ir.shots[2]!.diagram = true;
    expect([...shotsForModel(ir)]).toEqual([0, 1]); // one text alone in the third
  });

  it('get the template once the server is lost, unless it wants another key', async () => {
    const failing = (error: VlmError): Vlm & { count: number } => ({ count: 0, async chat() { this.count++; throw error; } });
    const lost: string[] = [];
    const vlm = failing(new VlmError('off'));
    const { html, shots } = await synthesize(sampleIR(), { vlm, onLost: (e) => lost.push(e.message) });
    expect([lost, vlm.count, shots.map((s) => s.by)]).toEqual([['off'], 1, ['template', 'template', 'template']]);
    expect(html).toBe((await synthesize(sampleIR())).html);
    await expect(synthesize(sampleIR(), { vlm: failing(new VlmError('off')) })).rejects.toThrow('off');
    await expect(synthesize(sampleIR(), { vlm: failing(new VlmError('key', 401)), onLost: () => {} })).rejects.toThrow('key');
  });
});

describe('buildPrompt', () => {
  it('numbers the lines and has no positions', () => {
    const [system, user] = buildPrompt(only(sampleIR(), 1), 'A talk', { images: [Buffer.from('x')], times: [11] });
    expect(system!.text).toContain('data-lines');
    expect(user!.text).toContain('[menus, tabs and status bars]\n1|File Edit View\n[code]\n2|4 lines of code: function can(user) {');
    expect(user!.text).toContain('The picture is from 11 s.');
    expect(user!.text).not.toContain('Role');
    expect(user!.text).toContain('It is short.');
    expect(user!.text).not.toMatch(/351|0\.82/);
    expect(user!.images).toHaveLength(1);
  });

  it('names the pictures of a live shot', () => {
    const [system, user] = buildPrompt(only(sampleIR(), 0), null);
    expect(system!.text).toContain('filmed with a camera');
    expect(user!.text).toContain('assets/keyframe-0001.webp (0 s), assets/keyframe-0002.webp (5 s)');
  });
});

/** Ten minutes of scrolled code with speech, in the amounts of a real screencast. */
function longIR(): SceneIR {
  const minutes = 10;
  const keyframes = Array.from({ length: minutes * 12 }, (_, i) => ({ time: i * 5, shot: 0, asset: null }));
  return {
    ...sampleIR(),
    video: { width: 1920, height: 1080, fps: 30, duration: minutes * 60 },
    shots: [{ class: '2d_structured', start: 0, end: minutes * 60, keyframes: keyframes.map((_, i) => i), insets: [], boards: [] }],
    keyframes,
    documents: [{
      kind: 'code',
      lines: Array.from({ length: 700 }, (_, i) => ({ text: `const value${i} = await load("table-${i % 13}", { id: ${i} });`, box: [351, 30 * i, 600, 24] as [number, number, number, number], indent: 2 + (i % 4), confidence: 0.8 })),
      views: keyframes.map((_, i) => ({ keyframe: i, x: 0, y: -170 * i, scale: 1 }))
    }],
    elements: Array.from({ length: 400 }, (_, i) => ({ kind: 'icon' as const, label: 'a small picture of something', box: [i, i, 20, 20] as [number, number, number, number], keyframes: [i % 120], asset: `assets/icon-${i}.webp` })),
    motions: [],
    transcript: {
      language: 'en',
      segments: Array.from({ length: 30 }, (_, s) => {
        const said = Array.from({ length: 45 }, (_, i) => `word${i % 7}`);
        return { start: s * 20, end: s * 20 + 19, text: said.join(' '), words: said.map((w, i): [string, number, number] => [w, s * 20 + i * 0.4, s * 20 + i * 0.4 + 0.3]) };
      })
    }
  };
}

describe('compactHtml', () => {
  /** The space between two blocks may move to the end of the first. */
  const body = (html: string): string => new JSDOM(`<!DOCTYPE html><body>${html}`).window.document.body.innerHTML.replace(/\n<\/p>/g, '</p>\n');

  it.each([
    '<p>a</p><p>b</p>', '<p>a</p><span>b</span>', '<p>a</p> text', '<p>a</p>\n<div><p>b</p></div>\n<p>c</p>', '<p>a</p><table><tbody><tr><td>1</td><td></td></tr><tr><th>2</th></tr></tbody></table><p>b</p>',
    '<table><thead><tr><td>1</td></tr></thead><tbody data-doc="1"><tr><td>2</td></tr></tbody></table>', '<ul><li>a</li><li>b<ul><li>c</li></ul></li></ul>', '<dl><dt>a</dt><dd>b</dd></dl>',
    '<p title="a b" style="color:#fff" data-x="">1 &lt; 2 &amp;&amp; "3" &gt; 2 &nbsp; &amp;lt;</p>', '<pre><code>  a\n\n  b</code></pre>', '<img src="a.webp" alt="x y"><hr>', '<svg viewBox="0 0 9 9"><rect width="9"></rect><text x="1">a</text></svg>', '<button>a<p>b</p></button><p>c</p>'
  ])('says the same with less: %s', (html) => {
    expect(body(compactHtml(html))).toBe(body(html));
    expect(compactHtml(html).length).toBeLessThanOrEqual(html.length);
  });

  it('leaves out end tags, simple quotes and empty alt texts', () => {
    expect(compactHtml('<table data-doc="3"><tbody><tr><td>a</td><td>b</td></tr></tbody></table><p class="x">c</p><img src="assets/k-1.webp" alt="">'))
      .toBe('<table data-doc=3><tr><td>a<td>b</table><p class=x>c</p><img src=assets/k-1.webp>');
  });
});

describe('tables', () => {
  const withTable = (cells: [string, number, number, { from?: number; to?: number }?][]): SceneIR => {
    const ir = sampleIR();
    ir.documents[2]!.lines = [{ text: 'Rights by role', box: [10, 0, 90, 20] }, ...cells.map(([text, r, c, time], i) => ({ text, box: [100 * c, 30 * r + i, 40, 20] as [number, number, number, number], cell: [r, c] as [number, number], ...time }))];
    return ir;
  };
  const table = async (ir: SceneIR) => new JSDOM((await synthesize(ir)).html).window.document.querySelector('table')!;

  it('are written row by row, with a cell for each empty place', async () => {
    const ir = withTable([['Role', 0, 0], ['Read', 0, 1], ['Write', 0, 2], ['Viewer', 1, 0], ['yes', 1, 1], ['Editor of', 2, 0], ['a board', 2, 0], ['yes', 2, 2]]);
    expect(parseSceneIR(JSON.stringify(ir)).documents[2]!.lines[1]!.cell).toEqual([0, 0]);
    const got = await table(ir);
    expect([...got.rows].map((r) => [...r.cells].map((c) => c.textContent))).toEqual([['Role', 'Read', 'Write'], ['Viewer', 'yes'], ['Editor of\na board', '', 'yes']]);
    expect(got.previousElementSibling!.textContent).toBe('Rights by role');
    // The whole text is there only from 30 s on; the table says it once.
    expect(got.querySelectorAll('[data-t-start]')).toHaveLength(0);
  });

  it('are one element for later shots that show them again', async () => {
    const ir = withTable([['Role', 0, 0], ['Read', 0, 1], ['Viewer', 1, 0], ['yes', 1, 1]]);
    ir.documents[2]!.views.push({ keyframe: 5, x: 0, y: 0, scale: 1 });
    const { html } = await synthesize(ir);
    const { document } = new JSDOM(html).window;
    expect(document.querySelectorAll('[data-doc="2"]')).toHaveLength(1);
    expect(document.querySelector('[data-doc="2"]')!.textContent).toMatch(/Rights by role.*Role.*yes/s);
    expect((await player(html))(50)).toMatch(/Rights by role.*Viewer/);
    ir.documents[2]!.lines.shift();
    expect(new JSDOM((await synthesize(ir)).html).window.document.querySelector('[data-doc="2"]')!.tagName).toBe('TABLE');
  });
});

describe('the sections of the page', () => {
  /** Live shots of 5 s each, then a 2D shot; `texts` are the lines read on each live shot. */
  const live = (texts: string[]): SceneIR => {
    const ir = sampleIR();
    const n = texts.length;
    ir.video.duration = 5 * n + 5;
    ir.shots = [...texts.map((_, i) => ({ ...ir.shots[0]!, start: 5 * i, end: 5 * i + 5, keyframes: [i] })), { ...ir.shots[2]!, insets: [], start: 5 * n, end: 5 * n + 5, keyframes: [n] }];
    ir.keyframes = [...texts.map((_, i) => ({ time: 5 * i + 2, shot: i, asset: `assets/k-${i + 1}.webp` })), { time: 5 * n + 1, shot: n, asset: null }];
    ir.documents = texts.flatMap((text, i) => (text ? [{ kind: 'text' as const, lines: [{ text, box: [0, 0, 90, 20] as [number, number, number, number] }], views: [{ keyframe: i, x: 0, y: 0, scale: 1 }] }] : []));
    ir.elements = []; ir.motions = [];
    ir.transcript = { language: 'en', segments: [{ start: 1, end: 3, text: 'One.', words: [['One.', 1, 3]] }, { start: 5.2, end: 7, text: 'Two.', words: [['Two.', 5.2, 7]] }] };
    return ir;
  };

  it('are one for a row of live shots, and none for a screen without anything', async () => {
    const ir = live(['Kevin', '', 'Steve']);
    ir.shots.push({ ...ir.shots[0]!, start: 20, end: 25, keyframes: [4] });
    ir.keyframes.push({ time: 21, shot: 4, asset: 'assets/k-5.webp' });
    const { html, sectionOf } = await synthesize(ir);
    expect(html).toContain('<section class=shots data-scene=live data-t-start=0 data-t-end=15>\n<img src=assets/k-1.webp><p>Kevin<p class=speech data-t-start=1>One.</p>\n'
      + '<img src=assets/k-2.webp data-t-start=5><p class=speech>Two.</p>\n<img src=assets/k-3.webp data-t-start=10><p>Steve\n</section>');
    expect(html).toContain('<section class=shots data-scene=live data-t-start=20 data-t-end=25>\n<img src=assets/k-5.webp>\n</section>');
    expect(html.match(/<section/g)).toHaveLength(2);
    expect(sectionOf).toEqual([0, 0, 0, null, 1]);
    expect(validateHtml(html, { allowCompilerScripts: true }).violations).toEqual([]);
  });

  it('show one shot of the row at a time', async () => {
    const at = await player((await synthesize(live(['Kevin', '', 'Steve']))).html);
    expect([1, 6, 12, 17].map(at)).toEqual(['[k-1]Kevin', '[k-2]', '[k-3]Steve', '']);
  });
});

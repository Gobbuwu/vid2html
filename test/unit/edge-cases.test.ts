import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { parseSceneIR, type SceneIR } from '../../src/ir/schema.js';
import { synthesize } from '../../src/synthesis/synthesize.js';
import { validateHtml } from '../../src/synthesis/validator.js';
import { sampleIR } from './scene-sample.js';

const page = async (ir: SceneIR): Promise<{ html: string; document: Document }> => {
  const { html } = await synthesize(parseSceneIR(JSON.stringify(ir)));
  expect(validateHtml(html, { allowCompilerScripts: true }).violations).toEqual([]);
  return { html, document: new JSDOM(html).window.document };
};
const EMPTY = { shots: [], keyframes: [], documents: [], elements: [], states: [], motions: [], transcript: null };

describe('a page from little input', () => {
  it('has no section for a video without shots', async () => {
    const { document } = await page({ ...sampleIR(), ...EMPTY });
    expect(document.querySelectorAll('section')).toHaveLength(0);
    expect(document.title).toBe('talk & more');
    expect(document.querySelectorAll('script[src="./seek-runtime.js"]')).toHaveLength(1);
  });

  it('has no speech for a silent video, and keeps the text of the screen', async () => {
    const { document } = await page({ ...sampleIR(), transcript: null });
    expect(document.querySelectorAll('.speech')).toHaveLength(0);
    expect(document.querySelector('pre code')?.textContent).toContain('function can(user) {');
  });

  it('keeps the speech if nothing was read on the screen', async () => {
    const { document } = await page({ ...sampleIR(), documents: [], elements: [], motions: [] });
    expect(document.querySelector('pre')).toBeNull();
    expect([...document.querySelectorAll('.speech')].map((p) => p.textContent!.trim()).join(' ')).toBe('Hello there. Now the code. It is short. Bye.');
  });
});

describe('text that looks like something else', () => {
  const HOSTILE = '</p></section><script>alert(1)</script><img src=x onerror=alert(1)>';

  it('stays text, wherever it was read or said', async () => {
    const ir = sampleIR();
    ir.source.title = HOSTILE;
    ir.documents[2]!.lines[0]!.text = HOSTILE;
    ir.transcript = { language: 'en', segments: [{ start: 42, end: 50, text: HOSTILE, words: [[HOSTILE, 42, 50]] }] };
    ir.states = [{ state: 'selected', label: HOSTILE, box: [0, 0, 10, 10], keyframes: [4] }];
    const { document } = await page(ir);
    expect(document.title).toBe(HOSTILE);
    expect(document.querySelectorAll('script')).toHaveLength(2); // the two of the compiler
    expect(document.querySelectorAll('[onerror],img[src="x"]')).toHaveLength(0);
    expect(document.body.textContent!.split('alert(1)').length - 1).toBeGreaterThanOrEqual(3);
  });

  it.each([
    ['other scripts and emoji', 'שלום 你好 👩‍💻 naïve'],
    ['entities that were on the screen', '&lt;b&gt; &amp;nbsp; &#60;'],
    ['one very long line', 'x'.repeat(20_000)]
  ])('keeps %s letter by letter', async (_, text) => {
    const ir = sampleIR();
    ir.documents[2]!.lines[0]!.text = text;
    expect((await page(ir)).document.body.textContent).toContain(text);
  });
});

describe('a scene-ir.json that is wrong', () => {
  const broken = (change: (ir: SceneIR) => void): string => {
    const ir = sampleIR();
    change(ir);
    return JSON.stringify(ir);
  };
  it.each([
    ['is cut off', JSON.stringify(sampleIR()).slice(0, -20), /JSON/],
    ['has an old version', JSON.stringify({ ...sampleIR(), version: 2 }), /version/],
    ['has an unknown field', JSON.stringify({ ...sampleIR(), html: '<b>' }), /html/],
    ['has keyframes out of order', broken((ir) => { ir.keyframes[3]!.time = 35; }), /keyframe is out of order/],
    ['names a keyframe that does not exist', broken((ir) => { ir.documents[0]!.views[0]!.keyframe = 99; }), /no such keyframe/],
    ['has a line that goes away before it appears', broken((ir) => { Object.assign(ir.documents[1]!.lines[0]!, { from: 30, to: 20 }); }), /goes away before it appears/],
    ['names a picture outside of assets/', broken((ir) => { ir.keyframes[0]!.asset = '../../secret.webp'; }), /asset/]
  ])('is refused if it %s', (_, json, message) => {
    expect(() => parseSceneIR(json)).toThrow(message);
  });
});

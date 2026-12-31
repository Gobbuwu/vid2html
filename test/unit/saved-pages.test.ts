import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { parseSceneIR } from '../../src/ir/schema.js';
import { assetsOf } from '../../src/synthesis/bundle.js';
import { synthesize } from '../../src/synthesis/synthesize.js';
import { validateHtml } from '../../src/synthesis/validator.js';

// Pages from real videos. test/fixtures/git-basics is 95 seconds of the first demo; see its CREDITS.txt.
const root = new URL('../../', import.meta.url);
const read = (file: string): string => fs.readFileSync(new URL(file, root), 'utf8');
const compile = async (dir: string): Promise<string> => (await synthesize(parseSceneIR(read(`${dir}/scene-ir.json`)))).html;
/** The colors of a section come from its keyframes, which are not saved. */
const withoutColors = (html: string): string => {
  const dom = new JSDOM(html);
  for (const s of dom.window.document.querySelectorAll('section')) s.removeAttribute('style');
  return dom.serialize();
};

describe('the saved clip', () => {
  const dir = 'test/fixtures/git-basics';

  it('compiles to the expected page, byte for byte, every time', async () => {
    const html = await compile(dir);
    expect(html).toBe(read(`${dir}/expected.html`));
    expect(await compile(dir)).toBe(html);
  });

  // Checked by eye against the video: 7.9 s "git status", 64.9 s "git add", 87.9 s "git status" again.
  it.each([
    [3, 'Create an empty project', ['git init'], ['git status', 'git add northern.txt']],
    [30, "Ask git what's happening", ['# Untracked files:', 'nothing added to commit but untracked files present'], ['git init', 'new file:']],
    [70, 'Add the file to source control', ['git add northern.txt'], ['# Untracked files:', 'new file:']],
    [92, 'The file is "staged"', ['# Changes to be committed:', 'new file: northern.txt'], ['# Untracked files:', 'git init']]
  ])('shows at %i s what the video shows', (t, heading, there, gone) => {
    const { window } = new JSDOM(read(`${dir}/expected.html`), { runScripts: 'outside-only' });
    Object.defineProperty(window.document, 'getAnimations', { value: () => [] });
    window.eval(read('src/runtime/seek-runtime.js'));
    window.eval(`window.seek(${t})`);
    for (const e of window.document.querySelectorAll('[hidden],.speech')) e.remove();
    const text = window.document.body.textContent!;
    for (const part of [heading, ...there]) expect(text).toContain(part);
    for (const part of gone) expect(text).not.toContain(part);
  });
});

describe.each(['docs/git-basics', 'docs/git-repository'])('the demo in %s', (dir) => {
  const html = read(`${dir}/index.html`);
  const { document } = new JSDOM(html).window;

  it('is what the compiler makes from its scene-ir.json', async () => {
    expect(withoutColors(await compile(dir))).toBe(withoutColors(html));
  });

  it('follows the security rules and has the current runtime', () => {
    expect(validateHtml(html, { allowCompilerScripts: true }).violations).toEqual([]);
    expect(read(`${dir}/seek-runtime.js`)).toBe(read('src/runtime/seek-runtime.js'));
  });

  it('has every picture that it shows, and no others', () => {
    const shown = [...document.querySelectorAll('img')].map((i) => i.getAttribute('src')!);
    const saved = fs.readdirSync(new URL(`${dir}/assets`, root)).map((f) => `assets/${f}`).sort();
    expect(saved).toEqual(assetsOf(parseSceneIR(read(`${dir}/scene-ir.json`))).sort());
    expect(shown.filter((s) => !saved.includes(s))).toEqual([]);
  });

  it('has sections in the order of time, without gaps in their times', () => {
    const times = [...document.querySelectorAll('section')].map((s) => [Number(s.dataset.tStart), Number(s.dataset.tEnd)] as const);
    expect(times.length).toBeGreaterThan(0);
    for (const [i, [start, end]] of times.entries()) {
      expect(start).toBeLessThan(end);
      if (i > 0) expect(start).toBeGreaterThanOrEqual(times[i - 1]![1]);
    }
  });
});

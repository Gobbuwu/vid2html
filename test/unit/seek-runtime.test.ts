import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const source = fs.readFileSync(new URL('../../src/runtime/seek-runtime.js', import.meta.url), 'utf8');

interface FakeAnimation {
  playState: string;
  currentTime: number | null;
  effect: { target: Element };
  pause(): void;
  finish(): void;
}

function load(body: string, animations: () => object[] = () => []) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${body}</body></html>`, { runScripts: 'outside-only' });
  const win = dom.window as unknown as Window & { seek(t: unknown): number; eval(code: string): void };
  Object.defineProperty(win.document, 'getAnimations', { value: animations });
  win.eval(source);
  const shown = () => [...win.document.querySelectorAll('[data-active]')].map((e) => e.id);
  return { win, shown, snapshot: () => win.document.body.innerHTML };
}

const SCENES = `
  <section id="a" data-t-start="0" data-t-end="2">A<p id="a1" data-t-start="1">late</p></section>
  <section id="b" data-t-start="2" data-t-end="5.5">B</section>
  <section id="c" data-t-start="5.5" data-t-end="8">C</section>
  <footer id="f" data-t-start="3">F</footer>
  <aside id="s">static</aside>`;

describe('seek-runtime.js', () => {
  it('shows elements while start <= t < end', () => {
    const { win, shown } = load(SCENES);
    expect(shown()).toEqual(['a']); // seek(0) on load
    const at = (t: number) => (win.seek(t), shown());
    expect(at(1)).toEqual(['a', 'a1']);
    expect(at(1.999)).toEqual(['a', 'a1']);
    expect(at(2)).toEqual(['a1', 'b']);
    expect(at(5.499)).toEqual(['a1', 'b', 'f']);
    expect(at(5.5)).toEqual(['a1', 'c', 'f']);
  });

  it('sets hidden on inactive elements only and leaves untimed ones alone', () => {
    const { win } = load(SCENES);
    win.seek(3);
    const hidden = [...win.document.querySelectorAll('[hidden]')].map((e) => e.id);
    expect(hidden).toEqual(['a', 'c']);
    expect(win.document.getElementById('s')?.attributes.length).toBe(1);
    expect(win.getComputedStyle(win.document.getElementById('a')!).display).toBe('none');
  });

  it('keeps the last scene at and after the end, and clamps negative times', () => {
    const { win, shown } = load(SCENES);
    win.seek(8);
    expect(shown()).toContain('c');
    win.seek(1e6);
    expect(shown()).toEqual(['a1', 'c', 'f']);
    expect(win.seek(-3)).toBe(0);
    expect(shown()).toEqual(['a']);
  });

  it('gives the same DOM for the same t, whatever came before', () => {
    const times = [0, 1, 2, 3.25, 5.5, 7, 8];
    const { win, snapshot } = load(SCENES);
    const forward = times.map((t) => (win.seek(t), snapshot()));
    const backward = [...times].reverse().map((t) => (win.seek(t), snapshot())).reverse();
    expect(backward).toEqual(forward);
    win.seek(3.25);
    win.seek(3.25);
    expect(snapshot()).toBe(forward[3]);
  });

  it('shows a document of an earlier scene again where data-see names it', () => {
    const { win, snapshot } = load(`
      <section data-t-start="0" data-t-end="2"><p data-t-end="1" data-doc="3">old <span data-t-end="0.5">gone</span><span data-t-start="1.5">new</span></p></section>
      <section id="again" data-t-start="2" data-t-end="4" data-see="3 9">more</section>
      <section data-t-start="4" data-t-end="5">end</section>`);
    const first = snapshot();
    const seen = () => [...win.document.querySelectorAll('[data-seen]')];
    expect(seen()).toEqual([]);
    win.seek(3);
    expect(seen().map((e) => [e.getAttribute('data-seen'), e.parentElement!.id, e.hasAttribute('hidden')])).toEqual([['3', 'again', false]]);
    expect([...seen()[0]!.children].map((e) => [e.textContent, e.hasAttribute('hidden')])).toEqual([['gone', true], ['new', false]]);
    const again = snapshot();
    win.seek(3);
    expect(snapshot()).toBe(again);
    win.seek(4);
    expect(seen()).toEqual([]);
    win.seek(0);
    expect(snapshot()).toBe(first);
  });

  it('pauses CSS animations at t relative to their scene', () => {
    let list: object[] = [];
    const { win } = load(SCENES, () => list);
    const el = win.document.getElementById('b')!;
    const anim: FakeAnimation = { playState: 'running', currentTime: null, effect: { target: el }, pause() { this.playState = 'paused'; }, finish: vi.fn() };
    list = [anim];
    win.seek(2.5);
    expect(anim).toMatchObject({ playState: 'paused', currentTime: 500 });
    list = []; // past its end, Chromium no longer lists it
    win.seek(2.25);
    expect(anim.currentTime).toBe(250);
    anim.playState = 'idle'; // its element was hidden
    anim.currentTime = null;
    win.seek(2.75);
    expect(anim.currentTime).toBeNull();
    expect(anim.finish).not.toHaveBeenCalled();
  });

  it('finishes CSS transitions instead of letting them run on the clock', () => {
    const transition = { transitionProperty: 'opacity', playState: 'running', finish: vi.fn(), pause: vi.fn() };
    let list: object[] = [];
    const { win } = load(SCENES, () => list);
    list = [transition];
    win.seek(1);
    expect(transition.finish).toHaveBeenCalledOnce();
    expect(transition.pause).not.toHaveBeenCalled();
  });

  it('rejects bad input', () => {
    const { win } = load(SCENES);
    for (const bad of [NaN, Infinity, undefined, 'x']) expect(() => win.seek(bad)).toThrow(/finite number/);
    win.document.getElementById('b')!.setAttribute('data-t-start', 'soon');
    expect(() => win.seek(1)).toThrow(/data-t-start="soon"/);
  });

  it('cannot be replaced by the page', () => {
    const { win } = load(SCENES);
    expect(() => win.eval('"use strict"; window.seek = () => 0;')).toThrow();
  });

  it('has no clock, timer, frame callback, network or eval in its source', () => {
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(code).not.toMatch(/requestAnimationFrame|setTimeout|setInterval|Date|performance|Math\.random|fetch|XMLHttpRequest|eval|Function|innerHTML/);
  });
});

import { describe, expect, it } from 'vitest';
import { assertValidHtml, HtmlValidationError, validateHtml, type ViolationRule } from '../../src/synthesis/validator.js';
import { PNG, REJECTED } from './payloads.js';

const rules = (html: string, allowCompilerScripts = false): ViolationRule[] =>
  validateHtml(html, { allowCompilerScripts }).violations.map((v) => v.rule);

describe('validateHtml', () => {
  it.each(REJECTED)('%s: rejects %s', (rule, html) => {
    expect(rules(html)).toContain(rule);
    // The same payload inside a normal page must not hide behind its surroundings.
    expect(rules(`<!doctype html><html><body><main><section data-t-start="0">${html}</section></main></body></html>`)).toContain(rule);
    expect(() => assertValidHtml(html)).toThrow(HtmlValidationError);
  });

  it('accepts semantic scene markup', () => {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>One script</title>
      <style>.fade{animation:fade 1s cubic-bezier(.4,0,.2,1)}@keyframes fade{from{opacity:0}}.x{background:url(assets/bg.webp)}</style></head>
      <body><nav><a href="#s1">Intro</a></nav><main>
      <section id="s1" data-scene="2d" data-t-start="0" data-t-end="4.5" style="display:flex;color:#123">
        <table><tr><td>1</td></tr></table><svg viewBox="0 0 9 9"><path d="M0 0L9 9" fill="url(#g)"/></svg></section>
      <section data-scene="live" data-t-start="4.5" data-t-end="9"><img src="assets/k1.webp" alt="Person at a desk"></section>
      </main></body></html>`;
    expect(validateHtml(html)).toEqual({ ok: true, violations: [] });
  });

  it('accepts code about scripts, handlers and data URIs when it is text', () => {
    const html = `<pre><code>&lt;script&gt;alert(1)&lt;/script&gt; &lt;img onerror="x()" src="${PNG}"&gt; javascript:void(0)</code></pre>
      <p title="onclick= and javascript: explained">a &lt; b</p><!-- <script>x</script> -->`;
    expect(validateHtml(html).violations).toEqual([]);
  });

  it('reports where the problem is', () => {
    const { violations } = validateHtml('<p>ok</p>\n<p>ok</p>\n  <b onclick="x()">a</b>');
    expect(violations).toEqual([
      { rule: 'event-handler', message: 'inline event handler: onclick attribute of <b>', line: 3, column: 6 }
    ]);
  });

  describe('allowCompilerScripts', () => {
    const runtime = '<script src="./seek-runtime.js"></script>';
    const transcript = '<script type="application/ld+json" id="transcript">{"text":"a"}</script>';

    it('accepts the two compiler scripts, once each', () => {
      expect(rules(transcript + runtime, true)).toEqual([]);
      expect(rules(runtime + runtime, true)).toEqual(['script-tag']);
      expect(rules(transcript + transcript, true)).toEqual(['script-tag']);
    });

    it.each([
      '<script src="./seek-runtime.js">alert(1)</script>',
      '<script src="seek-runtime.js?x"></script>',
      '<script src="https://evil.test/seek-runtime.js"></script>',
      '<script src="./seek-runtime.js" type="module"></script>',
      '<script type="application/ld+json" id="transcript">alert(1)</script>',
      '<script type="application/ld+json">{}</script>',
      '<script type="text/javascript" id="transcript">{}</script>',
      '<script>{}</script>',
      `<svg>${runtime.replace('src', 'href')}</svg>`
    ])('still rejects %s', (html) => {
      expect(rules(html, true)).toContain('script-tag');
    });

    it('keeps every other rule', () => {
      expect(rules(`${runtime}<img src="${PNG}" onerror="x()">`, true).sort()).toEqual(['data-uri', 'event-handler']);
    });
  });
});

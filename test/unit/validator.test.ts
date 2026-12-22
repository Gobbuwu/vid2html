import { describe, expect, it } from 'vitest';
import { assertValidHtml, HtmlValidationError, validateHtml, type ViolationRule } from '../../src/synthesis/validator.js';

const rules = (html: string, allowCompilerScripts = false): ViolationRule[] =>
  validateHtml(html, { allowCompilerScripts }).violations.map((v) => v.rule);

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

const REJECTED: Array<[ViolationRule, string]> = [
  // <script> in every form Chromium would create one
  ['script-tag', '<script>alert(1)</script>'],
  ['script-tag', '<ScRiPt >alert(1)</sCrIpT>'],
  ['script-tag', '<script src="https://evil.test/x.js"></script>'],
  ['script-tag', '<script src="./seek-runtime.js"></script>'],
  ['script-tag', '<script type="application/ld+json" id="transcript">{}</script>'],
  ['script-tag', '<script type="module">import("x")</script>'],
  ['script-tag', '<script/x>alert(1)</script>'],
  ['script-tag', '<script\n>alert(1)'],
  ['script-tag', '<p>text<script>alert(1)'],
  ['script-tag', '<svg><script>alert(1)</script></svg>'],
  ['script-tag', '<svg><script href="x.js"/></svg>'],
  ['script-tag', '<math><mtext><script>alert(1)</script></mtext></math>'],
  ['script-tag', '<template><script>alert(1)</script></template>'],
  ['script-tag', '<noscript><script>alert(1)</script></noscript>'],
  ['script-tag', '<noscript><p title="</noscript><script>alert(1)</script>"></p></noscript>'],
  ['script-tag', '<textarea></textarea><script>alert(1)</script>'],
  ['script-tag', '<title></title><script>alert(1)</script>'],
  ['script-tag', '<!--><script>alert(1)</script>-->'],
  ['script-tag', '<table><tr><script>alert(1)</script></tr></table>'],
  ['script-tag', '<svg:script>alert(1)</svg:script>'],
  // on*= handlers
  ['event-handler', '<img src="a.webp" onerror="alert(1)">'],
  ['event-handler', '<img src=a.webp OnErRoR=alert(1)>'],
  ['event-handler', '<div onclick="x()">a</div>'],
  ['event-handler', '<body onload=alert(1)>'],
  ['event-handler', '<svg/onload=alert(1)>'],
  ['event-handler', '<p title="a"onmouseover="x()">a</p>'],
  ['event-handler', '<details open ontoggle=alert(1)>a</details>'],
  ['event-handler', '<div onclick>a</div>'],
  ['event-handler', '<template><b onfocus=x()></b></template>'],
  ['event-handler', '<svg><set attributeName="onclick" to="alert(1)"/></svg>'],
  // script URLs
  ['script-url', '<a href="javascript:alert(1)">a</a>'],
  ['script-url', '<a href=" JaVa\tScRiPt:alert(1)">a</a>'],
  ['script-url', '<a href="java&#10;script:alert(1)">a</a>'],
  ['script-url', '<a href="&#106;avascript&colon;alert(1)">a</a>'],
  ['script-url', '<form><button formaction="javascript:alert(1)">a</button></form>'],
  ['script-url', '<svg><a xlink:href="javascript:alert(1)"><text>a</text></a></svg>'],
  ['script-url', '<svg><animate attributeName="href" values="x;javascript:alert(1)"/></svg>'],
  ['script-url', '<div style="width: expression(alert(1))">a</div>'],
  // data: URIs
  ['data-uri', `<img src="${PNG}">`],
  ['data-uri', `<img src=" DATA:IMAGE/PNG;base64,iVBORw0KGgo=">`],
  ['data-uri', '<img src="data&colon;image/webp;base64,AAAA">'],
  ['data-uri', '<img src="da\nta:image/webp;base64,AAAA">'],
  ['data-uri', '<img src="data:image/svg+xml,%3Csvg%3E">'],
  ['data-uri', `<img srcset="assets/a.webp 1x, ${PNG} 2x">`],
  ['data-uri', `<svg><image href="${PNG}"/></svg>`],
  ['data-uri', `<svg><image xlink:href="${PNG}"/></svg>`],
  ['data-uri', `<svg><rect fill="url(${PNG})"/></svg>`],
  ['data-uri', `<video poster="${PNG}"></video>`],
  ['data-uri', `<div style="background:url(${PNG})">a</div>`],
  ['data-uri', `<div style="background:url('\\64 ata:image/png;base64,AAAA')">a</div>`],
  ['data-uri', `<div style="background:url(\\000064\\61ta:image/png;base64,AAAA)">a</div>`],
  ['data-uri', `<style>.a{background:url("${PNG}")}</style>`],
  ['data-uri', '<style>.a{background:url(data:;base64,AAAA)}</style>'],
  ['data-uri', '<a href="data:text/html,<script>alert(1)</script>">a</a>'],
  ['data-uri', `<p data-image="${PNG}">a</p>`],
  // elements that bring in other documents or re-point URLs
  ['forbidden-element', '<iframe src="x.html"></iframe>'],
  ['forbidden-element', '<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>'],
  ['forbidden-element', '<object data="x.html"></object>'],
  ['forbidden-element', '<embed src="x.swf">'],
  ['forbidden-element', '<base href="https://evil.test/">'],
  ['forbidden-element', '<meta http-equiv="refresh" content="0;url=https://evil.test/">']
];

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

import { parse, type DefaultTreeAdapterMap, type Token } from 'parse5';

/**
 * Strict security validator for compiled HTML (constitution law 2 and 4, FR-3).
 *
 * The document is parsed with a spec-conforming HTML5 parser, so tag soup, odd casing, entities and
 * SVG/MathML are seen the way Chromium sees them, and escaped code shown as text ("&lt;script&gt;")
 * is not a false alarm. It only reports; it never repairs or strips anything.
 */

export type ViolationRule = 'script-tag' | 'event-handler' | 'script-url' | 'data-uri' | 'forbidden-element';

export interface Violation {
  rule: ViolationRule;
  message: string;
  /** 1-based position in the checked HTML, when the parser knows it. */
  line?: number;
  column?: number;
}

export interface ValidationResult {
  ok: boolean;
  violations: Violation[];
}

export interface ValidateOptions {
  /**
   * For the finished index.html only, never for VLM output: also accept the two <script> elements the
   * compiler writes itself, <script src="./seek-runtime.js"></script> and
   * <script type="application/ld+json" id="transcript">, at most once each and in exactly that form.
   */
  allowCompilerScripts?: boolean;
}

export class HtmlValidationError extends Error {
  constructor(readonly violations: Violation[]) {
    super(`HTML rejected: ${violations.map((v) => `${v.message}${v.line ? ` (line ${v.line})` : ''}`).join('; ')}`);
    this.name = 'HtmlValidationError';
  }
}

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];

// Elements that load or embed other documents, or change how the page's own URLs resolve.
const FORBIDDEN_ELEMENTS = new Set(['iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'base']);

const URL_ATTRIBUTES = new Set([
  'action', 'archive', 'background', 'cite', 'classid', 'codebase', 'data', 'dynsrc', 'formaction', 'href',
  'icon', 'longdesc', 'lowsrc', 'manifest', 'ping', 'poster', 'profile', 'src', 'srcset', 'imagesrcset', 'usemap',
  // SMIL animation can write a URL into href.
  'by', 'from', 'to', 'values'
]);

/** The value as a URL parser reads it: control characters and whitespace do not count. */
const urlText = (value: string): string => value.replace(/[\u0000-\u0020\u007f-\u00a0]+/g, '').toLowerCase();

/** CSS with comments removed and escapes decoded, so "\64 ata:" reads as "data:". */
const cssText = (css: string): string =>
  css
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '')
    .replace(/\\(?:([0-9a-f]{1,6})(?:\r\n|[ \t\r\n\f])?|(\r\n|[\s\S]))/gi, (_m, hex: string | undefined, ch: string | undefined) => {
      if (hex === undefined) return /[\r\n\f]/.test(ch ?? '') ? '' : (ch ?? '');
      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
    });

const hasDataUri = (text: string): boolean => /data:(?:[a-z0-9.+*-]+\/|[^,]*;base64|,)/.test(text);
const hasScriptUrl = (text: string): boolean => /(?:^|[,;'"(])(?:javascript|vbscript|livescript):/.test(text);

function isCompilerScript(el: Element): 'runtime' | 'transcript' | null {
  const attrs = new Map(el.attrs.map((a) => [a.name, a.value]));
  const text = el.childNodes.map((n) => ('value' in n ? n.value : '')).join('');
  if (attrs.size === 1 && attrs.get('src') === './seek-runtime.js' && text === '') return 'runtime';
  if (attrs.size === 2 && attrs.get('type') === 'application/ld+json' && attrs.get('id') === 'transcript') {
    try {
      JSON.parse(text);
      return 'transcript';
    } catch {
      return null;
    }
  }
  return null;
}

function check(html: string, options: ValidateOptions, scriptingEnabled: boolean): Violation[] {
  const violations: Violation[] = [];
  const seenScripts = new Set<string>();

  const report = (rule: ViolationRule, message: string, at?: Token.Location | null): void => {
    violations.push({ rule, message, ...(at ? { line: at.startLine, column: at.startCol } : {}) });
  };

  const checkCss = (css: string, where: string, at?: Token.Location | null): void => {
    const text = urlText(cssText(css));
    if (hasDataUri(text)) report('data-uri', `data: URI in ${where}`, at);
    if (/(?:javascript|vbscript):|expression\(|behavior:|-moz-binding:/.test(text)) report('script-url', `script in ${where}`, at);
  };

  const checkElement = (el: Element): void => {
    const loc = el.sourceCodeLocation;
    const tag = el.tagName.toLowerCase();
    // "svg:script" and the like: a prefix has no meaning in HTML, but it has none in valid output either.
    const local = tag.slice(tag.lastIndexOf(':') + 1);

    if (local === 'script') {
      const kind = options.allowCompilerScripts ? isCompilerScript(el) : null;
      if (!kind) report('script-tag', '<script> element', loc);
      else if (seenScripts.has(kind)) report('script-tag', `second ${kind} <script> element`, loc);
      else seenScripts.add(kind);
    }
    if (FORBIDDEN_ELEMENTS.has(local)) report('forbidden-element', `<${tag}> element`, loc);

    for (const attr of el.attrs) {
      const name = attr.name.toLowerCase();
      const at = loc?.attrs?.[attr.name] ?? loc;
      const where = `${name} attribute of <${tag}>`;
      const text = urlText(attr.value);
      if (/^on/.test(name)) report('event-handler', `inline event handler: ${where}`, at);
      if (name === 'attributename' && /^on/.test(text)) report('event-handler', `animated event handler: ${where}`, at);
      if (name === 'srcdoc') report('forbidden-element', where, at);
      if (name === 'http-equiv') report('forbidden-element', where, at);
      if (name === 'style') {
        checkCss(attr.value, where, at);
        continue;
      }
      const isUrl = URL_ATTRIBUTES.has(name);
      if (isUrl && hasScriptUrl(text)) report('script-url', `script URL in ${where}`, at);
      // data:image/ is refused in any attribute (SVG presentation attributes take url() too).
      if (text.includes('data:image/') || ((isUrl || /url\(|\\/.test(text)) && hasDataUri(urlText(cssText(attr.value))))) {
        report('data-uri', `data: URI in ${where}`, at);
      }
    }

    if (local === 'style') {
      checkCss(el.childNodes.map((n) => ('value' in n ? n.value : '')).join(''), '<style> element', loc);
    }
  };

  const document = parse(html, { sourceCodeLocationInfo: true, scriptingEnabled });
  const stack: Node[] = [document];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if ('tagName' in node) checkElement(node);
    if ('content' in node) stack.push(node.content); // <template>
    if ('childNodes' in node) stack.push(...[...node.childNodes].reverse());
  }
  return violations;
}

/** Checks HTML against the rules above. Default options are the strict ones for VLM output. */
export function validateHtml(html: string, options: ValidateOptions = {}): ValidationResult {
  // <noscript> holds text for a browser with scripts and elements for one without; markup can be
  // written to look harmless in one reading only, so both must be clean.
  const seen = new Set<string>();
  const violations = [...check(html, options, true), ...check(html, options, false)].filter((v) => {
    const key = JSON.stringify(v);
    return !seen.has(key) && seen.add(key);
  });
  return { ok: violations.length === 0, violations };
}

/** Throws HtmlValidationError when the HTML breaks any rule. */
export function assertValidHtml(html: string, options: ValidateOptions = {}): void {
  const { ok, violations } = validateHtml(html, options);
  if (!ok) throw new HtmlValidationError(violations);
}

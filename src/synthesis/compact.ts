import { defaultTreeAdapter as tree, html as spec, parseFragment, type DefaultTreeAdapterMap } from 'parse5';

/**
 * Writes HTML with as few characters as the HTML standard allows, because markup costs the reader tokens: without the
 * end tags that a parser adds by itself, without quotes around simple values, and without empty alt texts. A parser
 * reads the same elements, attributes and text as before, except for the empty alt texts.
 */

type Node = DefaultTreeAdapterMap['childNode'];
type Parent = DefaultTreeAdapterMap['parentNode'];
type Element = DefaultTreeAdapterMap['element'];

const VOID = new Set(['br', 'hr', 'img']);
/** What ends an open <p> by starting. */
const ENDS_P = new Set([
  'address', 'article', 'aside', 'blockquote', 'div', 'dl', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
  'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul'
]);
/** Elements without an end tag if one of these follows, or if they are the last in their parent. */
const ENDED_BY: Record<string, ReadonlySet<string>> = {
  p: ENDS_P, li: new Set(['li']), dt: new Set(['dt', 'dd']), dd: new Set(['dt', 'dd']), tr: new Set(['tr']), td: new Set(['td', 'th']), th: new Set(['td', 'th'])
};

const isElement = (node: Node | undefined): node is Element => node !== undefined && 'tagName' in node;
const escapeText = (s: string): string => s.replace(/&/g, '&amp;').replace(/\u00a0/g, '&nbsp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function attribute({ name, value }: { name: string; value: string }): string {
  if (/^[^\s"'=<>`&]+$/.test(value)) return ` ${name}=${value}`;
  return ` ${name}="${escapeText(value).replace(/"/g, '&quot;')}"`;
}

function write(node: Node, next: Node | undefined): string {
  if (!isElement(node)) return 'value' in node ? escapeText(node.value) : '';
  const { tagName: tag } = node;
  const attrs = node.attrs.filter((a) => !(tag === 'img' && a.name === 'alt' && a.value === '')).map(attribute).join('');
  const start = `<${tag}${attrs}>`;
  if (node.namespaceURI !== spec.NS.HTML) return `${start}${inside(node)}</${tag}>`;
  if (VOID.has(tag)) return start;
  // <tbody> starts by itself with the first <tr>.
  if (tag === 'tbody' && attrs === '' && node.parentNode?.childNodes.length === 1 && isElement(node.childNodes[0]) && node.childNodes[0].tagName === 'tr') return inside(node);
  const isEnded = ENDED_BY[tag] !== undefined && (next === undefined || (isElement(next) && ENDED_BY[tag]!.has(next.tagName)));
  return `${start}${inside(node)}${isEnded ? '' : `</${tag}>`}`;
}

/** The text between two blocks is only spaces, which a parser would put into the open element instead: it stays there. */
function inside(parent: Parent): string {
  const nodes = parent.childNodes;
  return nodes.map((node, i) => {
    const after = nodes[i + 1];
    const isGap = after !== undefined && !isElement(after) && 'value' in after && after.value.trim() === '';
    return write(node, isGap ? nodes[i + 2] : after);
  }).join('');
}

export function compactHtml(html: string): string {
  const root = parseFragment(html);
  return tree.getChildNodes(root).length === 0 ? '' : inside(root);
}

import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { screenStyle } from '../../src/synthesis/pictures.js';
import { applyRepair, buildRepairPrompt, readRepair, type PagePart } from '../../src/synthesis/repair.js';
import { synthesize } from '../../src/synthesis/synthesize.js';
import { scoreOf, sumTiles, worstPlaces } from '../../src/verify/frame-diff.js';
import { placeElements } from '../../src/verify/layout.js';
import { bundleReport, frameTokens } from '../../src/verify/report.js';
import { commandLimitMs, masksAt, momentsOf } from '../../src/verify/stage4.js';
import { collectText, compareText, textScore } from '../../src/verify/text.js';
import { sampleIR } from './scene-sample.js';

const TILES_X = 24;
const TILES_Y = 10;
const grid = { width: TILES_X * 48, height: TILES_Y * 48 - 8, tileSize: 48, tilesX: TILES_X, tilesY: TILES_Y, bt709: true };

/** Tiles as the shader writes them; `ssim` is the mean of a tile. */
function tiles(ssim: (x: number, y: number) => number, windows = 36): Buffer {
  const buf = Buffer.alloc(TILES_X * TILES_Y * 16, 128);
  for (let i = 0; i < TILES_X * TILES_Y; i++) {
    buf.writeUInt32LE(Math.round((ssim(i % TILES_X, Math.floor(i / TILES_X)) + 1) * windows * 2 ** 20), i * 16);
    buf.writeUInt32LE(windows * 64 * 100, i * 16 + 4); // an error of 10 on every pixel
    buf.writeUInt16LE(windows, i * 16 + 8);
  }
  return buf;
}

describe('the numbers of the shader', () => {
  it('become SSIM and PSNR', () => {
    const { ssim, psnr, windows } = scoreOf(sumTiles(tiles((x) => (x < 12 ? 1 : 0.5))));
    expect(ssim).toBeCloseTo(0.75, 5);
    expect(psnr).toBeCloseTo(10 * Math.log10(255 ** 2 / 100), 5);
    expect(windows).toBe(TILES_X * TILES_Y * 36);
    expect(scoreOf(sumTiles(tiles(() => 0, 0))).windows).toBe(0);
  });

  it('give the worst places first, and none that overlap', () => {
    const places = worstPlaces(tiles((x, y) => (x >= 16 && y >= 5 ? -0.5 : x < 8 && y < 5 ? 0 : 0.9)), grid);
    expect(places.map((p) => p.box)).toEqual([[768, 240, 384, 232], [0, 0, 384, 240], [384, 0, 384, 240]]);
    expect(places.map((p) => p.ssim)).toEqual([expect.closeTo(-0.5, 5), expect.closeTo(0, 5), expect.closeTo(0.9, 5)]);
    expect(places[0]!.video).toEqual([128, 128, 128]);
    expect(worstPlaces(tiles(() => 1), grid)).toEqual([]);
  });
});

describe('the comparison of text', () => {
  it('counts exact words as often as they occur', () => {
    expect(compareText('a b b c', 'b a\nb x')).toEqual({ read: 4, shown: 4, equal: 3 });
    expect(compareText('Role', 'role')).toEqual({ read: 1, shown: 1, equal: 0 });
    expect(textScore([{ read: 4, shown: 2, equal: 2 }, { read: 0, shown: 2, equal: 0 }])).toEqual({ precision: 0.5, recall: 0.5, f1: 0.5, read: 4, shown: 4, equal: 2 });
    expect(textScore([])).toMatchObject({ precision: 1, recall: 1, f1: 1 });
    expect(textScore([{ read: 3, shown: 0, equal: 0 }])).toMatchObject({ precision: 0, recall: 0, f1: 0 });
  });
});

describe('what is compared', () => {
  it('is the text of the screen, without speech and states', () => {
    const { window } = new JSDOM('<section data-scene><p>Role<p class="state">Selected: ABAC</p><table class="state"><tr><td>\u2611</table><p class="speech">Hello</p></section>', { runScripts: 'outside-only' });
    Object.assign(window, { seek: () => {} });
    window.Range.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 9, bottom: 9, width: 9, height: 9 }) as DOMRect;
    window.Element.prototype.checkVisibility = () => true;
    expect(JSON.stringify(window.eval(collectText([{ section: 0, times: [1] }])))).toMatch(/^[^A-Za-z]*Role[^A-Za-z]*$/);
  });

  it('is the picture just after the keyframes of the shot, without the camera picture', () => {
    const ir = sampleIR();
    expect(momentsOf(ir, 1)).toEqual([11.05, 20.05, 30.05]);
    expect(momentsOf(ir, 1, 2)).toHaveLength(2);
    ir.keyframes[5]!.time = 59.99;
    expect(momentsOf(ir, 2)).toEqual([59.99]); // not in the next shot
    ir.shots[1]!.insets = [{ start: 10, end: 25, box: [10.4, 20.6, 100.2, 50], asset: 'assets/inset-0001.webp' }];
    expect(masksAt(ir, 1, 11)).toEqual([[10, 20, 101, 51]]);
    expect(masksAt(ir, 1, 30)).toEqual([]);
  });
});

describe('the places of elements', () => {
  it('are found by their text, on the screen of that moment', () => {
    const ir = sampleIR();
    const box: [number, number, number, number] = [0, 0, 500, 20];
    ir.documents[2]!.views.push({ keyframe: 3, x: 100, y: 200, scale: 2 });
    ir.documents[2]!.lines.push({ text: 'Role', box: [10, 110, 40, 20] });
    const at = (keyframe: number, ...lines: string[][]) => placeElements(ir, keyframe, lines.map((l, i) => ({ box, lines: l, isOuter: i < 2 }))).map((p) => p.video);
    expect(at(3, ['Role', 'Rights', 'Role'], ['Role', 'Rights'], ['Role'], ['Role'])).toEqual([
      { box: [120, 220, 240, 240], lineHeight: 40 }, { box: [120, 220, 240, 40], lineHeight: 40 }, { box: [120, 220, 80, 40], lineHeight: 40 }, { box: [120, 420, 80, 40], lineHeight: 40 }
    ]); // the first two are around the others
    expect(at(2, ['Role'], ['File Edit View'])).toEqual([null, { box: [36, 8, 333, 19], lineHeight: 19 }]);
    // An edited line is there only while it exists; what is scrolled away is not.
    expect(at(5, ['return "<script>alert(1)</script>" && user.a < 3'], ['export default can'], ['}'])).toEqual([null, { box: [351, 860, 168, 24], lineHeight: 24 }, null]);
  });
});

describe('the colors of a section', () => {
  const picture = (color: number[], width = 64, height = 64) => ({ rgb: Buffer.from(Array.from({ length: width * height }, () => color).flat()), width, height });

  it('are those of the largest area outside the masks', () => {
    expect(screenStyle(picture([30, 30, 30]))).toBe('background:#1e1e1e;color:#ddd');
    expect(screenStyle(picture([200, 230, 240]))).toBe('background:#c8e6f0');
    expect(screenStyle(picture([255, 255, 254]))).toBe('');
    const p = picture([30, 30, 30]);
    p.rgb.fill(200, 0, 64 * 40 * 3); // a bright camera picture in the upper 40 rows
    expect(screenStyle(p)).toBe('background:#c8c8c8');
    expect(screenStyle(p, [[0, 0, 64, 40]])).toBe('background:#1e1e1e;color:#ddd');
    expect(screenStyle(p, [[0, 0, 64, 64]])).toBe('');
  });
});

describe('repairs by the model', () => {
  const partOf = async (): Promise<PagePart> => (await synthesize(sampleIR())).parts[1]!;
  const text = (html: string): string => new JSDOM(html).window.document.body.textContent!;

  it('add CSS to numbered elements, and change nothing else', async () => {
    const part = { ...await partOf(), style: 'background:#111;color:#ddd' };
    const fixed = applyRepair(part, ['0 {background:#1e1e1e; padding:0 !important}', '1 <pre> {font:18px/24px "Consolas";inset:0}']);
    expect(fixed.style).toBe('background:#1e1e1e;color:#ddd;padding:0');
    expect(fixed.content).toContain(`style="font:18px/24px 'Consolas';left:0;top:0;width:100%;height:100%"`);
    expect(text(fixed.content)).toBe(text(part.content));
    expect(fixed.content.replace(/ style="[^"]*"/, '')).toBe(part.content);
    expect(applyRepair(fixed, ['1 {left:5px}']).content).toContain('left:5px;top:0');
  });

  it.each([
    ['nothing', /changes nothing/], ['Here is the CSS:', /is not a line/], ['0 {color:#fff}<script>alert(1)</script>', /is not a line/],
    ['0 {background:url(http://x.test/a.png)}', /not allowed/], ['0 {background-image:none}', /not allowed/], ['0 {background:image-set("a.png" 1x)}', /not allowed/],
    ['0 {behavior:x}', /not allowed/], ['0 {content:"new text"}', /not allowed/], ['0 {color:red\\3b}', /not allowed/], ['0 {width:expression(alert(1))}', /not allowed/],
    ['99 {color:#fff}', /no element 99/], [`0 {${'color:#fff;'.repeat(3)}font-family:${'a'.repeat(101)}}`, /not allowed/],
    [`1 {${['left', 'top', 'right', 'bottom', 'width', 'height', 'gap', 'columns'].map((p) => `${p}:calc(${'1px + '.repeat(12)}1px)`).join(';')}}`, /600 is the limit/]
  ])('are refused: %s', async (answer, why) => {
    const part = await partOf();
    expect(() => readRepair(part, answer === 'nothing' ? '' : answer)).toThrow(why);
  });

  it('use the good lines of an answer', async () => {
    const lines = readRepair(await partOf(), 'The background is wrong:\n0 {background:#111}\n1 {src:url(x)}\n1 {left:5px}<script>alert(1)</script>\n\n2 {left:4px}\n1 {left:');
    expect(lines).toEqual(['0 {background:#111}', '2 {left:4px}']);
    expect(readRepair(await partOf(), '0 {left:1px}\n'.repeat(20))).toHaveLength(8);
  });

  it('are asked for with the worst places, and with the last failure', async () => {
    const part = await partOf();
    const place = { box: [0, 48, 384, 240] as const, ssim: 0.123, video: [30, 30, 30], page: [255, 255, 255], videoImage: Buffer.from('v'), pageImage: Buffer.from('p') };
    const request = { part, size: { width: 1920, height: 1080 }, ssim: 0.5, goal: 0.88, places: [place], elements: [{ page: [0, 16, 1920, 90] as const, video: { box: [350, 87, 200, 90] as const, lineHeight: 24 } }] };
    const [system, user, ...rest] = buildRepairPrompt(request);
    expect(system!.role).toBe('system');
    expect(user!.text).toContain('left 0, top 48, 384x240: similarity 0.12, mean color #1e1e1e in the video, #ffffff in the page');
    expect(user!.text).toMatch(/^0 <section>$/m);
    expect(user!.text).toMatch(/^1 <\w+>.*; page: left 0 top 16 1920x90; video: left 350 top 87 200x90, text 24 high$/m);
    expect(user!.images).toEqual([place.videoImage, place.pageImage]);
    expect(rest).toEqual([]);
    const again = buildRepairPrompt({ ...request, failed: { answer: '0 {color:red}', why: 'worse' } });
    expect(again.slice(2).map((m) => m.role)).toEqual(['assistant', 'user']);
    expect(again[3]!.text).toContain('worse');
  });
});

describe('report.json', () => {
  it('has the price against one picture per second', () => {
    expect([frameTokens(1920, 1080), frameTokens(280, 280)]).toEqual([1568, 100]);
    const report = bundleReport({ ir: sampleIR(), tokens: 2000, seconds: 1.23456, stage4: { error: 'x' } });
    expect(report).toMatchObject({ tokensPerMinute: 2000, compression: { frames: 60, tokensPerFrame: 1568, ratio: 47.04 }, seconds: 1.2346 });
  });
});

it('gives Electron more time for a larger page, and 15 s for a small one', () => {
  expect(commandLimitMs(0)).toBe(15_000);
  expect(commandLimitMs(10_000)).toBe(16_000);
  expect(commandLimitMs(1_850_000)).toBe(200_000); // the page of a 4.5-hour video, whose slowest command took 23 s
});

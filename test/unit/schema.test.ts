import { describe, expect, it } from 'vitest';
import { parseSceneIR, type SceneIR } from '../../src/ir/schema.js';

const sample = (): SceneIR => ({
  version: 3,
  source: { input: 'talk.mp4', title: null },
  video: { width: 1920, height: 1080, fps: 30, duration: 20 },
  partial: false,
  shots: [
    { class: '2d_structured', diagram: false, start: 0, end: 12, keyframes: [0, 1], insets: [{ start: 0, end: 12, box: [1152, 432, 768, 648], asset: 'assets/inset-0001.webp' }], boards: [] },
    { class: 'live_action', diagram: false, start: 12, end: 20, keyframes: [2], insets: [], boards: [] }
  ],
  keyframes: [{ time: 1, shot: 0, asset: null }, { time: 6.5, shot: 0, asset: null }, { time: 13, shot: 1, asset: 'assets/keyframe-0001.webp' }],
  documents: [{
    kind: 'code',
    lines: [
      { text: 'if (!member) {', box: [351, 87, 168, 24] },
      { text: 'return "<script>"', box: [375, 1240, 204, 24], indent: 2, from: 6.5, confidence: 0.82 }
    ],
    views: [{ keyframe: 0, x: 0, y: 0, scale: 1 }, { keyframe: 1, x: 0, y: -640, scale: 1 }]
  }],
  elements: [{ kind: 'icon', label: 'Refresh', box: [208, 42, 20, 20], keyframes: [0, 1], asset: 'assets/icon-0001.webp' }],
  states: [{ state: 'checked', label: 'Edit tasks', column: 'Admin', box: [700, 300, 20, 20], keyframes: [0, 1] }],
  motions: [{ shot: 0, start: 2, duration: 0.5, box: [340, 60, 800, 900], dx: 0, dy: -640, curve: [0.42, 0, 0.58, 1], name: 'ease-in-out', error: 0.002 }],
  transcript: { language: 'en', segments: [{ start: 0.4, end: 1.6, text: 'Hello there.', words: [['Hello', 0.4, 0.8], ['there.', 0.9, 1.6]] }] }
});

/** The error for the sample after `change`. */
const errorFor = (change: (ir: any) => void): string => {
  const ir = sample();
  change(ir);
  try {
    parseSceneIR(JSON.stringify(ir));
  } catch (error) {
    return (error as Error).message;
  }
  return 'no error';
};

describe('the schema of scene-ir.json', () => {
  it('takes a complete file and changes nothing in it', () => {
    expect(parseSceneIR(JSON.stringify(sample()))).toEqual(sample());
  });

  it('takes a video without sound, text or movement', () => {
    const empty = { ...sample(), shots: [], keyframes: [], documents: [], elements: [], states: [], motions: [], transcript: null };
    expect(parseSceneIR(JSON.stringify(empty))).toEqual(empty);
  });

  it.each<[string, (ir: any) => void, string]>([
    ['another version', (ir) => { ir.version = 1; }, 'version'],
    ['a missing field', (ir) => { delete ir.partial; }, 'partial'],
    ['an unknown field at the top', (ir) => { ir.html = '<p>'; }, 'html'],
    ['an unknown field further down', (ir) => { ir.documents[0].lines[0].onclick = 'x()'; }, 'onclick'],
    ['a number as text', (ir) => { ir.video.width = '1920'; }, 'video.width'],
    ['an unknown class', (ir) => { ir.shots[0].class = 'other'; }, 'shots[0].class'],
    ['an empty line', (ir) => { ir.documents[0].lines[0].text = ''; }, 'lines[0].text'],
    ['a line with an indentation in its text', (ir) => { ir.documents[0].lines[0].text = '  a'; }, 'lines[0].text'],
    ['a control character', (ir) => { ir.documents[0].lines[0].text = 'a\u0000b'; }, 'lines[0].text'],
    ['a box without a width', (ir) => { ir.elements[0].box[2] = 0; }, 'elements[0].box[2]'],
    ['a curve that CSS does not take', (ir) => { ir.motions[0].curve[0] = 1.2; }, 'motions[0].curve[0]'],
    ['an unknown keyword for a curve', (ir) => { ir.motions[0].name = 'bounce'; }, 'motions[0].name'],
    ['a line that goes away before it appears', (ir) => { ir.documents[0].lines[1].to = 3; }, 'lines[1].to'],
    ['an indentation outside of code', (ir) => { ir.documents[0].kind = 'text'; }, 'lines[1].indent'],
    ['a shot that ends before it starts', (ir) => { ir.shots[1].end = 11; }, 'shots[1].end'],
    ['shots out of order', (ir) => { ir.shots[0].start = 5; ir.shots[1].start = 0; }, 'shots[1]'],
    ['keyframes out of order', (ir) => { ir.keyframes[1].time = 0; }, 'keyframes[1]'],
    ['a keyframe of another shot', (ir) => { ir.shots[0].keyframes.push(2); }, 'shots[0].keyframes[2]'],
    ['a keyframe that its shot does not list', (ir) => { ir.shots[0].keyframes.pop(); }, 'keyframes[1].shot'],
    ['a view of a keyframe that does not exist', (ir) => { ir.documents[0].views[1].keyframe = 3; }, 'views[1].keyframe'],
    ['views out of order', (ir) => { ir.documents[0].views.reverse(); }, 'views[1]'],
    ['an element on a keyframe that does not exist', (ir) => { ir.elements[0].keyframes = [7]; }, 'elements[0].keyframes[0]'],
    ['a board on a keyframe of another shot', (ir) => { ir.shots[0].boards = [{ start: 0, end: 12, keyframe: 2, asset: 'assets/board-0001.webp' }]; }, 'boards[0].keyframe'],
    ['a board without a picture', (ir) => { ir.shots[0].boards = [{ start: 0, end: 12, keyframe: 1, asset: null }]; }, 'boards[0].asset'],
    ['boards out of order', (ir) => { ir.shots[0].boards = [6, 0].map((start) => ({ start, end: 12, keyframe: 1, asset: 'assets/board-0001.webp' })); }, 'boards[1]'],
    ['an unknown state', (ir) => { ir.states[0].state = 'open'; }, 'states[0].state'],
    ['a state on a keyframe that does not exist', (ir) => { ir.states[0].keyframes = [7]; }, 'states[0].keyframes[0]'],
    ['a state with its keyframes out of order', (ir) => { ir.states[0].keyframes = [1, 0]; }, 'states[0].keyframes'],
    ['a movement in a shot that does not exist', (ir) => { ir.motions[0].shot = 2; }, 'motions[0].shot'],
    ['segments out of order', (ir) => { ir.transcript.segments.push({ start: 0, end: 1, text: 'a', words: [] }); }, 'transcript.segments[1]']
  ])('refuses %s', (_, change, place) => {
    expect(errorFor(change)).toContain(place);
  });

  it.each(['../secret.webp', 'assets/../../x.webp', 'assets/a/b.webp', '/assets/a.webp', 'https://example.com/a.webp', 'data:image/webp;base64,AAAA', 'assets/a.svg'])('refuses the asset %s', (asset) => {
    expect(errorFor((ir) => { ir.elements[0].asset = asset; })).toContain('elements[0].asset');
  });
});

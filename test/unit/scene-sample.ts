import type { SceneIR } from '../../src/ir/schema.js';

/** One live shot, then a screencast in two shots: an editor whose code is edited, and the same editor again. */
export function sampleIR(): SceneIR {
  return {
    version: 3,
    source: { input: 'C:\\videos\\talk & more.mp4', title: null },
    video: { width: 1920, height: 1080, fps: 30, duration: 60 },
    partial: false,
    shots: [
      { class: 'live_action', diagram: false, start: 0, end: 10, keyframes: [0, 1], insets: [], boards: [] },
      { class: '2d_structured', diagram: false, start: 10, end: 40, keyframes: [2, 3, 4], insets: [{ start: 10, end: 40, box: [1152, 432, 768, 648], asset: 'assets/inset-0001.webp' }], boards: [] },
      { class: '2d_structured', diagram: false, start: 40, end: 60, keyframes: [5], insets: [{ start: 40, end: 60, box: [1152, 432, 768, 648], asset: 'assets/inset-0001.webp' }], boards: [] }
    ],
    keyframes: [
      { time: 1, shot: 0, asset: 'assets/keyframe-0001.webp' }, { time: 5, shot: 0, asset: 'assets/keyframe-0002.webp' },
      { time: 11, shot: 1, asset: null }, { time: 20, shot: 1, asset: null }, { time: 30, shot: 1, asset: null }, { time: 41, shot: 2, asset: null }
    ],
    documents: [
      { kind: 'frame', lines: [{ text: 'File Edit View', box: [36, 8, 333, 19] }], views: [{ keyframe: 2, x: 0, y: 0, scale: 1 }, { keyframe: 5, x: 0, y: 0, scale: 1 }] },
      {
        kind: 'code',
        lines: [
          { text: 'function can(user) {', box: [351, 87, 168, 24] },
          { text: 'return "<script>alert(1)</script>" && user.a < 3', box: [375, 120, 204, 24], indent: 2, to: 20 },
          { text: 'return user.role === "admin"', box: [375, 120, 204, 24], indent: 2, from: 20, confidence: 0.82 },
          { text: '}', box: [351, 150, 10, 24] },
          { text: 'export default can', box: [351, 1500, 168, 24] }
        ],
        views: [{ keyframe: 2, x: 0, y: 0, scale: 1 }, { keyframe: 3, x: 0, y: 0, scale: 1 }, { keyframe: 5, x: 0, y: -640, scale: 1 }]
      },
      { kind: 'text', lines: [{ text: 'Role', box: [10, 10, 40, 20] }, { text: 'Rights', box: [90, 10, 40, 20] }], views: [{ keyframe: 4, x: 0, y: 0, scale: 1 }] }
    ],
    elements: [{ kind: 'icon', label: 'A guessed caption', box: [208, 42, 20, 20], keyframes: [2], asset: 'assets/icon-0001.webp' }],
    states: [],
    motions: [{ shot: 1, start: 12, duration: 0.5, box: [340, 60, 800, 900], dx: 0, dy: -640, curve: [0.42, 0, 0.58, 1], name: 'ease-in-out', error: 0.002 }],
    transcript: {
      language: 'en',
      segments: [
        {
          start: 0.5, end: 14, text: 'Hello there. Now the code. It is short.',
          words: [['Hello', 0.5, 0.8], ['there.', 0.9, 1.6], ['Now', 9.5, 9.8], ['the', 9.9, 10.1], ['code.', 10.2, 10.9], ['It', 12, 12.1], ['is', 12.2, 12.4], ['short.', 12.5, 14]]
        },
        { start: 42, end: 50, text: 'Bye.', words: [['Bye.', 42, 50]] }
      ]
    }
  };
}

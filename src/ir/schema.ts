import { z } from 'zod';
import { NAMED_CURVES, type CurveName } from './easing.js';

/**
 * `scene-ir.json`: what Stage 2 found out about a video and Stage 3 writes the HTML from. `ml_worker/run.py`
 * writes it, and `runStage2()` adds the easing curves. Times are seconds of the video, sizes are its pixels.
 */

const seconds = z.number().nonnegative();
const index = z.int().nonnegative();
const pixels = z.number();
const size = z.number().positive();
/** x, y, width, height. An array, because the file holds thousands of them. */
const box = z.tuple([pixels, pixels, size, size]);
const text = z.string().min(1).refine((s) => s === s.trim(), 'has spaces around it').refine((s) => !/[\p{Cc}\p{Cs}]/u.test(s), 'has control characters');
/** A path inside the bundle that cannot lead out of it. */
const asset = z.string().regex(/^assets\/[a-z0-9][a-z0-9-]*\.webp$/);

const span = { start: seconds, end: seconds };
const inOrder = (v: { start: number; end: number }): boolean => v.end >= v.start;
const ORDER = { error: 'ends before it starts', path: ['end'] };

const insetSchema = z.strictObject({
  ...span,
  box,
  /** One picture of it. It is not part of the 2D content and must not go into the DOM as such. */
  asset: asset.nullable()
}).refine(inOrder, ORDER);

const boardSchema = z.strictObject({
  /** From when it is written on until it is wiped, or until the person in front of it leaves. */
  ...span,
  /** Index into `keyframes`: the finished board, with as little as possible of it covered. */
  keyframe: index,
  asset
}).refine(inOrder, ORDER);

const shotSchema = z.strictObject({
  class: z.enum(['2d_structured', 'live_action']),
  /** At least half of its keyframes show three or more shapes with a text in them. Always false for live action. */
  diagram: z.boolean(),
  ...span,
  /** Indices into `keyframes`. */
  keyframes: z.array(index),
  /** Camera pictures inside a 2D shot, such as a presenter in the corner. */
  insets: z.array(insetSchema),
  /** Boards that a person writes on by hand, each as the picture of its last state. Their handwriting is not in `documents`. */
  boards: z.array(boardSchema)
}).refine(inOrder, ORDER);

const keyframeSchema = z.strictObject({
  time: seconds,
  shot: index,
  /** The whole picture, for live action only. 2D shots are described by `documents` and `elements`. */
  asset: asset.nullable()
});

const lineSchema = z.strictObject({
  /** Verbatim OCR text, without the indentation. */
  text,
  /** Position in the document, which may be far larger than the screen. */
  box,
  /** Columns before the text; only in a document of the kind `code`. */
  indent: z.int().positive().optional(),
  /** In a table: its row and its column. A table starts with row 0; its lines follow each other, row by row. */
  cell: z.tuple([index, index]).optional(),
  /** Set if the line was seen to appear or go away while its place in the document was on the screen. */
  from: seconds.optional(),
  to: seconds.optional(),
  /** Set if no keyframe shows the whole line, because something covers its end. */
  cut: z.literal(true).optional(),
  /** The lowest confidence of the OCR, given only where it is low. */
  confidence: z.number().min(0).max(1).optional()
}).refine((l) => l.from === undefined || l.to === undefined || l.to >= l.from, { error: 'goes away before it appears', path: ['to'] });

const viewSchema = z.strictObject({
  /** Index into `keyframes`. */
  keyframe: index,
  /** A place in the document times `scale`, plus x and y, is the place on the screen. */
  x: pixels,
  y: pixels,
  scale: z.number().positive()
});

/**
 * One text on the screen, put together from every keyframe that shows a part of it: a file in an editor, a page,
 * a whiteboard. Each line is listed once, however often it was scrolled past.
 */
const documentSchema = z.strictObject({
  /** `frame` is the text that stays in place while other text scrolls: menus, tabs, status bars. */
  kind: z.enum(['code', 'text', 'frame']),
  /** In reading order. */
  lines: z.array(lineSchema).min(1),
  /** Where the document was on the screen, by time. */
  views: z.array(viewSchema).min(1)
});

const elementSchema = z.strictObject({
  /** `control` has text of its own; `icon` and `image` have none. */
  kind: z.enum(['control', 'icon', 'image']),
  /** The text of a control, or a caption that a model guessed. Empty if there is none. */
  label: z.string(),
  box,
  /** The keyframes that show it. `box` is its place on the first of them; it may move. */
  keyframes: z.array(index).min(1),
  asset: asset.nullable()
});

const stateSchema = z.strictObject({
  /** The first three are of checkboxes. `selected` has a frame with handles around it; `highlighted` is the one item of a list on another color. */
  state: z.enum(['checked', 'mixed', 'unchecked', 'selected', 'highlighted']),
  /** The OCR text that names it: beside a checkbox, or inside of what is selected. */
  label: text,
  /** The head of the column, for a checkbox in a table. */
  column: text.optional(),
  /** Its place on the first of the keyframes. */
  box,
  /** The keyframes that show it in this state. */
  keyframes: z.array(index).min(1)
});

const curve = z.tuple([z.number().min(0).max(1), z.number(), z.number().min(0).max(1), z.number()]);

const motionSchema = z.strictObject({
  shot: index,
  start: seconds,
  duration: z.number().positive(),
  /** Everything the movement touched. */
  box,
  /** The whole movement. */
  dx: pixels,
  dy: pixels,
  /** The arguments of CSS `cubic-bezier()`. */
  curve,
  /** The CSS keyword for `curve`, if there is one. */
  name: z.enum(Object.keys(NAMED_CURVES) as [CurveName, ...CurveName[]]).nullable(),
  /** Root mean square error of the progress, where 1 is the whole movement. */
  error: z.number().nonnegative()
});

const segmentSchema = z.strictObject({
  ...span,
  text,
  /** Each word with its start and end. Joined with spaces they need not equal `text`, as some languages use none. */
  words: z.array(z.tuple([text, seconds, seconds]))
}).refine(inOrder, ORDER);

const transcriptSchema = z.strictObject({
  /** ISO 639 code, such as `en`. */
  language: z.string().regex(/^[a-z]{2,3}$/),
  segments: z.array(segmentSchema)
});

export const sceneIrSchema = z.strictObject({
  /** 2 since `states` and `diagram`, 3 since `boards`. An older file is made again from the keyframes. */
  version: z.literal(3),
  source: z.strictObject({ input: z.string().min(1), title: z.string().nullable() }),
  video: z.strictObject({ width: z.int().positive(), height: z.int().positive(), fps: z.number().positive(), duration: seconds }),
  /** True if only some keyframes were read, for a test. Such a file must not become a bundle. */
  partial: z.boolean(),
  shots: z.array(shotSchema),
  keyframes: z.array(keyframeSchema),
  documents: z.array(documentSchema),
  elements: z.array(elementSchema),
  /** What the text does not say, measured in the picture without a model. In the order of the screen. */
  states: z.array(stateSchema),
  motions: z.array(motionSchema),
  /** Null if the video has no sound. */
  transcript: transcriptSchema.nullable()
}).superRefine((ir, ctx) => {
  const fail = (message: string, ...path: (string | number)[]): void => { ctx.addIssue({ code: 'custom', message, path }); };
  const keyframe = (k: number, ...path: (string | number)[]): void => { if (k >= ir.keyframes.length) fail('no such keyframe', ...path); };
  const rising = (values: number[], what: string, ...path: (string | number)[]): void => {
    const at = values.findIndex((v, i) => i > 0 && v < values[i - 1]!);
    if (at > 0) fail(`${what} is out of order`, ...path, at);
  };
  rising(ir.shots.map((s) => s.start), 'shot', 'shots');
  rising(ir.keyframes.map((k) => k.time), 'keyframe', 'keyframes');
  ir.shots.forEach((s, i) => s.keyframes.forEach((k, j) => {
    keyframe(k, 'shots', i, 'keyframes', j);
    if (ir.keyframes[k] && ir.keyframes[k].shot !== i) fail('the keyframe belongs to another shot', 'shots', i, 'keyframes', j);
  }));
  ir.shots.forEach((s, i) => {
    rising(s.boards.map((b) => b.start), 'board', 'shots', i, 'boards');
    s.boards.forEach((b, j) => { if (!s.keyframes.includes(b.keyframe)) fail('its shot does not list this keyframe', 'shots', i, 'boards', j, 'keyframe'); });
  });
  ir.keyframes.forEach((k, i) => { if (!ir.shots[k.shot]?.keyframes.includes(i)) fail('its shot does not list this keyframe', 'keyframes', i, 'shot'); });
  ir.documents.forEach((d, i) => {
    d.views.forEach((v, j) => keyframe(v.keyframe, 'documents', i, 'views', j, 'keyframe'));
    rising(d.views.map((v) => v.keyframe), 'view', 'documents', i, 'views');
    if (d.kind !== 'code') d.lines.forEach((l, j) => { if (l.indent !== undefined) fail('only code has an indentation', 'documents', i, 'lines', j, 'indent'); });
  });
  ir.elements.forEach((e, i) => e.keyframes.forEach((k, j) => keyframe(k, 'elements', i, 'keyframes', j)));
  ir.states.forEach((s, i) => {
    s.keyframes.forEach((k, j) => keyframe(k, 'states', i, 'keyframes', j));
    rising(s.keyframes, 'keyframe', 'states', i, 'keyframes');
  });
  ir.motions.forEach((m, i) => { if (m.shot >= ir.shots.length) fail('no such shot', 'motions', i, 'shot'); });
  if (ir.transcript) rising(ir.transcript.segments.map((s) => s.start), 'segment', 'transcript', 'segments');
});

export type SceneIR = z.infer<typeof sceneIrSchema>;
export type SceneDocument = SceneIR['documents'][number];

/** Checks the content of a `scene-ir.json`, and names each wrong place if there is one. */
export function parseSceneIR(json: string): SceneIR {
  const got = sceneIrSchema.safeParse(JSON.parse(json));
  if (!got.success) throw new Error(`scene-ir.json does not follow the schema:\n${z.prettifyError(got.error)}`);
  return got.data;
}

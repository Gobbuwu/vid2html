import fs from 'node:fs';
import path from 'node:path';
import { encodePng } from './png.js';
import { insideInset, type Inset, type Insets } from './insets.js';
import { ReferenceVideo } from './reference-video.js';
import { gateScenes, pickKeyframes, type KeyframeReason, type SceneClass, type ShotFeatures } from './scene-gate.js';
import { boundingBox, type Box, type FrameStats, type Grid, type Region } from './tiles.js';
import { downloadYouTube } from './youtube.js';

export interface TelemetryShot {
  class: SceneClass;
  /** 0 = certainly 2D, 1 = certainly live action; the class changes at 0.5. */
  liveScore: number;
  /** Seconds; `end` is the start of the next shot. */
  start: number;
  end: number;
  /** Frame range [firstFrame, endFrame). */
  firstFrame: number;
  endFrame: number;
  features: ShotFeatures;
  /** Everything that changes during the shot, null if nothing does. */
  dirty: Box | null;
  /** Camera pictures inside a 2D shot, such as a presenter in the corner. Not part of `dirty`, `motion` or the DOM. */
  insets: Inset[];
  /** Indices into `keyframes`. */
  keyframes: number[];
}

export interface TelemetryKeyframe {
  /**
   * Relative to telemetry.json. Lossless; the bundle's .webp assets are made from it. Two keyframes share
   * a file when the screen went back to earlier content, so Stage 2 reads each file once.
   */
  file: string;
  time: number;
  frame: number;
  shot: number;
  reason: KeyframeReason;
}

/** A part of the picture that changed: x, y, width, height in pixels, then its mean velocity in pixels per second. */
export type TelemetryRegion = [x: number, y: number, width: number, height: number, vx: number, vy: number];

/** What Stage 1 hands to Stage 2. */
export interface Telemetry {
  version: 1;
  source: {
    /** The file or link the user gave. */
    input: string;
    title: string | null;
    video: string;
    /** File with the sound track for Stage 2: the video itself, or yt-dlp's separate audio. */
    audio: string | null;
  };
  video: { codec: string; width: number; height: number; fps: number; duration: number; frameCount: number };
  gpu: { adapterLuid: string };
  grid: Grid;
  shots: TelemetryShot[];
  keyframes: TelemetryKeyframe[];
  /** One entry per frame. Shares are of the whole picture, 0..1. */
  frames: { time: number[]; l1: number[]; changed: number[]; static: number[]; flowEntropy: number[] };
  /** Changed regions of the 2D shots, frames without any left out. Stage 2 fits easing curves to the velocities. */
  motion: { frame: number; regions: TelemetryRegion[] }[];
}

export interface Stage1Options {
  signal?: AbortSignal;
  onProgress?: (step: 'download' | 'analyze' | 'keyframes') => void;
}

const round = (v: number, digits: number): number => Number(v.toFixed(digits));
/** Small regions beside the largest ones are coding noise or details that OCR finds on the keyframes. */
const MAX_REGIONS = 16;

/** Changed regions of one frame outside the insets. */
function screenRegions(f: FrameStats, insets: Insets, grid: Grid): Region[] {
  const mask = insets.maskAt(f.time);
  return mask ? f.regions.filter((r) => !insideInset(r, mask, grid)) : f.regions;
}

/** Velocity regions of one frame; the flow is per frame, and frames may have different lengths. */
function regionsOf(frames: FrameStats[], i: number, regions: Region[]): TelemetryRegion[] {
  const seconds = i > 0 ? frames[i]!.time - frames[i - 1]!.time : 0;
  const speed = (flow: number): number => (seconds > 0 ? round(flow / seconds, 1) : 0);
  return regions.slice(0, MAX_REGIONS).map((r) => [r.x, r.y, r.width, r.height, speed(r.flowX), speed(r.flowY)]);
}

/** `telemetry.partial.json`: the finished analysis, while the keyframes are still being written. */
interface Analysis {
  /** The video file that was analyzed. */
  size: number;
  mtimeMs: number;
  /** The exact time of each file in `keyframes/`; telemetry.json rounds them, which can give the frame before. */
  files: { file: string; time: number }[];
  telemetry: Telemetry;
}

/** The analysis of a run that was stopped, if it was of the same video. */
function readPartial(file: string, input: string): Analysis | null {
  try {
    const partial = JSON.parse(fs.readFileSync(file, 'utf8')) as Analysis;
    const { source } = partial.telemetry;
    const { size, mtimeMs } = fs.statSync(source.video);
    if (source.input !== input || size !== partial.size || mtimeMs !== partial.mtimeMs) return null;
    if (source.audio !== null && !fs.existsSync(source.audio)) return null;
    return partial;
  } catch {
    return null;
  }
}

/** Writes through a second name, so that a file with the final name is always complete, even after a crash of the computer. */
function writeWhole(file: string, data: string | Buffer): void {
  fs.writeFileSync(`${file}.tmp`, data, { flush: true });
  fs.renameSync(`${file}.tmp`, file);
}

/** Everything but the pictures of the keyframes. */
async function analyze(video: ReferenceVideo, source: Telemetry['source'], signal?: AbortSignal): Promise<Analysis> {
  const { size, mtimeMs } = fs.statSync(source.video);
  const { frames, insetFinder } = await video.analyze(signal);
  const { grid } = video;
  const { codec, width, height, fps, adapterLuid } = video.info;
  const shots = gateScenes(frames, video.info.duration);
  const insets = insetFinder.find(shots);
  const keyframes: TelemetryKeyframe[] = [];
  const files: Analysis['files'] = [];
  for (const { repeats, ...pick } of pickKeyframes(frames, shots, insets)) {
    const time = frames[pick.frame]!.time;
    if (repeats === undefined) files.push({ file: `keyframes/${String(files.length + 1).padStart(4, '0')}.png`, time });
    keyframes.push({ file: repeats === undefined ? files.at(-1)!.file : keyframes[repeats]!.file, time: round(time, 4), ...pick });
  }
  const telemetry: Telemetry = {
    version: 1,
    source,
    video: { codec, width, height, fps: round(fps, 3), duration: round(shots.at(-1)?.endTime ?? 0, 4), frameCount: frames.length },
    gpu: { adapterLuid },
    grid,
    shots: shots.map((s, i) => ({
      class: s.class,
      liveScore: round(s.liveScore, 3),
      start: round(s.startTime, 4), end: round(s.endTime, 4), firstFrame: s.first, endFrame: s.end,
      features: {
        persistence: round(s.features.persistence, 4), flowEntropy: round(s.features.flowEntropy, 4), soft: round(s.features.soft, 4),
        sharpness: round(s.features.sharpness, 4), flatness: round(s.features.flatness, 4)
      },
      // The first frame's changes belong to the cut.
      dirty: boundingBox(frames.slice(s.first + 1, s.end).flatMap((f) => screenRegions(f, insets, grid))),
      insets: insets.list(s.startTime, s.endTime).map((v) => ({ ...v, start: round(v.start, 4), end: round(v.end, 4) })),
      keyframes: keyframes.flatMap((k, n) => (k.shot === i ? [n] : []))
    })),
    keyframes,
    frames: {
      time: frames.map((f) => round(f.time, 4)),
      l1: frames.map((f) => round(f.l1, 3)),
      changed: frames.map((f) => round(f.changed, 4)),
      static: frames.map((f) => round(f.static, 4)),
      flowEntropy: frames.map((f) => round(f.entropy, 3))
    },
    motion: shots.filter((s) => s.class === '2d_structured').flatMap((s) =>
      frames.slice(s.first, s.end).flatMap((f, i) => {
        const regions = screenRegions(f, insets, grid);
        return regions.length > 0 ? [{ frame: s.first + i, regions: regionsOf(frames, s.first + i, regions) }] : [];
      }))
  };
  return { size, mtimeMs, files, telemetry };
}

/**
 * Stage 1: decodes the video on the GPU, splits it into shots, sends each to the 2D or the live-action
 * path, and writes `telemetry.json` and `keyframes/*.png` to `outDir`. All VRAM is free when it returns.
 * A run that was stopped after the analysis goes on with the keyframes that are missing.
 */
export async function runStage1(input: string, outDir: string, { signal, onProgress }: Stage1Options = {}): Promise<Telemetry> {
  fs.mkdirSync(outDir, { recursive: true });
  const telemetryFile = path.join(outDir, 'telemetry.json');
  const keyframeDir = path.join(outDir, 'keyframes');
  const partialFile = path.join(outDir, 'telemetry.partial.json');
  fs.rmSync(telemetryFile, { force: true }); // telemetry.json exists only for a finished run
  let partial = readPartial(partialFile, input);
  let video: ReferenceVideo;
  if (partial) video = ReferenceVideo.open(partial.telemetry.source.video);
  else {
    fs.rmSync(partialFile, { force: true });
    const source: Telemetry['source'] = { input, title: null, video: path.resolve(input), audio: path.resolve(input) };
    if (/^[a-z][a-z\d+.-]+:\/\//i.test(input)) {
      onProgress?.('download');
      const got = await downloadYouTube(input, path.join(path.resolve(outDir), 'source'), signal ? { signal } : {});
      Object.assign(source, { title: got.title, video: got.video, audio: got.audio });
    } else if (!fs.statSync(source.video, { throwIfNoEntry: false })?.isFile()) throw new Error(`No such video file: ${source.video}`);
    video = ReferenceVideo.open(source.video);
    try {
      onProgress?.('analyze');
      partial = await analyze(video, source, signal);
      if (fs.existsSync(keyframeDir)) for (const f of fs.readdirSync(keyframeDir)) if (/^\d+\.png(\.tmp)?$/.test(f)) fs.rmSync(path.join(keyframeDir, f)); // an earlier run
      writeWhole(partialFile, `${JSON.stringify(partial)}\n`);
    } catch (error) {
      video.close();
      throw error;
    }
  }
  const { telemetry, files } = partial;
  try {
    onProgress?.('keyframes');
    fs.mkdirSync(keyframeDir, { recursive: true });
    for (const { file, time } of files) {
      signal?.throwIfAborted();
      if (fs.existsSync(path.join(outDir, file))) continue;
      const image = await video.readFrame(time);
      if (Math.abs(image.time - time) > 0.001) throw new Error(`Seeking to the frame at ${time} s gave the one at ${image.time} s`);
      writeWhole(path.join(outDir, file), await encodePng(image.rgb, image.width, image.height));
    }
  } finally {
    video.close();
  }
  writeWhole(telemetryFile, `${JSON.stringify(telemetry)}\n`);
  fs.rmSync(partialFile);
  return telemetry;
}

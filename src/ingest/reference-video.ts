import { loadAddon, unwrap, type ReferenceVideoInfo } from '../native/addon.js';
import { InsetFinder } from './insets.js';
import { reduceFrame, TILE_BYTES, type FrameStats, type Grid } from './tiles.js';

/** Frames per native call: about a quarter of a second of work, so that an abort is quick. */
const CHUNK = 120;

export interface RgbFrame {
  /** Start of the frame that was read, in seconds. */
  time: number;
  width: number;
  height: number;
  rgb: Buffer;
}

/**
 * The input video, decoded on the pinned NVIDIA GPU. Holds VRAM until close(); Stage 2 must not
 * start before that. Calls do not overlap: await each one.
 */
export class ReferenceVideo {
  private constructor(readonly info: ReferenceVideoInfo) {}

  static open(file: string): ReferenceVideo {
    return new ReferenceVideo(unwrap(loadAddon().openReferenceVideo(file)));
  }

  get grid(): Grid {
    const { width, height, tileSize, tilesX, tilesY } = this.info;
    return { width, height, tileSize, tilesX, tilesY };
  }

  /** Raw tile summaries of every frame, in order. Runs once, before the first readFrame(). */
  async *tiles(signal?: AbortSignal): AsyncGenerator<{ time: number; tiles: Buffer }> {
    const size = this.info.tilesX * this.info.tilesY * TILE_BYTES;
    for (let eof = false; !eof; ) {
      signal?.throwIfAborted();
      const chunk = unwrap(await loadAddon().analyzeReferenceVideo(this.info.id, CHUNK));
      for (let i = 0; i < chunk.frames; i++) {
        yield { time: chunk.times.readDoubleLE(i * 8), tiles: chunk.tiles.subarray(i * size, (i + 1) * size) };
      }
      eof = chunk.eof;
    }
  }

  async analyze(signal?: AbortSignal): Promise<{ frames: FrameStats[]; insetFinder: InsetFinder }> {
    const frames: FrameStats[] = [];
    const insetFinder = new InsetFinder(this.grid);
    for await (const { time, tiles } of this.tiles(signal)) {
      frames.push(reduceFrame(time, tiles, this.grid));
      insetFinder.add(time, tiles);
    }
    return { frames, insetFinder };
  }

  /** The frame that is on screen at `seconds`. */
  async readFrame(seconds: number): Promise<RgbFrame> {
    return unwrap(await loadAddon().readReferenceFrame(this.info.id, seconds));
  }

  /** Releases the decoder, NVOF and every buffer. Throws if anything on the GPU is still referenced. */
  close(): void {
    const { liveReferences } = unwrap(loadAddon().closeReferenceVideo(this.info.id));
    if (liveReferences > 0) throw new Error(`${liveReferences} references keep the reference video's D3D11 device alive`);
  }
}

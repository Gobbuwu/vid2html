import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root, the same from src/ (tests) and dist/ (build). */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ADDON_PATH = path.join(PROJECT_ROOT, 'vendor', 'seek2mp4', 'native', 'seek2mp4_gpu.node');

type Failure = { ok: false; error: string };
type Outcome<T> = ({ ok: true } & T) | Failure;

export interface AdapterInfo {
  /** "high,low", the format of Chromium's --use-adapter-luid. */
  luid: string;
  vendorId: number;
  deviceId: number;
  vramMiB: number;
  software: boolean;
  name: string;
}

export interface JobInfo {
  activeProcesses: number;
  totalProcesses: number;
  limitFlags: number;
  peakJobMemoryMiB: number;
  exited: boolean;
  /** -1 while the process runs. */
  exitCode: number;
  timedOut: boolean;
  pids: number[];
}

export interface ProcessStats {
  pid: number;
  alive: boolean;
  handles: number;
  gdi: number;
  user: number;
  privateMiB: number;
  vramDedicatedMiB: number;
  vramSharedMiB: number;
  /** Dedicated VRAM per adapter LUID. */
  vramLuids: Record<string, number>;
}

export interface EngineInfo {
  id: number;
  adapterLuid: string;
  gpuRenderer: string;
  nvencActive: boolean;
  nvofActive: boolean;
}

export interface ReferenceVideoInfo {
  id: number;
  /** Visible picture, without the padding the codec adds. */
  width: number;
  height: number;
  /** 0 when the container does not say. */
  fps: number;
  duration: number;
  codec: 'h264' | 'hevc' | 'av1' | 'vp9' | 'vp8' | 'other';
  /** Always true: opening fails when the frames do not come from the GPU's decoder. */
  hardware: boolean;
  adapterLuid: string;
  /** Pixels per tile side; the last column and row may be cut off by the picture edge. */
  tileSize: number;
  tilesX: number;
  tilesY: number;
}

/** The functions of vendor/seek2mp4/native/seek2mp4_gpu.node that vid2html uses. */
export interface NativeAddon {
  listAdapters(): AdapterInfo[];
  getPinnedAdapter(): Outcome<AdapterInfo>;
  selectAdapter(adapters: Pick<AdapterInfo, 'luid' | 'vendorId' | 'vramMiB' | 'software'>[], luid?: string): Outcome<{ index: number }>;

  init(
    width: number, height: number, sub: number, ditherSeed: number, nvenc: boolean, fps: number, qp: number,
    cols: number, rows: number, blurMode: 0 | 1
  ): EngineInfo;
  openNativeVideo(
    engine: number, file: string, x: number, y: number, w: number, h: number, radius: number, fit: string,
    alphaOverlay: number, rate: number, loop: boolean
  ): Outcome<{ width: number; height: number; duration: number; hardware: boolean; adapterLuid: string }>;
  destroy(engine: number): void;

  openReferenceVideo(file: string): Outcome<ReferenceVideoInfo>;
  /** `times`: one float64 (seconds) per frame. `tiles`: tilesX * tilesY * 16 bytes per frame, see src/ingest/tiles.ts. */
  analyzeReferenceVideo(video: number, maxFrames: number): Promise<Outcome<{ frames: number; eof: boolean; times: Buffer; tiles: Buffer }>>;
  readReferenceFrame(video: number, seconds: number): Promise<Outcome<{ time: number; width: number; height: number; rgb: Buffer }>>;
  /** `liveReferences` is 0 when the video's D3D11 device, and so all of its VRAM, is gone. */
  closeReferenceVideo(video: number): Outcome<{ liveReferences: number }>;

  /** Stage 4. These four run in the Electron main process, see src/verify/osr-main.cjs. */
  openFrameDiff(file: string): Outcome<{ id: number; width: number; height: number; tileSize: number; tilesX: number; tilesY: number; bt709: boolean; adapterLuid: string }>;
  loadDiffFrame(diff: number, seconds: number): Promise<Outcome<{ time: number }>>;
  diffFrame(diff: number, seconds: number, ntHandle: Buffer, marker: [row: number, color: number], masks: number[], crops: number[]):
    Outcome<{ shown: false } | { shown: true; tiles: Buffer; crops: Buffer[] }>;
  closeFrameDiff(diff: number): Outcome<{ liveReferences: number }>;

  createTextureReader(luid?: string): Outcome<{ id: number; adapterLuid: string }>;
  readTextureRegions(reader: number, ntHandle: Buffer, regions: number[]):
    Outcome<{ textureWidth: number; textureHeight: number; format: 'bgra' | 'rgba'; regions: Buffer[] }>;
  destroyTextureReader(reader: number): boolean;

  spawnInJob(
    commandLine: string, cwd: string, env: string[], logPath: string,
    jobMemoryMiB: number, processMemoryMiB: number, maxProcesses: number, deadlineMs: number
  ): Outcome<{ id: number; pid: number }>;
  getJobInfo(job: number): Outcome<JobInfo>;
  setJobDeadline(job: number, ms: number): boolean;
  killJob(job: number): boolean;
  closeJob(job: number): boolean;
  getProcessStats(pids: number[]): ProcessStats[];
}

let cached: NativeAddon | undefined;

export function loadAddon(): NativeAddon {
  if (!cached) {
    if (!fs.existsSync(ADDON_PATH)) throw new Error(`${ADDON_PATH} is missing; run "npm run build:native".`);
    cached = createRequire(import.meta.url)(ADDON_PATH) as NativeAddon;
  }
  return cached;
}

export function unwrap<T>(result: Outcome<T>): { ok: true } & T {
  if (!result.ok) throw new Error(result.error);
  return result;
}

/** The discrete NVIDIA adapter every stage must use. Throws when there is none. */
export function pinnedAdapter(): AdapterInfo {
  return unwrap(loadAddon().getPinnedAdapter());
}

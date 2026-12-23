// T4.3 acceptance benchmark: compiles every video of a folder, one after the other in this process, and checks the
// acceptance criteria of specs/001-video-to-html-v1/spec.md.
//   npm run bench -- --videos <folder> [--cut <video> [--audio <file>]] [--vlm-url <url> [--vlm-mode all]] [--max-repair-loops 2]
//                    [--fresh] [--report out/bench/report.json]
// --cut fills an empty folder with ten 60-second clips of one long video (needs ffmpeg). Without --vlm-url there is no
// model, so no repair either; with it, the model gets every shot unless --vlm-mode auto is given. --fresh repeats Stages 1 and 2. The key of the server comes from VLM_API_KEY.
// The exit code is 1 if a criterion is not met.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { compile, VLM_MODES } from '../dist/compile.js';
import { loadAddon, pinnedAdapter } from '../dist/native/addon.js';
import { validateHtml } from '../dist/synthesis/validator.js';
import { VlmError } from '../dist/synthesis/vlm.js';
import { judgeLeak, type LeakVerdict } from '../dist/verify/leak.js';
import { MIN_SSIM } from '../dist/verify/stage4.js';
import type { BundleReport } from '../dist/verify/report.js';
import { REJECTED } from '../test/unit/payloads.ts';

const LIMITS = { tokensPerMinute: 8000, compression: 15, f1: 0.95, loopSeconds: 5, videos: 10 };
const CLIP_SECONDS = 60;

const { values } = parseArgs({
  options: {
    videos: { type: 'string', default: 'out/bench/videos' }, cut: { type: 'string' }, audio: { type: 'string' }, fresh: { type: 'boolean', default: false },
    'vlm-url': { type: 'string' }, 'vlm-mode': { type: 'string', default: 'all' }, 'max-repair-loops': { type: 'string', default: '2' }, report: { type: 'string', default: 'out/bench/report.json' }
  }
});

interface VideoResult {
  video: string;
  ok: boolean;
  error?: string;
  /** Shots whose HTML came from the model, and all shots. */
  byModel?: number;
  shotCount?: number;
  report?: BundleReport;
  /** Of this process, after the video. */
  handles: number;
  vramMiB: number;
  /** Highest use of the whole graphics card while this video was compiled; other programs count too. */
  peakGpuMiB: number;
}

/** `passed` is null for a number that is only reported. */
interface Criterion { criterion: string; limit: string; measured: unknown; passed: boolean | null }

function cutClips(video: string, audio: string | undefined, folder: string): void {
  const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video], { encoding: 'utf8' }));
  if (!(seconds >= LIMITS.videos * CLIP_SECONDS)) throw new Error(`${video} is too short for ${LIMITS.videos} clips`);
  for (let i = 0; i < LIMITS.videos; i++) {
    const at = ['-ss', ((i * (seconds - CLIP_SECONDS)) / (LIMITS.videos - 1)).toFixed(2), '-t', String(CLIP_SECONDS)];
    const file = path.join(folder, `clip-${String(i + 1).padStart(2, '0')}.mp4`);
    execFileSync('ffmpeg', ['-v', 'error', '-y', ...at, '-i', video, ...(audio ? [...at, '-i', audio, '-map', '0:v:0', '-map', '1:a:0'] : []),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', file]);
    console.log(`cut ${file}`);
  }
}

/** The use of the graphics card, twice a second. `take()` gives the peak since the last call. */
function watchGpu(): { take(): number; stop(): void } {
  let peak = 0;
  const child = spawn('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-lms', '500'], { stdio: ['ignore', 'pipe', 'ignore'] });
  child.on('error', (error) => console.error(`nvidia-smi: ${error.message}`));
  child.stdout.setEncoding('utf8').on('data', (text: string) => { peak = Math.max(peak, ...text.split('\n').map(Number).filter((n) => n > 0)); });
  return { take: () => { const p = peak; peak = 0; return p; }, stop: () => child.kill() };
}

const messages = (error: unknown): string => (error instanceof Error ? [error.message, error.cause ? messages(error.cause) : ''].join(' ').trim() : String(error));
const isOutOfMemory = (text: string): boolean => /out of (video )?memory|OUTOFMEMORY|0x8007000e|0x887a0005|failed to allocate|bad_alloc/i.test(text);

const folder = path.resolve(values.videos);
fs.mkdirSync(folder, { recursive: true });
const find = (): string[] => fs.readdirSync(folder).filter((f) => /\.(mp4|mkv|webm)$/i.test(f)).sort();
if (values.cut && find().length === 0) cutClips(values.cut, values.audio, folder);
const videos = find();
if (videos.length === 0) throw new Error(`No videos in ${folder}. Put some there, or cut one with --cut <video>.`);

const addon = loadAddon();
const adapter = pinnedAdapter();
const outRoot = path.join(path.dirname(folder), 'pages');
const vlm = values['vlm-url'] ? { url: values['vlm-url'], ...(process.env.VLM_API_KEY ? { apiKey: process.env.VLM_API_KEY } : {}) } : null;
const vlmMode = VLM_MODES.find((m) => m === values['vlm-mode']);
if (!vlmMode) throw new Error(`--vlm-mode takes ${VLM_MODES.join(', ')}`);
const gpu = watchGpu();
const results: VideoResult[] = [];
const began = performance.now();
/** Why the model server failed. No more work goes to a server that failed. */
let serverError: string | null = null;
for (const video of videos) {
  if (serverError !== null) break;
  const outDir = path.join(outRoot, path.parse(video).name);
  if (values.fresh) fs.rmSync(`${outDir}.work`, { recursive: true, force: true });
  gpu.take();
  console.log(`\n${video}`);
  const result: Partial<VideoResult> = {};
  try {
    const { shots, report } = await compile(path.join(folder, video), { outDir, vlm, vlmMode, maxRepairLoops: Number(values['max-repair-loops']), log: (m) => {
      console.log(`  ${m}`);
      if (m.startsWith('Stage 4: no more repairs: ')) serverError = m;
    } });
    Object.assign(result, { report, byModel: shots.filter((s) => s.by === 'model').length, shotCount: shots.length });
    if ('error' in report.stage4) result.error = report.stage4.error;
  } catch (error) {
    result.error = messages(error);
    if (vlm && error instanceof VlmError) serverError = result.error;
  }
  const me = addon.getProcessStats([process.pid])[0]!;
  results.push({ video, ok: !result.error, ...result, handles: me.handles, vramMiB: me.vramDedicatedMiB + me.vramSharedMiB, peakGpuMiB: gpu.take() });
  if (result.error) console.log(`  FAILED: ${result.error}`);
}
gpu.stop();
const notRun = videos.slice(results.length);
if (serverError !== null) console.log(`\nStopped, because the model server failed. Not run: ${notRun.join(', ') || 'none'}`);

const reports = results.flatMap((r) => (r.report ? [r.report] : []));
const checks = reports.flatMap((r) => ('error' in r.stage4 ? [] : [r.stage4]));
const shots = checks.flatMap((c) => c.shots).filter((s) => s.ssim !== null);
const loops = checks.flatMap((c) => c.loops);
const all = results.every((r) => r.ok) && notRun.length === 0;
const max = (values: number[]): number | null => (values.length ? Math.max(...values) : null);
const min = (values: number[]): number | null => (values.length ? Math.min(...values) : null);
const leak = (values: number[]): LeakVerdict | null => (values.length >= 6 ? judgeLeak({ iterations: values.map((_, i) => i), values }, 0.5) : null);

// The payloads alone, and hidden in every page that was just written.
const pages = videos.map((v) => path.join(outRoot, path.parse(v).name, 'index.html')).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'utf8'));
const accepted: string[] = [];
for (const [, payload] of REJECTED) {
  for (const html of [payload, ...pages.map((p) => p.replace('</section>', () => `${payload}</section>`))]) {
    if (validateHtml(html, { allowCompilerScripts: html !== payload }).violations.length === 0) accepted.push(payload);
  }
}
const pagesValid = pages.every((p) => validateHtml(p, { allowCompilerScripts: true }).violations.length === 0);

const tokens = max(reports.map((r) => r.tokensPerMinute));
const ratio = min(reports.map((r) => r.compression.ratio));
const f1 = min(checks.filter((c) => c.shots.length > 0).map((c) => c.text.f1));
const ssim = shots.map((s) => s.ssim!).sort((a, b) => a - b);
const slowest = max(loops.map((l) => l.seconds));
const outOfMemory = results.filter((r) => r.error && isOutOfMemory(r.error)).length;
const leaks = { handles: leak(results.map((r) => r.handles)), vramMiB: leak(results.map((r) => r.vramMiB)) };
const blocked = [...new Set(checks.flatMap((c) => c.blockedRequests))];

const criteria: Criterion[] = [
  { criterion: '1. tokens per minute of video', limit: `<= ${LIMITS.tokensPerMinute}`, measured: { highest: tokens }, passed: all && tokens !== null && tokens <= LIMITS.tokensPerMinute },
  { criterion: '1. fewer tokens than one picture per second', limit: `>= ${LIMITS.compression}x`, measured: { lowest: ratio }, passed: all && ratio !== null && ratio >= LIMITS.compression },
  { criterion: '2. text of the page against the OCR text (F1)', limit: `>= ${LIMITS.f1}`, measured: { lowest: f1 }, passed: all && f1 !== null && f1 >= LIMITS.f1 },
  {
    criterion: '3. SSIM of every 2D shot', limit: 'reported only', passed: null,
    measured: { lowest: ssim[0] ?? null, median: ssim[ssim.length >> 1] ?? null, shots: ssim.length, reachRepairGoal: ssim.filter((s) => s >= MIN_SSIM).length, repairGoal: MIN_SSIM }
  },
  {
    criterion: '3. render and compare, per loop', limit: `< ${LIMITS.loopSeconds} s`, passed: all && slowest !== null && slowest < LIMITS.loopSeconds,
    measured: { slowest, loops: loops.length, slowestWithoutVideoDecoding: max(loops.map((l) => l.seconds - l.decodeSeconds)) }
  },
  {
    criterion: '4. batch without memory errors, crashes or leaks', limit: `${LIMITS.videos} videos, 0 errors, 0 leaks`,
    measured: { videos: results.length, failed: results.filter((r) => !r.ok).length, outOfMemory, leaks, peakGpuMiB: max(results.map((r) => r.peakGpuMiB)) },
    passed: all && results.length >= LIMITS.videos && outOfMemory === 0 && Object.values(leaks).every((l) => l !== null && !l.leaked)
  },
  {
    criterion: '5. injected scripts and handlers are refused, no network requests', limit: 'all refused, 0 requests',
    measured: { payloads: REJECTED.length, pages: pages.length, accepted, pagesValid, requests: blocked }, passed: all && pages.length > 0 && accepted.length === 0 && pagesValid && blocked.length === 0
  }
];

const report = {
  version: 1, date: new Date().toISOString(), passed: criteria.every((c) => c.passed !== false), criteria,
  setup: { adapter: adapter.name, model: vlm !== null, vlmMode: vlm ? vlmMode : 'none', maxRepairLoops: Number(values['max-repair-loops']), seconds: Math.round((performance.now() - began) / 1000) },
  notes: [
    'Tokens are an estimate by src/synthesis/tokens.ts. A picture counts as 1,568 tokens at most.',
    'The F1 compares the page with the text that the OCR read. It says nothing about mistakes of the OCR itself.',
    'Seconds per loop include decoding the video and exclude the answers of the model.'
  ],
  serverError, notRun, videos: results
};
fs.mkdirSync(path.dirname(path.resolve(values.report)), { recursive: true });
fs.writeFileSync(values.report, `${JSON.stringify(report, (_, v) => (typeof v === 'number' ? Number(v.toFixed(4)) : v), 2)}\n`);
console.log('');
for (const c of criteria) console.log(`${c.passed === null ? 'INFO' : c.passed ? 'PASS' : 'FAIL'}  ${c.criterion} (${c.limit}): ${JSON.stringify(c.measured)}`);
console.log(`\n${path.resolve(values.report)}`);
process.exitCode = report.passed ? 0 : 1;

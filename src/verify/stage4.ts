import { encodePng } from '../ingest/png.js';
import type { SceneIR } from '../ir/schema.js';
import { replacePage } from '../synthesis/bundle.js';
import { FragmentError } from '../synthesis/fragment.js';
import { spread } from '../synthesis/pictures.js';
import { applyRepair, buildRepairPrompt, readRepair, type ElementPlace, type PagePart, type RepairPlace } from '../synthesis/repair.js';
import { assemblePage } from '../synthesis/synthesize.js';
import { HtmlValidationError } from '../synthesis/validator.js';
import { VlmError, type Vlm } from '../synthesis/vlm.js';
import { addSums, scoreOf, sumTiles, worstPlaces, type DiffSums } from './frame-diff.js';
import { collectElements, placeElements, type PageElement } from './layout.js';
import { OsrDaemon, type Region, type VideoInfo } from './osr-daemon.js';
import { collectText, compareText, textOfShot, textScore, type TextScore } from './text.js';

/**
 * Stage 4: renders the page in Electron, compares its 2D shots with the video on the GPU, and lets the model repair
 * the shots that fail. Live-action shots have no picture to compare with (constitution law 5).
 */

/** The goal of the repair loop: a 2D shot below it goes to the model. The specification has no limit for the SSIM. */
export const MIN_SSIM = 0.88;
export const DEFAULT_REPAIR_LOOPS = 2;
/**
 * How long Electron may take for one command. A limit only for a page that hangs, so it has to be far above what a page
 * takes: the page of a 4.5-hour video (1.8 MB) loaded in 19 s, and its text was collected in 23 s. It gets 200 s.
 */
export const commandLimitMs = (htmlBytes: number): number => Math.ceil(15_000 + htmlBytes / 10);
/** Moments of a shot that are compared. */
const MOMENTS = 6;
/** The page rounds times to 0.1 s, so just after a keyframe it can still show the state before. */
const AFTER_KEYFRAME = 0.05;
/** A repair has to be worth its characters. */
const MIN_GAIN = 0.002;
/** After this many seconds of a loop, no further lines of answers are tried. The specification allows 5 s. */
const TRY_SECONDS = 3.5;

/** Parts of the page that are not on the screen of the video: speech, states, descriptions, the masked camera picture, and a scroll bar. */
const HIDE = '.speech,.state,figcaption,img[src^="assets/inset-"]{display:none!important}::-webkit-scrollbar{display:none}';

export interface RepairReport {
  loop: number;
  /** With what was kept of the answer, else with all of it. Null if nothing in it could be tried. */
  ssim: number | null;
  used: boolean;
  /** Lines of the answer that were kept, of those that could be applied. */
  kept?: string;
  why?: string;
}

export interface ShotCheck {
  shot: number;
  start: number;
  end: number;
  /** Null if the whole picture is masked. */
  ssim: number | null;
  psnr: number | null;
  passed: boolean;
  /** Before any repair. */
  firstSsim: number | null;
  moments: { t: number; ssim: number | null }[];
  repairs: RepairReport[];
}

export interface LoopReport {
  /** 0 is the check before any repair. */
  loop: number;
  shots: number;
  frames: number;
  /** Pages that were rendered: the whole answers first, then their lines. */
  pages: number;
  /** Decoding, rendering and comparing, with the worst crops. */
  seconds: number;
  /** The part of `seconds` for decoding the frames of the video. Later loops find them in VRAM. */
  decodeSeconds: number;
  /** Answers of the model for this loop. */
  modelSeconds: number;
}

export interface Stage4Report {
  minSsim: number;
  shots: ShotCheck[];
  loops: LoopReport[];
  /** Starting Electron and opening the video. */
  setupSeconds: number;
  text: TextScore;
  /** Highest use of graphics memory by Electron, at the end of a loop. */
  vramMiB: number;
  /** Requests that the page tried and Electron refused. A page of this program makes none. */
  blockedRequests: string[];
}

export interface Stage4Options {
  /** The file that Stage 1 read. */
  video: string;
  /** The bundle. Its index.html is replaced when a repair helps. */
  outDir: string;
  ir: SceneIR;
  parts: PagePart[];
  /** Null to check only. */
  vlm: Vlm | null;
  /** The model repairs these shots only. */
  only?: ReadonlySet<number>;
  maxLoops?: number;
  /** For a model on this computer: resolves when its graphics memory is free. Electron then ends before each question. */
  untilGpuIsFree?: () => Promise<void>;
  signal?: AbortSignal;
  log?: (message: string) => void;
  onAnswer?: (shot: number, loop: number, answer: string) => void;
}

/** When to compare a shot: just after its keyframes, which show each state once it has settled. */
export function momentsOf(ir: SceneIR, shot: number, count = MOMENTS): number[] {
  const { start, end, keyframes } = ir.shots[shot]!;
  const last = Math.max(start, end - 0.01);
  return spread([...new Set(keyframes.map((k) => Math.min(last, ir.keyframes[k]!.time + AFTER_KEYFRAME)))], count);
}

/** Camera pictures in the corner at this time. */
export const masksAt = (ir: SceneIR, shot: number, t: number): Region[] =>
  ir.shots[shot]!.insets.filter((i) => t >= i.start && t <= i.end).map(({ box: [x, y, w, h] }) => {
    const [left, top] = [Math.floor(x), Math.floor(y)];
    return [left, top, Math.ceil(x + w) - left, Math.ceil(y + h) - top];
  });

interface Measured { text: ReturnType<typeof compareText>; sums: DiffSums; moments: { t: number; sums: DiffSums }[]; places: RepairPlace[]; elements: ElementPlace[] }

export async function runStage4({ video, outDir, ir, parts, vlm, only, maxLoops = DEFAULT_REPAIR_LOOPS, untilGpuIsFree, signal, log = () => {}, onAnswer }: Stage4Options): Promise<{ report: Stage4Report; parts: PagePart[] }> {
  const { width, height } = ir.video;
  const best = [...parts];
  const twoD = ir.shots.flatMap((s, i) => (s.class === '2d_structured' && s.keyframes.length > 0 ? [i] : []));
  const loops: LoopReport[] = [];
  const blocked = new Set<string>();
  let setupSeconds = 0;
  let vramMiB = 0;
  let daemon: OsrDaemon | null = null;
  let info: VideoInfo;

  const start = async (htmlBytes: number): Promise<OsrDaemon> => {
    if (daemon) return daemon;
    await untilGpuIsFree?.();
    const began = performance.now();
    const started = (daemon = await OsrDaemon.start({ width, height, commandTimeoutMs: commandLimitMs(htmlBytes) }));
    info = await started.openVideo(video);
    setupSeconds += (performance.now() - began) / 1000;
    return started;
  };
  const stop = async (): Promise<void> => {
    const running = daemon;
    daemon = null;
    await running?.close();
  };

  /** Renders these parts and compares the shots, pictures and text, and adds the work to `report`. Crops are for the next question. */
  const measure = async (page: PagePart[], shots: number[], withCrops: boolean, report: LoopReport): Promise<Map<number, Measured>> => {
    const { html, sectionOf } = assemblePage(ir, page);
    replacePage(outDir, html);
    const osr = await start(Buffer.byteLength(html));
    const began = performance.now();
    await osr.load(outDir, HIDE);
    const found = new Map<number, Measured>();
    const pictures: { place: RepairPlace; video: Buffer; page: Buffer }[] = [];
    let frames = 0;
    let decodeMs = 0;
    for (const shot of shots) {
      const moments: { t: number; sums: DiffSums; tiles: Buffer }[] = [];
      for (const t of momentsOf(ir, shot)) {
        signal?.throwIfAborted();
        const { tiles, decodeMs: ms } = await osr.compare(t, { masks: masksAt(ir, shot, t) });
        decodeMs += ms;
        moments.push({ t, tiles, sums: sumTiles(tiles) });
        frames++;
      }
      const sums = addSums(moments.map((m) => m.sums));
      const places: RepairPlace[] = [];
      let elements: ElementPlace[] = [];
      const section = sectionOf[shot]!;
      if (withCrops && section !== null && sums.windows > 0 && scoreOf(sums).ssim < MIN_SSIM) {
        const worst = moments.filter((m) => m.sums.windows > 0).reduce((a, b) => (scoreOf(b.sums).ssim < scoreOf(a.sums).ssim ? b : a));
        const found = worstPlaces(worst.tiles, info);
        const { crops } = await osr.compare(worst.t, { masks: masksAt(ir, shot, worst.t), crops: found.map((p) => p.box) });
        frames++;
        const keyframe = ir.shots[shot]!.keyframes.findLast((k) => ir.keyframes[k]!.time <= worst.t) ?? ir.shots[shot]!.keyframes[0]!;
        elements = placeElements(ir, keyframe, await osr.evaluate(collectElements(section)) as PageElement[]);
        found.forEach((p, i) => {
          const place = { ...p, videoImage: Buffer.alloc(0), pageImage: Buffer.alloc(0) };
          places.push(place);
          pictures.push({ place, ...crops[i]! });
        });
      }
      found.set(shot, { text: compareText('', ''), sums, moments, places, elements });
    }
    report.pages++;
    report.frames += frames;
    report.seconds += (performance.now() - began) / 1000;
    report.decodeSeconds += decodeMs / 1000;
    const texts = await osr.evaluate(collectText(shots.map((s) => ({ section: sectionOf[s]!, times: momentsOf(ir, s, Infinity) })))) as string[];
    shots.forEach((s, i) => { found.get(s)!.text = compareText(textOfShot(parts[s]!.shot), texts[i]!); });
    vramMiB = Math.max(vramMiB, osr.job.stats().reduce((sum, p) => sum + p.vramDedicatedMiB, 0));
    for (const request of (await osr.status()).blocked) blocked.add(request);
    for (const { place, video: a, page: b } of pictures) {
      const [, , w, h] = place.box;
      place.videoImage = await encodePng(a, w, h);
      place.pageImage = await encodePng(b, w, h);
    }
    return found;
  };

  try {
    const startLoop = (loop: number, shots: number, modelSeconds: number): LoopReport => {
      const report = { loop, shots, frames: 0, pages: 0, seconds: 0, decodeSeconds: 0, modelSeconds };
      loops.push(report);
      return report;
    };
    const endLoop = async ({ loop, shots, frames, seconds }: LoopReport): Promise<void> => {
      log(`Stage 4: ${loop === 0 ? 'check' : `repair loop ${loop}`}: ${shots} shots, ${frames} pictures in ${seconds.toFixed(1)} s`);
      if (untilGpuIsFree) await stop();
    };
    let first = new Map<number, Measured>();
    if (twoD.length > 0) {
      const check = startLoop(0, twoD.length, 0);
      first = await measure(best, twoD, vlm !== null && maxLoops > 0, check);
      await endLoop(check);
    }
    const now = new Map(first);
    const repairs = new Map<number, RepairReport[]>(twoD.map((s) => [s, []]));
    const failed = new Map<number, { answer: string; why: string }>();
    const ssimOf = (m: Measured): number | null => (m.sums.windows === 0 ? null : scoreOf(m.sums).ssim);
    const isPassed = (m: Measured): boolean => (ssimOf(m) ?? 1) >= MIN_SSIM;

    for (let loop = 1; vlm && loop <= maxLoops; loop++) {
      const open = twoD.filter((s) => (only?.has(s) ?? true) && !isPassed(now.get(s)!));
      if (open.length === 0) break;
      const tries = new Map<number, { lines: string[]; answer: string }>();
      const began = performance.now();
      let gone: string | null = null;
      for (const s of open) {
        signal?.throwIfAborted();
        const { places, elements } = now.get(s)!;
        const ssim = ssimOf(now.get(s)!)!;
        const last = failed.get(s);
        let answer = '';
        try {
          log(`Stage 4: shot ${s + 1} has SSIM ${ssim.toFixed(3)}; asking the model for repair ${loop} of ${maxLoops}`);
          const got = await vlm.chat(buildRepairPrompt({ part: best[s]!, size: { width, height }, ssim, goal: MIN_SSIM, places, elements, ...(last ? { failed: last } : {}) }), { maxTokens: 500, ...(signal ? { signal } : {}) });
          answer = got.text;
          onAnswer?.(s, loop, answer);
          tries.set(s, { lines: readRepair(best[s]!, answer), answer }); // a line that was cut off is no line
        } catch (error) {
          if (error instanceof VlmError) {
            gone = error.message;
            break;
          }
          if (!(error instanceof FragmentError) && !(error instanceof HtmlValidationError)) throw error;
          repairs.get(s)!.push({ loop, ssim: null, used: false, why: error.message });
          failed.set(s, { answer, why: error.message });
        }
      }
      const modelSeconds = (performance.now() - began) / 1000;
      if (tries.size > 0) {
        const work = startLoop(loop, tries.size, modelSeconds);
        const kept = new Map<number, number>();
        const whole = new Map<number, { ssim: number | null; why: string }>();
        /** Renders one change for several shots at once, and keeps it where it helps. */
        const attempt = async (change: (s: number) => string[]): Promise<void> => {
          const parts = new Map<number, PagePart>();
          for (const s of tries.keys()) {
            const lines = change(s);
            if (lines.length === 0) continue;
            try {
              parts.set(s, applyRepair(best[s]!, lines));
            } catch (error) {
              if (!(error instanceof FragmentError) && !(error instanceof HtmlValidationError)) throw error;
              if (!whole.has(s)) whole.set(s, { ssim: null, why: error.message });
            }
          }
          if (parts.size === 0) return;
          const got = await measure(best.map((p, i) => parts.get(i) ?? p), [...parts.keys()], false, work);
          for (const [s, part] of parts) {
            const [before, after] = [ssimOf(now.get(s)!)!, ssimOf(got.get(s)!)!];
            const lost = now.get(s)!.text.equal - got.get(s)!.text.equal;
            if (lost <= 0 && after >= before + MIN_GAIN) {
              best[s] = part;
              now.set(s, got.get(s)!);
              kept.set(s, (kept.get(s) ?? 0) + change(s).length);
            } else if (!whole.has(s)) whole.set(s, { ssim: after, why: lost > 0 ? `${lost} words cannot be read any more` : `the similarity went from ${before.toFixed(3)} to ${after.toFixed(3)}` });
          }
        };
        await attempt((s) => tries.get(s)!.lines);
        const single = new Set([...tries].filter(([s, { lines }]) => !kept.has(s) && lines.length > 1).map(([s]) => s));
        const most = Math.max(0, ...[...single].map((s) => tries.get(s)!.lines.length));
        for (let i = 0; i < most && work.seconds < TRY_SECONDS; i++) await attempt((s) => (single.has(s) ? tries.get(s)!.lines.slice(i, i + 1) : []));

        for (const [s, { lines, answer }] of tries) {
          const used = kept.has(s);
          const { ssim, why } = whole.get(s) ?? { ssim: null, why: '' };
          repairs.get(s)!.push({ loop, ssim: used ? ssimOf(now.get(s)!) : ssim, used, kept: `${kept.get(s) ?? 0} of ${lines.length}`, ...(used ? {} : { why }) });
          if (used) failed.delete(s);
          else failed.set(s, { answer, why });
        }
        const changed = [...kept.keys()].filter((s) => !isPassed(now.get(s)!));
        if (changed.length > 0 && loop < maxLoops) {
          for (const [s, m] of await measure(best, changed, true, work)) now.set(s, m);
        } else replacePage(outDir, assemblePage(ir, best).html);
        await endLoop(work);
      }
      if (gone !== null) {
        log(`Stage 4: no more repairs: ${gone}`);
        break;
      }
    }

    const report: Stage4Report = {
      minSsim: MIN_SSIM,
      shots: twoD.map((s) => {
        const m = now.get(s)!;
        return {
          shot: s, start: ir.shots[s]!.start, end: ir.shots[s]!.end,
          ssim: ssimOf(m), psnr: m.sums.windows === 0 ? null : scoreOf(m.sums).psnr, passed: isPassed(m), firstSsim: ssimOf(first.get(s)!),
          moments: m.moments.map(({ t, sums }) => ({ t, ssim: sums.windows === 0 ? null : scoreOf(sums).ssim })), repairs: repairs.get(s)!
        };
      }),
      loops, setupSeconds, vramMiB,
      text: textScore(twoD.map((s) => now.get(s)!.text)),
      blockedRequests: [...blocked]
    };
    return { report, parts: best };
  } finally {
    await stop();
  }
}

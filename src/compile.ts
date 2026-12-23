import fs from 'node:fs';
import path from 'node:path';
import { runStage1, type Telemetry } from './ingest/stage1.js';
import { parseSceneIR, type SceneIR } from './ir/schema.js';
import { runStage2 } from './ir/stage2.js';
import { assertBundleDir, writeBundle, writeReport } from './synthesis/bundle.js';
import { decodePng } from './ingest/png.js';
import { screenStyle, shotPicture } from './synthesis/pictures.js';
import { assemblePage, shotsForModel, synthesize, type Synthesis } from './synthesis/synthesize.js';
import { isRefused, UnknownHostError, VlmClient, VlmError, type VlmOptions } from './synthesis/vlm.js';
import { bundleReport, type BundleReport } from './verify/report.js';
import { DEFAULT_REPAIR_LOOPS, masksAt, runStage4 } from './verify/stage4.js';

/**
 * Which shots the model gets: `all`; `none`; or `auto`, those that need it (see shotsForModel()). In `auto`, a server
 * that cannot be reached is no error: the template takes its place.
 */
export const VLM_MODES = ['auto', 'all', 'none'] as const;
export type VlmMode = (typeof VLM_MODES)[number];

export interface CompileOptions {
  outDir: string;
  /** Null to compile without a model. */
  vlm: VlmOptions | null;
  /** Default: `auto`. */
  vlmMode?: VlmMode;
  /** How often the model may repair a 2D shot that does not look like the video. */
  maxRepairLoops?: number;
  /** Stage 4; tests without a graphics card replace it. */
  verify?: typeof runStage4;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

/** Changed after `than`, or `than` does not exist. */
const isNewer = (file: string, than: string): boolean => {
  const [a, b] = [file, than].map((f) => fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs);
  return a !== undefined && (b === undefined || a >= b);
};

export interface Compiled extends Synthesis { report: BundleReport }

/** How long to wait for a model server on this computer to unload its model before Electron starts. */
const UNLOAD_MS = 60_000;

async function untilUnloaded(client: VlmClient, signal?: AbortSignal): Promise<void> {
  for (const until = Date.now() + UNLOAD_MS; (await client.probe(signal))?.inMemory;) {
    if (Date.now() > until) throw new VlmError(`The model server at ${client.url.href} still holds graphics memory that Stage 4 needs. Start it so that it unloads an idle model, for example llama-server with --sleep-idle-seconds 5.`);
    await new Promise((done) => setTimeout(done, 1000));
  }
}

/** What an earlier run left, if it was finished and for the same video. */
function earlierRun(input: string, workDir: string): { telemetry: Telemetry | null; ir: SceneIR | null } {
  const telemetryFile = path.join(workDir, 'telemetry.json');
  const irFile = path.join(workDir, 'scene-ir.json');
  if (!isNewer(telemetryFile, input)) return { telemetry: null, ir: null };
  const telemetry = JSON.parse(fs.readFileSync(telemetryFile, 'utf8')) as Telemetry;
  if (telemetry.source.input !== input) return { telemetry: null, ir: null };
  if (!isNewer(irFile, telemetryFile)) return { telemetry, ir: null };
  try {
    const ir = parseSceneIR(fs.readFileSync(irFile, 'utf8'));
    return { telemetry, ir: ir.partial ? null : ir };
  } catch {
    return { telemetry, ir: null };
  }
}

/**
 * `vid2html compile`: Stages 1 to 4. The results of Stages 1 and 2 go to `<outDir>.work`, beside the bundle, and a
 * second run with the same video continues from them. The stages follow each other, and each returns its VRAM first.
 */
export async function compile(input: string, { outDir, vlm, vlmMode = 'auto', maxRepairLoops = DEFAULT_REPAIR_LOOPS, verify = runStage4, signal, log = () => {} }: CompileOptions): Promise<Compiled> {
  const began = performance.now();
  const out = path.resolve(outDir);
  const workDir = `${out}.work`;
  assertBundleDir(out);
  const abort = signal ? { signal } : {};
  const client = vlm && vlmMode !== 'none' ? new VlmClient(vlm) : null;
  const auto = vlmMode === 'auto';
  const isLocal = client !== null && await client.isThisComputer().catch((error: unknown) => {
    if (auto && error instanceof UnknownHostError) return false;
    throw error;
  });
  let { telemetry, ir } = earlierRun(input, workDir);

  if (client && !ir) {
    // Better now than after minutes of work.
    const found = await client.probe(signal).catch((error: unknown) => {
      if (auto && error instanceof UnknownHostError) return null;
      throw error;
    });
    if (isLocal) {
      if (found?.inMemory) throw new VlmError(`A model server is running at ${client.url.href}. It would share the graphics memory with the other stages. Stop it, and start it when this program asks for it.`);
    } else if (!found) {
      const why = `No connection to a model server at ${client.url.href}`;
      if (!auto) throw new VlmError(why);
      log(`Warning: ${why}. Shots that need it will be tried again in Stage 3.`);
    }
  }
  if (!telemetry) {
    telemetry = await runStage1(input, workDir, { ...abort, onProgress: (step) => log(`Stage 1: ${step}`) });
  } else log('Stage 1: done in an earlier run');
  if (!ir) {
    log('Stage 2: speech and text');
    ir = await runStage2(path.join(workDir, 'telemetry.json'), workDir, abort);
  } else log('Stage 2: done in an earlier run');

  /** The server as long as it works, and the shots for it; without a set, all of them. */
  let model = client;
  const only = client && auto ? { only: shotsForModel(ir) } : {};
  const onLost = (error: VlmError): void => {
    model = null;
    log(`Warning: ${error.message}\n  The remaining shots get the template of the compiler. Their text is complete, but nothing describes the arrows of a diagram or what a camera filmed.\n  To add that, start the model server and run the same command again; Stages 1 and 2 are kept.`);
  };
  if (only.only?.size === 0) {
    log('Stage 3: no shot needs the model');
    model = null;
  } else if (model) {
    try {
      log(`Stage 3: model ${await model.connect(abort)}${only.only ? ` for ${only.only.size} of ${ir.shots.length} shots` : ''}`);
    } catch (error) {
      if (!(error instanceof VlmError)) throw error;
      if (auto && !isRefused(error)) onLost(error);
      else throw new VlmError(`${error.message}\nStages 1 and 2 are done. Start the server and run the same command again to continue, or add --no-vlm. For example: llama-server -m model.gguf --mmproj mmproj.gguf --port 8080`);
    }
  } else log('Stage 3: without a model');
  const answers = path.join(workDir, 'answers');
  fs.rmSync(answers, { recursive: true, force: true });
  fs.mkdirSync(answers, { recursive: true });
  const { keyframes } = telemetry;
  const result = await synthesize(ir, {
    ...abort, ...(model ? { vlm: model } : {}), ...only, ...(auto ? { onLost } : {}),
    style: ({ screen, keyframes: own }) => {
      const k = screen?.keyframe ?? own[own.length >> 1];
      if (k === undefined) return '';
      return screenStyle(decodePng(fs.readFileSync(path.join(workDir, keyframes[k]!.file))), masksAt(ir!, keyframes[k]!.shot, keyframes[k]!.time));
    },
    picture: (shot) => shotPicture(shot.screen ? [keyframes[shot.screen.keyframe]!] : keyframes.filter((k) => k.shot === shot.index), workDir),
    onAnswer: (shot, attempt, answer) => fs.writeFileSync(path.join(answers, `shot-${shot}-${attempt}.txt`), answer),
    onShot: ({ shot, by, refused }, count) => {
      for (const why of refused) log(`  answer refused: ${why}`);
      if (model || by === 'model') log(`Stage 3: shot ${shot + 1} of ${count} by the ${by}`);
    }
  });
  writeBundle(out, { html: result.html, ir, assetRoot: workDir });

  // A model on this computer and Electron must not hold graphics memory at the same time (constitution law 3).
  const untilGpuIsFree = client && isLocal ? { untilGpuIsFree: () => untilUnloaded(client, signal) } : {};
  let page = { html: result.html, tokens: result.tokens, tokensPerMinute: result.tokensPerMinute };
  let { parts } = result;
  let stage4: BundleReport['stage4'];
  try {
    const checked = await verify({
      video: telemetry.source.video, outDir: out, ir, parts, vlm: model, ...only, maxLoops: maxRepairLoops, ...untilGpuIsFree, ...abort, log,
      onAnswer: (shot, loop, answer) => fs.writeFileSync(path.join(answers, `shot-${shot}-repair-${loop}.txt`), answer)
    });
    ({ parts } = checked);
    page = assemblePage(ir, parts);
    stage4 = checked.report;
  } catch (error) {
    signal?.throwIfAborted();
    // The page is finished and valid; only the check is missing. The report says so.
    stage4 = { error: (error as Error).message };
    log(`Stage 4 failed: ${stage4.error}`);
  }
  const report = bundleReport({ ir, tokens: page.tokens, stage4, seconds: (performance.now() - began) / 1000 });
  writeReport(out, report);
  return { ...result, ...page, parts, report };
}

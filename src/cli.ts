#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compile, VLM_MODES, type VlmMode } from './compile.js';
import { MAX_TOKENS_PER_MINUTE } from './synthesis/tokens.js';
import { DEFAULT_VLM_URL } from './synthesis/vlm.js';
import { DEFAULT_REPAIR_LOOPS } from './verify/stage4.js';

const USAGE = `vid2html compile <video file or YouTube link> --out <folder> [options]

  --out <folder>      Gets index.html, seek-runtime.js, scene-ir.json, report.json and assets/.
                      <folder>.work keeps the results of the first stages for the next run.
  --vlm-mode <mode>   Which shots the local model works on. Default: auto
                      auto  what a camera filmed, and diagrams. Without a model server these get
                            the template too, with a warning.
                      all   every shot. A server that cannot be reached is an error.
                      none  no model. All text is there; pictures and diagrams are not described.
  --no-vlm            The same as --vlm-mode none.
  --vlm-url <url>     Local model server with the OpenAI API, on this computer or in the
                      local network. Default: ${DEFAULT_VLM_URL}
  --vlm-model <name>  Default: the first model that the server lists.
  --vlm-api-key <key> For a server that asks for one. The environment variable VLM_API_KEY does the
                      same and keeps the key out of the history of the shell.
  --max-repair-loops <n>
                      How often the model may repair the look of a 2D shot of its own that does not
                      match the video, 0 to 5. Default: ${DEFAULT_REPAIR_LOOPS}
`;

export interface CliCommand { input: string; outDir: string; vlm: { url: string; model?: string; apiKey?: string } | null; vlmMode: VlmMode; maxRepairLoops: number }

/** Null if the user asked for help. */
export function parseCommand(args: string[], env: NodeJS.ProcessEnv = process.env): CliCommand | null {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      out: { type: 'string' }, 'vlm-mode': { type: 'string' }, 'vlm-url': { type: 'string' }, 'vlm-model': { type: 'string' }, 'vlm-api-key': { type: 'string' }, 'max-repair-loops': { type: 'string' },
      'no-vlm': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
    }
  });
  if (values.help) return null;
  const [command, input, ...more] = positionals;
  if (command !== 'compile') throw new Error(command === undefined ? 'The command is missing' : `Unknown command: ${command}`);
  if (input === undefined || more.length > 0) throw new Error('compile takes one video');
  if (!values.out) throw new Error('--out is missing');
  if (values['no-vlm'] && (values['vlm-mode'] ?? 'none') !== 'none') throw new Error('--no-vlm is --vlm-mode none; use one of them');
  const vlmMode = values['no-vlm'] ? 'none' : VLM_MODES.find((m) => m === (values['vlm-mode'] ?? 'auto'));
  if (!vlmMode) throw new Error(`--vlm-mode takes ${VLM_MODES.join(', ')}`);
  if (vlmMode === 'none' && (values['vlm-url'] !== undefined || values['vlm-model'] !== undefined || values['vlm-api-key'] !== undefined)) throw new Error('--vlm-mode none goes without the other --vlm options');
  const loops = values['max-repair-loops'] ?? String(DEFAULT_REPAIR_LOOPS);
  if (!/^[0-5]$/.test(loops)) throw new Error('--max-repair-loops takes a number from 0 to 5');
  const model = values['vlm-model'];
  const apiKey = values['vlm-api-key'] ?? (env['VLM_API_KEY'] || undefined);
  return { input, outDir: values.out, vlmMode, maxRepairLoops: Number(loops), vlm: vlmMode === 'none' ? null : { url: values['vlm-url'] ?? DEFAULT_VLM_URL, ...(model === undefined ? {} : { model }), ...(apiKey === undefined ? {} : { apiKey }) } };
}

export async function main(args: string[]): Promise<number> {
  let command: CliCommand | null;
  try {
    command = parseCommand(args);
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (!command) {
    console.log(USAGE);
    return 0;
  }
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort(new Error('Stopped')));
  const started = Date.now();
  try {
    const { tokens, tokensPerMinute, shots, report } = await compile(command.input, { ...command, signal: stop.signal, log: (m) => console.error(m) });
    const byModel = shots.filter((s) => s.by === 'model').length;
    console.log(`${path.join(command.outDir, 'index.html')}: about ${tokens} tokens, ${tokensPerMinute} per minute of video; ${byModel} of ${shots.length} shots by the model; ${Math.round((Date.now() - started) / 1000)} s`);
    const { stage4 } = report;
    if ('error' in stage4) console.error(`Warning: the page was not compared with the video: ${stage4.error}`);
    else console.log(`${stage4.shots.filter((s) => s.passed).length} of ${stage4.shots.length} 2D shots look like the video (SSIM ${stage4.minSsim} or more); details in ${path.join(command.outDir, 'report.json')}`);
    if (tokensPerMinute > MAX_TOKENS_PER_MINUTE) console.error(`Warning: the limit is ${MAX_TOKENS_PER_MINUTE} tokens per minute`);
    return 0;
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    return 1;
  }
}

const started = process.argv[1];
if (started !== undefined && fs.realpathSync(started) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));

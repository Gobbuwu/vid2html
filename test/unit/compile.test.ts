import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseCommand } from '../../src/cli.js';
import { compile } from '../../src/compile.js';
import { decodePng, encodePng } from '../../src/ingest/png.js';
import { parseSceneIR } from '../../src/ir/schema.js';
import { assetsOf, RUNTIME_FILE, writeBundle } from '../../src/synthesis/bundle.js';
import { halve, shotPicture, spread } from '../../src/synthesis/pictures.js';
import { synthesize } from '../../src/synthesis/synthesize.js';
import type { runStage4, Stage4Report } from '../../src/verify/stage4.js';
import { sampleIR } from './scene-sample.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid2html-test-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function writeAssets(root: string): void {
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
  for (const asset of assetsOf(sampleIR())) fs.writeFileSync(path.join(root, asset), asset);
}
const list = (root: string): string[] => fs.readdirSync(root, { recursive: true }).map((f) => String(f).replaceAll('\\', '/')).sort();
const BUNDLE = ['assets', 'assets/icon-0001.webp', 'assets/inset-0001.webp', 'assets/keyframe-0001.webp', 'assets/keyframe-0002.webp', 'index.html', 'scene-ir.json', 'seek-runtime.js'];
const COMPILED = [...BUNDLE, 'report.json'].sort();
const noGpu = async (): Promise<never> => { throw new Error('no graphics card'); };

describe('writeBundle', () => {
  it('writes the four parts, and replaces an earlier bundle', async () => {
    writeAssets(dir);
    const out = path.join(dir, 'out');
    const { html } = await synthesize(sampleIR());
    writeBundle(out, { html, ir: sampleIR(), assetRoot: dir });
    fs.writeFileSync(path.join(out, 'assets', 'icon-0099.webp'), 'old');
    writeBundle(out, { html, ir: sampleIR(), assetRoot: dir });
    expect(list(out)).toEqual(BUNDLE);
    expect(fs.readFileSync(path.join(out, 'index.html'), 'utf8')).toBe(html);
    expect(fs.readFileSync(path.join(out, 'seek-runtime.js'))).toEqual(fs.readFileSync(RUNTIME_FILE));
    expect(parseSceneIR(fs.readFileSync(path.join(out, 'scene-ir.json'), 'utf8'))).toEqual(sampleIR());
  });

  it.each(['<script>alert(1)</script>', '<img src="data:image/webp;base64,AAAA">', '<p onclick="x()">a</p>', '<img src="assets/other.webp" alt="">'])('writes nothing if the page has %s', (html) => {
    writeAssets(dir);
    const out = path.join(dir, 'out');
    expect(() => writeBundle(out, { html, ir: sampleIR(), assetRoot: dir })).toThrow();
    expect(fs.existsSync(out)).toBe(false);
  });

  it('writes nothing if a picture is missing, or into a folder with other files', () => {
    const out = path.join(dir, 'out');
    expect(() => writeBundle(out, { html: '<p>', ir: sampleIR(), assetRoot: dir })).toThrow(/is missing/);
    writeAssets(dir);
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'index.html'), 'mine');
    expect(() => writeBundle(out, { html: '<p>', ir: sampleIR(), assetRoot: dir })).toThrow(/other files/);
    expect(fs.readFileSync(path.join(out, 'index.html'), 'utf8')).toBe('mine');
  });
});

describe('compile', () => {
  let server: http.Server | undefined;
  afterEach(() => { server?.closeAllConnections(); server?.close(); server = undefined; });

  /** The results of Stages 1 and 2, as a run leaves them. */
  async function finishedStages(input: string, out: string): Promise<void> {
    const work = `${out}.work`;
    writeAssets(work);
    fs.mkdirSync(path.join(work, 'keyframes'));
    fs.writeFileSync(path.join(work, 'keyframes', '0001.png'), await encodePng(Buffer.alloc(4 * 4 * 3, 7), 4, 4));
    const keyframes = sampleIR().keyframes.map(({ time, shot }) => ({ file: 'keyframes/0001.png', time, shot }));
    fs.writeFileSync(path.join(work, 'telemetry.json'), JSON.stringify({ source: { input }, keyframes }));
    fs.writeFileSync(path.join(work, 'scene-ir.json'), JSON.stringify(sampleIR()));
  }

  it('goes on from finished stages, asks the model over HTTP, and writes the bundle', async () => {
    const input = path.join(dir, 'talk.mp4');
    fs.writeFileSync(input, 'video');
    const out = path.join(dir, 'out');
    await finishedStages(input, out);
    const bodies: any[] = [];
    server = http.createServer((req, res) => {
      let text = '';
      req.on('data', (c) => { text += c; }).on('end', () => {
        if (req.url === '/v1/models') return void res.end('{"data":[{"id":"mock"}]}');
        bodies.push(JSON.parse(text));
        const live = bodies.at(-1).messages[0].content.includes('filmed with a camera');
        const content = live ? '<p>A desk.</p>' : bodies.length === 2 ? '<p>x</p><script>alert(1)</script>' : '<main data-lines="1"></main>';
        res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
      });
    });
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const log: string[] = [];
    const asked: unknown[] = [];
    const verify: typeof runStage4 = async ({ parts, maxLoops, untilGpuIsFree, onAnswer }) => {
      asked.push(maxLoops, typeof untilGpuIsFree); // this model server is on this computer
      onAnswer!(1, 1, '0 {color:#123456}');
      return { parts: parts.map((p, i) => (i === 1 ? { ...p, style: 'color:#123456' } : p)), report: { shots: [] } as unknown as Stage4Report };
    };
    const { shots, html: repaired, report } = await compile(input, { outDir: out, maxRepairLoops: 1, verify, vlmMode: 'all', vlm: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }, log: (m) => log.push(m) });
    expect(shots.map((s) => [s.by, s.refused.length])).toEqual([['model', 0], ['model', 1], ['template', 0]]);
    expect(log.join('\n')).toMatch(/done in an earlier run[\s\S]*model mock[\s\S]*answer refused: HTML rejected: <script> element/);
    expect(bodies[0].messages[1].content[0].image_url.url).toMatch(/^data:image\/png;base64,/);
    expect(asked).toEqual([1, 'function']);
    expect(repaired).toContain('style="color:#123456"');
    expect(report).toMatchObject({ version: 1, stage4: { shots: [] } });
    expect(list(out)).toEqual(COMPILED);
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    expect(html).toContain('<p>A desk.</p>');
    expect(html).not.toMatch(/alert\(1\)<\/script>|base64/);
    expect(fs.readdirSync(path.join(`${out}.work`, 'answers'))).toHaveLength(4);
  });

  it('says how to go on if the model server is off', async () => {
    const input = path.join(dir, 'talk.mp4');
    fs.writeFileSync(input, 'video');
    const out = path.join(dir, 'out');
    await finishedStages(input, out);
    await expect(compile(input, { outDir: out, vlmMode: 'all', vlm: { url: 'http://127.0.0.1:9/v1' } })).rejects.toThrow(/run the same command again/);
    expect(fs.existsSync(out)).toBe(false);
    // Without Stage 4 the page is still there, and the report says that it was not checked.
    const { shots, report } = await compile(input, { outDir: out, vlm: null, verify: noGpu });
    expect(shots.every((s) => s.by === 'template')).toBe(true);
    expect(report.stage4).toEqual({ error: 'no graphics card' });
    expect(JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'))).toEqual(report);
    expect(list(out)).toEqual(COMPILED);
  });

  describe('with --vlm-mode auto', () => {
    /** A model server that counts the questions, and answers the ones after `works` with an error. */
    async function serve({ works = Infinity, status = 500 } = {}): Promise<{ url: string; requests: string[] }> {
      const requests: string[] = [];
      server = http.createServer((req, res) => {
        let text = '';
        req.on('data', (c) => { text += c; }).on('end', () => {
          requests.push(req.url!);
          if (req.url === '/v1/models') return void res.end('{"data":[{"id":"mock"}]}');
          if (requests.filter((r) => r.endsWith('completions')).length > works) return void res.writeHead(status).end('{}');
          res.end(JSON.stringify({ choices: [{ message: { content: text.includes('filmed with a camera') ? '<p>By the model.</p>' : '<main data-lines="1"></main>' }, finish_reason: 'stop' }] }));
        });
      });
      await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
      return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests };
    }
    /** Runs Stage 3 with these diagrams, and tells what Stage 4 got. */
    async function run(url: string, change: (ir: ReturnType<typeof sampleIR>) => void = () => {}): Promise<{ by: string[]; log: string; vlm: boolean; only: number[] }> {
      const [input, out] = [path.join(dir, 'talk.mp4'), path.join(dir, 'out')];
      fs.writeFileSync(input, 'video');
      await finishedStages(input, out);
      const ir = sampleIR();
      change(ir);
      fs.writeFileSync(path.join(`${out}.work`, 'scene-ir.json'), JSON.stringify(ir));
      const log: string[] = [];
      let got = { vlm: false, only: [] as number[] };
      const verify: typeof runStage4 = async ({ parts, vlm, only }) => {
        got = { vlm: vlm !== null, only: [...only ?? []] };
        return { parts, report: { shots: [] } as unknown as Stage4Report };
      };
      const { shots } = await compile(input, { outDir: out, vlm: { url }, verify, log: (m) => log.push(m) });
      return { by: shots.map((s) => s.by), log: log.join('\n'), ...got };
    }
    const chats = (requests: string[]): number => requests.filter((r) => r.endsWith('completions')).length;

    it('asks only about live action', async () => {
      const { url, requests } = await serve();
      expect(await run(url)).toMatchObject({ by: ['model', 'template', 'template'], vlm: true, only: [0], log: expect.stringContaining('model mock for 1 of 3 shots') });
      expect(chats(requests)).toBe(1);
    });

    it('asks about diagrams too', async () => {
      const { url } = await serve();
      expect(await run(url, (ir) => { ir.shots[1]!.diagram = true; })).toMatchObject({ by: ['model', 'model', 'template'], only: [0, 1] });
    });

    it('does not contact the server if no shot needs it', async () => {
      const { url, requests } = await serve();
      const got = await run(url, (ir) => { ir.shots[0]!.class = '2d_structured'; });
      expect(got).toMatchObject({ by: ['template', 'template', 'template'], vlm: false, log: expect.stringContaining('no shot needs the model') });
      expect(requests).toEqual([]);
    });

    it('goes on with the template and a warning if the server is off, or its name is unknown', async () => {
      const got = await run('http://127.0.0.1:9/v1');
      expect(got).toMatchObject({ by: ['template', 'template', 'template'], vlm: false });
      expect(got.log).toMatch(/Warning: No connection[\s\S]*start the model server and run the same command again/);
      fs.rmSync(path.join(dir, 'out.work'), { recursive: true });
      expect((await run('http://no-such-host.invalid/v1')).log).toMatch(/Warning: Cannot find the host/);
    });

    it('goes on with the template if the server fails later', async () => {
      const { url } = await serve({ works: 1 });
      expect(await run(url, (ir) => { ir.shots[1]!.diagram = true; })).toMatchObject({ by: ['model', 'template', 'template'], vlm: false, log: expect.stringContaining('Warning: The model server answered 500') });
    });

    it('still stops for a wrong key, and for an address on the internet', async () => {
      const { url } = await serve({ works: 0, status: 401 });
      await expect(run(url)).rejects.toThrow(/API key/);
      fs.rmSync(path.join(dir, 'out.work'), { recursive: true });
      await expect(run('http://8.8.8.8/v1')).rejects.toThrow(/not in the local network/);
    });
  });

  it('does not use the results of another video, or start while a local model fills the graphics memory', async () => {
    const out = path.join(dir, 'out');
    await finishedStages('other.mp4', out);
    server = http.createServer((_, res) => res.end('{"data":[{"id":"mock"}]}'));
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    await expect(compile(path.join(dir, 'missing.mp4'), { outDir: out, vlm: { url } })).rejects.toThrow(/share the graphics memory/);
    await expect(compile(path.join(dir, 'missing.mp4'), { outDir: out, vlm: null })).rejects.toThrow(/No such video file/);
  });
});

describe('the command line', () => {
  it('reads the options', () => {
    expect(parseCommand(['compile', 'a.mp4', '--out', 'x'])).toEqual({ input: 'a.mp4', outDir: 'x', vlmMode: 'auto', maxRepairLoops: 2, vlm: { url: 'http://127.0.0.1:8080/v1' } });
    expect(parseCommand(['compile', 'a.mp4', '--out', 'x', '--max-repair-loops', '0'])?.maxRepairLoops).toBe(0);
    expect(parseCommand(['compile', 'a.mp4', '--out', 'x', '--vlm-url', 'http://192.168.1.5:8080/v1', '--vlm-model', 'm'])?.vlm).toEqual({ url: 'http://192.168.1.5:8080/v1', model: 'm' });
    expect(parseCommand(['compile', 'a.mp4', '--out', 'x', '--vlm-mode', 'all'])).toMatchObject({ vlmMode: 'all', vlm: { url: 'http://127.0.0.1:8080/v1' } });
    for (const none of [['--no-vlm'], ['--vlm-mode', 'none'], ['--no-vlm', '--vlm-mode', 'none']]) expect(parseCommand(['compile', 'a.mp4', '--out', 'x', ...none])).toMatchObject({ vlmMode: 'none', vlm: null });
    expect(parseCommand(['--help'])).toBeNull();
  });

  it('takes the API key from an option or from the environment', () => {
    const args = ['compile', 'a.mp4', '--out', 'x'];
    expect(parseCommand(args, { VLM_API_KEY: 'env' })?.vlm).toMatchObject({ apiKey: 'env' });
    expect(parseCommand([...args, '--vlm-api-key', 'option'], { VLM_API_KEY: 'env' })?.vlm).toMatchObject({ apiKey: 'option' });
    expect(parseCommand([...args, '--no-vlm'], { VLM_API_KEY: 'env' })?.vlm).toBeNull();
  });

  it.each([[[]], [['compile', '--out', 'x']], [['compile', 'a.mp4']], [['render', 'a.mp4', '--out', 'x']], [['compile', 'a.mp4', 'b.mp4', '--out', 'x']], [['compile', 'a.mp4', '--out', 'x', '--fast']], [['compile', 'a.mp4', '--out', 'x', '--no-vlm', '--vlm-model', 'm']], ...[['--vlm-mode', 'some'], ['--vlm-mode', 'none', '--vlm-url', 'http://127.0.0.1/v1'], ['--no-vlm', '--vlm-mode', 'auto']].map((more) => [['compile', 'a.mp4', '--out', 'x', ...more]]), ...['-1', '6', 'two', '1.5'].map((n) => [['compile', 'a.mp4', '--out', 'x', `--max-repair-loops=${n}`]])])('refuses %j', (args) => {
    expect(() => parseCommand(args)).toThrow();
  });
});

describe('the pictures for the model', () => {
  const picture = (value: number, width = 8, height = 6) => ({ rgb: Buffer.alloc(width * height * 3, value), width, height });

  it('reads back what encodePng() wrote', async () => {
    const rgb = Buffer.from(Array.from({ length: 16 * 9 * 3 }, (_, i) => (i < 200 ? (i * 7) % 256 : i % 48)));
    expect(decodePng(await encodePng(rgb, 16, 9))).toEqual({ rgb, width: 16, height: 9 });
    expect(() => decodePng(Buffer.from('no picture'))).toThrow();
  });

  it('shows up to four moments, each at half the size', async () => {
    const rgb = Buffer.from([0, 10, 20, 30].flatMap((v) => [v, v, v]));
    expect(halve({ rgb, width: 2, height: 2 })).toEqual({ rgb: Buffer.from([15, 15, 15]), width: 1, height: 1 });
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(dir, `${i}.png`), await encodePng(picture(i).rgb, 8, 6));
    const got = await shotPicture([0, 1, 1, 2, 3, 4, 5].map((n, i) => ({ file: `${n}.png`, time: i })), dir);
    expect(got.times).toEqual([0, 3, 4, 6]);
    expect(got.images.map(decodePng)).toEqual([0, 2, 3, 5].map((v) => picture(v, 4, 3)));
    expect(await shotPicture([], dir)).toEqual({ images: [], times: [] });
  });

  it('spreads its choice', () => expect(spread([1, 2, 3, 4, 5, 6, 7], 4)).toEqual([1, 3, 5, 7]));
});

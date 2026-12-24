import fs from 'node:fs';
import path from 'node:path';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { sceneIrSchema, type SceneIR } from '../ir/schema.js';
import { PROJECT_ROOT } from '../native/addon.js';
import { assertValidHtml } from './validator.js';

export const RUNTIME_FILE = path.join(PROJECT_ROOT, 'src', 'runtime', 'seek-runtime.js');

/** Every picture that scene-ir.json names. */
export function assetsOf(ir: SceneIR): string[] {
  return [...new Set([...ir.keyframes, ...ir.elements, ...ir.shots.flatMap((s) => [...s.insets, ...s.boards])].flatMap((o) => (o.asset === null ? [] : [o.asset])))];
}

/** The `src` of every <img>. */
function imagesOf(html: string): string[] {
  const found: string[] = [];
  const stack: DefaultTreeAdapterMap['node'][] = [parse(html)];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if ('tagName' in node && node.tagName === 'img') found.push(node.attrs.find((a) => a.name === 'src')?.value ?? '');
    if ('childNodes' in node) stack.push(...node.childNodes);
  }
  return found;
}

function writeWhole(file: string, data: string | Buffer): void {
  fs.writeFileSync(`${file}.tmp`, data);
  fs.renameSync(`${file}.tmp`, file);
}

/** Puts a repaired page into a finished bundle. */
export function replacePage(outDir: string, html: string): void {
  assertValidHtml(html, { allowCompilerScripts: true });
  writeWhole(path.join(outDir, 'index.html'), html);
}

export function writeReport(outDir: string, report: object): void {
  writeWhole(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
}

/** A folder that is missing, empty, or an earlier bundle. */
export function assertBundleDir(dir: string): void {
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir);
  if (files.length > 0 && !files.includes('scene-ir.json')) throw new Error(`${dir} has other files in it; choose an empty folder for --out`);
}

/**
 * Writes `index.html`, `seek-runtime.js`, `scene-ir.json` and `assets/*.webp`. HTML that breaks a security rule is
 * refused before anything is written. `index.html` comes last, so a folder that has one is complete.
 */
export function writeBundle(outDir: string, { html, ir, assetRoot }: { html: string; ir: SceneIR; /** The folder with `assets/`. */ assetRoot: string }): void {
  assertValidHtml(html, { allowCompilerScripts: true });
  const json = `${JSON.stringify(sceneIrSchema.parse(ir))}\n`;
  const assets = assetsOf(ir);
  const missing = assets.find((a) => !fs.existsSync(path.join(assetRoot, a)));
  if (missing !== undefined) throw new Error(`${path.join(assetRoot, missing)} is missing`);
  const known = new Set(assets);
  const unknown = imagesOf(html).find((src) => !known.has(src));
  if (unknown !== undefined) throw new Error(`index.html shows ${unknown}, which scene-ir.json does not name`);
  assertBundleDir(outDir);

  const index = path.join(outDir, 'index.html');
  fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true });
  fs.rmSync(index, { force: true });
  fs.rmSync(path.join(outDir, 'report.json'), { force: true }); // of an earlier page
  writeWhole(path.join(outDir, 'scene-ir.json'), json);
  for (const file of fs.readdirSync(path.join(outDir, 'assets'))) {
    if (/\.webp$/.test(file) && !assets.includes(`assets/${file}`)) fs.rmSync(path.join(outDir, 'assets', file)); // of an earlier run
  }
  for (const asset of assets) fs.copyFileSync(path.join(assetRoot, asset), path.join(outDir, asset));
  writeWhole(path.join(outDir, 'seek-runtime.js'), fs.readFileSync(RUNTIME_FILE));
  writeWhole(index, html);
}

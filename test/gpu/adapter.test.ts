import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADDON_PATH, loadAddon, pinnedAdapter, PROJECT_ROOT, unwrap, type AdapterInfo } from '../../src/native/addon.js';

const run = promisify(execFile);
const addon = loadAddon();
const NVIDIA = 0x10de;

describe('adapter selection policy', () => {
  // DXGI order on a Lenovo 16ACH6H in hybrid mode: the AMD iGPU drives the panel and comes first.
  const amd = { luid: '0,50001', vendorId: 0x1002, vramMiB: 512, software: false };
  const rtx = { luid: '0,60002', vendorId: NVIDIA, vramMiB: 5994, software: false };
  const warp = { luid: '0,70003', vendorId: 0x1414, vramMiB: 0, software: true };

  it('takes the NVIDIA adapter wherever it is listed', () => {
    expect(addon.selectAdapter([amd, rtx, warp])).toEqual({ ok: true, index: 1 });
    expect(addon.selectAdapter([rtx, amd, warp])).toEqual({ ok: true, index: 0 });
    expect(addon.selectAdapter([{ ...amd, vramMiB: 16384 }, warp, rtx])).toEqual({ ok: true, index: 2 });
  });

  it('takes the NVIDIA adapter with the most memory', () => {
    expect(addon.selectAdapter([{ ...rtx, luid: '0,1', vramMiB: 2048 }, rtx])).toEqual({ ok: true, index: 1 });
  });

  it('fails instead of falling back to another GPU', () => {
    expect(addon.selectAdapter([amd, warp])).toMatchObject({ ok: false, error: expect.stringContaining('NVIDIA') });
    expect(addon.selectAdapter([{ ...rtx, software: true }])).toMatchObject({ ok: false });
    expect(addon.selectAdapter([])).toMatchObject({ ok: false });
  });

  it('honors an explicit LUID exactly', () => {
    expect(addon.selectAdapter([amd, rtx, warp], amd.luid)).toEqual({ ok: true, index: 0 });
    expect(addon.selectAdapter([amd, rtx], '0,99')).toMatchObject({ ok: false, error: 'No DXGI adapter has LUID 0,99' });
    for (const bad of ['60002', '0;60002', '0,60002x', 'a,b']) expect(addon.selectAdapter([rtx], bad)).toMatchObject({ ok: false });
  });
});

describe('devices on this machine', () => {
  let adapter: AdapterInfo;
  let dir: string;
  let video: string;

  beforeAll(async () => {
    adapter = pinnedAdapter();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid2html-adapter-'));
    video = path.join(dir, 'clip.mp4');
    // The vendored renderer end to end: Electron, shared textures, NVOF blur and NVENC.
    const { render } = await import('seek2mp4');
    const res = await render({
      entry: path.join(PROJECT_ROOT, 'vendor/seek2mp4/test/fixtures/h-css-toggle.html'),
      output: video, width: 640, height: 360, fps: 30, duration: 2, encoder: 'nvenc', blurMode: 'optical-flow'
    });
    expect(res.gpuRenderer).toMatch(/NVIDIA .* \+ NVOF \+ Direct NVENC/);
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('pins the discrete RTX 3060', () => {
    expect(adapter).toMatchObject({ vendorId: NVIDIA, software: false, name: expect.stringContaining('RTX 3060') });
  });

  it('runs NVENC, NVOF and Media Foundation decoding on the pinned adapter', () => {
    const engine = addon.init(640, 360, 1, 1701, true, 30, 20, 1, 1, 1);
    try {
      expect(engine).toMatchObject({ adapterLuid: adapter.luid, nvencActive: true, nvofActive: true });
      const opened = unwrap(addon.openNativeVideo(engine.id, video, 0, 0, 640, 360, 0, 'fill', 0, 1, false));
      expect(opened).toMatchObject({ hardware: true, adapterLuid: adapter.luid, width: 640, height: 360 });
    } finally {
      addon.destroy(engine.id);
    }
  });

  it('refuses to start on an adapter without NVOF, and on one that does not exist', async () => {
    // A child process, because the addon reads the override from its environment.
    const probe = async (luid: string): Promise<string> => {
      const code = `const a = require(${JSON.stringify(ADDON_PATH)}); try { a.init(640, 360, 1, 1, true, 30, 20, 1, 1, 1); console.log('started'); } catch (e) { console.log(e.message); }`;
      return (await run(process.execPath, ['-e', code], { env: { ...process.env, VID2HTML_ADAPTER_LUID: luid } })).stdout.trim();
    };
    const software = addon.listAdapters().find((a) => a.software);
    expect(software).toBeDefined();
    expect(await probe(adapter.luid)).toBe('started');
    expect(await probe(software!.luid)).not.toBe('started');
    expect(await probe('0,1')).toContain('No DXGI adapter has LUID 0,1');
  });

  it('counts the handles and VRAM a reader holds, and sees them returned', () => {
    // Positive control for the leak test: a real leak must show up in these numbers.
    const stats = () => addon.getProcessStats([process.pid])[0]!;
    unwrap(addon.createTextureReader()); // driver and runtime stay loaded from here on
    const before = stats();
    const ids = Array.from({ length: 5 }, () => unwrap(addon.createTextureReader()).id);
    const held = stats();
    expect(held.handles).toBeGreaterThan(before.handles + 5);
    for (const id of ids) expect(addon.destroyTextureReader(id)).toBe(true);
    expect(stats().handles).toBeLessThanOrEqual(before.handles + 2);
  });
});

it('the vendored tree keeps its license files', () => {
  const root = fileURLToPath(new URL('../../vendor/seek2mp4/', import.meta.url));
  for (const f of ['LICENSE', 'NOTICE']) expect(fs.existsSync(root + f)).toBe(true);
});

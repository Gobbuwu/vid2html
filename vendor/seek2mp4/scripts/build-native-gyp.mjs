// vid2html addition: builds native/seek2mp4_gpu.node with node-gyp + MSVC.
// 1. fxc.exe (CS 5.0) compiles every kXxxHlsl string of seek2mp4_gpu.cpp and every native/shaders/*.hlsl
//    in parallel.
// 2. node-gyp compiles native/binding.gyp.
// 3. The result is copied to native/seek2mp4_gpu.node, where electron/native-acc.cjs loads it.
// Unlike build-native.mjs this fails (exit 1) when a tool is missing: vid2html has no WebGL fallback.
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const native = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'native');
const src = path.join(native, 'seek2mp4_gpu.cpp');
const gen = path.join(native, 'build', 'gen');

function findFxc() {
  const bin = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin');
  const versions = fs.existsSync(bin) ? fs.readdirSync(bin).filter((d) => /^10\./.test(d)) : [];
  versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const v of versions) {
    const exe = path.join(bin, v, 'x64', 'fxc.exe');
    if (fs.existsSync(exe)) return exe;
  }
  throw new Error(`fxc.exe not found under ${bin}; install the Windows 10/11 SDK.`);
}

async function compileShaders() {
  const fxc = findFxc();
  const cpp = fs.readFileSync(src, 'utf8');
  const shaders = [...cpp.matchAll(/static const char\* (k\w+)Hlsl = R"HLSL\(([\s\S]*?)\)HLSL";/g)].map(([, name, code]) => [name, code]);
  if (shaders.length === 0) throw new Error(`No HLSL shaders found in ${src}`);
  const dir = path.join(native, 'shaders');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.hlsl'))) {
    shaders.push([path.basename(f, '.hlsl'), fs.readFileSync(path.join(dir, f), 'ascii'), '/WX']);
  }
  fs.mkdirSync(gen, { recursive: true });
  const headers = await Promise.all(shaders.map(async ([name, code, ...flags]) => {
    const hlsl = path.join(gen, `${name}.hlsl`);
    const header = path.join(gen, `${name}.h`);
    const unchanged = fs.existsSync(header) && fs.existsSync(hlsl) && fs.readFileSync(hlsl, 'ascii') === code;
    if (unchanged) return fs.readFileSync(header, 'ascii');
    fs.rmSync(header, { force: true });
    fs.writeFileSync(hlsl, code, 'ascii');
    await run(fxc, ['/nologo', '/T', 'cs_5_0', '/O3', ...flags, '/Vn', `${name}Dxbc`, '/Fh', `${header}.tmp`, hlsl]);
    fs.renameSync(`${header}.tmp`, header); // an interrupted fxc leaves no half-written header behind
    return fs.readFileSync(header, 'ascii');
  }));
  fs.writeFileSync(path.join(gen, 'shaders_dxbc.h'), ['#pragma once', '#define VID2HTML_SHADERS 1', ...headers].join('\n'), 'ascii');
  console.log(`Compiled ${shaders.length} CS 5.0 shaders with ${fxc}`);
}

function nodeGyp(command) {
  const cli = createRequire(import.meta.url).resolve('node-gyp/bin/node-gyp.js');
  const res = spawnSync(process.execPath, [cli, command, '--release', '--arch=x64', '--loglevel=warn'], { cwd: native, stdio: 'inherit' });
  if (res.status !== 0) throw new Error(`node-gyp ${command} failed with exit code ${res.status}`);
}

const mtime = (f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0);

try {
  // Objects compiled with other settings do not link with new ones, so a changed binding.gyp starts over.
  const stale = mtime(path.join(native, 'build', 'seek2mp4_gpu.vcxproj')) < mtime(path.join(native, 'binding.gyp'));
  if (stale || process.argv.includes('--rebuild')) {
    nodeGyp('clean');
    nodeGyp('configure');
  }
  await compileShaders();
  nodeGyp('build');
  const out = path.join(native, 'seek2mp4_gpu.node');
  fs.copyFileSync(path.join(native, 'build', 'Release', 'seek2mp4_gpu.node'), out);
  console.log(`Built ${out}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  if (err && err.stderr) console.error(err.stderr);
  process.exit(1);
}

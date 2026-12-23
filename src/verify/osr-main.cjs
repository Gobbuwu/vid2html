'use strict';
// Electron 45 main process of the Stage 4 offscreen renderer. Started by osr-daemon.ts inside a
// Windows Job Object. Commands and answers are JSON lines over a named pipe.
//
// A bundle is served from a private scheme (v2h-bundle://<host>/) so that 'self' in the CSP means
// "this bundle". The page cannot reach anything else: every other request is cancelled, DNS is off,
// and the only script it can load is the audited seek-runtime.js of this repository, whatever file
// of that name the bundle contains.
const { app, BrowserWindow, protocol, session } = require('electron');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const SCHEME = 'v2h-bundle';
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; script-src 'self'";
const TYPES = { '.html': 'text/html; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg' };
const MARKER_WIDTH = 8;

const cfg = JSON.parse(process.env.VID2HTML_OSR_CONFIG);
const addon = require(cfg.addonPath);
const runtimeSource = fs.readFileSync(cfg.runtimePath);

app.setPath('userData', cfg.userDataDir);
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }]);

let win = null;
let reader = null;
let diff = null; // the video that pages are compared with
let bundleRoot = null;
let loadCount = 0;
let markerValue = 0;
let blocked = [];
let cspReports = [];
const textures = { received: 0, released: 0 };
let onPaint = null;

const deny = (what) => {
  if (blocked.length < 100) blocked.push(String(what).slice(0, 300));
};

function serve(request) {
  const headers = { 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' };
  const refuse = (status) => {
    deny(request.url);
    return new Response(null, { status, headers });
  };
  let file;
  try {
    file = decodeURIComponent(new URL(request.url).pathname).slice(1);
  } catch {
    return refuse(400);
  }
  if (request.method !== 'GET' || !bundleRoot || file.includes('\0')) return refuse(400);
  if (file === 'seek-runtime.js') {
    return new Response(runtimeSource, { headers: { ...headers, 'content-type': 'text/javascript; charset=utf-8' } });
  }
  const type = TYPES[path.extname(file).toLowerCase()];
  if (!type) return refuse(404);
  try {
    // realpath, so that neither ".." nor a link leads out of the bundle.
    const real = fs.realpathSync(path.join(bundleRoot, file));
    if (!real.startsWith(bundleRoot + path.sep)) return refuse(403);
    return new Response(fs.readFileSync(real), { headers: { ...headers, 'content-type': type } });
  } catch {
    return refuse(404);
  }
}

function lockDown(ses) {
  ses.protocol.handle(SCHEME, serve);
  ses.webRequest.onBeforeRequest((details, done) => {
    const ok = details.url.startsWith(`${SCHEME}://`);
    if (!ok) deny(details.url);
    done({ cancel: !ok });
  });
  ses.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
}

function createWindow() {
  const ses = session.fromPartition('vid2html-osr'); // in memory
  lockDown(ses);
  win = new BrowserWindow({
    show: false,
    width: cfg.width,
    height: cfg.height + 1, // one extra row below the page for the marker
    useContentSize: true,
    enableLargerThanScreen: true,
    webPreferences: {
      session: ses,
      offscreen: { useSharedTexture: true },
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      webgl: false,
      spellcheck: false,
      devTools: false,
      backgroundThrottling: false
    }
  });
  win.setContentSize(cfg.width, cfg.height + 1);
  const wc = win.webContents;
  wc.setFrameRate(60);
  wc.setWindowOpenHandler(({ url }) => { deny(url); return { action: 'deny' }; });
  wc.on('will-frame-navigate', (event) => { deny(event.url); event.preventDefault(); });
  wc.on('console-message', (event) => {
    if (/Content Security Policy/i.test(event.message) && cspReports.length < 100) cspReports.push(event.message.slice(0, 300));
  });
  wc.on('render-process-gone', (_event, details) => {
    if (onPaint) onPaint(new Error(`renderer gone: ${details.reason}`));
  });
  wc.on('paint', (event) => {
    const tex = event.texture;
    if (!tex) return;
    textures.received++;
    try {
      if (onPaint) onPaint(null, tex.textureInfo.handle.ntHandle);
    } catch (err) {
      if (onPaint) onPaint(err);
    } finally {
      tex.release();
      textures.released++;
    }
  });
}

const unwrap = (result) => {
  if (!result.ok) throw new Error(result.error);
  return result;
};

/** Seeks the page. Resolves with what `read(handle, marker)` returns for the first frame for which it is not null. */
async function seek(t, read) {
  markerValue = (markerValue % 0xffffff) + 1;
  const value = markerValue;
  const frame = new Promise((resolve, reject) => {
    let poke = null;
    const finish = (settle, arg) => {
      clearInterval(poke);
      clearTimeout(limit);
      onPaint = null;
      settle(arg);
    };
    const limit = setTimeout(() => finish(reject, new Error(`no frame for marker ${value} within ${cfg.frameTimeoutMs} ms`)), cfg.frameTimeoutMs);
    poke = setInterval(() => win.webContents.invalidate(), 100);
    onPaint = (err, handle) => {
      if (err) return finish(reject, err);
      const found = read(handle, value); // what it throws comes back as `err`
      if (found) finish(resolve, found);
    };
  });
  const applied = win.webContents.executeJavaScript(`(() => {
    const at = window.seek(${JSON.stringify(Number(t))});
    document.getElementById('__mk').style.background = 'rgb(${value & 255},${(value >> 8) & 255},${value >> 16})';
    return at;
  })()`);
  const [at, found] = await Promise.all([applied, frame]);
  return { t: at, ...found };
}

/** The pixels of `regions`. */
const readRegions = (regions) => (handle, value) => {
  const shot = addon.readTextureRegions(reader.id, handle, [0, cfg.height, MARKER_WIDTH, 1, ...regions.flat()]);
  if (!shot.ok) throw new Error(`shared texture: ${shot.error}`);
  const [marker, ...pixels] = shot.regions;
  const [r, g, b] = shot.format === 'bgra' ? [marker[2], marker[1], marker[0]] : marker;
  if ((r | (g << 8) | (b << 16)) !== value) return null;
  return {
    textureWidth: shot.textureWidth,
    textureHeight: shot.textureHeight,
    regions: pixels.map((p) => ({ format: shot.format, pixels: p.toString('base64') }))
  };
};

function closeVideo() {
  if (!diff) return;
  const { id } = diff;
  diff = null;
  const { liveReferences } = unwrap(addon.closeFrameDiff(id));
  if (liveReferences > 0) throw new Error(`${liveReferences} references keep the D3D11 device of the comparison alive`);
}

const commands = {
  async load({ dir, css }) {
    bundleRoot = fs.realpathSync(dir);
    blocked = [];
    cspReports = [];
    loadCount++;
    const wc = win.webContents;
    // A new host is a new site, so every load gets a new renderer process and the old one exits. In
    // one long-lived renderer, dead pages keep their GPU tiles and handles until a garbage collection
    // that may never come (measured: about 3-5 MiB VRAM and 6-8 handles per reload).
    await wc.loadURL(`${SCHEME}://load-${loadCount}/index.html`);
    const state = await wc.executeJavaScript(`(() => {
      const m = document.createElement('div');
      m.id = '__mk';
      m.setAttribute('aria-hidden', 'true');
      m.style.cssText = 'all:initial;position:fixed;left:0;top:${cfg.height}px;width:${MARKER_WIDTH}px;height:1px;z-index:2147483647;background:#000;pointer-events:none';
      document.documentElement.appendChild(m);
      return { seek: typeof window.seek, title: document.title };
    })()`);
    if (css) await wc.insertCSS(css);
    if (state.seek !== 'function') throw new Error('the page has no window.seek(t); is seek-runtime.js included?');
    return { title: state.title };
  },

  seek: ({ t, regions = [] }) => seek(t, readRegions(regions)),

  /** Opens the video that compare() needs. It holds VRAM until closeVideo(). */
  async openVideo({ file }) {
    closeVideo();
    const { ok, ...info } = unwrap(addon.openFrameDiff(file));
    diff = info;
    if (info.width !== cfg.width || info.height !== cfg.height) throw new Error(`the video has ${info.width}x${info.height} pixels, the page ${cfg.width}x${cfg.height}`);
    return info;
  },

  async closeVideo() {
    closeVideo();
    return {};
  },

  /** The page at `t` against the frame of the video at `t`, on the GPU. */
  async compare({ t, masks = [], crops = [] }) {
    if (!diff) throw new Error('no video is open');
    const began = performance.now();
    const { time } = unwrap(await addon.loadDiffFrame(diff.id, t));
    const decodeMs = performance.now() - began;
    const { tiles, crops: pixels } = await seek(t, (handle, value) => {
      const found = unwrap(addon.diffFrame(diff.id, t, handle, [cfg.height, value], masks.flat(), crops.flat()));
      return found.shown ? found : null;
    });
    return { time, decodeMs, tiles: tiles.toString('base64'), crops: pixels.map((p) => p.toString('base64')) };
  },

  /** Runs a check of this program inside the page. The caller is trusted, the page is not. */
  async evaluate({ code }) {
    return { value: await win.webContents.executeJavaScript(code) };
  },

  async status() {
    return {
      electron: process.versions.electron,
      adapterLuid: reader.adapterLuid,
      textures: { ...textures },
      loads: loadCount,
      blocked: [...blocked],
      cspReports: [...cspReports],
      processes: app.getAppMetrics().map((p) => ({ pid: p.pid, type: p.type }))
    };
  }
};

async function main() {
  reader = addon.createTextureReader();
  if (!reader.ok) throw new Error(reader.error);
  await app.whenReady();
  createWindow();

  const pipe = net.connect(cfg.pipe);
  const send = (message) => pipe.write(JSON.stringify(message) + '\n');
  let queue = Promise.resolve();
  let pending = '';
  pipe.setEncoding('utf8');
  pipe.on('connect', () => send({ type: 'ready', pid: process.pid }));
  pipe.on('data', (chunk) => {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const { id, command, args } = JSON.parse(line);
      queue = queue.then(async () => {
        if (command === 'close') return shutdown();
        try {
          if (!Object.hasOwn(commands, command)) throw new Error(`unknown command ${command}`);
          send({ id, result: await commands[command](args) });
        } catch (err) {
          send({ id, error: err instanceof Error ? err.message : String(err) });
        }
      });
    }
  });
  pipe.on('error', () => app.exit(1));
  pipe.on('close', () => app.exit(0)); // the daemon client is gone
}

function shutdown() {
  if (win && !win.isDestroyed()) win.destroy();
  try {
    closeVideo();
  } catch (err) {
    console.error(err);
  }
  if (reader) addon.destroyTextureReader(reader.id);
  app.exit(0);
}

app.on('window-all-closed', () => {});
main().catch((err) => {
  console.error(err);
  app.exit(1);
});

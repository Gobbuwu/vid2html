import fs from 'node:fs';
import path from 'node:path';
import { JobProcess } from '../verify/job.js';


export interface Download {
  id: string;
  title: string;
  url: string;
  /** Seconds, null when the site does not say. */
  duration: number | null;
  video: string;
  /** Separate audio file for Stage 2, the video file if that has the sound, or null for a silent video. */
  audio: string | null;
}

export interface DownloadOptions {
  signal?: AbortSignal;
  /** Wall-clock limit for the whole download. */
  timeoutMs?: number;
}

const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'www.youtube-nocookie.com']);
const ID = /^[\w-]{11}$/;

/**
 * The video id of a YouTube link, or null. Only the id goes on to yt-dlp, so nothing else in the link
 * (a playlist, a tracking parameter, something that looks like an option) can have an effect.
 */
export function youtubeId(input: string): string | null {
  let url: URL;
  try { url = new URL(input.trim()); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const [, first = '', second = ''] = url.pathname.split('/');
  let id: string | null = null;
  if (url.hostname === 'youtu.be') id = first;
  else if (HOSTS.has(url.hostname)) id = first === 'watch' ? url.searchParams.get('v') : /^(shorts|live|embed|v)$/.test(first) ? second : null;
  return id !== null && ID.test(id) ? id : null;
}

/** Full path of a program in PATH. The current directory is not searched, unlike CreateProcess does. */
export function findProgram(name: string, env: NodeJS.ProcessEnv = process.env): string {
  for (const dir of (env['PATH'] ?? env['Path'] ?? '').split(path.delimiter)) {
    const file = path.join(dir.replace(/"/g, ''), `${name}.exe`);
    if (path.isAbsolute(file) && fs.existsSync(file)) return file;
  }
  throw new Error(`${name}.exe is not in PATH; install it with "winget install ${name}.${name}"`);
}

/**
 * Video up to 1080p that Stage 1 decodes (8-bit SDR, H.264 before AV1), and the audio as a second file.
 * They stay separate, so no FFmpeg is needed to merge them. Only old videos have a single file for both.
 */
export function ytDlpArgs(url: string, dir: string, results: string): string[] {
  return [
    '--ignore-config', '--no-playlist', '--no-progress', '--no-cache-dir', '--no-mtime', '--windows-filenames',
    '--js-runtimes', 'deno', '--js-runtimes', `node:${process.execPath}`, // YouTube needs one of them
    '--match-filters', '!is_live',
    '-f', 'bv[ext=mp4][dynamic_range=?SDR]/b[ext=mp4],ba[ext=m4a]/ba', // a comma separates downloads, a slash alternatives
    '-S', 'res:1080,vcodec:h264,lang,channels:2', // lang: the original sound before dubbed versions
    '-P', dir, '-o', 'source.%(format_id)s.%(ext)s',
    '--print-to-file', 'after_move:%(.{id,title,duration,webpage_url,filepath,vcodec,acodec})j', results,
    '--', url
  ];
}

/** Runs yt-dlp on any URL it supports. The CLI only passes YouTube links, through downloadYouTube(). */
export async function runYtDlp(url: string, dir: string, { signal, timeoutMs = 2 * 3600_000 }: DownloadOptions = {}): Promise<Download> {
  signal?.throwIfAborted();
  const program = findProgram('yt-dlp');
  fs.mkdirSync(dir, { recursive: true });
  const results = path.join(dir, 'yt-dlp.jsonl');
  const logPath = path.join(dir, 'yt-dlp.log');
  fs.rmSync(results, { force: true });
  // In a job, because yt-dlp.exe unpacks itself into a second process that a plain kill would leave running.
  const job = new JobProcess({
    file: program,
    // yt-dlp expands % in -P and in the --print-to-file name.
    args: ytDlpArgs(url, dir.replaceAll('%', '%%'), results.replaceAll('%', '%%')),
    cwd: dir,
    env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)),
    logPath,
    limits: { jobMemoryMiB: 4096, processMemoryMiB: 3072, maxProcesses: 32, deadlineMs: timeoutMs }
  });
  const kill = (): void => job.kill();
  signal?.addEventListener('abort', kill, { once: true });
  try {
    await job.waitForExit(timeoutMs + 10_000);
    signal?.throwIfAborted();
    const { exitCode, timedOut } = job.info();
    const log = fs.readFileSync(logPath, 'utf8');
    if (timedOut) throw new Error(`yt-dlp took longer than ${Math.round(timeoutMs / 1000)} s`);
    if (exitCode !== 0) throw new Error(`yt-dlp failed: ${/^ERROR: (.*\S)/m.exec(log)?.[1] ?? `exit code ${exitCode}`} (${logPath})`);
    if (!fs.existsSync(results)) throw new Error(`yt-dlp downloaded nothing; live streams are not supported (${logPath})`);
    return readResults(fs.readFileSync(results, 'utf8'));
  } finally {
    signal?.removeEventListener('abort', kill);
    job.close();
  }
}

/** One JSON line per downloaded file. */
export function readResults(text: string): Download {
  interface Line { id: string; title: string; duration?: number | null; webpage_url: string; filepath: string; vcodec?: string | null; acodec?: string | null }
  const files = text.split(/\r?\n/).filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Line);
  // "none" means that the file has no such stream; a missing codec only means that yt-dlp does not know it.
  const video = files.find((f) => f.vcodec !== 'none');
  if (!video) throw new Error('yt-dlp found no video stream');
  const audio = files.find((f) => f.vcodec === 'none' && f.acodec !== 'none') ?? (video.acodec !== 'none' ? video : undefined);
  return {
    id: video.id, title: video.title, url: video.webpage_url, duration: video.duration ?? null,
    video: video.filepath, audio: audio?.filepath ?? null
  };
}

export async function downloadYouTube(link: string, dir: string, options?: DownloadOptions): Promise<Download> {
  const id = youtubeId(link);
  if (!id) throw new Error(`Not a link to a YouTube video: ${link}`);
  return runYtDlp(`https://www.youtube.com/watch?v=${id}`, dir, options);
}

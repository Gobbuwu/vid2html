import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

/**
 * Client for the local vision model: any server with the OpenAI chat API, such as `llama-server` or Ollama, on this
 * computer or on another one in the local network. It refuses addresses on the internet (constitution law 4).
 */

export const DEFAULT_VLM_URL = 'http://127.0.0.1:8080/v1';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  text: string;
  /** PNG or JPEG files. llama-server does not read WebP on its own. */
  images?: Buffer[];
}

export interface ChatAnswer {
  text: string;
  /** False if the answer was cut off at `maxTokens`. */
  complete: boolean;
}

/** What the synthesis needs from a model; tests put their own in its place. */
export interface Vlm {
  chat(messages: ChatMessage[], options?: { maxTokens?: number; signal?: AbortSignal }): Promise<ChatAnswer>;
}

export interface VlmOptions {
  url?: string;
  /** Name of the model. Without it, the first one that the server lists. */
  model?: string;
  /** Sent as `Authorization: Bearer`, for servers that ask for one. It never appears in messages or files. */
  apiKey?: string;
  /** Limit for one answer. A model that is partly on the CPU takes minutes. */
  timeoutMs?: number;
}

/** The server cannot be used at all, as opposed to one bad answer. */
export class VlmError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'VlmError';
  }
}

/** The name of the host is unknown: a typing error, or a computer that is off. */
export class UnknownHostError extends VlmError {}

/** The server is there and wants another API key. Only the user can change that. */
export const isRefused = ({ status }: VlmError): boolean => status === 401 || status === 403;

const MAX_ANSWER_BYTES = 8 << 20;

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');
const LAN = new BlockList();
for (const [net, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16]] as const) LAN.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['fc00::', 7], ['fe80::', 10]] as const) LAN.addSubnet(net, bits, 'ipv6');

const isIn = (list: BlockList, address: string): boolean => list.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');

/** The address without a slash at its end. */
export function parseVlmUrl(input: string): URL {
  let url: URL;
  try { url = new URL(input); } catch { throw new VlmError(`Not a URL: ${input}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new VlmError(`--vlm-url needs an http:// address: ${input}`);
  if (url.username || url.password || url.search || url.hash) throw new VlmError('--vlm-url takes only a host, a port and a path');
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url;
}

/** The text of an answer without the parts that models put around the HTML: their thoughts and a Markdown fence. */
export function answerText(content: string): string {
  const text = content.replace(/^\s*<think>[\s\S]*?<\/think>/i, '').trim();
  const fence = /^(?:[^<`]*\n)?```[a-z]*[ \t]*\r?\n([\s\S]*?)\r?\n?```/i.exec(text);
  return (fence ? fence[1]! : text).trim();
}

export class VlmClient implements Vlm {
  readonly url: URL;
  private readonly timeoutMs: number;
  readonly #apiKey: string | undefined;
  private model: string | undefined;
  /** The checked IP address, so that a name cannot point to another place later. */
  private address: string | undefined;

  constructor({ url = DEFAULT_VLM_URL, model, apiKey, timeoutMs = 15 * 60_000 }: VlmOptions = {}) {
    this.url = parseVlmUrl(url);
    this.model = model;
    if (apiKey !== undefined && !/^[\x21-\x7e]+$/.test(apiKey)) throw new VlmError('The API key is empty or has characters that no key has');
    this.#apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  private async resolve(): Promise<string> {
    if (this.address !== undefined) return this.address;
    const host = this.url.hostname.replace(/^\[|\]$/g, '');
    let found: string[];
    try {
      found = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
    } catch {
      throw new UnknownHostError(`Cannot find the host ${host} of --vlm-url`);
    }
    const outside = found.find((a) => !isIn(LOOPBACK, a) && !isIn(LAN, a));
    if (outside !== undefined || found.length === 0) throw new VlmError(`${host} is not in the local network. The model has to run locally; nothing of a video is sent to the internet.`);
    return (this.address = found.find((a) => isIP(a) === 4) ?? found[0]!);
  }

  /** True if the server runs on this computer, so that it shares the graphics memory with the other stages. */
  async isThisComputer(): Promise<boolean> {
    const address = await this.resolve();
    return isIn(LOOPBACK, address) || Object.values(networkInterfaces()).some((list) => list?.some((i) => i.address === address));
  }

  // Not fetch(): it gives up after five minutes without an answer, and it follows redirects.
  private async request(method: 'GET' | 'POST', path: string, body: object | null, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    const host = await this.resolve();
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const data = body === null ? null : Buffer.from(JSON.stringify(body));
    const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = (this.url.protocol === 'https:' ? https : http).request({
        method, host, port: this.url.port || undefined, path: `${this.url.pathname}${path}`, agent: false,
        ...(this.url.protocol === 'https:' && !isIP(this.url.hostname) ? { servername: this.url.hostname } : {}),
        headers: { host: this.url.host, accept: 'application/json', ...(this.#apiKey === undefined ? {} : { authorization: `Bearer ${this.#apiKey}` }), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) req.destroy(new Error('the answer is too large'));
          else chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(data ?? undefined);
    }).catch((error: unknown) => {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new VlmError(`The model server at ${this.url.href} did not answer within ${Math.round(timeoutMs / 1000)} s`);
      const { code, message } = error as NodeJS.ErrnoException;
      throw new VlmError(`No connection to a model server at ${this.url.href} (${code ?? message})`);
    });
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    if (status !== 200) {
      const why = typeof json?.error === 'string' ? json.error : json?.error?.message;
      const reason = typeof why === 'string' ? `: ${(this.#apiKey === undefined ? why : why.replaceAll(this.#apiKey, '***')).slice(0, 300)}` : '';
      const hint = status === 401 || status === 403 ? '. Check the API key (--vlm-api-key or VLM_API_KEY)' : '';
      throw new VlmError(`The model server answered ${status}${reason}${hint}`, status);
    }
    if (json === null || typeof json !== 'object') throw new VlmError('The model server sent something else than JSON');
    return json;
  }

  /**
   * The models of the server, or null if nothing answers there. `inMemory` is false only if the server says that it
   * has unloaded the model.
   */
  async probe(signal?: AbortSignal): Promise<{ models: string[]; inMemory: boolean } | null> {
    try {
      const { data } = await this.request('GET', '/models', null, 5000, signal);
      const list: any[] = Array.isArray(data) ? data : [];
      return {
        models: list.map((m) => m?.id).filter((id) => typeof id === 'string'),
        inMemory: !(list.length > 0 && list.every((m) => ['sleeping', 'unloaded'].includes(m?.status?.value ?? m?.status)))
      };
    } catch (error) {
      if (!(error instanceof VlmError)) throw error;
      if (isRefused(error)) throw error;
      if (error.status !== undefined) return { models: [], inMemory: true };
      // A wrong address is an error of the user; a server that is off is not.
      await this.resolve();
      return null;
    }
  }

  /** Waits until the server has loaded its model, and finds out the name of the model. */
  async connect({ signal, loadMs = 5 * 60_000 }: { signal?: AbortSignal; loadMs?: number } = {}): Promise<string> {
    const until = Date.now() + loadMs;
    for (;;) {
      try {
        const { data } = await this.request('GET', '/models', null, 10_000, signal);
        const first: unknown = Array.isArray(data) ? data[0]?.id : undefined;
        this.model ??= typeof first === 'string' ? first : undefined;
        if (this.model === undefined) throw new VlmError(`The server at ${this.url.href} has no model`);
        return this.model;
      } catch (error) {
        if (!(error instanceof VlmError) || error.status !== 503 || Date.now() > until) throw error;
      }
      await new Promise((done) => setTimeout(done, 1000));
    }
  }

  async chat(messages: ChatMessage[], { maxTokens = 2048, signal }: { maxTokens?: number; signal?: AbortSignal } = {}): Promise<ChatAnswer> {
    const model = this.model ?? await this.connect(signal ? { signal } : {});
    const json = await this.request('POST', '/chat/completions', {
      model,
      messages: messages.map(({ role, text, images = [] }) => ({
        role,
        content: images.length === 0 ? text : [
          ...images.map((image) => ({ type: 'image_url', image_url: { url: `data:image/${image[0] === 0xff ? 'jpeg' : 'png'};base64,${image.toString('base64')}` } })),
          { type: 'text', text }
        ]
      })),
      // The same input should give the same page.
      temperature: 0, seed: 1, max_tokens: maxTokens, stream: false,
      // Models that can think would spend most of the tokens on it. Servers that do not know this ignore it.
      chat_template_kwargs: { enable_thinking: false }
    }, this.timeoutMs, signal);
    const choice = json.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string') throw new VlmError('The model server sent an answer without text');
    return { text: answerText(content), complete: choice.finish_reason !== 'length' };
  }
}

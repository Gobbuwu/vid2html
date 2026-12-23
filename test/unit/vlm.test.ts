import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { answerText, DEFAULT_VLM_URL, parseVlmUrl, VlmClient } from '../../src/synthesis/vlm.js';

const servers: http.Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } });

type Reply = { status?: number; body: unknown };
interface Seen { method: string; path: string; headers: http.IncomingHttpHeaders; body: any }

async function serve(reply: (seen: Seen, count: number) => Reply | null): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c)).on('end', () => {
      const text = Buffer.concat(chunks).toString();
      const one = { method: req.method!, path: req.url!, headers: req.headers, body: text === '' ? null : JSON.parse(text) };
      seen.push(one);
      const got = reply(one, seen.length);
      if (got) res.writeHead(got.status ?? 200, { 'content-type': 'application/json' }).end(typeof got.body === 'string' ? got.body : JSON.stringify(got.body));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}
const answer = (content: unknown, finish_reason = 'stop'): Reply => ({ body: { choices: [{ message: { role: 'assistant', content }, finish_reason }] } });
const MODELS: Reply = { body: { object: 'list', data: [{ id: 'qwen-vl' }, { id: 'other' }] } };

describe('VlmClient', () => {
  it('has the address of the specification as its default', () => {
    expect(DEFAULT_VLM_URL).toBe('http://127.0.0.1:8080/v1');
    expect(new VlmClient().url.href).toBe('http://127.0.0.1:8080/v1');
  });

  it('sends an OpenAI chat request with pictures', async () => {
    const { url, seen } = await serve(({ path }) => (path === '/v1/models' ? MODELS : answer('```html\n<p>a</p>\n```')));
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const got = await new VlmClient({ url: `${url}/` }).chat([{ role: 'system', text: 'rules' }, { role: 'user', text: 'shot', images: [png] }], { maxTokens: 99 });
    expect(got).toEqual({ text: '<p>a</p>', complete: true });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['GET /v1/models', 'POST /v1/chat/completions']);
    expect(seen[1]!.body).toMatchObject({
      model: 'qwen-vl', temperature: 0, max_tokens: 99, stream: false,
      messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } }, { type: 'text', text: 'shot' }] }]
    });
  });

  it('uses the model that the user names', async () => {
    const { url, seen } = await serve(() => answer('x'));
    await new VlmClient({ url, model: 'mine' }).chat([{ role: 'user', text: 'a' }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.body.model).toBe('mine');
  });

  it('sends an API key with each request, and never shows it', async () => {
    const { url, seen } = await serve(({ path }) => (path === '/v1/models' ? MODELS : { status: 401, body: { error: { message: 'bad key test-key-1' } } }));
    const client = new VlmClient({ url, apiKey: 'test-key-1' });
    const error: Error = await client.chat([{ role: 'user', text: 'a' }]).then(() => { throw new Error('no error'); }, (e) => e);
    expect(seen.map((s) => s.headers.authorization)).toEqual(['Bearer test-key-1', 'Bearer test-key-1']);
    expect(error.message).toMatch(/401: bad key \*\*\*\. Check the API key/);
    expect(JSON.stringify(client)).not.toContain('test-key-1');
    await new VlmClient({ url }).connect();
    expect(seen.at(-1)!.headers).not.toHaveProperty('authorization');
    expect(() => new VlmClient({ url, apiKey: 'a\r\nX-Other: b' })).toThrow(/API key/);
  });

  it('says if an answer was cut off', async () => {
    const { url } = await serve(() => answer('<p>', 'length'));
    expect((await new VlmClient({ url, model: 'm' }).chat([])).complete).toBe(false);
  });

  it('waits while the server loads its model', async () => {
    const { url, seen } = await serve((_, n) => (n === 1 ? { status: 503, body: { error: { message: 'Loading model' } } } : MODELS));
    expect(await new VlmClient({ url }).connect()).toBe('qwen-vl');
    expect(seen).toHaveLength(2);
  });

  it.each<[string, Reply, RegExp]>([
    ['an error', { status: 500, body: { error: { message: 'out of memory' } } }, /500: out of memory/],
    ['a redirect', { status: 302, body: '' }, /302/],
    ['something else than JSON', { body: '<html>' }, /something else than JSON/],
    ['no text', answer(null), /without text/]
  ])('reports %s', async (_, reply, message) => {
    const { url } = await serve(() => reply);
    await expect(new VlmClient({ url, model: 'm' }).chat([])).rejects.toThrow(message);
  });

  it('reports a server that is off, one that is silent, and a stop by the user', async () => {
    const { url } = await serve(() => null);
    await expect(new VlmClient({ url, model: 'm', timeoutMs: 100 }).chat([])).rejects.toThrow(/did not answer/);
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error('Stopped')), 50);
    await expect(new VlmClient({ url, model: 'm' }).chat([], { signal: stop.signal })).rejects.toThrow('Stopped');
    for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise((done) => s.close(done)); }
    const off = new VlmClient({ url, model: 'm' });
    await expect(off.chat([])).rejects.toThrow(/No connection/);
    expect(await off.probe()).toBeNull();
  });

  it('knows if the model is in memory', async () => {
    let status: unknown;
    const { url } = await serve(() => ({ body: { data: [{ id: 'm', status }] } }));
    const client = new VlmClient({ url });
    expect(await client.probe()).toEqual({ models: ['m'], inMemory: true });
    status = { value: 'sleeping' };
    expect(await client.probe()).toEqual({ models: ['m'], inMemory: false });
  });

  it('takes this computer and the local network, and nothing else', async () => {
    expect(await new VlmClient({ url: 'http://localhost:8080/v1' }).isThisComputer()).toBe(true);
    expect(await new VlmClient({ url: 'http://[::1]:8080/v1' }).isThisComputer()).toBe(true);
    for (const host of ['192.168.77.250', '10.200.3.4', '172.31.9.9', '[fd00::5]']) expect(await new VlmClient({ url: `http://${host}:8080/v1` }).isThisComputer(), host).toBe(false);
    for (const host of ['8.8.8.8', '172.32.0.1', '[2606:4700::1]', '0.0.0.0', '[::ffff:8.8.8.8]']) {
      await expect(new VlmClient({ url: `https://${host}/v1`, model: 'm' }).chat([]), host).rejects.toThrow(/not in the local network/);
      await expect(new VlmClient({ url: `https://${host}/v1` }).probe(), host).rejects.toThrow(/not in the local network/);
    }
  });

  it.each(['nonsense', 'file:///c:/x', 'http://user:pw@127.0.0.1/v1', 'http://127.0.0.1/v1?key=1'])('refuses the address %s', (url) => {
    expect(() => parseVlmUrl(url)).toThrow();
  });
});

describe('answerText', () => {
  it.each([
    ['<p>a</p>', '<p>a</p>'],
    ['```html\n<p>a</p>\n```', '<p>a</p>'],
    ['Here is the HTML:\n```\n<p>a</p>\n```\nDone.', '<p>a</p>'],
    ['<think>\n<p>no</p>\n</think>\n\n<p>a</p>', '<p>a</p>'],
    ['<pre>```\nx\n```</pre>', '<pre>```\nx\n```</pre>']
  ])('%j', (content, text) => expect(answerText(content)).toBe(text));
});

/**
 * The address a redirect names, however its accents are written, and the time it takes
 * to remove white space around an API key.
 *
 * The first part runs the real transport over the real `fetch` against one server on
 * 127.0.0.1, and compares the path that server receives.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PerplexityError, fetchTransport } from '../src/index.js';

const utf8 = (text: string) => Buffer.from(text, 'utf8').toString('latin1');

describe('the address of a redirect', () => {
  let server: Server;
  let base = '';
  let location = '';
  const received: string[] = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      received.push(request.url ?? '');
      if (request.url === '/start') response.writeHead(307, { Location: location }).end();
      else response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it.each([
    ['as UTF-8', utf8('/été'), '/%C3%A9t%C3%A9'],
    ['percent-encoded', '/%C3%A9t%C3%A9', '/%C3%A9t%C3%A9'],
    ['both', utf8('/ét%C3%A9?q=é'), '/%C3%A9t%C3%A9?q=%C3%A9'],
    ['with four bytes for one character', utf8('/😀'), '/%F0%9F%98%80'],
    ['bytes that are not valid UTF-8', '/\xe9t\xe9', '/%EF%BF%BDt%EF%BF%BD'],
    ['valid and not valid UTF-8', `${utf8('/é')}\xe9`, '/%C3%A9%EF%BF%BD'],
  ])('is the one the endpoint wrote: %s', async (_, header, path) => {
    location = header;
    received.length = 0;

    const answer = await fetchTransport({ apiKey: 'fake', baseUrl: base })({ method: 'POST', path: '/start', body: {} });

    expect(received).toEqual(['/start', path]);
    expect(answer).toEqual({ status: 200, json: { ok: true } });
  });
});

describe('where a redirect with accents may lead', () => {
  /** The addresses asked when a fetch answers the first call with this `Location`. */
  async function asked(location: string): Promise<string[]> {
    const urls: string[] = [];
    const http = fetchTransport({
      apiKey: 'fake',
      baseUrl: 'https://api.example.test',
      fetch: async (url) => {
        urls.push(String(url));
        return urls.length === 1 ? new Response(null, { status: 307, headers: { Location: location } }) : new Response('{}');
      },
    });
    await http({ method: 'GET', path: '/start' }).catch((error: unknown) => {
      expect(error).toBeInstanceOf(PerplexityError);
      expect(error).toMatchObject({ code: 'provider_error', status: 307 });
    });
    return urls;
  }

  it.each([
    ['another host', utf8('https://é.example.test/é')],
    ['another host without a scheme', utf8('//é.example.test/é')],
    ['another port', utf8('https://api.example.test:444/é')],
    ['a user name', utf8('https://é@api.example.test/é')],
    ['bytes in the host that are not valid UTF-8', 'https://\xe9.example.test/'],
  ])('is not changed by them: %s', async (_, location) => {
    expect(await asked(location)).toEqual(['https://api.example.test/start']);
  });

  it('is the same origin with accents in the path', async () => {
    expect(await asked(utf8('https://api.example.test/é'))).toEqual([
      'https://api.example.test/start',
      'https://api.example.test/%C3%A9',
    ]);
  });
});

describe('white space inside an API key', () => {
  /** What the transport does with a key: the header it sends, or the code it refuses the key with. */
  async function use(apiKey: string): Promise<string> {
    let header = '';
    const http = fetchTransport({
      apiKey,
      baseUrl: 'https://api.example.test',
      fetch: async (_, init) => {
        header = (init?.headers as Record<string, string>).Authorization ?? '';
        return new Response('{}');
      },
    });
    try {
      await http({ method: 'GET', path: '/' });
    } catch (error) {
      return error instanceof PerplexityError ? error.code : String(error);
    }
    return header;
  }

  /** Milliseconds for one call, the best of three measurements of at least 20 ms each. */
  async function perCall(apiKey: string): Promise<number> {
    let best = Infinity;
    for (let round = 0; round < 3; round++) {
      let calls = 0;
      const start = performance.now();
      let passed = 0;
      while (passed < 20) {
        await use(apiKey);
        calls++;
        passed = performance.now() - start;
      }
      best = Math.min(best, passed / calls);
    }
    return best;
  }

  it.each([
    ['spaces', ' '],
    ['tabs', '\t'],
    ['line breaks', '\n'],
  ])('takes time in proportion to its length: %s', { timeout: 60_000 }, async (_, character) => {
    const key = (length: number) => `a${character.repeat(length)}b`;
    expect(await use(key(20_000))).toBe(character === '\n' ? 'invalid_argument' : `Bearer ${key(20_000)}`);

    // Twice the length takes twice the time when each character is looked at once, and four times when it is not.
    const ratio = (await perCall(key(40_000))) / (await perCall(key(20_000)));

    expect(ratio).toBeLessThan(3);
  });
});

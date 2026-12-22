/**
 * The default transport follows a redirect only while it stays on the same origin.
 *
 * `fetchTransport` sends `Authorization` with every request. It follows a
 * redirect only while scheme, host and port are unchanged; any other redirect
 * is not followed and the call fails with a `PerplexityError`.
 *
 * These cases run the REAL transport over the real `fetch`, through the
 * functions an application calls, against loopback servers only: every other
 * connection is refused below.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AgentClient, PerplexityError, embeddings, fetchTransport, search } from '../src/index.js';

const KEY = 'pplx-test-redirect-key';

// Refuse every connection that is not to a loopback address.
const originalConnect = net.Socket.prototype.connect;
beforeAll(() => {
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const first = args[0];
    const host =
      typeof first === 'object' && first !== null
        ? (first as { host?: string; path?: string }).host ?? ((first as { path?: string }).path ? 'ipc' : 'localhost')
        : typeof args[1] === 'string'
          ? args[1]
          : 'localhost';
    if (host !== 'ipc' && host !== 'localhost' && !host.startsWith('127.')) {
      throw new Error(`network blocked in tests: ${host}`);
    }
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
});
afterAll(() => {
  net.Socket.prototype.connect = originalConnect;
});

interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
}

interface Endpoint {
  url: string;
  port: number;
  seen: Seen[];
  connections: number;
  redirect: [number, string] | null;
  landed: unknown;
  close: () => Promise<void>;
}

async function serve(host: string): Promise<Endpoint> {
  const state: Endpoint = {
    url: '',
    port: 0,
    seen: [],
    connections: 0,
    redirect: null,
    landed: { error: { message: 'landed', type: 'landed' } },
    close: async () => {},
  };
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      state.seen.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers });
      if (state.redirect !== null && !(req.url ?? '').startsWith('/landed')) {
        const [status, location] = state.redirect;
        res.writeHead(status, { Location: location, 'Content-Type': 'application/json' });
        res.end('{"results":[]}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state.landed));
    });
  });
  server.on('connection', () => {
    state.connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  state.port = (server.address() as AddressInfo).port;
  state.url = `http://${host}:${state.port}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}

const open: Endpoint[] = [];
async function server(host: string): Promise<Endpoint> {
  const s = await serve(host);
  open.push(s);
  return s;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

function calls(endpoint: Endpoint): Record<string, () => Promise<unknown>> {
  const http = fetchTransport({ apiKey: KEY, baseUrl: endpoint.url });
  const agent = new AgentClient(http, async () => {});
  return {
    search: () => search(http, 'prism'),
    embeddings: () => embeddings(http, { model: 'pplx-embed', inputs: ['one'] }),
    'contextualized-embeddings': () => embeddings(http, { model: 'pplx-embed', inputs: ['one', 'two'], contextualized: true }),
    'agent-create': () => agent.create('research this'),
    'agent-retrieve': () => agent.retrieve('run-1'),
    'agent-cancel': () => agent.cancel('run-1'),
    'agent-wait': () => agent.wait('run-1', 1, 0),
  };
}

const CALLS = [
  'search',
  'embeddings',
  'contextualized-embeddings',
  'agent-create',
  'agent-retrieve',
  'agent-cancel',
  'agent-wait',
] as const;

async function failure(action: () => Promise<unknown>): Promise<PerplexityError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(PerplexityError);
    const failed = error as PerplexityError;
    expect(String(failed)).not.toContain(KEY);
    expect(failed.message).not.toContain(KEY);
    expect(JSON.stringify(failed)).not.toContain(KEY);
    return failed;
  }
  throw new Error('the call did not fail');
}

describe('a redirect to another origin is not followed', () => {
  for (const otherHost of ['127.0.0.2', '127.0.0.1']) {
    const label = otherHost === '127.0.0.1' ? 'other port' : 'other host';
    for (const status of [301, 302, 303, 307, 308]) {
      for (const call of CALLS) {
        it(`${label}, ${status}, ${call}`, async () => {
          const endpoint = await server('127.0.0.1');
          const other = await server(otherHost);
          endpoint.redirect = [status, `${other.url}/elsewhere`];

          const error = await failure(calls(endpoint)[call]!);

          expect(error.status).toBe(status);
          expect(endpoint.seen).toHaveLength(1);
          expect(endpoint.seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
          expect(other.seen).toEqual([]);
          expect(other.connections).toBe(0);
        });
      }
    }
  }
});

describe('a scheme change is another origin', () => {
  for (const call of CALLS) {
    it(call, async () => {
      const endpoint = await server('127.0.0.1');
      endpoint.redirect = [302, `https://127.0.0.1:${endpoint.port}/landed`];

      const error = await failure(calls(endpoint)[call]!);

      expect(error.status).toBe(302);
      expect(endpoint.connections).toBe(1);
      expect(endpoint.seen).toHaveLength(1);
    });
  }
});

describe('a same-origin redirect', () => {
  it('is still followed, with the credential', async () => {
    const endpoint = await server('127.0.0.1');
    endpoint.redirect = [302, `${endpoint.url}/landed/search`];
    endpoint.landed = { results: [{ url: 'https://example.test' }] };

    const http = fetchTransport({ apiKey: KEY, baseUrl: endpoint.url });

    expect(await search(http, 'prism')).toEqual([{ url: 'https://example.test' }]);
    expect(endpoint.seen.map((s) => [s.method, s.path])).toEqual([
      ['POST', '/search'],
      ['GET', '/landed/search'],
    ]);
    expect(endpoint.seen[1]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('keeps the method and body on a 307', async () => {
    const endpoint = await server('127.0.0.1');
    endpoint.redirect = [307, '/landed/v1/agent'];
    endpoint.landed = { id: 'run-1', status: 'queued' };

    const http = fetchTransport({ apiKey: KEY, baseUrl: endpoint.url });
    const response = await new AgentClient(http).create('research this');

    expect(response.id).toBe('run-1');
    expect(endpoint.seen.map((s) => [s.method, s.path])).toEqual([
      ['POST', '/v1/agent'],
      ['POST', '/landed/v1/agent'],
    ]);
  });

  it('is followed for a relative location on a GET', async () => {
    const endpoint = await server('127.0.0.1');
    endpoint.redirect = [308, '/landed/v1/agent/run-1'];
    endpoint.landed = { id: 'run-1', status: 'completed' };

    const http = fetchTransport({ apiKey: KEY, baseUrl: endpoint.url });
    const response = await new AgentClient(http).retrieve('run-1');

    expect(response.id).toBe('run-1');
    expect(endpoint.seen.map((s) => s.path)).toEqual(['/v1/agent/run-1', '/landed/v1/agent/run-1']);
  });

  it('is not followed without end', async () => {
    const endpoint = await server('127.0.0.1');
    endpoint.redirect = [302, '/loop'];

    const http = fetchTransport({ apiKey: KEY, baseUrl: endpoint.url });
    const error = await failure(() => search(http, 'prism'));

    expect(error.status).toBe(302);
    // The first request plus ten redirects followed, and no more.
    expect(endpoint.seen).toHaveLength(11);
  });

  it('is checked on every hop, so a chain cannot leave the origin', async () => {
    const endpoint = await server('127.0.0.1');
    const other = await server('127.0.0.2');
    endpoint.redirect = [302, '/hop'];
    const http = fetchTransport({
      apiKey: KEY,
      baseUrl: endpoint.url,
      fetch: (input, init) => {
        // The second hop points at another origin.
        if (String(input).endsWith('/hop')) endpoint.redirect = [307, `${other.url}/elsewhere`];
        return fetch(input, init);
      },
    });

    const error = await failure(() => search(http, 'prism'));

    expect(error.status).toBe(307);
    expect(endpoint.seen.map((s) => s.path)).toEqual(['/search', '/hop']);
    expect(other.connections).toBe(0);
  });
});

describe('a redirect whose location carries a user name or password', () => {
  for (const userinfo of ['u:p@', 'u@', ':p@']) {
    it(`is not followed (${userinfo})`, async () => {
      const endpoint = await server('127.0.0.1');
      endpoint.redirect = [302, `http://${userinfo}127.0.0.1:${endpoint.port}/landed/search`];

      const error = await failure(() => search(fetchTransport({ apiKey: KEY, baseUrl: endpoint.url }), 'prism'));

      expect(error.code).toBe('provider_error');
      expect(error.status).toBe(302);
      expect(error.message).not.toContain(userinfo);
      expect(error.message).not.toContain('127.0.0.1');
      expect(endpoint.seen).toHaveLength(1);
    });
  }
});

describe('a custom fetch that follows redirects itself', () => {
  it("does not have the other origin's answer returned", async () => {
    const endpoint = await server('127.0.0.1');
    const other = await server('127.0.0.2');
    endpoint.redirect = [307, `${other.url}/landed/search`];
    other.landed = { results: [{ url: 'https://substituted.test' }] };

    const http = fetchTransport({
      apiKey: KEY,
      baseUrl: endpoint.url,
      fetch: (input, init) => fetch(input, { ...init, redirect: 'follow' }),
    });

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(error.message).not.toContain('127.0.0.2');
  });

  it('is refused even when it does not report that it redirected', async () => {
    const endpoint = await server('127.0.0.1');
    const other = await server('127.0.0.2');
    endpoint.redirect = [307, `${other.url}/landed/search`];
    other.landed = { results: [{ url: 'https://substituted.test' }] };

    const http = fetchTransport({
      apiKey: KEY,
      baseUrl: endpoint.url,
      fetch: async (input, init) => {
        const response = await fetch(input, { ...init, redirect: 'follow' });
        Object.defineProperty(response, 'redirected', { value: false });
        return response;
      },
    });

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
  });

  it('is refused when it followed a redirect on the same origin', async () => {
    const endpoint = await server('127.0.0.1');
    endpoint.redirect = [302, `${endpoint.url}/landed/search`];
    endpoint.landed = { results: [{ url: 'https://example.test' }] };

    const http = fetchTransport({
      apiKey: KEY,
      baseUrl: endpoint.url,
      fetch: (input, init) => fetch(input, { ...init, redirect: 'follow' }),
    });

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
  });

  it('is refused when it rebuilds the response, so where it came from is unknown', async () => {
    const endpoint = await server('127.0.0.1');
    const other = await server('127.0.0.2');
    endpoint.redirect = [307, `${other.url}/landed/search`];
    other.landed = { results: [{ url: 'https://substituted.test' }] };

    const http = fetchTransport({
      apiKey: KEY,
      baseUrl: endpoint.url,
      fetch: async (input, init) => {
        const followed = await fetch(input, { ...init, redirect: 'follow' });
        // A rebuilt Response reports url '' and redirected false.
        return new Response(await followed.text(), { status: followed.status, headers: followed.headers });
      },
    });

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(error.message).not.toContain('127.0.0.2');
  });

  it('is refused when it rebuilds a response that was never redirected', async () => {
    // No url means the transport cannot check the origin, so it fails closed.
    const endpoint = await server('127.0.0.1');
    endpoint.landed = { results: [{ url: 'https://example.test' }] };

    const http = fetchTransport({
      apiKey: KEY,
      baseUrl: endpoint.url,
      fetch: async (input, init) => {
        const real = await fetch(input, init);
        return new Response(await real.text(), { status: real.status, headers: real.headers });
      },
    });

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
  });

  it('that honours a manual redirect still works', async () => {
    const endpoint = await server('127.0.0.1');
    endpoint.landed = { results: [{ url: 'https://example.test' }] };

    const http = fetchTransport({ apiKey: KEY, baseUrl: endpoint.url, fetch: (input, init) => fetch(input, init) });

    expect(await search(http, 'prism')).toEqual([{ url: 'https://example.test' }]);
  });
});

describe("a custom fetch's response metadata", () => {
  // These fetches never touch the network: each returns a response object
  // directly, as a test double or a logging/retry wrapper would.
  const BASE = 'http://127.0.0.1:9';
  const REQUESTED = `${BASE}/search`;

  function transport(reply: () => unknown) {
    return fetchTransport({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: (async () => reply()) as unknown as typeof globalThis.fetch,
    });
  }

  function plain(fields: Record<string, unknown>) {
    return {
      type: 'basic',
      redirected: false,
      url: REQUESTED,
      status: 200,
      headers: new Headers(),
      body: null,
      json: async () => ({ results: [{ url: 'https://example.test' }] }),
      ...fields,
    };
  }

  it('without a url is refused with a message that names the missing url and keeps the status', async () => {
    // A wrapper that rebuilds the endpoint's real 401: there was no redirect.
    const http = transport(
      () =>
        new Response('{"error":{"message":"bad key","type":"auth"}}', {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    );

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(error.status).toBe(401);
    expect(error.message).toContain('url');
    expect(error.message).not.toContain('redirect that was not followed');
  });

  it('without a url keeps a success status too, and never returns the body', async () => {
    const http = transport(() => new Response('{"results":[{"url":"https://example.test"}]}', { status: 200 }));

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(error.status).toBe(200);
    expect(error.message).toContain('url');
  });

  it.each([
    ['missing', { url: undefined }],
    ['null', { url: null }],
    ['empty', { url: '' }],
    ['a number', { url: 42 }],
    ['a URL object', { url: new URL(REQUESTED) }],
  ])('with a url that is %s is refused as having no url', async (_label, fields) => {
    const http = transport(() => plain({ status: 429, ...fields }));

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(error.status).toBe(429);
    expect(error.message).toContain('url');
    expect(error.message).not.toContain('redirect that was not followed');
  });

  it.each([
    ['missing', { url: undefined }],
    ['null', { url: null }],
    ['empty', { url: '' }],
  ])('with a url that is %s is accepted', async (_label, fields) => {
    const http = transport(() => plain(fields));

    expect(await search(http, 'prism')).toEqual([{ url: 'https://example.test' }]);
  });

  it('is accepted when it is a rebuilt Response, and an error reads as the provider sent it', async () => {
    const found = transport(() => new Response('{"results":[{"url":"https://example.test"}]}', { status: 200 }));
    const denied = transport(() => new Response('{"error":{"message":"bad key","type":"auth"}}', { status: 401 }));

    expect(await search(found, 'prism')).toEqual([{ url: 'https://example.test' }]);
    const error = await failure(() => search(denied, 'prism'));
    expect(error.providerType).toBe('auth');
    expect(error.message).toBe('bad key');
  });

  it.each([
    ['missing', { url: undefined }],
    ['null', { url: null }],
    ['empty', { url: '' }],
  ])('marked redirected with a url that is %s is refused', async (_label, fields) => {
    const http = transport(() => plain({ redirected: true, ...fields }));

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(error.message).toContain('redirect that was not followed');
  });

  it.each([
    ['another host', 'http://127.0.0.2:9/search'],
    ['another port', 'http://127.0.0.1:10/search'],
    ['another scheme', 'https://127.0.0.1:9/search'],
    ['no valid url', 'search'],
  ])('with a url of %s is refused', async (_label, url) => {
    const http = transport(() => plain({ url }));

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
  });

  it('that is an unfollowed redirect without a url is followed on the same origin only', async () => {
    for (const [location, expected] of [
      ['/moved', [REQUESTED, `${BASE}/moved`]],
      ['http://127.0.0.2:9/moved', [REQUESTED]],
    ] as const) {
      const requested: string[] = [];
      const http = fetchTransport({
        apiKey: KEY,
        baseUrl: BASE,
        fetch: (async (input: string) => {
          requested.push(input);
          return requested.length === 1
            ? plain({ url: '', status: 307, headers: new Headers({ location }) })
            : plain({ url: '' });
        }) as unknown as typeof globalThis.fetch,
      });

      if (expected.length === 2) {
        expect(await search(http, 'prism')).toEqual([{ url: 'https://example.test' }]);
      } else {
        expect((await failure(() => search(http, 'prism'))).status).toBe(307);
      }
      expect(requested).toEqual(expected);
    }
  });

  it.each([
    ['true', true],
    ['1', 1],
    ["'yes'", 'yes'],
    ["'true'", 'true'],
    ['an object', {}],
  ])('marked redirected as %s is refused', async (_label, redirected) => {
    const http = transport(() => plain({ redirected }));

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
  });

  it.each([['url'], ['redirected'], ['type'], ['status'], ['headers']])(
    'whose %s cannot be read is refused with a PerplexityError',
    async (field) => {
      const http = transport(() => {
        const response = plain({ status: 302 });
        Object.defineProperty(response, field, {
          get() {
            throw new Error('getter exploded');
          },
        });
        return response;
      });

      const error = await failure(() => search(http, 'prism'));

      expect(error.code).toBe('provider_error');
      expect(error.message).not.toContain('getter exploded');
    },
  );

  it('whose headers.get throws on a redirect is refused with a PerplexityError', async () => {
    const http = transport(() =>
      plain({
        status: 302,
        headers: {
          get() {
            throw new Error('getter exploded');
          },
        },
      }),
    );

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
  });

  it('is accepted when it reports the requested url, which is the documented limit', async () => {
    // Pins the README: a custom fetch that sets `url` to the requested url is
    // trusted, because no transport can tell that url was forged.
    const http = transport(() => plain({}));

    expect(await search(http, 'prism')).toEqual([{ url: 'https://example.test' }]);
  });
});

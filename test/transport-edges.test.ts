/**
 * Unusual base URLs, keys, redirects and response bodies, and inputs that change during a call.
 *
 * No test here opens a connection: every fetch is a function that returns an answer.
 */
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentClient, PerplexityError, embeddings, fetchTransport, search } from '../src/index.js';

const KEY = 'pplx-test-edge-key';
const BASE = 'https://api.example.test';
const FOUND = '{"results":[{"url":"https://example.test"}]}';
const RESULTS = [{ url: 'https://example.test' }];

interface Sent {
  url: string;
  init: RequestInit;
}

function recording(reply: (url: string, hop: number) => unknown, options: { apiKey?: string; baseUrl?: string } = {}) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return reply(url, sent.length);
  }) as unknown as typeof globalThis.fetch;
  return { sent, http: fetchTransport({ apiKey: KEY, baseUrl: BASE, ...options, fetch }) };
}

/** The same, with the platform's fetch replaced instead of one the caller gives. */
function platform(reply: (url: string, hop: number) => unknown, baseUrl: string) {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return reply(url, sent.length);
  });
  return { sent, http: fetchTransport({ apiKey: KEY, baseUrl }) };
}

/** A response with the address a browser reports: always absolute. */
function from(url: string, body: string | null, init: ResponseInit = {}): Response {
  const response = new Response(body, init);
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

/** Everything of an error that can reach a log: its message and cause, and its own fields. */
function shown(error: PerplexityError): string {
  return [error.message, inspect(error.cause, { depth: null }), JSON.stringify(error)].join('\n');
}

async function failure(action: () => Promise<unknown>): Promise<PerplexityError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(PerplexityError);
    return error as PerplexityError;
  }
  throw new Error('the call did not fail');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a relative base URL', () => {
  const PAGE = 'https://app.example.test/chat/today';
  const ANSWERED = 'https://app.example.test/api/search';

  it.each([
    ['a path', '/api/pplx', '/api/pplx/search'],
    ['a path with a slash at the end', '/api/pplx/', '/api/pplx/search'],
    ['a path relative to the page', 'api', 'api/search'],
    ['nothing', '', '/search'],
    ['a host without a scheme', '//proxy.example.test/pplx', '//proxy.example.test/pplx/search'],
  ])('that is %s is handed to the platform\'s fetch as it was written, page or no page', async (_label, baseUrl, address) => {
    for (const location of [undefined, { href: PAGE }]) {
      vi.stubGlobal('location', location);
      const { sent, http } = platform(() => new Response(FOUND), baseUrl);

      expect(await search(http, 'prism')).toEqual(RESULTS);
      expect(sent.map((s) => s.url)).toEqual([address]);
    }
  });

  it('accepts the answer from the address the platform chose', async () => {
    const { http } = platform(() => from(ANSWERED, FOUND), '/api');

    expect(await search(http, 'prism')).toEqual(RESULTS);
  });

  it.each(
    [301, 302, 303, 307, 308].flatMap((status) =>
      ['/moved', 'https://other.example.test/'].map((location) => [status, location] as const),
    ),
  )('does not follow a %i to %s, and does not return its body', async (status, location) => {
    vi.stubGlobal('location', { href: PAGE });
    const { sent, http } = platform(() => from(ANSWERED, FOUND, { status, headers: { location } }), '/api');

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(error.status).toBe(status);
    expect(shown(error)).not.toContain('https://example.test');
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['a redirect the browser hides', { type: 'opaqueredirect', redirected: false, url: ANSWERED, status: 0 }],
    ['an answer marked as redirected', { type: 'basic', redirected: true, url: ANSWERED, status: 200 }],
  ])('refuses %s, and does not return its body', async (_label, fields) => {
    let read = false;
    const { sent, http } = platform(
      () => ({ ...fields, headers: new Headers(), body: null, json: async () => { read = true; return JSON.parse(FOUND); } }),
      '/api',
    );

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(shown(error)).not.toContain('https://example.test');
    expect(read).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it("gives the platform's own error where the platform cannot read it, without the key", async () => {
    // Node's own fetch: it refuses the address before it opens a connection.
    const http = fetchTransport({ apiKey: KEY, baseUrl: '/api' });

    const error = await search(http, 'prism').then(() => undefined, (reason: unknown) => reason);

    expect(error).toBeInstanceOf(TypeError);
    for (let one: unknown = error; one instanceof Error; one = one.cause) {
      expect(`${String(one)} ${String(one.stack)} ${JSON.stringify(one)}`).not.toContain(KEY);
    }
  });

  it('that is absolute instead is sent as it was written, page or no page', async () => {
    for (const location of [undefined, { href: PAGE }]) {
      vi.stubGlobal('location', location);
      const { sent, http } = platform(() => new Response(FOUND), `${BASE}/v1/`);

      expect(await search(http, 'prism')).toEqual(RESULTS);
      expect(sent.map((s) => s.url)).toEqual([`${BASE}/v1/search`]);
    }
  });
});

describe("a relative base URL with the caller's own fetch", () => {
  const ANSWERED = 'https://proxy.example.test/api/pplx/search';

  it.each([
    ['without a page address', undefined],
    ['with a page address', { href: 'https://app.example.test/chat' }],
  ])('is handed to that fetch as it was written, %s', async (_label, location) => {
    vi.stubGlobal('location', location);
    const { sent, http } = recording(() => new Response(FOUND), { baseUrl: '/api/pplx' });

    expect(await search(http, 'prism')).toEqual(RESULTS);
    expect(sent.map((s) => s.url)).toEqual(['/api/pplx/search']);
  });

  it('accepts the answer from the address that fetch chose', async () => {
    const { http } = recording(() => from(ANSWERED, FOUND), { baseUrl: '/api/pplx' });

    expect(await search(http, 'prism')).toEqual(RESULTS);
  });

  it.each(
    [301, 302, 303, 307, 308].flatMap((status) =>
      ['/moved', 'moved', ANSWERED, 'https://other.example.test/'].map((location) => [status, location] as const),
    ),
  )('does not follow a %i to %s', async (status, location) => {
    const { sent, http } = recording(() => from(ANSWERED, null, { status, headers: { location } }), { baseUrl: '/api/pplx' });

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(error.status).toBe(status);
    expect(sent).toHaveLength(1);
  });

  it('refuses an answer that fetch marked as redirected', async () => {
    const answer = from(ANSWERED, FOUND);
    Object.defineProperty(answer, 'redirected', { value: true });
    const { http } = recording(() => answer, { baseUrl: '/api/pplx' });

    expect((await failure(() => search(http, 'prism'))).code).toBe('provider_error');
  });

  it('refuses an answer whose url is not text', async () => {
    const { http } = recording(
      () => ({ type: 'basic', redirected: false, url: 42, status: 200, headers: new Headers(), body: null, json: async () => JSON.parse(FOUND) }),
      { baseUrl: '/api/pplx' },
    );

    expect((await failure(() => search(http, 'prism'))).code).toBe('provider_error');
  });
});

describe('a response body that is not read', () => {
  const kept: Response[] = [];

  /** Keeps a copy it never reads, as a fetch that logs or retries does. */
  function keepingACopy(response: Response): Response {
    kept.push(response.clone());
    return response;
  }

  async function settled(action: Promise<unknown>): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve('still waiting'), 1000);
    });
    try {
      return await Promise.race([action.then(() => 'answered', (error: PerplexityError) => error.code), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  it.each([
    ['a redirect that is followed', 'answered', () => {
      const { http } = recording((_url, hop) =>
        hop === 1
          ? keepingACopy(new Response('moved', { status: 307, headers: { location: '/moved' } }))
          : new Response(FOUND));
      return search(http, 'prism');
    }],
    ['a redirect that is not followed', 'provider_error', () => {
      const { http } = recording(() =>
        keepingACopy(new Response('moved', { status: 307, headers: { location: 'https://other.example.test/' } })));
      return search(http, 'prism');
    }],
    ['an answer from another origin', 'provider_error', () => {
      const { http } = recording(() => keepingACopy(from('https://other.example.test/', FOUND)));
      return search(http, 'prism');
    }],
    ['a redirect while waiting for an agent', 'provider_error', () => {
      const { http } = recording(() =>
        keepingACopy(new Response('moved', { status: 302, headers: { location: 'https://other.example.test/' } })));
      return new AgentClient(http, async () => {}).wait('run-1', 1, 0);
    }],
  ])('does not hold up the call when a copy is kept of %s', async (_label, outcome, action) => {
    expect(await settled(action())).toBe(outcome);
  });

  it.each([
    ['throws', () => { throw new Error('cannot cancel'); }],
    ['fails later', () => Promise.reject(new Error('cannot cancel'))],
    ['returns nothing', () => undefined],
  ])('does not change the error when its cancel %s', async (_label, cancel) => {
    const { http } = recording(() => ({
      type: 'basic', redirected: false, url: '', status: 302,
      headers: new Headers({ location: 'https://other.example.test/' }), body: { cancel },
    }));

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(error.status).toBe(302);
  });
});

describe('an address of another scheme that names the same origin', () => {
  it.each([301, 302, 303, 307, 308])('is not followed on a %i', async (status) => {
    const { sent, http } = recording(() => new Response(null, { status, headers: { location: `blob:${BASE}/id` } }));

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(error.status).toBe(status);
    expect(sent).toHaveLength(1);
  });

  it('is refused as the address of an answer', async () => {
    const { http } = recording(() => from(`blob:${BASE}/id`, FOUND));

    expect((await failure(() => search(http, 'prism'))).code).toBe('provider_error');
  });
});

describe('the inputs of embeddings', () => {
  const TWO = { data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [2] }] };

  it('may be reused by the caller while the call runs', async () => {
    const inputs = ['a', 'b'];
    const { sent, http } = recording(() => new Response(JSON.stringify(TWO)));

    const call = embeddings(http, { model: 'm', inputs });
    inputs.length = 0;

    expect((await call).embeddings).toEqual([[1], [2]]);
    expect(JSON.parse(String(sent[0]?.init.body)).inputs).toEqual(['a', 'b']);
  });

  it('are counted as they were sent, not as they are when the answer arrives', async () => {
    const inputs = ['a', 'b'];
    const { http } = recording(() => new Response('{"data":[]}'));

    const call = embeddings(http, { model: 'm', inputs });
    inputs.length = 0;

    expect((await failure(() => call)).code).toBe('invalid_response');
  });

  it('are counted before a client of the caller changes the body', async () => {
    const http = async (request: { body?: unknown }) => {
      (request.body as { inputs: string[] }).inputs.length = 0;
      return { status: 200, json: TWO };
    };

    expect((await embeddings(http, { model: 'm', inputs: ['a', 'b'] })).embeddings).toEqual([[1], [2]]);
  });
});

describe('the headers of a request', () => {
  /** What the server sees, copied at the moment of the request; `change` is what the caller's own fetch does to its headers. */
  function changing(change: (headers: Record<string, string>, call: number) => void, reply = (_call: number) => new Response(FOUND)) {
    const seen: Record<string, string>[] = [];
    const fetch = (async (_url: string, init: { headers: Record<string, string> }) => {
      const call = seen.length + 1;
      change(init.headers, call);
      seen.push({ ...init.headers });
      return reply(call);
    }) as unknown as typeof globalThis.fetch;
    return { seen, http: fetchTransport({ apiKey: KEY, baseUrl: BASE, fetch }) };
  }

  it('do not carry what the fetch added for an earlier call', async () => {
    const users = ['alice', 'bob'];
    const { seen, http } = changing((headers, call) => { headers['X-User'] ??= users[call - 1] as string; });

    await search(http, 'one');
    await search(http, 'two');

    expect(seen.map((headers) => headers['X-User'])).toEqual(['alice', 'bob']);
  });

  it('hold the key again after the fetch removed it from an earlier call', async () => {
    const { seen, http } = changing((headers, call) => { if (call === 1) delete headers.Authorization; });

    await search(http, 'one');
    await search(http, 'two');

    expect(seen.map((headers) => headers.Authorization)).toEqual([undefined, `Bearer ${KEY}`]);
  });

  it('are new for the request after a redirect too', async () => {
    const { seen, http } = changing(
      (headers, call) => { if (call === 1) { headers['X-Once'] = 'yes'; delete headers.Authorization; } },
      (call) => (call === 1 ? new Response(null, { status: 307, headers: { location: '/moved' } }) : new Response(FOUND)),
    );

    expect(await search(http, 'prism')).toEqual(RESULTS);
    expect(seen).toEqual([
      { 'Content-Type': 'application/json', 'X-Once': 'yes' },
      { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    ]);
  });
});

describe('an API key that changes', () => {
  const authorizations = (sent: Sent[]) => sent.map((s) => new Headers(s.init.headers).get('authorization'));

  function withOptions(options: { apiKey: string }) {
    const sent: Sent[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, init: { ...init, headers: { ...(init.headers as Record<string, string>) } } });
      return new Response(FOUND);
    }) as unknown as typeof globalThis.fetch;
    return { sent, http: fetchTransport(Object.assign(options, { baseUrl: BASE, fetch })) };
  }

  it('is sent as it is at each call', async () => {
    const options = { apiKey: 'first-key' };
    const { sent, http } = withOptions(options);

    await search(http, 'one');
    options.apiKey = 'second-key\n';
    await search(http, 'two');

    expect(authorizations(sent)).toEqual(['Bearer first-key', 'Bearer second-key']);
  });

  it('is read once for each call when it is a getter', async () => {
    let reads = 0;
    const { sent, http } = withOptions({ get apiKey() { reads += 1; return `key-${reads}`; } });
    reads = 0;

    await search(http, 'one');
    await search(http, 'two');

    expect(authorizations(sent)).toEqual(['Bearer key-1', 'Bearer key-2']);
  });

  it('works again once one that no header can carry is replaced', async () => {
    const options = { apiKey: 'first-half\nsecond-half' };
    const { sent, http } = withOptions(options);

    expect((await failure(() => search(http, 'one'))).code).toBe('invalid_argument');
    options.apiKey = 'good-key';

    expect(await search(http, 'two')).toEqual(RESULTS);
    expect(authorizations(sent)).toEqual(['Bearer good-key']);
  });

  it('is refused once it can no longer stand in a header', async () => {
    const options = { apiKey: 'good-key' };
    const { sent, http } = withOptions(options);

    await search(http, 'one');
    options.apiKey = 'first-half\nsecond-half';

    expect((await failure(() => search(http, 'two'))).code).toBe('invalid_argument');
    expect(authorizations(sent)).toEqual(['Bearer good-key']);
  });
});

describe('an API key that no header can carry', () => {
  it.each([
    ['a line feed', 'first-half\nsecond-half'],
    ['a carriage return', 'first-half\rsecond-half'],
    ['both', 'first-half\r\nsecond-half'],
    ['a null character', 'first-half\0second-half'],
    ['an escape character', 'first-half\x1bsecond-half'],
    ['a delete character', 'first-half\x7fsecond-half'],
    ['a character no header knows', 'first-half\u20acsecond-half'],
  ])('because of %s is refused before anything is sent, without being shown', async (_label, apiKey) => {
    const { sent, http } = recording((_url) => new Response(FOUND), { apiKey });

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('invalid_argument');
    for (const text of [String(error), String(error.stack), JSON.stringify(error)]) {
      expect(text).not.toContain('first-half');
      expect(text).not.toContain('second-half');
    }
    expect(sent).toEqual([]);
  });

  it.each([
    ['a line feed at the end', `${KEY}\n`],
    ['a carriage return and a line feed at the end', `${KEY}\r\n`],
    ['a space at the end', `${KEY} `],
    ['a tab at the end', `${KEY}\t`],
    ['a line feed at the start', `\n${KEY}`],
    ['a space at the start', ` ${KEY}`],
    ['white space at both ends', `\t ${KEY} \r\n\n`],
  ])('is not one with %s: that is removed', async (_label, apiKey) => {
    const { sent, http } = recording(() => new Response(FOUND), { apiKey });

    expect(await search(http, 'prism')).toEqual(RESULTS);
    expect((sent[0]?.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
  });

  it.each([
    ['a tab', 'first-half\tsecond-half'],
    ['a space', 'first-half second-half'],
    ['a letter with an accent', 'first-half\u00e9second-half'],
  ])('is not one with %s inside: it is sent as it is', async (_label, apiKey) => {
    const { sent, http } = recording(() => new Response(FOUND), { apiKey });

    expect(await search(http, 'prism')).toEqual(RESULTS);
    expect(new Headers(sent[0]?.init.headers).get('authorization')).toBe(`Bearer ${apiKey}`);
  });
});

describe("a custom fetch's status", () => {
  it.each([
    ['missing', undefined],
    ['null', null],
    ['text', '200'],
  ])('that is %s is refused', async (_label, status) => {
    const { http } = recording(() => ({
      type: 'basic', redirected: false, url: '', status, headers: new Headers(), body: null, json: async () => JSON.parse(FOUND),
    }));

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(error.message).toContain('status');
  });
});

describe('an address with a scheme of its own', () => {
  it.each([
    ['another host', 'app://a', 'app://b/search'],
    ['another port', 'app://a:1', 'app://a:2/search'],
    ['another scheme', 'app://a', 'app2://a/search'],
    ['a blob of another page', 'blob:https://a.example.test', 'blob:https://b.example.test/search'],
  ])('refuses an answer from %s', async (_label, baseUrl, url) => {
    const { http } = recording(() => from(url, FOUND), { baseUrl });

    const error = await failure(() => search(http, 'prism'));

    expect(error.code).toBe('provider_error');
    expect(shown(error)).not.toContain('https://example.test');
  });

  it('accepts an answer from its own host', async () => {
    const { http } = recording(() => from('app://a/search', FOUND), { baseUrl: 'app://a' });

    expect(await search(http, 'prism')).toEqual(RESULTS);
  });

  it.each([
    ['http://api.example.test', 'http://api.example.test:80/search'],
    ['http://api.example.test:80', 'http://api.example.test/search'],
    ['https://api.example.test', 'https://api.example.test:443/search'],
    ['https://api.example.test:443', 'https://api.example.test/search'],
  ])('treats %s and %s as the same, with and without the default port', async (baseUrl, url) => {
    const { http } = recording(() => from(url, FOUND), { baseUrl });

    expect(await search(http, 'prism')).toEqual(RESULTS);
  });
});

describe('the vectors embeddings() returns', () => {
  it('belong to the caller: changing one in place does not change the next answer of a client that keeps answers', async () => {
    const kept = { status: 200, json: { data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [3, 4] }] } };
    const http = async () => kept;
    const request = { model: 'm', inputs: ['a', 'b'] };

    const first = await embeddings(http, request);
    first.embeddings[0]?.push(9);
    first.embeddings[1]?.splice(0, 1, 7);

    expect((await embeddings(http, request)).embeddings).toEqual([[1, 2], [3, 4]]);
  });

  it('are separate, even when the client gives one list twice', async () => {
    const one = [1, 2];
    const { embeddings: vectors } = await embeddings(
      async () => ({ status: 200, json: { data: [{ index: 0, embedding: one }, { index: 1, embedding: one }] } }),
      { model: 'm', inputs: ['a', 'b'] },
    );
    vectors[0]?.push(9);

    expect(vectors[1]).toEqual([1, 2]);
  });

  it('never have a gap: a list with one is refused', async () => {
    const json = { data: [{ index: 0, embedding: [1, , 3] as number[] }] };

    const error = await failure(() => embeddings(async () => ({ status: 200, json }), { model: 'm', inputs: ['a'] }));

    expect(error.code).toBe('invalid_response');
  });
});

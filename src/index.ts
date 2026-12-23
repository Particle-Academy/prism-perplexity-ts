export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue | undefined;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Failures carry a stable CODE.
 *
 * The reference throws Prism's `PrismException` with an English message and a
 * provider-supplied `errorType`. A class name does not survive a port and a
 * sentence is not a contract, so the code is what a consumer branches on here
 * — the same decision as `prism-ts` and `prism-harness-ts`.
 */
export type PerplexityErrorCode =
  /** The endpoint did not return a JSON object at all. */
  | 'unreadable_response'
  /**
   * The endpoint answered with an error or an error status, or with a redirect that was not
   * followed. Also when where a custom fetch's response came from cannot be checked.
   */
  | 'provider_error'
  /** The response is missing something this client requires to proceed. */
  | 'invalid_response'
  /** A background run did not reach a terminal state before the attempts ran out. */
  | 'agent_wait_timed_out'
  /** An argument this client refuses to send. */
  | 'invalid_argument';

export class PerplexityError extends Error {
  constructor(
    readonly code: PerplexityErrorCode,
    message: string,
    /** The provider's own error type, when it gave one. */
    readonly providerType: string | null = null,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'PerplexityError';
  }
}

// -- transport ---------------------------------------------------------------

export interface HttpRequest {
  method: 'GET' | 'POST';
  /** Relative to the base url the transport was built with. */
  path: string;
  body?: JsonObject;
}

export interface HttpResponse {
  status: number;
  /** The decoded body, or null when it was not JSON. */
  json: JsonValue | null;
}

/**
 * How this package reaches Perplexity.
 *
 * AN INTERFACE, not a dependency. The reference takes Laravel's `PendingRequest`
 * because it is already there; here the seam keeps the package at zero
 * dependencies and lets a consumer bring their own client, their own retry
 * policy, and their own way of holding an API key. It is also what makes every
 * test below run without a network.
 */
export type HttpClient = (request: HttpRequest) => Promise<HttpResponse>;

/** How many redirects one call follows before it gives up. */
const MAX_REDIRECTS = 10;

/**
 * A transport over `fetch`, for a caller who does not want to write one.
 *
 * A redirect is followed only while scheme, host and port stay the same. Any
 * other redirect is not followed, and the call throws `provider_error`. The error
 * has the redirect's status, or null where that is not known: in a browser, and
 * when a custom `fetch` followed the redirect itself. Each hop is compared with
 * the one before it, so a chain never leaves the origin it started on. A
 * `Location` carrying a user name or password is not followed either.
 *
 * A relative `baseUrl` is handed to `fetch` as it is, the platform's or a custom
 * one. Where that sends it is not known here, so no redirect is followed then, and
 * the response's `url` is not compared.
 *
 * Line breaks, tabs and spaces around the API key are removed, because a key read
 * from a file often ends in a line break. If the key then holds a character that
 * cannot stand in a header, the call throws `invalid_argument` before anything is
 * sent: the error `fetch` throws for a line break there shows the whole key.
 *
 * A custom `fetch` MUST honour `redirect: 'manual'` and hand each redirect back
 * unfollowed. Where a response came from is read only from its `url` and
 * `redirected` fields, so the transport refuses, with `provider_error` and
 * without returning the body:
 *  - a response with `redirected` set (any truthy value);
 *  - a response whose `url` is of another origin than the absolute one requested;
 *  - a response whose `url` is set but is not a string;
 *  - a response whose `type`, `status`, `url` or `redirected` cannot be read, or
 *    whose `status` is not a number.
 * A response without a `url` (a rebuilt `Response` has an empty one) is
 * accepted. If the custom fetch followed a redirect and its response has neither
 * `url` nor `redirected`, or a forged `url`, the transport cannot tell. By the
 * time a response is refused the custom fetch has already sent the request on,
 * which this transport cannot undo.
 */
export function fetchTransport(options: {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
}): HttpClient {
  const baseUrl = (options.baseUrl ?? 'https://api.perplexity.ai').replace(/\/$/, '');
  const doFetch = options.fetch ?? globalThis.fetch;

  return async (request) => {
    // Read at every call, so that a key the caller replaced is the one sent.
    const apiKey = String(options.apiKey).replace(/^[ \t\r\n]+/, '').replace(/(?<![ \t\r\n])[ \t\r\n]+$/, '');
    if (/[^\t\x20-\x7e\x80-\xff]/.test(apiKey)) {
      throw new PerplexityError(
        'invalid_argument',
        'The API key holds a character that cannot stand in a header, such as a line break, so nothing was sent.',
      );
    }

    let url = `${baseUrl}${request.path}`;
    let method: string = request.method;
    let body = request.body === undefined ? undefined : JSON.stringify(request.body);
    let response: Response;

    let status: number;

    for (let hop = 0; ; hop++) {
      // A new object each time: a custom fetch may change it, and that is for this request only.
      const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
      response = await doFetch(url, { method, headers, body, redirect: 'manual' });
      const meta = readMeta(response);

      // A browser's fetch hides a manual redirect behind an opaque response.
      if (meta.type === 'opaqueredirect') throw redirectNotFollowed(null);
      // A fetch that followed a redirect itself bypassed the check below.
      const origin = checkOrigin(url, meta);
      if (origin !== 'same') {
        release(response);
        throw origin === 'unknown' ? unreadableUrl(meta.status) : redirectNotFollowed(null);
      }
      status = meta.status;
      if (![301, 302, 303, 307, 308].includes(status)) break;

      const next = nextUrl(url, locationOf(response));
      if (next === null || hop >= MAX_REDIRECTS) break;

      // The redirect's own body is not read; release it before the next hop.
      release(response);

      // The method and body change exactly as `fetch` itself would change them.
      if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      url = next;
    }

    // A redirect that reaches here was not followed. Its body is not an answer
    // to the request, so it is never handed to the caller as one.
    if (status >= 300 && status < 400) {
      release(response);
      throw redirectNotFollowed(status);
    }

    // A non-JSON body is reported as null rather than thrown here, so the
    // caller below can raise `unreadable_response` with the status attached —
    // which is far more use than a parse error with no context.
    let json: JsonValue | null = null;
    try {
      json = (await response.json()) as JsonValue;
    } catch {
      json = null;
    }

    return { status, json };
  };
}

/**
 * Whether both have the same scheme, host and port. `origin` alone does not tell: it
 * is the text "null" for a scheme such as `app:`, so two hosts would look the same. Nor
 * does the host: a `blob:` URL has none, only the origin of the page that made it. A
 * base without `//`, such as `localhost:8080`, has neither: `localhost:` is its scheme,
 * and only that is compared.
 */
function sameOrigin(a: URL, b: URL): boolean {
  return a.protocol === b.protocol && a.host === b.host && a.origin === b.origin;
}

/** The next hop, or null when `location` is missing or leaves the origin of `current`. */
function nextUrl(current: string, location: string | null): string | null {
  if (location === null) return null;
  try {
    const from = new URL(current);
    const to = new URL(location, from);
    if (from.origin === 'null' || !sameOrigin(from, to)) return null;
    // fetch refuses a URL with credentials, and they are not the endpoint's to set.
    if (to.username !== '' || to.password !== '') return null;
    return to.href;
  } catch {
    return null;
  }
}

interface ResponseMeta {
  type: unknown;
  redirected: unknown;
  url: unknown;
  status: number;
}

/**
 * The fields of `response` the checks below read, each read once. A custom
 * fetch can return any object, so a field that cannot be read, or a status
 * that is not a number, is refused rather than allowed to escape as some
 * other error.
 */
function readMeta(response: Response): ResponseMeta {
  try {
    const meta = {
      type: response.type,
      redirected: response.redirected,
      url: response.url,
      status: response.status,
    };
    if (typeof meta.status !== 'number') throw new TypeError('status is not a number');
    return meta;
  } catch {
    throw new PerplexityError(
      'provider_error',
      'The fetch returned a response whose type, status, url or redirected field could not be read.',
    );
  }
}

/**
 * 'other' when the response did not come from `requested`; 'unknown' when its
 * url is something other than a string. A response without a url counts as
 * 'same' unless it is marked redirected: a rebuilt response and most test
 * doubles have none. Any truthy `redirected` counts, not only `true`.
 */
function checkOrigin(requested: string, meta: ResponseMeta): 'same' | 'other' | 'unknown' {
  if (meta.redirected) return 'other';
  if (meta.url === undefined || meta.url === null || meta.url === '') return 'same';
  if (typeof meta.url !== 'string') return 'unknown';
  // Only fetch knows where a relative URL went: nothing to compare with.
  if (!URL.canParse(requested)) return 'same';
  try {
    return sameOrigin(new URL(meta.url), new URL(requested)) ? 'same' : 'other';
  } catch {
    return 'other';
  }
}

/** The redirect's `Location`, or null when there is none or it cannot be read. */
function locationOf(response: Response): string | null {
  try {
    const location: unknown = response.headers?.get('location');
    if (typeof location !== 'string') return null;
    // A header holds one character for each byte. Read bytes above 0x7f as UTF-8, as Node's fetch does.
    if (!/[\x80-\xff]/.test(location) || /[^\0-\xff]/.test(location)) return location;
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(
      Uint8Array.from(location, (character) => character.charCodeAt(0)),
    );
  } catch {
    return null;
  }
}

/**
 * Releases a body that will not be read, whatever kind of object holds it.
 *
 * Not waited for: when the custom fetch kept a copy of the response, the cancel
 * settles only once that copy is read to the end or cancelled too.
 */
function release(response: Response): void {
  try {
    Promise.resolve(response.body?.cancel()).catch(() => {});
  } catch {
    // Nothing to release, or it cannot be; either way it is not read.
  }
}

function unreadableUrl(status: number): PerplexityError {
  return new PerplexityError(
    'provider_error',
    'The fetch returned a response whose url is not a string, so where it came from cannot be checked.',
    null,
    status,
  );
}

function redirectNotFollowed(status: number | null): PerplexityError {
  return new PerplexityError(
    'provider_error',
    'The endpoint answered with a redirect that was not followed.',
    null,
    status,
  );
}

// -- search ------------------------------------------------------------------

/**
 * Perplexity's Search API — web results, NO MODEL.
 *
 * Returns the sources a grounded answer would have been built from, without
 * paying for the answer. Useful when the application wants to do its own
 * synthesis, or to show a user where information came from before spending
 * tokens summarising it.
 *
 * Results come back as plain objects rather than wrapped in a value type,
 * matching the reference and for its reason: Perplexity documents this payload
 * as open-ended, and a wrapper naming only today's fields would quietly drop
 * tomorrow's.
 */
export async function search(
  http: HttpClient,
  query: string | readonly string[],
  options: JsonObject = {},
): Promise<JsonObject[]> {
  const { data } = await readJson(
    http,
    { method: 'POST', path: '/search', body: compact({ ...options, query: query as JsonValue }) },
    'The search endpoint did not return a JSON object.',
    'search_error',
  );

  const results = data.results;

  // No results is a legitimate answer to a search, not a failure — the same
  // rule the Agent API sets for a completed run with no sources.
  return Array.isArray(results) ? results.filter(isJsonObject) : [];
}

// -- embeddings --------------------------------------------------------------

export interface EmbeddingsRequest {
  model: string;
  inputs: readonly string[];
  /**
   * Embed the inputs as chunks of ONE document, each in light of the others.
   *
   * A different endpoint, not a flag on the same one. Prism's embeddings
   * abstraction is text-in, vector-out and has no concept of "these belong
   * together", so this is reached deliberately rather than pretended to be the
   * same call.
   */
  contextualized?: boolean;
  /** Only meaningful when the inputs are chunks of one document. */
  documentContext?: string;
}

export interface EmbeddingsResponse {
  embeddings: number[][];
  usage: JsonObject;
  model: string | null;
}

export async function embeddings(
  http: HttpClient,
  request: EmbeddingsRequest,
): Promise<EmbeddingsResponse> {
  // Taken before the request, so that the answer is checked against what was
  // sent even if the caller, or a client, changes its list meanwhile.
  const inputs = [...request.inputs];
  const count = inputs.length;

  const { data, status } = await readJson(
    http,
    {
      method: 'POST',
      path: request.contextualized === true ? '/contextualized-embeddings' : '/embeddings',
      body: compact({
        model: request.model,
        inputs,
        document_context: request.documentContext ?? null,
      }),
    },
    'The embeddings endpoint did not return a JSON object.',
    'embeddings_error',
  );

  return {
    embeddings: vectorsByIndex(data.data, count, status),
    usage: isJsonObject(data.usage) ? data.usage : {},
    model: typeof data.model === 'string' ? data.model : null,
  };
}

/**
 * One vector per input, in input order.
 *
 * Matched by each result's own `index`, never by arrival: a vector given to the
 * wrong input looks like any other vector, so nothing later would notice.
 */
function vectorsByIndex(data: unknown, count: number, status: number): number[][] {
  const refuse = (message: string) => new PerplexityError('invalid_response', message, null, status);

  if (!Array.isArray(data) || data.length !== count) {
    throw refuse('The embeddings response does not hold exactly one result for each input.');
  }

  const byIndex = new Map<number, unknown>();

  for (const row of data) {
    const index = isJsonObject(row) ? row.index : null;

    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count || byIndex.has(index)) {
      throw refuse('The embeddings response does not number its results from 0, each number exactly once.');
    }

    byIndex.set(index, row.embedding);
  }

  const vectors = Array.from({ length: count }, (_, index) => {
    const given = byIndex.get(index);
    // A new list, so that the caller can change it without changing what the client holds.
    const vector: unknown[] | null = Array.isArray(given) ? [...given] : null;

    if (vector === null || !vector.every((value) => Number.isFinite(value))) {
      throw refuse(
        'The embeddings response holds a vector that is not a list of numbers. Encoded vectors are not supported.',
      );
    }

    return vector as number[];
  });

  if (vectors.some((vector) => vector.length === 0 || vector.length !== vectors[0]?.length)) {
    throw refuse('The embeddings response holds an empty vector, or vectors of different lengths.');
  }

  return vectors;
}

// -- the Agent API -----------------------------------------------------------

export type AgentStatus =
  | 'queued'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'incomplete'
  | 'cancelling'
  | 'cancelled';

const TERMINAL: readonly AgentStatus[] = ['completed', 'failed', 'incomplete', 'cancelled'];

export function isTerminal(status: AgentStatus): boolean {
  return TERMINAL.includes(status);
}

export interface AgentError {
  message: string;
  code: string | null;
  type: string | null;
}

export class AgentResponse {
  constructor(
    readonly id: string,
    readonly status: AgentStatus,
    readonly model: string | null,
    readonly output: readonly JsonObject[],
    readonly annotations: readonly JsonObject[],
    readonly usage: JsonObject,
    readonly error: AgentError | null,
    readonly createdAt: number | null,
    readonly raw: JsonObject,
  ) {}

  isTerminal(): boolean {
    return isTerminal(this.status);
  }

  isSuccessful(): boolean {
    return this.status === 'completed';
  }

  /** Why the run stopped early, such as max_output_tokens; null when not provided. */
  incompleteReason(): string | null {
    const details = this.raw.incomplete_details;
    return isJsonObject(details) && typeof details.reason === 'string' ? details.reason : null;
  }

  /** Every text part of the output, joined. */
  text(): string {
    const parts: string[] = [];

    for (const item of this.output) {
      const content = Array.isArray(item.content) ? item.content : [];

      for (const part of content.filter(isJsonObject)) {
        if (typeof part.text === 'string') parts.push(part.text);
      }
    }

    return parts.join('\n');
  }
}

export type Sleeper = (milliseconds: number) => Promise<void>;

/**
 * The long-running Agent API: start a run, poll it, cancel it.
 *
 * `background: true` by default, matching the reference — a research run can
 * take minutes, and a request held open for that long is one a proxy will cut.
 */
export class AgentClient {
  constructor(
    private readonly http: HttpClient,
    /** Injected so `wait()` is testable without real time passing. */
    private readonly sleeper: Sleeper = (ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
  ) {}

  async create(input: string | readonly JsonObject[], options: JsonObject = {}): Promise<AgentResponse> {
    return this.#map({
      method: 'POST',
      path: '/v1/agent',
      body: { ...options, input: input as JsonValue, background: options.background ?? true },
    });
  }

  async retrieve(id: string): Promise<AgentResponse> {
    return this.#map({ method: 'GET', path: `/v1/agent/${encodeURIComponent(id)}` });
  }

  async cancel(id: string): Promise<AgentResponse> {
    return this.#map({ method: 'POST', path: `/v1/agent/${encodeURIComponent(id)}/cancel` }, id);
  }

  /**
   * Poll until the run reaches a terminal state.
   *
   * Throws `agent_wait_timed_out` rather than returning the last non-terminal
   * response: a caller that got a `queued` back from `wait()` would have to
   * check the status again to know the wait failed, and the ones that forget
   * are the ones that treat an unfinished run as an empty answer.
   */
  async wait(id: string, maxAttempts = 60, intervalMs = 1000): Promise<AgentResponse> {
    if (maxAttempts < 1 || intervalMs < 0) {
      throw new PerplexityError(
        'invalid_argument',
        'maxAttempts must be at least 1 and intervalMs cannot be negative.',
      );
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const response = await this.retrieve(id);

      if (response.isTerminal()) return response;

      // No sleep after the LAST attempt: waiting out an interval only to throw
      // makes every timeout one interval slower than it needs to be.
      if (attempt < maxAttempts) await this.sleeper(intervalMs);
    }

    throw new PerplexityError(
      'agent_wait_timed_out',
      `The Perplexity agent run [${id}] did not finish within ${maxAttempts} attempt(s).`,
    );
  }

  async #map(request: HttpRequest, cancellationId?: string): Promise<AgentResponse> {
    const { status, json } = await this.http(request);

    if (!isJsonObject(json)) {
      throw new PerplexityError(
        'unreadable_response',
        'The Agent API did not return a JSON object.',
        null,
        status,
      );
    }

    if (status < 200 || status >= 300) {
      const error = isJsonObject(json.error) ? json.error : {};

      throw new PerplexityError(
        'provider_error',
        typeof error.message === 'string' ? error.message : 'Unknown Agent API error.',
        typeof error.type === 'string' ? error.type : 'agent_request_error',
        status,
      );
    }

    // Cancel returns an acknowledgement with response_id, not a full snapshot.
    // A present malformed value must fail; id is only a legacy fallback when absent.
    const id = cancellationId !== undefined && Object.hasOwn(json, 'response_id') ? json.response_id : json.id;
    const agentStatus = json.status;

    if (typeof id !== 'string' || id === '' || !isAgentStatus(agentStatus)) {
      throw new PerplexityError(
        'invalid_response',
        'The Agent API response is missing a recognized status or response id.',
        null,
        status,
      );
    }

    if (cancellationId !== undefined && id !== cancellationId) {
      throw new PerplexityError(
        'invalid_response',
        'The cancellation acknowledgement identifies a different run. Cancellation state is uncertain. Use retrieve() with the requested ID to check its state.',
        null,
        status,
      );
    }

    const output = (Array.isArray(json.output) ? json.output : []).filter(isJsonObject);
    const annotations: JsonObject[] = [];

    for (const item of output) {
      for (const part of (Array.isArray(item.content) ? item.content : []).filter(isJsonObject)) {
        for (const annotation of (Array.isArray(part.annotations) ? part.annotations : []).filter(
          isJsonObject,
        )) {
          annotations.push(annotation);
        }
      }
    }

    const raw = isJsonObject(json.error) ? json.error : null;

    return new AgentResponse(
      id,
      agentStatus,
      typeof json.model === 'string' ? json.model : null,
      output,
      annotations,
      isJsonObject(json.usage) ? json.usage : {},
      raw !== null && typeof raw.message === 'string'
        ? {
            message: raw.message,
            code: typeof raw.code === 'string' ? raw.code : null,
            type: typeof raw.type === 'string' ? raw.type : null,
          }
        : null,
      typeof json.created_at === 'number' ? json.created_at : null,
      json,
    );
  }
}

function isAgentStatus(value: unknown): value is AgentStatus {
  return (
    typeof value === 'string' &&
    ['queued', 'in_progress', 'completed', 'failed', 'incomplete', 'cancelling', 'cancelled'].includes(value)
  );
}

// -- shared ------------------------------------------------------------------

async function readJson(
  http: HttpClient,
  request: HttpRequest,
  unreadable: string,
  fallbackType: string,
): Promise<{ data: JsonObject; status: number }> {
  const { status, json } = await http(request);

  if (!isJsonObject(json)) {
    throw new PerplexityError('unreadable_response', unreadable, null, status);
  }

  // Written so that a status which is no number is an error too.
  const succeeded = typeof status === 'number' && status >= 200 && status < 300;

  if (!succeeded || (json.error !== undefined && json.error !== null)) {
    const error = isJsonObject(json.error) ? json.error : {};

    throw new PerplexityError(
      'provider_error',
      typeof error.message === 'string' ? error.message : 'Unknown error',
      typeof error.type === 'string' ? error.type : fallbackType,
      status,
    );
  }

  return { data: json, status };
}

/**
 * Drop null and empty-array values.
 *
 * Matches the reference's `array_filter`, and for a real reason: Perplexity
 * rejects some fields sent as null that it accepts as absent, so an
 * "unset" option must not travel as an explicit null.
 */
function compact(body: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries(body).filter(
      ([, value]) => value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0),
    ),
  );
}

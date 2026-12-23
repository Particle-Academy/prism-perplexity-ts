# Prism Perplexity for TypeScript

Perplexity's search and Agent API. The TypeScript port of
[`particle-academy/prism-perplexity`](https://github.com/Particle-Academy/prism-perplexity).
It also has an `embeddings()` call, which does not yet support the answer form
Perplexity documents: see [Known limits](#known-limits).

Zero runtime dependencies. Node 22+.

```
npm install @particle-academy/prism-perplexity
```

## Usage

Everything takes an `HttpClient` — a function from a request to a response — so
the transport is yours. `fetchTransport()` is the batteries-included one:

```ts
import { fetchTransport, search } from '@particle-academy/prism-perplexity';

const http = fetchTransport({ apiKey: process.env.PERPLEXITY_API_KEY! });

const results = await search(http, 'what changed in node 24');
```

`fetchTransport()` follows a redirect only while scheme, host and port stay the
same, at most 10 for one call, and never to a `Location` carrying a user name or
password, not even one it takes over from your `baseUrl`; any other redirect
throws `PerplexityError` with code `provider_error`. If your `baseUrl` redirects to
another address, set it to the final one.
In a browser no redirect is followed, because `fetch` does not show a page where
it leads. With a `baseUrl` whose scheme has no origin of its own, such as `app:`,
none is followed either.

Write a full `baseUrl` with its scheme. `localhost:8080` is read as an address of the
scheme `localhost:`, so an answer your own `fetch` reports from
`http://localhost:8080` is refused.

A relative `baseUrl`, such as `/api/perplexity` for a proxy on your own site, is
handed to `fetch` as it is, the platform's or your own. A browser reads it like
any relative address on the page; Node's own `fetch` refuses it with its own
error. Every redirect then throws `provider_error`, because the package cannot know which
address is yours.

**If you pass your own `fetch`, it must not follow redirects.** It must honour
`redirect: 'manual'` and return each redirect unfollowed. A fetch that follows
one itself has already sent your input to the new address, and the package
cannot always tell. It refuses, with `provider_error`, a response marked
`redirected`, a response whose `url` is of another origin or is not an absolute URL
(with a relative `baseUrl` neither is checked) or is not a string, and a response
whose `type`, `url`, `redirected` or `status` cannot be read. A response without a `url`, as a
rebuilt `new Response(text, init)` or a test double has, is accepted; if your fetch followed a redirect before rebuilding it, nothing
shows that. A mocked response needs a numeric `status`.

`search()` takes a single query or an array of them. A failure throws
`PerplexityError`, whose `code` names what went wrong rather than leaving you to
parse a message. A JSON object with a status outside
200 to 299 is a failure: `provider_error`, with that `status`. An error inside a 200
answer has status 200. `AgentClient` does not throw for an error inside a 200 answer
about a run: it returns the run with `error` set. An answer
that is not a JSON object throws `unreadable_response`. Your own `HttpClient` must
return a numeric `status`: `search()` and `embeddings()` refuse an answer without
one, `AgentClient` does not always.

## Known limits

**`embeddings()` does not support the answer form Perplexity documents.**
Perplexity documents each vector as base64 text. This package accepts only a list
of numbers, so such an answer throws `PerplexityError` with code
`invalid_response`. Perplexity also documents the request field as `input`; this
package sends `inputs`.

A successful answer must also hold exactly one result for each input, each result
its own `index`, counted from 0, and the vectors must all have the same length
and not be empty. Otherwise the call throws `invalid_response`. The vectors come
back in the order of your inputs. `embeddings()` with no inputs refuses an answer
without `data`.

## The Agent API is long-running, so it is polled explicitly

An agent request does not return an answer; it returns a task that reaches a
terminal state at some point after. `AgentClient` owns that loop:

```ts
import { AgentClient, isTerminal } from '@particle-academy/prism-perplexity';

const agent = new AgentClient(http);

const started = await agent.create('Summarise this week in Node releases');

// Poll it yourself...
const latest = await agent.retrieve(started.id);
isTerminal(latest.status);

// ...or let the client do it: 60 attempts, 1s apart, by default.
const finished = await agent.wait(started.id);
```

`cancel(id)` acknowledges a request: `cancelling` is neither terminal nor successful.
The acknowledgement's `response_id` (or legacy `id`, only when `response_id` is absent)
must match the requested ID exactly. A malformed or mismatched acknowledgement raises
`invalid_response`; cancellation state is uncertain, so call `retrieve(id)` to check it.
The client does not retry cancellation automatically. `create()` and `retrieve()` still
use their own `id` field, and `raw` retains the provider body.

`AgentResponse.incompleteReason()` returns the string `incomplete_details.reason`,
including an empty string, or `null` when absent or malformed.

`isTerminal()` is exported as a function rather than left as a status
comparison, because "which statuses mean stop" is the one thing a caller
writing their own loop gets wrong — and getting it wrong means either polling
forever or treating a still-running task as finished.

The sleeper is injectable (`Sleeper`), which is what makes the polling
behaviour testable without waiting in real time.

## This package does not write your API key into an error

`fetchTransport` holds the key and puts it on the request. A `PerplexityError`
carries the status and the provider's message, not the request headers. That
matters because a thrown error in an agent framework tends to end up in a log,
a span, or a model's context.

Line breaks, tabs and spaces around the key are removed. A key that then holds a
character that cannot stand in a header, such as a line break, throws
`invalid_argument` before anything is sent, because the error `fetch` throws for
a line break shows the whole key. Passed on as they are: the provider's own message
and error type, and an error thrown by `fetch`, the platform's or your own, or by
your own `HttpClient`. For a `baseUrl` with a user name and password, the error of
the platform's `fetch` shows them.

## Parity

Request shaping, the error codes and the terminal-status set are compared
against the PHP reference and the Python port by prism-parity's perplexity
corpus. **One of its forty-five rows agrees** across all three languages; the
TypeScript and Python outputs agree on all forty-five. The original seventeen
rows are unchanged. The gaps are G-29 through
G-32 in the envelope's port-gaps register — read it before assuming a response
from this port is interchangeable with one from PHP.

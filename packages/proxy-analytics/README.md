# proxy-analytics

Property-level usage analytics for JSON REST APIs. Find out which fields of each
response your frontend actually reads, with no backend changes.

Most REST endpoints return far more than the UI uses. `proxy-analytics` wraps
the JSON your app receives in lightweight tracking proxies, records which
properties are read, and batches anonymous counts (paths, never values) to a
collector. The result is a per-endpoint, per-field report:

```
GET /api/products          6 responses
  items[*].name            read in 6 / 6 (100%)
  items[*].price.amount    read in 6 / 6 (100%)
  items[*].vendor.internalCode   never read
  items[*].seo.keywords          never read
  ...49 of 59 fields never read
```

It's framework-agnostic: it intercepts `fetch`, `XMLHttpRequest` and
`JSON.parse`, so it works with React, Vue, Svelte, vanilla JS and any HTTP
client built on those (axios, ky, TanStack Query, SWR, RTK Query, ...). If you'd
rather it patched nothing, use [`analytics.fetch`](#without-patching-globals-analyticsfetch)
instead.

- ~9.4 KB min+gzip, plus ~4 KB for restoring filtered responses (its one dependency, `@proxy-analytics/protocol`)
- Only touches responses from the API roots you list; everything else passes through untouched
- Never changes request bodies. The only header it touches is `Accept` on GETs to your `apis`, to tell an edge proxy it can [restore filtered responses](#filtered-responses) (`allowFiltering: false` turns that off)
- Parses and inventories responses in a web worker when available

## Quick start

```ts
// Run this before your HTTP clients load (first import in your entry file).
import { install } from 'proxy-analytics'

install({
	apis: 'https://api.myshop.com/v2', // required: what to track
	endpoint: 'https://collector.myshop.com/collect', // where batches go
})
```

That's it. Use your app normally; counts are flushed every 10 seconds and when
the page is hidden.

For local testing, this repo ships a reference collector with a batch inspector
that shows exactly what the SDK sends; see the [workspace README](../../README.md).
The field-usage report itself is the hosted dashboard at
[proxyanalytics.dev](https://proxyanalytics.dev).

## Choosing what to track: `apis` and `ignore`

`apis` is required, so tracking is always opt-in per API. Anything not matched
(analytics beacons, CDNs, third-party SDKs, your collector) is forwarded to
the native implementation with the exact same arguments and returned untouched.

```ts
install({
	apis: ['/api', 'https://search.myshop.com'],
	ignore: [
		'/api/auth', // this path and everything under it
		'/api/products/*/reviews', // * matches one path segment
		'POST /api/upload', // only this method
		/\/internal\//, // RegExp, tested against the full URL
		(url, method) => url.searchParams.has('nocache'),
	],
})
```

| Pattern                                 | Matches                                                |
| --------------------------------------- | ------------------------------------------------------ |
| `'/api'`                                | same origin, path `/api` or `/api/...` (not `/apiary`) |
| `'https://api.x.com/v2'`                | that origin, path under `/v2`                          |
| `'/api/users/*/orders'`                 | `*` = exactly one segment; children included           |
| `'GET /api/search'`                     | method-qualified                                       |
| `'same-origin'`                         | everything on the page's origin                        |
| `RegExp`                                | tested against the absolute URL                        |
| `(url: URL, method: string) => boolean` | anything else                                          |

## What gets recorded

**Endpoints.** Requests are grouped as `METHOD /path`, with id-like segments
(numbers, UUIDs, long hex) collapsed to `:id` and the query string dropped:
`GET /api/products/123?ref=x` becomes `GET /api/products/:id`. Foreign origins
are kept in the key. Override with `endpointKey`.

**Paths.** Reads are normalised so arrays and id-keyed records aggregate:

| Read                         | Path                    |
| ---------------------------- | ----------------------- |
| `data.items[3].price.amount` | `items[*].price.amount` |
| `data.byId['8f3a…'].name`    | `byId.{*}.name`         |
| `data['content-type']`       | `content-type`          |
| `data['a.b']`                | `["a.b"]`               |

**Counts are per response, not per read.** Rendering 500 products' prices
counts once for `items[*].price.amount` in that response. Each counter answers
"in how many responses was this field read?"

**Direct vs bulk reads.** A targeted read (`product.price`, `'price' in product`)
is _direct_. Reads that happen while something walks every key of an object
(spread, `Object.assign`, `Object.entries`, `JSON.stringify`, deep-equal checks,
structural sharing in query caches, store copies) are _bulk_. Bulk usually means
the data was passed along rather than displayed, but it still matters: an
object that's sent back in a PUT is "used" even if nothing renders it. Batches
count the two separately, so a report can treat bulk reads as used or not.

**Inventory.** To show fields that are _never_ read, each response's shape is
inventoried (which paths exist), in a web worker when possible. The report
includes how many responses contained each field, so read rates are relative
to responses where the field was actually present.

Only path strings and integer counts leave the browser. Values are never sent.

## Getting the most useful data

The tracker sees reads through the objects your API returned. It doesn't need
to be perfect to be useful, but these practices make the numbers sharper:

1. **Install first.** Import the module that calls `install()` before anything
   else in your entry point, so it's in place before the first request.
2. **Prefer passing response objects around over copying primitives out of
   them.** If you do `const name = product.name` and store `name`, that read is
   recorded (good) but later reads of `name` aren't (they're just strings). If
   you store `product` and read `product.name` where it's used, every use is
   attributed. Nested objects stay tracked even when their parent is spread:
   `{ ...product }.price.amount` is still a tracked read of `price.amount`.
3. **Normalisation and store copies show up as bulk.** Redux/RTK, Immer,
   Valtio, Zustand and TanStack Query all work (see the compatibility table
   below). Their internal walks are classified as bulk, and reads through the
   stored data afterwards are still direct.
4. **Use sampling in production.** `sampleRate: 0.05` tracks 5% of page
   sessions. Unsampled sessions patch nothing at all, so they pay zero overhead.
5. **Treat "never read" as a lead, not a verdict.** A field can be unread in
   the web app but used by your mobile app, a partner, or a rarely visited
   screen. Watch the report over enough sessions, versions and screens before
   acting on it. The response and session counts tell you how much evidence
   you have.

## Compatibility

Verified by the integration tests in this repo:

| Library / API                                                    | Tracked | Notes                                                                                  |
| ---------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------- |
| `fetch` + `Response#json()`                                      | yes     |                                                                                        |
| `fetch` + `Response#text()` + `JSON.parse`                       | yes     | via the scoped `JSON.parse` hook                                                       |
| `Response#clone()`                                               | yes     | each clone counts as a response                                                        |
| `XMLHttpRequest` (`responseText`, `responseType: 'json'`)        | yes     | independent of listener order                                                          |
| axios (XHR and fetch adapters)                                   | yes     |                                                                                        |
| ky                                                               | yes     |                                                                                        |
| TanStack Query (`@tanstack/query-core`)                          | yes     | refetch structural sharing → bulk                                                      |
| SWR (React)                                                      | yes     | exact rendered fields reported                                                         |
| Redux Toolkit (auto-freeze, dev checks)                          | yes     | middleware walks → bulk; selectors → direct                                            |
| Immer `produce`                                                  | yes     | frozen results stay tracked                                                            |
| Zustand                                                          | yes     | stores references; reads tracked                                                       |
| Valtio                                                           | yes     | initial copy → bulk; later reads → direct                                              |
| `structuredClone`, `postMessage`, IndexedDB, `history.pushState` | safe    | unwrapped automatically and recorded as bulk (they'd otherwise throw `DataCloneError`) |
| Responses re-wrapped by frameworks (Next.js fetch dedupe)        | yes     | matched by URL through a `Response.prototype` hook                                     |
| `supabase-js` / `postgrest-js`, server or browser                | yes     | use `postgrestEndpointKey`                                                             |
| Next.js server components, server actions, route handlers        | yes     | see [Server-side](#server-side-nodejs-nextjs-supabase)                                 |

Pass `baseUrl` when using relative `apis` outside a browser.

### Without patching globals: `analytics.fetch`

If you'd rather nothing global were patched, install with `intercept: false`
and use the `fetch` on the handle instead. It has the same signature as
`fetch`, tracks calls to your `apis` exactly like the patched version
(including [filtered responses](#filtered-responses)), and passes every other
call straight through:

```ts
const analytics = install({ apis: 'https://api.shop.com', endpoint, intercept: false })

const products = await (await analytics.fetch('https://api.shop.com/products')).json()
```

Most HTTP clients take a custom `fetch`, so it's usually wired in once:

```ts
createClient(url, key, { global: { fetch: analytics.fetch } }) // supabase-js
ky.create({ fetch: analytics.fetch })
createClient({ baseUrl, fetch: analytics.fetch }) // openapi-fetch
httpBatchLink({ url, fetch: analytics.fetch }) // tRPC
```

Only calls that go through it are tracked, and only they ask an edge proxy
for filtered responses, so the rest of the app always gets full responses.

It calls whatever `fetch` the page has at the time, so other wrappers (Sentry,
Next.js) still run. Clients that read the body with `.text()` and parse it
themselves, like ky and axios, need the scoped `JSON.parse` hook: keep it with
`intercept: { fetch: false, xhr: false }` instead of `intercept: false`.
`analytics.fetch` also works with the global patch on; each call is tracked
once.

## Server-side (Node.js, Next.js, Supabase)

The same tracker runs on the server, where it sees what server code fetches
and reads. That's where the waste is in apps built on React Server Components
and server actions: `select('*')` from the database, a handful of columns
used.

```ts
// instrumentation.ts (Next.js)
export async function register() {
	if (process.env.NEXT_RUNTIME === 'nodejs') {
		const { install, postgrestEndpointKey } = await import('proxy-analytics')
		install({
			apis: `${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1`,
			endpoint: process.env.PROXY_ANALYTICS_ENDPOINT,
			endpointKey: postgrestEndpointKey, // GET cases?select=*, one report per query
			responseSampleRate: 0.1, // per response; sampleRate is per process on a server (removed fields are watched on every response)
		})
	}
}
```

On serverless hosts the process can be frozen right after the response, so
flush where the platform keeps the function alive. `flush()` works from any
module (instrumentation and route code are separate bundles):

```ts
import { after } from 'next/server'
import { flush } from 'proxy-analytics'

export default async function Page() {
	after(flush)
	// ...
}
```

Long-running servers can rely on the regular `flushInterval`.

What the report means on a server:

- Columns your server code reads are **direct**.
- Objects passed to client components are serialized by React, so every
  field in them is **bulk only**. That's a finding in itself: those fields
  are shipped to the browser. Pass narrower objects to see exactly what the
  server uses.
- A field that is **never read** can be dropped from the `select(...)` for
  that query.

Edge runtime routes aren't covered (instrumentation runs per runtime; the
example only installs in Node).

## Filtered responses

An edge proxy in front of your API can remove fields you've turned off from its responses, to save bandwidth without changing the API. [proxyanalytics.dev](https://proxyanalytics.dev) offers one; any proxy that follows the protocol below works the same way. It labels each response it changed with an `x-pa-filter` header: a [`@proxy-analytics/protocol`](https://www.npmjs.com/package/@proxy-analytics/protocol) ID naming every removed field and its type. When the SDK sees that header on a response from your `apis`, it:

- puts a typed placeholder (`''`, `0`, `false`, `null`, `{}` or `[]`) back at each removed field
- checks the result against the header using `@proxy-analytics/protocol`
- hands your app the restored value, so the app sees the same shape as before and nothing breaks on a missing key

This happens for every filtered response, including ones that sampling or a plugin skips for tracking. Reads of a placeholder are tracked like any other read, which is how a dashboard can tell that a field you turned off is still in use.

That check isn't sampled. Every filtered response is watched for reads of its removed fields, including responses outside `responseSampleRate`, so a rare code path that still reads a removed field is seen the first time it runs, not one time in ten. Those reads go into a separate `restored` count in each batch (see [Wire format](#wire-format-v1)); the main counts stay sampled. For a response outside the sample, only reads of removed fields are recorded, nothing else. A plugin's `onResponse` veto still applies: a vetoed response isn't watched.

The proxy only filters responses the SDK asked for. On GET requests to your `apis`, the SDK adds one media type to `Accept`, keeping whatever the app sent:

```
Accept: application/json, application/vnd.proxy-analytics.filter+json;v=1;q=0
```

Clients without the SDK (a mobile app, another service, `curl`) never send it, so they always get full responses. Three properties keep it harmless:

- **No preflight.** `Accept` stays a CORS-safelisted header. If adding the token would take the value past the 128 bytes browsers allow for that, it's left off, and that request just isn't filtered.
- **Ignored by content negotiation.** `q=0` means "never send me this type".
- **Versioned.** `v=1` is the protocol version the SDK reads. A proxy filters only for a version it writes IDs for. SDK 0.3 and earlier sent the token without `v`, which is version 0, and used IDs from `genome` 2, which this SDK can't read. Upgrade the proxy before the SDK.
- **Never reaches your API.** The proxy should strip the token before forwarding (the hosted one does).

`allowFiltering: false` stops the SDK sending it.

There's nothing to configure. Two things are needed:

- `apis` must cover the address your app calls, which is the proxy's.
- Cross-origin, the browser only lets the SDK see `x-pa-filter` if it's listed in `Access-Control-Expose-Headers`. The proxy has to add it (the hosted one does).

If a response's header doesn't check out, the SDK passes the response on as it came and reports a `filter` error to `onError`.

### Your own placeholders

The defaults keep each field's type, so code like `price.amount.toFixed(2)` keeps working. To use something else, pass `placeholder`. It's called once per removed field per response, with the field's `endpoint`, `path` (as the proxy's rule names it: `items[*].price`, `byId.{*}.name`), original JSON `type` and the request `url`. Return a value to use, or `undefined` to keep the default:

```ts
install({
	apis: '/api',
	placeholder: ({ endpoint, path, type }) => {
		if (path === 'seo.description') return 'N/A'
		if (endpoint === 'GET /api/pages/:slug' && path === 'seo.title') return 'Untitled'
		if (type === 'boolean') return true
		// undefined: the default ('', 0, false, null, {} or [])
	},
})
```

- **Any JSON value works, including another type** (`'0'` for a number). That's your call: code that relies on the field's type may then break.
- **A visible marker helps during rollout.** With `'[removed]'`, you can see on the page exactly where a removed field is still shown.
- **Reads are still tracked.** The dashboard still learns that a removed field is in use, and it records the field's original type, not the placeholder's. It's also told which fields got your own placeholder and that placeholder's JSON type (never the value), so it can tell reads you planned for from code that breaks.
- **Objects and arrays are copied** for every place they go, so returning the same constant is safe.
- **If the function throws**, or returns something that isn't JSON (a function, a symbol, a bigint), that field keeps the default and a `filter` error goes to `onError`.

## Options

```ts
install({
	apis, // required: UrlMatcher | UrlMatcher[]
	ignore, // UrlMatcher | UrlMatcher[]
	endpoint, // collector URL; omit to only feed plugins
	sampleRate: 1, // fraction of page sessions (processes, on a server) tracked
	responseSampleRate: 1, // fraction of fenced responses tracked, decided per response
	flushInterval: 10000, // ms
	endpointKey, // ({ method, url }) => string
	trackErrors: false, // also track non-2xx JSON responses
	allowFiltering: true, // ask an edge proxy for filtered responses (Accept token on GETs to apis)
	placeholder, // ({ endpoint, path, type, url }) => value | undefined, for fields the proxy removed
	intercept: { fetch: true, xhr: true, jsonParse: true, cloneSafety: true }, // or false: patch nothing
	inventory: { sampleRate: 1, maxArrayItems: 100, sizes: true }, // sizes: raw size facts per field and response
	paths: { dynamicKeys: DEFAULT_DYNAMIC_KEYS, maxKeysPerObject: 256, maxDepth: 32 },
	worker: true, // true | false | URL of self-hosted dist/worker.js | () => Worker
	baseUrl, // resolve relative apis outside browsers
	plugins: [],
	onError: (error, phase) => {},
	debug: false,
})
```

`install()` returns a handle:

```ts
const analytics = install({ ... })
analytics.enabled            // false if this session wasn't sampled
analytics.sessionId
await analytics.flush()      // send now
analytics.track(data, { endpoint: 'WS prices' }) // manual tracking
analytics.fetch(url, init)   // a tracking fetch, no patching needed (see above)
analytics.uninstall()        // restore every patched global
```

Other exports: `flush()` sends pending counts from whichever instance is
installed (for server code that can't reach the handle); `unwrap(value)`
returns raw data with no proxies and no recorded reads; `isTracked(value)`;
`definePlugin(plugin)`; `defaultEndpointKey`; `postgrestEndpointKey`;
`DEFAULT_DYNAMIC_KEYS`.

### Strict Content-Security-Policy

The default worker is created from a blob URL. If your CSP blocks that
(`worker-src` without `blob:`), the library falls back to the main thread
automatically. To keep the work off the main thread, self-host the worker:

```ts
install({ apis: '/api', worker: '/static/proxy-analytics-worker.js' }) // copy of dist/worker.js
```

## Plugins

Plugins hook into the lifecycle so future features (for example cooperating
with a reverse proxy) can be added without changing the core. Every hook is
optional and isolated: a throwing hook is reported via `onError` and skipped.

```
onRequest → (network) → onResponse → transformBody → transformData → onTrack
          … app reads data … onFirstRead
          … every flush …    onBatch
```

| Hook                     | Use it to                                                                      |
| ------------------------ | ------------------------------------------------------------------------------ |
| `setup(api)`             | start timers, keep `api.flush` / `api.track` / `api.unwrap`; return a teardown |
| `onRequest(e)`           | add headers with `e.setHeader()` (the core never does)                         |
| `onResponse(e)`          | inspect status/headers; return `false` to leave a response untracked           |
| `transformBody(text, e)` | rewrite the raw body before parsing (e.g. decode a compressed format)          |
| `transformData(data, e)` | replace parsed data before it's wrapped                                        |
| `onTrack(e)`             | observe tracked responses                                                      |
| `onFirstRead(e)`         | first read of each path per response (opt-in; only wired if defined)           |
| `onBatch(batch)`         | add `meta`, filter, or send elsewhere; return `false` to drop                  |

```ts
import { definePlugin, install } from 'proxy-analytics'

const release = definePlugin({
	name: 'release',
	onBatch: (batch) => ({ ...batch, meta: { release: import.meta.env.VITE_RELEASE } }),
})

install({ apis: '/api', endpoint: '/collect', plugins: [release] })
```

### Manual tracking

Data that doesn't arrive through `fetch`/XHR (WebSockets, SDK results) can be
tracked explicitly:

```ts
socket.addEventListener('message', (e) => {
	const update = analytics.track(JSON.parse(e.data), { endpoint: 'WS /prices' })
	render(update)
})
```

## Wire format (v1)

Batches are POSTed as `text/plain` JSON (a CORS "simple request", so there's no
preflight), via `sendBeacon` on page hide:

```jsonc
{
	"v": 1,
	"sid": "random-session-id",
	"ts": 1764360000000,
	"rate": 1, // session sample rate
	"paths": ["items", "items[*]", "items[*].name"],
	"endpoints": [
		{
			"key": "GET /api/products",
			"responses": 3, // responses tracked in this window
			"reads": [[0, 3, 3, 0], [2, 3, 3, 0]], // [pathIndex, any, direct, bulk]
			"inventoried": 3,
			"present": [[0, 3], [1, 3], [2, 3]], // [pathIndex, responsesContaining]
			"types": [[0, 32], [1, 16], [2, 9]], // [pathIndex, JSON types seen]: see below
			"sized": 3, // responses walked for size facts: inventoried, not filtered by the edge proxy
			"sizes": [[2, 3, 120], [1, 9, 0, 9]], // [pathIndex, occurrences, chars, extra?]: see below
			"body": [3, 2412], // [responses, chars]: body length, where the text was available
			"wire": [3, 610, 2412], // [responses, encoded, decoded] from Resource Timing, when exposed
			"filtered": [1, 803], // [responses, chars as received] of filtered responses
			"placeholders": [[2, 1, 1]], // [pathIndex, responses, types]: the app's own placeholders, see below
			"restored": [12, [[3, 1, 1, 0]]] // [responses, reads]: removed fields, never sampled, see below
		}
	]
}
```

`types` are bits, combined over the inventoried responses: string 1, number 2,
boolean 4, null 8, object 16, array 32 (so 9 is "string or null").

`sizes` are raw facts, summed over the `sized` responses, for every path:
`occurrences` (values seen there; for `[*]`, elements walked), `chars` (JSON
characters of values without children: primitives, strings with their quotes,
and empty `{}`/`[]`) and, for `[*]` paths, the elements present (walked or
not), or for `{*}` paths, the characters of the collapsed keys. That's enough
to rebuild the JSON size of any field, object or response; the SDK doesn't do
that itself.

`placeholders` lists fields the edge proxy removed that got the app's own
placeholder (the `placeholder` option): in how many inventoried responses, and
the JSON types of the placeholders used. Never the values: the function sees
the URL and can return anything.

`restored` covers every response the edge proxy filtered (that checked out),
sampled or not, and reads of the fields it removed, in the same
`[pathIndex, any, direct, bulk]` form as `reads`. It isn't sampled, so don't
scale it by `rate`: it answers one question, "is a removed field being read?",
and isn't meant for usage statistics. Sampled filtered responses count in both
`reads` and `restored`.

`sizes`, `body`, `wire`, `filtered`, `placeholders` and `restored` are left out
when there's nothing to report.

## Performance

Measured with `pnpm bench` (Node 22, numbers vary by machine):

| Scenario                              | Raw     | Tracked                           |
| ------------------------------------- | ------- | --------------------------------- |
| Typical page: parse + render 20 items | 18 µs   | 31 µs (+13 µs)                    |
| Parse + first render, 1,000 items     | 0.49 ms | 1.06 ms                           |
| `JSON.stringify` 1,000 items          | 0.42 ms | 0.44 ms                           |
| Spread-copy every item of 1,000       | 0.52 ms | 3.9 ms                            |
| Re-read 1,000 already-tracked items   | 23 µs   | 380 µs (~50 ns per property read) |

How it stays cheap:

- Proxies are created lazily as objects are reached.
- Each path is interned once.
- Repeat reads hit a one-entry cache (a pointer compare).
- `JSON.stringify` bypasses the traps entirely.
- Field inventory, size facts included, happens in a worker.

`sampleRate` is the main lever in production.

## Known limitations

- **Copied primitives aren't followed.** Reads after a value is copied out of the response aren't attributed. Copying usually implies use, and the copy itself is recorded.
- **Same-task ambiguity.** A targeted read in the same synchronous task as a full walk of the same object (e.g. inside an Immer recipe that copies that object) can be folded into the bulk walk.
- **Untracked body paths.** `Response#body` streams, `arrayBuffer()` and `blob()` aren't tracked. Neither are WebSocket messages, unless you use `track()`.
- **Descriptor-based copies.** Code that copies via raw property descriptors (`Object.getOwnPropertyDescriptors` + `defineProperties`) gets untracked children and records nothing, so a field read only through such a copy can show as never read. Structured clones (`structuredClone`, `postMessage`, IndexedDB writes, history state) are recorded as bulk reads of everything cloned.
- **Inventory caps.** Inventory walks at most `maxArrayItems` elements per array, and objects with more than `maxKeysPerObject` keys collapse the overflow to `{*}`. Sizes of the elements it skips are estimated from the ones it walked.
- **Size facts are character counts.** Strings count UTF-16 units, so non-ASCII text and escaped characters come out a little low, and whitespace in pretty-printed bodies only shows in `body`. Only walked array elements have facts (`maxArrayItems`). Compressed sizes come from Resource Timing, which cross-origin APIs only expose when they send `Timing-Allow-Origin`.
- **Early-captured `fetch`.** Clients that captured `fetch` before `install()` ran bypass it. Install first.
- **No other consumers.** Only this frontend's reads are visible. Other consumers of the same API aren't.

## License

MIT

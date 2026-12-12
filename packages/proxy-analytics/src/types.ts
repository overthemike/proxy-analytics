// ---------------------------------------------------------------------------
// Public option types
// ---------------------------------------------------------------------------

/**
 * Describes which URLs are inside the tracking fence.
 *
 * - `string`: an API root such as `'/api'` or `'https://api.shop.com/v2'`.
 *   Relative roots resolve against the page origin. A URL matches when its
 *   origin is identical and its path starts with the root's path on a segment
 *   boundary (`/api` matches `/api/products`, not `/apiary`). A string always
 *   covers child paths too. `*` matches one path segment
 *   (`'/api/products/*\/reviews'`), and a method prefix limits it to one method
 *   (`'POST /api/upload'`).
 * - `'same-origin'`: every URL on the page's own origin.
 * - `RegExp`: tested against the absolute URL string.
 * - function: receives the parsed URL and the upper-case method.
 */
export type UrlMatcher = string | RegExp | ((url: URL, method: string) => boolean)

export interface ProxyAnalyticsOptions {
	/** Required. Only responses from these API roots are tracked; everything else passes through untouched. */
	apis: UrlMatcher | readonly UrlMatcher[]
	/** URLs inside `apis` that should still pass through untouched (auth, uploads, ...). Same forms as `apis`. */
	ignore?: UrlMatcher | readonly UrlMatcher[]
	/**
	 * Collector URL that batches are POSTed to (as `text/plain` JSON, which avoids
	 * CORS preflights). Omit to only feed plugins / `onBatch`.
	 */
	endpoint?: string
	/** Fraction of page sessions to track, decided once at install. Unsampled sessions patch nothing. Default `1`. */
	sampleRate?: number
	/**
	 * Fraction of fenced responses to track, decided per response. Default `1`.
	 * On a server one process serves every user, so `sampleRate` (per process)
	 * is all-or-nothing there: use this instead. Unsampled responses are left
	 * completely untouched.
	 */
	responseSampleRate?: number
	/** How often to flush counts, in ms. Default `10000`. */
	flushInterval?: number
	/**
	 * Groups requests into endpoints. Default: `METHOD /path/with/:id/segments`
	 * (origin included only when it differs from the page origin; query string dropped).
	 */
	endpointKey?: (info: { method: string; url: URL }) => string
	/** Track non-2xx responses too. Default `false` (error bodies have different shapes). */
	trackErrors?: boolean
	/**
	 * Tell an edge proxy this app can restore filtered responses, by
	 * adding one media type to the `Accept` header of GET requests to your
	 * `apis` (no preflight, never sent elsewhere). The proxy only removes fields
	 * from requests that carry it. Default `true`; with `false` the SDK never
	 * changes a request, and the proxy always sends full responses.
	 */
	allowFiltering?: boolean
	/**
	 * Your own placeholders for fields the edge proxy removed. Called once per
	 * removed field per response, after the SDK filled in the defaults (`""`,
	 * `0`, `false`, `null`, `{}`, `[]`); return a value to use instead, or
	 * `undefined` to keep the default. A value of another type is allowed, but
	 * code that relies on the field's type may then break (`"0".toFixed()`).
	 * Reads of custom placeholders are tracked like any other read.
	 *
	 * ```ts
	 * placeholder: ({ path, type }) => {
	 *   if (path === 'seo.description') return 'N/A'
	 *   if (type === 'boolean') return true
	 * }
	 * ```
	 */
	placeholder?: (field: RemovedField) => unknown
	/**
	 * Which interception points to install. All default to `true`; `false`
	 * installs none, for apps that track only through `analytics.fetch` and
	 * `track()`.
	 * - `fetch`: wraps `fetch` and instruments `Response#json/text/clone` for fenced URLs.
	 * - `xhr`: instruments `XMLHttpRequest#responseText/response` for fenced URLs.
	 * - `jsonParse`: lets `JSON.parse` recognise bodies that came from fenced responses
	 *   (needed for axios, ky and anything else that parses text itself).
	 * - `cloneSafety`: unwraps tracking proxies before structuredClone, postMessage,
	 *   IndexedDB writes and history state, which would otherwise throw DataCloneError.
	 */
	intercept?:
		| false
		| {
				fetch?: boolean
				xhr?: boolean
				jsonParse?: boolean
				cloneSafety?: boolean
		  }
	/** Field inventory (which paths exist in responses) is what lets the dashboard show never-read fields. */
	inventory?: {
		/** Fraction of responses to inventory. Default `1`. Set `0` to disable. */
		sampleRate?: number
		/** Array elements walked per array when inventorying. Default `100`. */
		maxArrayItems?: number
		/**
		 * Measure how many bytes each field takes, and each response's size, so
		 * the dashboard can show what never-read fields cost. Runs with the
		 * inventory (in the worker by default) and adds a few percent to it.
		 * Default `true`.
		 */
		sizes?: boolean
	}
	/** Path normalisation. */
	paths?: {
		/** Object keys matching any of these collapse to `{*}` (records keyed by ids). Defaults cover numeric ids, UUIDs and long hex. */
		dynamicKeys?: readonly RegExp[]
		/** Objects with more keys than this collapse the overflow to `{*}`. Default `256`. */
		maxKeysPerObject?: number
		/** Deeper reads are not recorded. Default `32`. */
		maxDepth?: number
	}
	/**
	 * Web worker used for inventory and sending. `true` (default) uses an inline
	 * blob worker and falls back to the main thread if it can't start (e.g. CSP).
	 * Pass a URL to a self-hosted copy of `dist/worker.js`, a factory, or `false`.
	 */
	worker?: boolean | string | URL | (() => Worker)
	/** Base URL used to resolve relative `apis` roots outside browsers. Defaults to `location.href`. */
	baseUrl?: string
	plugins?: readonly ProxyAnalyticsPlugin[]
	onError?: (error: unknown, phase: ErrorPhase) => void
	debug?: boolean
}

/** A field the edge proxy removed from a response, as the `placeholder` option sees it. */
export interface RemovedField {
	/** The response's endpoint key, e.g. `GET /api/products/:id`. */
	readonly endpoint: string
	/** The field's path, as the proxy's rule names it: `items[*].price`, `byId.{*}.name`, `["a.b"]`. */
	readonly path: string
	/** Its JSON type in the original response. */
	readonly type: 'string' | 'number' | 'boolean' | 'null' | 'emptyObject' | 'emptyArray'
	/** The request URL, when known. */
	readonly url: URL | undefined
}

export type ErrorPhase =
	| 'request'
	| 'response'
	| 'parse'
	| 'track'
	| 'flush'
	| 'plugin'
	| 'worker'
	| 'filter'

export type ReadKind = 'direct' | 'bulk'

// ---------------------------------------------------------------------------
// Plugin lifecycle
// ---------------------------------------------------------------------------

export interface RequestEvent {
	readonly transport: 'fetch' | 'xhr'
	readonly url: URL
	readonly method: string
	readonly endpoint: string
	/** Adds a request header. Only available to plugins; the core never adds headers. */
	setHeader(name: string, value: string): void
}

export interface ResponseEvent {
	readonly transport: 'fetch' | 'xhr' | 'manual'
	readonly url: URL | undefined
	readonly method: string
	readonly endpoint: string
	readonly status: number
	/** Response header lookup (case-insensitive). */
	header(name: string): string | null
}

export interface FirstReadEvent {
	readonly endpoint: string
	readonly path: string
	readonly kind: ReadKind
}

export interface PluginApi {
	readonly sessionId: string
	flush(): Promise<void>
	track<T>(data: T, options: { endpoint: string }): T
	unwrap<T>(value: T): T
}

/**
 * Plugins hook into the request/response lifecycle. Every hook is optional and
 * isolated: a throwing hook is reported through `onError` and skipped.
 *
 * Order for a fenced request:
 *   onRequest → (network) → onResponse → transformBody → transformData → onTrack
 * then, as the app reads data: onFirstRead; and on every flush: onBatch.
 */
export interface ProxyAnalyticsPlugin {
	readonly name: string
	/** Called once at install. May return a teardown function. */
	setup?(api: PluginApi): (() => void) | undefined
	/** Before a fenced request is sent. Must be synchronous (XHR#send is). */
	onRequest?(event: RequestEvent): void
	/**
	 * When a fenced response arrives. Return `false` to leave it untracked.
	 * Called for sampled responses, and for filtered ones outside the sample
	 * (whose removed fields are still watched unless this vetoes them).
	 */
	onResponse?(event: ResponseEvent): boolean | undefined
	/** Rewrite the raw body before parsing (e.g. decode a compressed packet into JSON text). */
	transformBody?(body: string, event: ResponseEvent): string
	/** Replace parsed data before it is wrapped for tracking. */
	transformData?(data: unknown, event: ResponseEvent): unknown
	/** After a response has been wrapped for tracking. */
	onTrack?(event: ResponseEvent): void
	/** First read of a path within one response. Opt-in: only wired when a plugin defines it. */
	onFirstRead?(event: FirstReadEvent): void
	/** Inspect or modify a batch before it is sent. Return `false` to drop it. */
	onBatch?(batch: Batch): Batch | false | undefined
}

// ---------------------------------------------------------------------------
// Wire format (v1)
// ---------------------------------------------------------------------------

/**
 * Read counters for one path: [pathIndex, anyRead, directRead, bulkRead].
 * Each counter is the number of responses (not reads) in which that kind of
 * read happened, so a list of 500 products whose `price` is rendered counts
 * as one response reading `items[*].price`.
 */
export type ReadTuple = [path: number, any: number, direct: number, bulk: number]

/** [pathIndex, responsesContainingPath] */
export type PresenceTuple = [path: number, count: number]

/**
 * [pathIndex, types]: JSON types seen at the path in the inventoried
 * responses, one bit each: string 1, number 2, boolean 4, null 8, object 16,
 * array 32 (so 9 is "string or null").
 */
export type TypeTuple = [path: number, types: number]

/**
 * Raw size facts for one path, summed over the measured responses (`sized`):
 * [pathIndex, occurrences, chars] or [pathIndex, occurrences, chars, extra].
 *   occurrences  values seen at the path (for `[*]`: array elements walked)
 *   chars        JSON characters of values without children: primitives
 *                (strings with quotes) and empty `{}` / `[]`
 *   extra        for `[*]`: elements present, walked or not; for `{*}`: JSON
 *                characters of the collapsed keys. Left off when 0.
 * Sizes of objects, arrays and whole responses follow from these; the SDK
 * doesn't compute them.
 */
export type SizeTuple =
	| [path: number, occurrences: number, chars: number]
	| [path: number, occurrences: number, chars: number, extra: number]

/**
 * [pathIndex, responses, types]: of the inventoried responses, those in which
 * the field was removed by the edge proxy and given the app's own placeholder,
 * and the JSON types of the placeholders used (TYPE_BIT bits). Never the values.
 */
export type PlaceholderTuple = [path: number, responses: number, types: number]

export interface EndpointBatch {
	/** Endpoint key, e.g. `GET /api/products/:id`. */
	key: string
	/** Responses tracked in this window. */
	responses?: number
	reads?: ReadTuple[]
	/** Responses inventoried in this window (the denominator for `present`). */
	inventoried?: number
	present?: PresenceTuple[]
	types?: TypeTuple[]
	/** Responses walked for size facts: inventoried, not filtered (the denominator for `sizes`). */
	sized?: number
	sizes?: SizeTuple[]
	/** [responses, chars]: of the `sized` responses, those whose text was available, and its length summed. */
	body?: [responses: number, chars: number]
	/** [responses, encodedBytes, decodedBytes] from Resource Timing, where the browser exposes them. */
	wire?: [responses: number, encoded: number, decoded: number]
	/** [responses, chars] of responses the edge proxy filtered, their length as received. */
	filtered?: [responses: number, chars: number]
	/** Fields that got the app's own placeholder (the `placeholder` option), in inventoried responses. */
	placeholders?: PlaceholderTuple[]
	/**
	 * Every response the edge proxy filtered (that verified), and reads of the
	 * fields it removed. Not sampled, so not scaled by `rate`: it covers
	 * responses outside `responseSampleRate` too, and only answers "is a
	 * removed field being read?". Reads count each response once per path, as
	 * in `reads`.
	 */
	restored?: [responses: number, reads: ReadTuple[]]
}

export interface Batch {
	v: 1
	/** Random per-page-session id. */
	sid: string
	/** Milliseconds since epoch at send time. */
	ts: number
	/** Session sample rate, so collectors can scale counts. */
	rate: number
	/** Path dictionary referenced by index from `reads` / `present`. */
	paths: string[]
	endpoints: EndpointBatch[]
	/** Free-form plugin data. */
	meta?: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// Handle
// ---------------------------------------------------------------------------

export interface ProxyAnalytics {
	/** `false` when this session was not sampled (nothing is patched). */
	readonly enabled: boolean
	readonly sessionId: string
	/** Send pending counts now. */
	flush(): Promise<void>
	/** Restore every patched global and stop timers. */
	uninstall(): void
	/** Manually track data that didn't come through fetch/XHR (WebSocket messages, SDK results, ...). */
	track<T>(data: T, options: { endpoint: string }): T
	/**
	 * A `fetch` that tracks calls to your `apis` without patching anything:
	 * use it directly, or hand it to a client that takes a custom fetch
	 * (Supabase's `global.fetch`, ky's `fetch`, openapi-fetch, tRPC). Calls
	 * elsewhere pass straight through. Works with or without the global patch;
	 * with `intercept: false` it's the only automatic tracking.
	 *
	 * Responses tracked through it are read with `.json()`. Clients that read
	 * `.text()` and parse it themselves (ky, axios) also need the `jsonParse`
	 * hook, which `intercept: false` turns off.
	 */
	fetch: typeof fetch
}

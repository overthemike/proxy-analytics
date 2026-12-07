import {
	DEFAULT_FLUSH_INTERVAL,
	DEFAULT_INVENTORY_MAX_ARRAY_ITEMS,
	DEFAULT_MAX_DEPTH,
	DEFAULT_MAX_KEYS_PER_OBJECT,
	DEFAULT_PARSE_TTL,
	GLOBAL_KEY,
	LIBRARY_NAME,
} from './constants'
import { createEngine } from './engine'
import { createFence } from './fence'
import { patchCloneSafety } from './intercept/clone-safety'
import { createFetchTools } from './intercept/fetch'
import { patchJsonParse } from './intercept/json-parse'
import { patchXhr } from './intercept/xhr'
import { createPluginRunner, type ReportError } from './plugins'
import { createPathTable, DEFAULT_DYNAMIC_KEYS, type PathConfig } from './tracker/paths'
import { createTracker, rawOf, unwrap } from './tracker/proxy'
import { isBareKey, redactKeys } from './redact'
import { buildBatch, createSender, takeReads } from './transport/batch'
import { createMainInventory, type Inventory } from './transport/inventory'
import { createWorkerInventory } from './transport/worker-inventory'
import type {
	Batch,
	PluginApi,
	ProxyAnalytics,
	ProxyAnalyticsOptions,
	ResponseEvent,
} from './types'

type Registry = Record<symbol, ProxyAnalytics | undefined>

const randomId = (): string => {
	const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
	if (typeof c?.randomUUID === 'function') return c.randomUUID()
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

const disabledHandle = (sessionId: string): ProxyAnalytics => ({
	enabled: false,
	sessionId,
	flush: async () => {},
	uninstall: () => {},
	track: (data) => data,
	// Unsampled: a plain fetch, looked up per call like any other code would.
	fetch: ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args)) as typeof fetch,
})

/**
 * Sends pending counts from the installed instance, if any. Works from any
 * module in the process, which matters on servers: Next.js loads
 * `instrumentation.ts` and route code as separate bundles, so the handle that
 * `install()` returned isn't reachable from a route. Call it where the platform
 * keeps the function alive after the response (`after(flush)` in Next.js,
 * `ctx.waitUntil(flush())` on edge-style hosts).
 */
export function flush(): Promise<void> {
	const instance = (globalThis as unknown as Registry)[GLOBAL_KEY]
	return instance !== undefined ? instance.flush() : Promise.resolve()
}

/** `endpoint` must resolve to an http(s) URL; a bare key is the usual mistake. */
function checkEndpoint(endpoint: string, baseUrl: string | undefined): void {
	const example = '"https://app.example.com/api/collect?key=pa_pub_…"'
	if (isBareKey(endpoint)) {
		throw new Error(
			`[${LIBRARY_NAME}] endpoint must be a URL, e.g. ${example}; got ${redactKeys(endpoint)}, which looks like a key. Pass the full ingest URL with the key as ?key=….`,
		)
	}
	const base = baseUrl ?? (globalThis as { location?: { href?: string } }).location?.href
	let url: URL | undefined
	try {
		url = new URL(endpoint, base)
	} catch {
		url = undefined
	}
	if (url === undefined || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
		throw new Error(
			`[${LIBRARY_NAME}] endpoint must be a URL, e.g. ${example}; got ${redactKeys(JSON.stringify(endpoint))}${base === undefined ? ' (relative URLs need a page or `baseUrl`)' : ''}.`,
		)
	}
}

/**
 * Starts tracking. Only responses from `apis` (minus `ignore`) are touched;
 * every other request passes straight through to the native implementation.
 *
 * ```ts
 * const analytics = install({
 *   apis: 'https://api.shop.com/v2',
 *   endpoint: 'https://collector.shop.com/collect',
 * })
 * ```
 */
export function install(options: ProxyAnalyticsOptions): ProxyAnalytics {
	const registry = globalThis as unknown as Registry
	const existing = registry[GLOBAL_KEY]
	if (existing !== undefined) {
		console.warn(`[${LIBRARY_NAME}] already installed; returning the existing instance.`)
		return existing
	}

	const sessionId = randomId()
	const sampleRate = options.sampleRate ?? 1
	const responseSampleRate = options.responseSampleRate ?? 1
	if (!(responseSampleRate >= 0 && responseSampleRate <= 1)) {
		throw new Error(`[${LIBRARY_NAME}] responseSampleRate must be between 0 and 1.`)
	}
	// Validate options even for unsampled sessions so misconfiguration is loud.
	if (options.endpoint !== undefined) checkEndpoint(options.endpoint, options.baseUrl)
	const fence = createFence({
		apis: options.apis,
		ignore: options.ignore,
		baseUrl: options.baseUrl,
		endpointKey: options.endpointKey,
		alwaysExclude: options.endpoint !== undefined ? [options.endpoint] : [],
	})
	if (!(Math.random() < sampleRate)) return disabledHandle(sessionId)

	const debug = options.debug === true
	const report: ReportError = (error, phase) => {
		if (options.onError !== undefined) {
			try {
				options.onError(error, phase)
			} catch {
				// never let a reporter break the app
			}
		} else if (debug) {
			console.warn(`[${LIBRARY_NAME}] ${phase} error`, error)
		}
	}

	const pathConfig: PathConfig = {
		dynamicKeys: options.paths?.dynamicKeys ?? DEFAULT_DYNAMIC_KEYS,
		maxKeysPerObject: options.paths?.maxKeysPerObject ?? DEFAULT_MAX_KEYS_PER_OBJECT,
		maxDepth: options.paths?.maxDepth ?? DEFAULT_MAX_DEPTH,
	}
	const maxArrayItems = options.inventory?.maxArrayItems ?? DEFAULT_INVENTORY_MAX_ARRAY_ITEMS
	// `intercept: false` patches nothing: track through `analytics.fetch` (or `track()`) instead.
	const chosen = options.intercept === false ? undefined : options.intercept
	const off = options.intercept === false
	const intercept = {
		fetch: off ? false : (chosen?.fetch ?? true),
		xhr: off ? false : (chosen?.xhr ?? true),
		jsonParse: off ? false : (chosen?.jsonParse ?? true),
		cloneSafety: off ? false : (chosen?.cloneSafety ?? true),
	}

	const plugins = createPluginRunner(options.plugins ?? [], report)
	const table = createPathTable(pathConfig)
	const tracker = createTracker(
		table,
		plugins.hasFirstReadHooks
			? (stats, node, kind) => plugins.onFirstRead({ endpoint: stats.key, path: node.path, kind })
			: undefined,
	)

	const mainInventory = createMainInventory(pathConfig, maxArrayItems, rawOf)
	const workerOption = options.worker ?? true
	const inventory: Inventory =
		workerOption === false
			? mainInventory
			: (createWorkerInventory(workerOption, pathConfig, maxArrayItems, mainInventory, (error) =>
					report(error, 'worker'),
				) ?? mainInventory)

	const engine = createEngine({
		fence,
		plugins,
		report,
		tracker,
		inventory,
		inventorySampleRate: options.inventory?.sampleRate ?? 1,
		inventorySizes: options.inventory?.sizes ?? true,
		trackErrors: options.trackErrors ?? false,
		allowFiltering: options.allowFiltering ?? true,
		placeholder: options.placeholder,
		responseSampleRate,
		parseTtl: DEFAULT_PARSE_TTL,
		expectParses: intercept.jsonParse,
	})

	// Capture the real fetch before patching so our own sends are never intercepted.
	const nativeFetch =
		typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined
	const restores: Array<() => void> = []
	// Made before any patching: the tools keep the native Response methods.
	const fetchTools = createFetchTools(engine)
	const globalFetch = intercept.fetch ? fetchTools.patchGlobal() : undefined
	if (globalFetch !== undefined) restores.push(globalFetch.restore)
	if (intercept.xhr) restores.push(patchXhr(engine))
	if (intercept.jsonParse) restores.push(patchJsonParse(engine))
	if (intercept.cloneSafety) restores.push(patchCloneSafety())

	const send =
		options.endpoint !== undefined ? createSender(options.endpoint, nativeFetch) : undefined

	let flushing: Promise<void> | undefined
	const flushNow = async (unload: boolean): Promise<void> => {
		const reads = takeReads(engine.stats.values(), table)
		const inv = unload ? inventory.drainSync() : await inventory.drain()
		// Collectors scale counts by `rate`: both sampling stages apply.
		let batch: Batch | undefined = buildBatch(
			sessionId,
			sampleRate * responseSampleRate,
			reads,
			inv,
		)
		if (batch === undefined) return
		batch = plugins.onBatch(batch)
		if (batch === undefined || send === undefined) return
		try {
			await send(batch, { unload })
		} catch (error) {
			report(error, 'flush')
		}
	}
	const flush = (): Promise<void> => {
		// Serialise flushes so counters are never sent twice.
		const run = (flushing ?? Promise.resolve()).then(() => flushNow(false))
		flushing = run.finally(() => {
			if (flushing === run) flushing = undefined
		})
		return run
	}

	const interval = setInterval(() => {
		void flush()
	}, options.flushInterval ?? DEFAULT_FLUSH_INTERVAL)
	;(interval as unknown as { unref?: () => void }).unref?.()

	const doc = (globalThis as { document?: Document }).document
	const win = (globalThis as { addEventListener?: Window['addEventListener'] }).addEventListener
		? (globalThis as unknown as Window)
		: undefined
	const onHidden = () => {
		if (doc?.visibilityState === 'hidden') void flushNow(true)
	}
	const onPageHide = () => {
		void flushNow(true)
	}
	doc?.addEventListener('visibilitychange', onHidden)
	win?.addEventListener('pagehide', onPageHide)

	const manualTrack = <T>(data: T, opts: { endpoint: string }): T => {
		const event: ResponseEvent = {
			transport: 'manual',
			url: undefined,
			method: 'MANUAL',
			endpoint: opts.endpoint,
			status: 200,
			header: () => null,
		}
		return engine.track(data, event, undefined) as T
	}

	const api: PluginApi = { sessionId, flush, track: manualTrack, unwrap }

	let installed = true
	/**
	 * The explicit fetch. It forwards to whatever fetch the page has when it's
	 * called, so other wrappers (Next.js's, Sentry's) still run. Two exceptions:
	 * with the global patch on, it goes to the fetch from before the patch (or
	 * the call would be tracked twice); and if the app assigns it to
	 * globalThis.fetch, it goes to the fetch from before install.
	 */
	const explicitFetch: typeof fetch = fetchTools.wrap(
		() => {
			if (globalFetch?.original !== undefined) return globalFetch.original
			const current = globalThis.fetch
			return current === explicitFetch && nativeFetch !== undefined ? nativeFetch : current
		},
		{ isActive: () => installed, register: globalFetch !== undefined },
	)
	const handle: ProxyAnalytics = {
		enabled: true,
		sessionId,
		flush,
		track: manualTrack,
		fetch: explicitFetch,
		uninstall() {
			if (!installed) return
			installed = false
			clearInterval(interval)
			doc?.removeEventListener('visibilitychange', onHidden)
			win?.removeEventListener('pagehide', onPageHide)
			for (const restore of restores.splice(0).reverse()) restore()
			plugins.teardown()
			engine.dispose()
			if (registry[GLOBAL_KEY] === handle) registry[GLOBAL_KEY] = undefined
		},
	}
	registry[GLOBAL_KEY] = handle
	plugins.setup(api)
	if (debug) console.info(`[${LIBRARY_NAME}] installed`, { sessionId })
	return handle
}

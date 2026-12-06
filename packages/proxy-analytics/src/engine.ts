import { verify } from 'genome/protocol'
import { FILTER_HEADER } from './constants'
import type { Fence, Route } from './fence'
import { applyPlaceholders, type Placed } from './placeholders'
import type { PluginRunner, ReportError } from './plugins'
import type { PathTable } from './tracker/paths'
import type { EndpointStats, Tracker } from './tracker/proxy'
import { wireSizes } from './resource-timing'
import type { Inventory } from './transport/inventory'
import type { RemovedField, ResponseEvent } from './types'

/**
 * Everything the interceptors need, in one place. Interceptors decide *whether*
 * a response is fenced; the engine decides what tracking means.
 */
export interface Engine {
	readonly fence: Fence
	/** Add the filter token to the Accept header of fenced GETs (see filter-signal.ts). */
	readonly allowFiltering: boolean
	readonly plugins: PluginRunner
	readonly report: ReportError
	readonly table: PathTable
	/** The real JSON.parse, captured before patching. */
	readonly nativeParse: typeof JSON.parse
	readonly stats: Map<string, EndpointStats>

	event(
		transport: ResponseEvent['transport'],
		route: Route,
		status: number,
		header: (name: string) => string | null,
	): ResponseEvent
	/**
	 * Status, content type, sampling and plugin veto. Responses the edge proxy
	 * filtered are always accepted: if they aren't going to be tracked, they're
	 * marked restore-only, so the app still gets its placeholders back.
	 */
	accepts(event: ResponseEvent): boolean
	transformBody(text: string, event: ResponseEvent): string
	/** Response#json path: parse with the native parser, then track. Parse errors propagate. */
	parseAndTrack(text: string, event: ResponseEvent): unknown
	/** Wrap already-parsed data. Never throws; returns raw data on internal errors. */
	track(data: unknown, event: ResponseEvent, text: string | undefined): unknown
	/** Register a body that the app will JSON.parse itself (axios, ky, Response#text). */
	expectParse(text: string, event: ResponseEvent): void
	/** Used by the JSON.parse hook. */
	takeExpected(text: string): ResponseEvent | undefined
	hasExpected(): boolean
	/**
	 * Remember a fenced fetch response by URL. Frameworks that re-wrap responses
	 * (Next.js dedupes server fetches by teeing the body into a new Response)
	 * bypass instance instrumentation; the Response.prototype hook finds the
	 * request's event here, so method and endpoint stay right.
	 */
	expectResponse(url: string, event: ResponseEvent | null): void
	/** The registered event, `null` if the request was declined (veto, sampling), undefined if unknown. */
	takeResponse(url: string): ResponseEvent | null | undefined
	dispose(): void
}

export interface EngineConfig {
	readonly fence: Fence
	readonly plugins: PluginRunner
	readonly report: ReportError
	readonly tracker: Tracker
	readonly inventory: Inventory
	readonly inventorySampleRate: number
	/** Measure field and body sizes while inventorying. */
	readonly inventorySizes: boolean
	readonly trackErrors: boolean
	/** Ask the edge proxy for filtered responses (Accept token on fenced GETs). */
	readonly allowFiltering: boolean
	/** The app's own placeholders for removed fields (the `placeholder` option). */
	readonly placeholder: ((field: RemovedField) => unknown) | undefined
	/** Fraction of fenced responses to track (decided per response). */
	readonly responseSampleRate: number
	readonly parseTtl: number
	/** False when the JSON.parse hook isn't installed; expectParse is then a no-op. */
	readonly expectParses: boolean
}

const JSON_TYPE = /[/+]json\b/i

export function createEngine(config: EngineConfig): Engine {
	const { plugins, report, tracker, inventory } = config
	const nativeParse = JSON.parse
	const stats = new Map<string, EndpointStats>()
	const timers = new Set<ReturnType<typeof setTimeout>>()

	/** Short-lived key → events lists, each entry dropped after `parseTtl`. */
	const expectations = <T>() => {
		const map = new Map<string, T[]>()
		return {
			map,
			add(key: string, event: T) {
				let list = map.get(key)
				if (list === undefined) {
					list = []
					map.set(key, list)
				}
				list.push(event)
				const timer = setTimeout(() => {
					timers.delete(timer)
					const current = map.get(key)
					if (current === undefined) return
					const i = current.indexOf(event)
					if (i !== -1) current.splice(i, 1)
					if (current.length === 0) map.delete(key)
				}, config.parseTtl)
				;(timer as unknown as { unref?: () => void }).unref?.()
				timers.add(timer)
			},
			take(key: string): T | undefined {
				const list = map.get(key)
				if (list === undefined) return undefined
				const event = list.shift()
				if (list.length === 0) map.delete(key)
				return event
			},
		}
	}
	const expected = expectations<ResponseEvent>()
	const responses = expectations<ResponseEvent | null>()

	const statsFor = (key: string): EndpointStats => {
		let s = stats.get(key)
		if (s === undefined) {
			s = { key, responses: 0, counts: new Map() }
			stats.set(key, s)
		}
		return s
	}

	/** Accepted only so their placeholders get filled: no tracking, no plugins. */
	const restoreOnly = new WeakSet<ResponseEvent>()

	/**
	 * Puts placeholders back where the edge proxy removed fields, so the app
	 * sees the shape it always did. Reads of those placeholders are tracked
	 * like any other read: that's how the dashboard learns a removed field is
	 * still in use. If the response doesn't verify, it's passed on as it came.
	 * Also returns where the app's own placeholders went (for the inventory).
	 */
	const restore = (data: unknown, event: ResponseEvent): [unknown, Placed | undefined] => {
		const id = event.header(FILTER_HEADER)
		if (id === null) return [data, undefined]
		const result = verify(data, id)
		if (result.ok) {
			const placed =
				config.placeholder === undefined
					? undefined
					: applyPlaceholders(result.value, id, event, config.placeholder, report)
			return [result.value, placed]
		}
		report(
			new Error(`${FILTER_HEADER} response for ${event.endpoint} didn't verify (${result.reason})`),
			'filter',
		)
		return [data, undefined]
	}

	const track = (data: unknown, event: ResponseEvent, text: string | undefined): unknown => {
		try {
			if (restoreOnly.has(event)) return restore(data, event)[0]
			const [restored, placed] = restore(data, event)
			const value = plugins.transformData(restored, event)
			if (typeof value !== 'object' || value === null) return value
			const s = statsFor(event.endpoint)
			const wrapped = tracker.wrap(value, s)
			if (wrapped === value) return value // not trackable (class instance etc.)
			s.responses++
			if (config.inventorySampleRate >= 1 || Math.random() < config.inventorySampleRate) {
				// A filtered body's text is missing the removed fields: inventory the
				// restored value instead, so presence matches the shape the app sees.
				// Its sizes aren't measured (placeholders aren't real values); its
				// length as received is kept, to show what filtering actually saved.
				const filtered = event.header(FILTER_HEADER) !== null
				inventory.offer(event.endpoint, filtered ? undefined : text, value, {
					filtered,
					measure: config.inventorySizes && !filtered,
					bodyLength: text?.length,
					wire: config.inventorySizes ? wireSizes(event.url) : undefined,
					hints: placed?.hints,
					custom: placed?.custom,
				})
			}
			plugins.onTrack(event)
			return wrapped
		} catch (error) {
			report(error, 'track')
			return data
		}
	}

	const tracks = (event: ResponseEvent): boolean => {
		if (config.responseSampleRate < 1 && !(Math.random() < config.responseSampleRate)) return false
		if (!config.trackErrors && (event.status < 200 || event.status >= 300)) return false
		const type = event.header('content-type')
		if (type === null || !JSON_TYPE.test(type)) return false
		return plugins.onResponse(event)
	}

	return {
		fence: config.fence,
		allowFiltering: config.allowFiltering,
		plugins,
		report,
		table: tracker.table,
		nativeParse,
		stats,

		event(transport, route: Route, status, header) {
			return {
				transport,
				url: route.url,
				method: route.method,
				endpoint: route.endpoint,
				status,
				header,
			}
		},

		accepts(event) {
			if (tracks(event)) return true
			if (event.header(FILTER_HEADER) === null) return false
			restoreOnly.add(event)
			return true
		},

		transformBody(text, event) {
			return restoreOnly.has(event) ? text : plugins.transformBody(text, event)
		},

		parseAndTrack(text, event) {
			const data: unknown = nativeParse(text)
			return track(data, event, text)
		},

		track,

		expectParse(text, event) {
			if (!config.expectParses || text.length === 0) return
			expected.add(text, event)
		},

		takeExpected(text) {
			return expected.take(text)
		},

		hasExpected() {
			return expected.map.size > 0
		},

		expectResponse(url, event) {
			if (url !== '') responses.add(url, event)
		},

		takeResponse(url) {
			return responses.take(url)
		},

		dispose() {
			for (const t of timers) clearTimeout(t)
			timers.clear()
			expected.map.clear()
			responses.map.clear()
			inventory.dispose()
		},
	}
}

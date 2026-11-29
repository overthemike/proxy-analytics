import type { Engine } from '../engine'
import type { Route } from '../fence'
import type { RequestEvent, ResponseEvent } from '../types'

const noop = () => {}

const requestInfo = (
	input: unknown,
	init: RequestInit | undefined,
): { url: string; method: string } | undefined => {
	let url: string
	let method: string | undefined
	if (typeof input === 'string') url = input
	else if (input instanceof URL) url = input.href
	else if (typeof Request !== 'undefined' && input instanceof Request) {
		url = input.url
		method = input.method
	} else return undefined
	return { url, method: (init?.method ?? method ?? 'GET').toUpperCase() }
}

/**
 * Wraps fetch. Unfenced calls are forwarded with the exact same arguments and
 * their Response is returned untouched. Fenced JSON responses get instance-level
 * json/text/clone methods; nothing about the request is changed unless a plugin
 * asks to set a header.
 */
export function patchFetch(engine: Engine): {
	restore: () => void
	original: typeof fetch | undefined
} {
	const g = globalThis
	const original = g.fetch
	if (typeof original !== 'function' || typeof Response === 'undefined') {
		return { restore: noop, original }
	}
	const nativeText = Response.prototype.text
	const nativeClone = Response.prototype.clone
	let active = true

	const instrument = (resp: Response, event: ResponseEvent): void => {
		const read = (): Promise<string> =>
			nativeText.call(resp).then((text) => engine.transformBody(text, event))
		Object.defineProperties(resp, {
			json: {
				configurable: true,
				writable: true,
				value: function json(): Promise<unknown> {
					return read().then((text) => engine.parseAndTrack(text, event))
				},
			},
			text: {
				configurable: true,
				writable: true,
				value: function text(): Promise<string> {
					return read().then((body) => {
						engine.expectParse(body, event)
						return body
					})
				},
			},
			clone: {
				configurable: true,
				writable: true,
				value: function clone(): Response {
					const copy = nativeClone.call(resp)
					instrument(copy, event)
					return copy
				},
			},
		})
	}

	const handleResponse = (resp: Response, route: Route): Response => {
		try {
			if (!active || !(resp instanceof Response)) return resp
			const event = engine.event('fetch', route, resp.status, (name) => resp.headers.get(name))
			if (engine.accepts(event)) instrument(resp, event)
		} catch (error) {
			engine.report(error, 'response')
		}
		return resp
	}

	const wrapped = function fetch(...args: Parameters<typeof globalThis.fetch>): Promise<Response> {
		if (!active) return Reflect.apply(original, g, args)
		let route: Route | undefined
		try {
			const info = requestInfo(args[0], args[1])
			route = info === undefined ? undefined : engine.fence(info.url, info.method)
		} catch (error) {
			engine.report(error, 'request')
		}
		if (route === undefined) return Reflect.apply(original, g, args)

		let callArgs = args
		if (engine.plugins.hasRequestHooks) {
			try {
				callArgs = applyRequestHooks(engine, route, args)
			} catch (error) {
				engine.report(error, 'request')
			}
		}
		const fenced = route
		return (Reflect.apply(original, g, callArgs) as Promise<Response>).then((resp) =>
			handleResponse(resp, fenced),
		)
	}

	g.fetch = wrapped as typeof fetch

	return {
		original,
		restore() {
			active = false
			if (g.fetch === (wrapped as typeof fetch)) g.fetch = original
		},
	}
}

function applyRequestHooks(
	engine: Engine,
	route: Route,
	args: Parameters<typeof fetch>,
): Parameters<typeof fetch> {
	let headers: Headers | undefined
	const event: RequestEvent = {
		transport: 'fetch',
		url: route.url,
		method: route.method,
		endpoint: route.endpoint,
		setHeader(name, value) {
			if (headers === undefined) {
				const [input, init] = args
				const base =
					init?.headers ??
					(typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
				headers = new Headers(base)
			}
			headers.set(name, value)
		},
	}
	engine.plugins.onRequest(event)
	if (headers === undefined) return args
	const [input, init] = args
	return [input, { ...init, headers }]
}

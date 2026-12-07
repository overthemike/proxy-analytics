import type { Engine } from '../engine'
import type { Route } from '../fence'
import { withFilterToken } from '../filter-signal'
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

type Fetch = typeof globalThis.fetch

/** The native Response methods, captured before anything patches the prototype. */
type Natives = {
	readonly text: Response['text']
	readonly json: Response['json']
	readonly clone: Response['clone']
}

export type WrapOptions = {
	/** False once uninstalled: calls go straight to the base fetch. */
	readonly isActive: () => boolean
	/**
	 * Register each fenced response's event for the prototype hooks (only
	 * useful while they're installed, i.e. when the global patch is on).
	 */
	readonly register: boolean
	/** A fenced response the engine declined (veto, sampling, content type). */
	readonly onDeclined?: (resp: Response) => void
}

export type FetchTools = {
	/** A fetch that tracks fenced calls and forwards everything to `base()`. */
	readonly wrap: (base: () => Fetch, options: WrapOptions) => Fetch
	/** Replaces globalThis.fetch and hooks Response.prototype.json/text. */
	readonly patchGlobal: () => { restore: () => void; original: Fetch | undefined }
}

/**
 * Fetch instrumentation for one engine. `wrap` builds a tracking fetch around
 * any base fetch; the global patch and the explicit `analytics.fetch` are both
 * made with it. Create the tools before patching: they keep the native
 * Response methods, which the global patch replaces.
 */
export function createFetchTools(engine: Engine): FetchTools {
	const hasResponse = typeof Response !== 'undefined'
	const proto = hasResponse ? Response.prototype : undefined
	const native: Natives | undefined =
		proto === undefined ? undefined : { text: proto.text, json: proto.json, clone: proto.clone }

	const instrument = (resp: Response, event: ResponseEvent, n: Natives): void => {
		const read = (): Promise<string> =>
			n.text.call(resp).then((text) => engine.transformBody(text, event))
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
					const copy = n.clone.call(resp)
					instrument(copy, event, n)
					return copy
				},
			},
		})
	}

	const wrap = (base: () => Fetch, options: WrapOptions): Fetch => {
		const handleResponse = (resp: Response, route: Route): Response => {
			try {
				if (!options.isActive() || native === undefined || !(resp instanceof Response)) return resp
				const event = engine.event('fetch', route, resp.status, (name) => resp.headers.get(name))
				if (engine.accepts(event)) {
					instrument(resp, event, native)
					if (options.register) engine.expectResponse(resp.url, event)
				} else {
					options.onDeclined?.(resp)
					if (options.register) engine.expectResponse(resp.url, null)
				}
			} catch (error) {
				engine.report(error, 'response')
			}
			return resp
		}

		return function fetch(...args: Parameters<Fetch>): Promise<Response> {
			const target = base()
			if (!options.isActive()) return Reflect.apply(target, globalThis, args)
			let route: Route | undefined
			try {
				const info = requestInfo(args[0], args[1])
				route = info === undefined ? undefined : engine.fence(info.url, info.method)
			} catch (error) {
				engine.report(error, 'request')
			}
			if (route === undefined) return Reflect.apply(target, globalThis, args)

			let callArgs = args
			if (engine.plugins.hasRequestHooks || (engine.allowFiltering && route.method === 'GET')) {
				try {
					callArgs = applyRequestHooks(engine, route, args)
				} catch (error) {
					engine.report(error, 'request')
				}
			}
			const fenced = route
			return (Reflect.apply(target, globalThis, callArgs) as Promise<Response>).then((resp) =>
				handleResponse(resp, fenced),
			)
		} as Fetch
	}

	/**
	 * Wraps globalThis.fetch. Unfenced calls are forwarded with the exact same
	 * arguments and their Response is returned untouched. Fenced JSON responses
	 * get instance-level json/text/clone methods; nothing about the request is
	 * changed unless a plugin asks to set a header (or filtering adds the
	 * Accept token).
	 *
	 * Some frameworks re-wrap responses before the app reads them (Next.js
	 * dedupes server fetches by teeing the body into a new Response), which
	 * bypasses the instance methods. For those, Response.prototype.json/text are
	 * hooked too: a Response whose `url` is fenced is tracked with the event its
	 * request registered (or a GET event if none did). Responses that were
	 * instrumented never reach the prototype (their own methods shadow it), and
	 * every other Response costs one string check.
	 */
	const patchGlobal = (): { restore: () => void; original: Fetch | undefined } => {
		const g = globalThis
		const original = g.fetch
		if (typeof original !== 'function' || proto === undefined || native === undefined) {
			return { restore: noop, original }
		}
		let active = true
		/** Fenced responses the wrapper declined (plugin veto, sampling, content type): never re-decided. */
		const declined = new WeakSet<Response>()
		const wrapped = wrap(() => original, {
			isActive: () => active,
			register: true,
			onDeclined: (resp) => declined.add(resp),
		})

		/** Event for a Response that reached the prototype hook, or undefined to pass it through. */
		const eventFor = (resp: Response): ResponseEvent | undefined => {
			if (!active || declined.has(resp)) return undefined
			try {
				const url = resp.url
				if (typeof url !== 'string' || url === '') return undefined // constructed, not fetched
				const known = engine.takeResponse(url)
				if (known === null) return undefined
				if (known !== undefined) return known
				const route = engine.fence(url, 'GET')
				if (route === undefined) return undefined
				const event = engine.event('fetch', route, resp.status, (name) => resp.headers.get(name))
				return engine.accepts(event) ? event : undefined
			} catch (error) {
				engine.report(error, 'response')
				return undefined
			}
		}

		const protoJson = function json(this: Response): Promise<unknown> {
			const event = eventFor(this)
			if (event === undefined) return native.json.call(this)
			return native.text
				.call(this)
				.then((text) => engine.parseAndTrack(engine.transformBody(text, event), event))
		}
		const protoText = function text(this: Response): Promise<string> {
			const event = eventFor(this)
			if (event === undefined) return native.text.call(this)
			return native.text.call(this).then((text) => {
				const body = engine.transformBody(text, event)
				engine.expectParse(body, event)
				return body
			})
		}

		g.fetch = wrapped
		proto.json = protoJson
		proto.text = protoText

		return {
			original,
			restore() {
				active = false
				if (g.fetch === wrapped) g.fetch = original
				if (proto.json === protoJson) proto.json = native.json
				if (proto.text === protoText) proto.text = native.text
			},
		}
	}

	return { wrap, patchGlobal }
}

function applyRequestHooks(
	engine: Engine,
	route: Route,
	args: Parameters<typeof fetch>,
): Parameters<typeof fetch> {
	let headers: Headers | undefined
	/** The request's headers as the app set them, copied once on first change. */
	const editable = (): Headers => {
		if (headers === undefined) {
			const [input, init] = args
			const base =
				init?.headers ??
				(typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
			headers = new Headers(base)
		}
		return headers
	}
	const event: RequestEvent = {
		transport: 'fetch',
		url: route.url,
		method: route.method,
		endpoint: route.endpoint,
		setHeader(name, value) {
			editable().set(name, value)
		},
	}
	engine.plugins.onRequest(event)
	if (engine.allowFiltering && route.method === 'GET') {
		const [input, init] = args
		const current =
			headers?.get('accept') ??
			new Headers(
				init?.headers ??
					(typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined),
			).get('accept')
		const accept = withFilterToken(current)
		if (accept !== undefined) editable().set('accept', accept)
	}
	if (headers === undefined) return args
	const [input, init] = args
	return [input, { ...init, headers }]
}

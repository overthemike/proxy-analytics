import type { Engine } from '../engine'
import type { Route } from '../fence'
import { FILTER_TOKEN, withFilterToken } from '../filter-signal'
import type { ResponseEvent } from '../types'

interface XhrState {
	readonly route: Route
	event: ResponseEvent | undefined
	/** Decided at first body read: undefined = not yet, false = pass through. */
	accepted: boolean | undefined
	text: string | undefined
	data: unknown
	/** Accept as the app set it (XHR joins repeated values with ", "); undefined: not set. */
	accept: string | undefined
}

const noop = () => {}

/**
 * Header lookup for an XHR response. Goes through getAllResponseHeaders(),
 * which lists only what the page may see: getResponseHeader() on a
 * cross-origin header that isn't exposed makes browsers log a console error
 * ("Refused to get unsafe header"), and the SDK checks for headers apps never
 * expose (x-pa-filter on responses the edge proxy didn't filter).
 */
const headerReader = (xhr: XMLHttpRequest): ((name: string) => string | null) => {
	let headers: Map<string, string> | undefined
	return (name) => {
		if (headers === undefined) {
			headers = new Map()
			for (const line of xhr.getAllResponseHeaders().split('\r\n')) {
				const colon = line.indexOf(':')
				if (colon > 0)
					headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
			}
		}
		return headers.get(name.toLowerCase()) ?? null
	}
}

/**
 * Instruments XMLHttpRequest by intercepting reads of `responseText` and
 * `response`, rather than load events. That makes the order in which the app
 * registered its own listeners irrelevant: whatever reads the body first gets
 * the tracked version. Unfenced requests cost one WeakMap miss per body read.
 */
export function patchXhr(engine: Engine): () => void {
	const XHR = (globalThis as { XMLHttpRequest?: typeof XMLHttpRequest }).XMLHttpRequest
	if (typeof XHR !== 'function') return noop
	const proto = XHR.prototype
	const textDesc = Object.getOwnPropertyDescriptor(proto, 'responseText')
	const responseDesc = Object.getOwnPropertyDescriptor(proto, 'response')
	if (textDesc?.get === undefined || responseDesc?.get === undefined) return noop

	const getText = textDesc.get
	const getResponse = responseDesc.get
	const originalOpen = proto.open
	const originalSend = proto.send
	const originalSetRequestHeader = proto.setRequestHeader
	const states = new WeakMap<XMLHttpRequest, XhrState>()
	let active = true

	const decide = (xhr: XMLHttpRequest, s: XhrState): boolean => {
		if (s.accepted !== undefined) return s.accepted
		try {
			const event = engine.event('xhr', s.route, xhr.status, headerReader(xhr))
			s.event = event
			s.accepted = engine.accepts(event)
		} catch (error) {
			engine.report(error, 'response')
			s.accepted = false
		}
		return s.accepted
	}

	const fromText = (xhr: XMLHttpRequest, s: XhrState, value: string): string => {
		if (s.text !== undefined) return s.text
		if (xhr.readyState !== 4 || !decide(xhr, s)) return value
		const event = s.event!
		try {
			s.text = engine.transformBody(value, event)
			engine.expectParse(s.text, event)
			return s.text
		} catch (error) {
			engine.report(error, 'response')
			return value
		}
	}

	const fromJson = (xhr: XMLHttpRequest, s: XhrState, value: unknown): unknown => {
		if (s.data !== undefined) return s.data
		if (xhr.readyState !== 4 || value === null || !decide(xhr, s)) return value
		s.data = engine.track(value, s.event!, undefined)
		return s.data
	}

	const open = function open(this: XMLHttpRequest, ...args: unknown[]): void {
		try {
			const route = active
				? engine.fence(String(args[1]), String(args[0]).toUpperCase())
				: undefined
			if (route === undefined) states.delete(this)
			else
				states.set(this, {
					route,
					event: undefined,
					accepted: undefined,
					text: undefined,
					data: undefined,
					accept: undefined,
				})
		} catch (error) {
			engine.report(error, 'request')
			states.delete(this)
		}
		// Forward the exact argument list: passing `async` as undefined would make the request synchronous.
		Reflect.apply(originalOpen, this, args)
	}

	const send = function send(this: XMLHttpRequest, ...args: unknown[]): void {
		const s = active ? states.get(this) : undefined
		if (s !== undefined) {
			try {
				engine.plugins.onRequest({
					transport: 'xhr',
					url: s.route.url,
					method: s.route.method,
					endpoint: s.route.endpoint,
					setHeader: (name, value) => this.setRequestHeader(name, value),
				})
			} catch (error) {
				engine.report(error, 'request')
			}
			if (engine.allowFiltering && s.route.method === 'GET') {
				// XHR can't replace a header the app set, only append to it, so: the
				// app's value plus the token, or the browser default plus the token.
				const accept = withFilterToken(s.accept ?? null)
				if (accept !== undefined) {
					originalSetRequestHeader.call(
						this,
						'Accept',
						s.accept === undefined ? accept : FILTER_TOKEN,
					)
				}
			}
		}
		Reflect.apply(originalSend, this, args)
	}

	/** Remembers the app's Accept on fenced requests, so send() can add to it. */
	const setRequestHeader = function setRequestHeader(
		this: XMLHttpRequest,
		name: string,
		value: string,
	): void {
		const s = active ? states.get(this) : undefined
		if (s !== undefined && name.toLowerCase() === 'accept') {
			s.accept = s.accept === undefined ? value : `${s.accept}, ${value}`
		}
		originalSetRequestHeader.call(this, name, value)
	}

	proto.open = open as typeof proto.open
	if (engine.plugins.hasRequestHooks || engine.allowFiltering)
		proto.send = send as typeof proto.send
	if (engine.allowFiltering)
		proto.setRequestHeader = setRequestHeader as typeof proto.setRequestHeader

	Object.defineProperty(proto, 'responseText', {
		configurable: true,
		enumerable: textDesc.enumerable ?? true,
		get(this: XMLHttpRequest): string {
			const value = getText.call(this) as string
			const s = states.get(this)
			return s === undefined ? value : fromText(this, s, value)
		},
	})

	Object.defineProperty(proto, 'response', {
		configurable: true,
		enumerable: responseDesc.enumerable ?? true,
		get(this: XMLHttpRequest): unknown {
			const value: unknown = getResponse.call(this)
			const s = states.get(this)
			if (s === undefined) return value
			const type = this.responseType
			if (type === '' || type === 'text') return fromText(this, s, value as string)
			if (type === 'json') return fromJson(this, s, value)
			return value
		},
	})

	return () => {
		active = false
		if (proto.open === (open as typeof proto.open)) proto.open = originalOpen
		if (proto.send === (send as typeof proto.send)) proto.send = originalSend
		if (proto.setRequestHeader === (setRequestHeader as typeof proto.setRequestHeader)) {
			proto.setRequestHeader = originalSetRequestHeader
		}
		Object.defineProperty(proto, 'responseText', textDesc)
		Object.defineProperty(proto, 'response', responseDesc)
	}
}

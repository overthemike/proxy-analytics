import { redactKeys } from './redact'
import type { UrlMatcher } from './types'

export interface Route {
	readonly url: URL
	readonly method: string
	readonly endpoint: string
}

export type Fence = (rawUrl: string, method: string) => Route | undefined

type CompiledMatcher = (url: URL, method: string) => boolean

const toArray = <T>(value: T | readonly T[] | undefined): readonly T[] =>
	value === undefined ? [] : Array.isArray(value) ? (value as readonly T[]) : [value as T]

const pageBase = (): string | undefined => {
	const loc = (globalThis as { location?: { href?: string } }).location
	return typeof loc?.href === 'string' ? loc.href : undefined
}

function compile(matcher: UrlMatcher, base: string | undefined): CompiledMatcher {
	if (typeof matcher === 'function') return matcher
	if (matcher instanceof RegExp) return (url) => matcher.test(url.href)
	if (matcher === 'same-origin') {
		if (base === undefined) {
			throw new Error(
				"[proxy-analytics] apis: 'same-origin' needs a page origin; pass `baseUrl` outside browsers.",
			)
		}
		const origin = new URL(base).origin
		return (url) => url.origin === origin
	}
	// Optional method prefix: "POST /api/upload".
	const methodMatch = /^([A-Z]+)\s+(.+)$/.exec(matcher)
	const onlyMethod = methodMatch?.[1]
	const spec = methodMatch?.[2] ?? matcher

	let root: URL
	try {
		// `*` isn't valid in every URL position; parse with a placeholder.
		root = new URL(spec.replaceAll('*', '__pa_star__'), base)
	} catch {
		throw new Error(
			`[proxy-analytics] could not resolve URL pattern ${redactKeys(JSON.stringify(matcher))}; use an absolute URL or pass \`baseUrl\`.`,
		)
	}
	const origin = root.origin
	const rawPath = decodeURIComponent(root.pathname).replaceAll('__pa_star__', '*')
	const prefix = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath
	const methodOk = (method: string) => onlyMethod === undefined || method === onlyMethod

	if (prefix.includes('*')) {
		// "*" matches exactly one path segment; the pattern also covers child paths.
		const source = prefix
			.split('/')
			.map((seg) => (seg === '*' ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
			.join('/')
		const re = new RegExp(`^${source}(?:/|$)`)
		return (url, method) => methodOk(method) && url.origin === origin && re.test(url.pathname)
	}
	if (prefix === '') return (url, method) => methodOk(method) && url.origin === origin
	return (url, method) => {
		if (!methodOk(method) || url.origin !== origin) return false
		const path = url.pathname
		if (!path.startsWith(prefix)) return false
		// Segment boundary: "/api" matches "/api" and "/api/x", not "/apiary".
		return path.length === prefix.length || path.charCodeAt(prefix.length) === 47
	}
}

const ID_SEGMENT =
	/^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i

/** `GET /api/products/123?x=1` → `GET /api/products/:id` (origin kept only if foreign). */
export function defaultEndpointKey(
	method: string,
	url: URL,
	pageOrigin: string | undefined,
): string {
	const segments = url.pathname.split('/')
	for (let i = 0; i < segments.length; i++) {
		if (ID_SEGMENT.test(segments[i]!)) segments[i] = ':id'
	}
	const path = segments.join('/')
	return `${method} ${url.origin === pageOrigin ? '' : url.origin}${path}`
}

export interface FenceOptions {
	readonly apis: UrlMatcher | readonly UrlMatcher[]
	readonly ignore?: UrlMatcher | readonly UrlMatcher[]
	readonly baseUrl?: string
	readonly endpointKey?: (info: { method: string; url: URL }) => string
	/** URLs that must never be tracked (the collector itself). */
	readonly alwaysExclude?: readonly string[]
}

export function createFence(options: FenceOptions): Fence {
	const apis = toArray(options.apis)
	if (apis.length === 0) {
		throw new Error(
			"[proxy-analytics] `apis` is required: pass the API root(s) to track, e.g. apis: '/api' or apis: 'https://api.example.com'.",
		)
	}
	const base = options.baseUrl ?? pageBase()
	const pageOrigin = base !== undefined ? new URL(base).origin : undefined
	const include = apis.map((m) => compile(m, base))
	const ignore = [
		...toArray(options.ignore).map((m) => compile(m, base)),
		...(options.alwaysExclude ?? []).map((m) => compile(m, base)),
	]
	const keyOf =
		options.endpointKey ??
		((info: { method: string; url: URL }) => defaultEndpointKey(info.method, info.url, pageOrigin))

	return (rawUrl, method) => {
		let url: URL
		try {
			url = new URL(rawUrl, base)
		} catch {
			return undefined
		}
		let hit = false
		for (let i = 0; i < include.length; i++) {
			if (include[i]!(url, method)) {
				hit = true
				break
			}
		}
		if (!hit) return undefined
		for (let i = 0; i < ignore.length; i++) {
			if (ignore[i]!(url, method)) return undefined
		}
		return { url, method, endpoint: keyOf({ method, url }) }
	}
}

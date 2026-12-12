import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { install } from '../src/index'
import type { Batch, ProxyAnalytics, ProxyAnalyticsOptions } from '../src/types'

export interface Product {
	id: number
	name: string
	slug: string
	description: string
	price: { amount: number; currency: string; compareAt: number | null }
	images: Array<{ url: string; alt: string; width: number; height: number }>
	rating: { average: number; count: number }
	tags: string[]
	vendor: { id: number; name: string; internalCode: string }
}

export const product = (id: number): Product => ({
	id,
	name: `Product ${id}`,
	slug: `product-${id}`,
	description: `Description for product ${id}`,
	price: { amount: id * 10, currency: 'USD', compareAt: null },
	images: [
		{ url: `/img/${id}-a.jpg`, alt: 'front', width: 800, height: 600 },
		{ url: `/img/${id}-b.jpg`, alt: 'back', width: 800, height: 600 },
	],
	rating: { average: 4.5, count: id * 3 },
	tags: ['new', 'sale'],
	vendor: { id: 7, name: 'Acme', internalCode: 'AC-7' },
})

export const productList = (n = 5) => ({
	page: 1,
	total: n,
	items: Array.from({ length: n }, (_, i) => product(i + 1)),
})

export interface TestServer {
	readonly origin: string
	readonly hits: Array<{ url: string; headers: Record<string, string | string[] | undefined> }>
	close(): Promise<void>
}

/** Small JSON API with permissive CORS (jsdom enforces CORS for XHR). */
export async function startServer(): Promise<TestServer> {
	const hits: TestServer['hits'] = []
	const server: Server = createServer((req, res) => {
		const url = new URL(req.url ?? '/', 'http://localhost')
		hits.push({ url: url.pathname + url.search, headers: req.headers })
		res.setHeader('access-control-allow-origin', '*')
		res.setHeader('access-control-allow-headers', '*')
		if (req.method === 'OPTIONS') {
			res.writeHead(204).end()
			return
		}
		const json = (status: number, body: unknown) => {
			res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
			res.end(JSON.stringify(body))
		}
		const path = url.pathname
		if (path === '/api/products')
			return json(200, productList(Number(url.searchParams.get('n') ?? 5)))
		const m = /^\/api\/products\/(\d+)$/.exec(path)
		if (m) return json(200, product(Number(m[1])))
		if (path === '/api/error') return json(500, { error: 'boom', code: 42 })
		if (path === '/api/text') {
			res.writeHead(200, { 'content-type': 'text/plain' })
			res.end('{"not":"json-typed"}')
			return
		}
		if (path === '/api/bad') {
			res.writeHead(200, { 'content-type': 'application/json' })
			res.end('{not json')
			return
		}
		if (path === '/api/auth/me') return json(200, { token: 'secret', user: { id: 1 } })
		if (path === '/other/thing') return json(200, { other: true })
		json(404, { error: 'not found' })
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	const { port } = server.address() as AddressInfo
	return {
		origin: `http://127.0.0.1:${port}`,
		hits,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	}
}

export interface Harness {
	readonly analytics: ProxyAnalytics
	/** Flushes and returns the merged view of everything sent so far. */
	report(): Promise<Report>
	uninstall(): void
}

export interface PathReport {
	any: number
	direct: number
	bulk: number
	present: number
	/** Raw size facts, summed: [occurrences, chars, extra]. */
	size: [number, number, number]
	/** JSON types seen (TYPE_BIT bits, combined). */
	types: number
	/** [responses with the app's own placeholder here, its JSON types]. */
	placeholders: [number, number]
}
export interface EndpointReport {
	responses: number
	inventoried: number
	/** Responses walked for size facts. */
	sized: number
	/** [responses, chars] whose text was available. */
	body: [number, number]
	/** [responses, encoded, decoded] from Resource Timing. */
	wire: [number, number, number]
	/** [responses, chars] of filtered responses. */
	filtered: [number, number]
	paths: Record<string, PathReport>
	/** Unsampled watch on removed fields: responses, and path → [any, direct, bulk]. Only when sent. */
	restored?: { responses: number; reads: Record<string, [number, number, number]> }
}
export type Report = Record<string, EndpointReport>

/** Installs with a capturing plugin (no network collector) and merges batches into a report. */
export function setup(
	options: Partial<ProxyAnalyticsOptions> & Pick<ProxyAnalyticsOptions, 'apis'>,
): Harness {
	const batches: Batch[] = []
	const analytics = install({
		worker: false,
		flushInterval: 60_000,
		...options,
		plugins: [
			...(options.plugins ?? []),
			{
				name: 'capture',
				onBatch(batch) {
					batches.push(structuredClone(batch))
					return batch
				},
			},
		],
	})
	return {
		analytics,
		async report() {
			await analytics.flush()
			return mergeBatches(batches)
		},
		uninstall: () => analytics.uninstall(),
	}
}

export function mergeBatches(batches: readonly Batch[]): Report {
	const out: Report = {}
	for (const b of batches) {
		for (const e of b.endpoints) {
			const r: EndpointReport = out[e.key] ?? {
				responses: 0,
				inventoried: 0,
				sized: 0,
				body: [0, 0],
				wire: [0, 0, 0],
				filtered: [0, 0],
				paths: {},
			}
			out[e.key] = r
			r.responses += e.responses ?? 0
			r.inventoried += e.inventoried ?? 0
			r.sized += e.sized ?? 0
			if (e.body) r.body = [r.body[0] + e.body[0], r.body[1] + e.body[1]]
			if (e.wire) r.wire = [r.wire[0] + e.wire[0], r.wire[1] + e.wire[1], r.wire[2] + e.wire[2]]
			if (e.filtered) r.filtered = [r.filtered[0] + e.filtered[0], r.filtered[1] + e.filtered[1]]
			const p = (path: string): PathReport => {
				const entry = r.paths[path] ?? {
					any: 0,
					direct: 0,
					bulk: 0,
					present: 0,
					size: [0, 0, 0],
					types: 0,
					placeholders: [0, 0],
				}
				r.paths[path] = entry
				return entry
			}
			for (const [i, any, direct, bulk] of e.reads ?? []) {
				const entry = p(b.paths[i]!)
				entry.any += any
				entry.direct += direct
				entry.bulk += bulk
			}
			for (const [i, count] of e.present ?? []) p(b.paths[i]!).present += count
			for (const [i, bits] of e.types ?? []) p(b.paths[i]!).types |= bits
			for (const [i, n, bits] of e.placeholders ?? []) {
				const entry = p(b.paths[i]!)
				entry.placeholders = [entry.placeholders[0] + n, entry.placeholders[1] | bits]
			}
			for (const [i, n, chars, extra = 0] of e.sizes ?? []) {
				const size = p(b.paths[i]!).size
				size[0] += n
				size[1] += chars
				size[2] += extra
			}
			if (e.restored) {
				const restored = r.restored ?? { responses: 0, reads: {} }
				r.restored = restored
				restored.responses += e.restored[0]
				for (const [i, any, direct, bulk] of e.restored[1]) {
					const path = b.paths[i]!
					const prev = restored.reads[path] ?? [0, 0, 0]
					restored.reads[path] = [prev[0] + any, prev[1] + direct, prev[2] + bulk]
				}
			}
		}
	}
	return out
}

/** Paths that were read at all, sorted. */
export const readPaths = (r: EndpointReport | undefined): string[] =>
	r === undefined
		? []
		: Object.entries(r.paths)
				.filter(([, v]) => v.any > 0)
				.map(([k]) => k)
				.sort()

/** Paths read only through targeted (direct) access. */
export const directPaths = (r: EndpointReport | undefined): string[] =>
	r === undefined
		? []
		: Object.entries(r.paths)
				.filter(([, v]) => v.direct > 0)
				.map(([k]) => k)
				.sort()

export const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

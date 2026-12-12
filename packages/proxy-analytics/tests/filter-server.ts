import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { filter } from '@proxy-analytics/protocol'
import { product, productList } from './helpers'

/**
 * Plays the edge proxy: serves products with fields removed by
 * @proxy-analytics/protocol, labelled with x-pa-filter, the way the edge proxy does.
 *   /api/products/:id          description + vendor.internalCode removed, header exposed
 *   /api/hidden/products/:id   same, but the header isn't exposed to browsers (CORS)
 *   /api/forged/products/:id   an x-pa-filter that doesn't match the body
 *   /api/listing               a list of products, with fields removed inside the list (LIST_REMOVED)
 *   /api/accept                echoes the Accept header it received
 * Every OPTIONS (CORS preflight) is recorded in `preflights`.
 */
export const REMOVED = ['description', 'vendor.internalCode']
export const LIST_REMOVED = [
	'page',
	'items[*].description',
	'items[*].price.amount',
	'items[*].price.compareAt',
]

export async function startFilteringServer(): Promise<{
	origin: string
	preflights: string[]
	close(): Promise<void>
}> {
	const preflights: string[] = []
	const server: Server = createServer((req, res) => {
		const url = new URL(req.url ?? '/', 'http://localhost')
		if (req.method === 'OPTIONS') {
			preflights.push(url.pathname)
			res.writeHead(204, {
				'access-control-allow-origin': '*',
				'access-control-allow-headers': '*',
				'access-control-allow-methods': '*',
			})
			res.end()
			return
		}
		if (url.pathname === '/api/accept') {
			res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
			res.end(JSON.stringify({ method: req.method, accept: req.headers.accept ?? null }))
			return
		}
		if (url.pathname === '/api/listing') {
			const result = filter(productList(3), LIST_REMOVED)
			res.writeHead(200, {
				'content-type': 'application/json',
				'access-control-allow-origin': '*',
				'access-control-expose-headers': 'x-pa-filter',
				'x-pa-filter': result.id,
			})
			res.end(JSON.stringify(result.value))
			return
		}
		const m = /^\/api\/(?:(hidden|forged)\/)?products\/(\d+)$/.exec(url.pathname)
		res.setHeader('access-control-allow-origin', '*')
		if (!m) {
			res.writeHead(404).end()
			return
		}
		const result = filter(product(Number(m[2])), REMOVED)
		res.setHeader('content-type', 'application/json')
		res.setHeader('x-pa-filter', m[1] === 'forged' ? result.id.replace('~', '~name:s,') : result.id)
		if (m[1] !== 'hidden') res.setHeader('access-control-expose-headers', 'x-pa-filter')
		res.end(JSON.stringify(result.value))
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	const { port } = server.address() as AddressInfo
	return {
		origin: `http://127.0.0.1:${port}`,
		preflights,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	}
}

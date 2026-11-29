import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { install } from 'proxy-analytics'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Collector, parseBatch, startCollector } from '../src/index'

let collector: Collector
let apiOrigin: string
let closeApi: () => Promise<void>

beforeAll(async () => {
	collector = await startCollector({ port: 0 })
	const api = createServer((_req, res) => {
		res.writeHead(200, { 'content-type': 'application/json' })
		res.end(
			JSON.stringify({
				id: 1,
				name: 'Lamp',
				price: { amount: 30, currency: 'USD' },
				internal: { sku: 'X' },
			}),
		)
	})
	await new Promise<void>((r) => api.listen(0, '127.0.0.1', r))
	apiOrigin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
	closeApi = () => new Promise((r) => api.close(() => r()))
})
afterAll(async () => {
	await closeApi()
	await collector.close()
})

describe('library → collector', () => {
	it('delivers batches over HTTP and aggregates per-field counts', async () => {
		const analytics = install({
			apis: `${apiOrigin}/api`,
			baseUrl: apiOrigin,
			endpoint: `${collector.url}/collect`,
			worker: false,
			flushInterval: 60_000,
		})
		for (let i = 0; i < 3; i++) {
			const p = (await (await fetch(`${apiOrigin}/api/products/${i}`)).json()) as {
				name: string
				price: { amount: number }
			}
			void p.name
			if (i === 0) void p.price.amount
		}
		await analytics.flush()
		analytics.uninstall()

		const report = collector.aggregator.report()
		expect(report.sessions).toBe(1)
		const ep = report.endpoints.find((e) => e.key === 'GET /api/products/:id')!
		expect(ep.responses).toBe(3)
		expect(ep.inventoried).toBe(3)
		const byPath = Object.fromEntries(ep.paths.map((p) => [p.path, p]))
		expect(byPath.name).toMatchObject({ present: 3, any: 3, direct: 3 })
		expect(byPath['price.amount']).toMatchObject({ present: 3, any: 1 })
		expect(byPath['internal.sku']).toMatchObject({ present: 3, any: 0 })
	})

	it('serves the report and dashboard, and rejects malformed batches', async () => {
		const res = await fetch(`${collector.url}/api/report`)
		expect(res.status).toBe(200)
		expect((await fetch(`${collector.url}/`)).headers.get('content-type')).toMatch(/html/)
		const bad = await fetch(`${collector.url}/collect`, { method: 'POST', body: '{"v":1}' })
		expect(bad.status).toBe(422)
		expect(
			parseBatch({
				v: 1,
				sid: 's',
				ts: 1,
				rate: 1,
				paths: ['a'],
				endpoints: [{ key: 'k', reads: [[5, 1, 1, 0]] }],
			}),
		).toBeUndefined()
	})
})

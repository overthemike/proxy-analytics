import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { install, isTracked } from '../src/index'
import { startFilteringServer } from './filter-server'
import { type Harness, product, readPaths, setup, startServer, type TestServer } from './helpers'

let server: TestServer
let filtering: Awaited<ReturnType<typeof startFilteringServer>>
let h: Harness | undefined
beforeAll(async () => {
	server = await startServer()
	filtering = await startFilteringServer()
})
afterAll(async () => {
	await server.close()
	await filtering.close()
})
afterEach(() => {
	h?.uninstall()
	h = undefined
})

const api = () => `${server.origin}/api`
const LIST = 'GET /api/products'
const ITEM = 'GET /api/products/:id'

describe('analytics.fetch with intercept: false', () => {
	it('patches nothing global', () => {
		const fetchBefore = globalThis.fetch
		const jsonBefore = Response.prototype.json
		const parseBefore = JSON.parse
		h = setup({ apis: api(), baseUrl: server.origin, intercept: false })
		expect(globalThis.fetch).toBe(fetchBefore)
		expect(Response.prototype.json).toBe(jsonBefore)
		expect(JSON.parse).toBe(parseBefore)
	})

	it('tracks calls to your apis that go through it', async () => {
		h = setup({ apis: api(), baseUrl: server.origin, intercept: false })
		const data = (await (await h.analytics.fetch(`${api()}/products?n=3`)).json()) as {
			items: Array<{ name: string }>
		}
		expect(isTracked(data)).toBe(true)
		void data.items[0]!.name
		const r = (await h.report())[LIST]!
		expect(r.responses).toBe(1)
		expect(readPaths(r)).toEqual(['items', 'items[*]', 'items[*].name'])
	})

	it('leaves calls through the global fetch, and calls elsewhere, alone', async () => {
		h = setup({ apis: api(), baseUrl: server.origin, intercept: false })
		const viaGlobal = await (await fetch(`${api()}/products/1`)).json()
		expect(isTracked(viaGlobal)).toBe(false)
		const other = await h.analytics.fetch(`${server.origin}/other/thing`)
		expect(Object.hasOwn(other, 'json')).toBe(false)
		expect(isTracked(await other.json())).toBe(false)
		expect(await h.report()).toEqual({})
	})

	it('adds the Accept token only to its own calls', async () => {
		h = setup({ apis: api(), baseUrl: server.origin, intercept: false })
		const before = server.hits.length
		await (await fetch(`${api()}/products/1`)).json()
		await (await h.analytics.fetch(`${api()}/products/2`)).json()
		const [plain, tracked] = server.hits.slice(before)
		expect(String(plain!.headers.accept ?? '')).not.toContain('proxy-analytics')
		expect(String(tracked!.headers.accept)).toContain('application/vnd.proxy-analytics.filter+json')
	})

	it('puts placeholders back in filtered responses', async () => {
		const base = `${filtering.origin}/api`
		h = setup({ apis: base, baseUrl: filtering.origin, intercept: false })
		const data = (await (await h.analytics.fetch(`${base}/products/3`)).json()) as ReturnType<
			typeof product
		>
		expect(isTracked(data)).toBe(true)
		expect(data.description).toBe('')
		expect(data.vendor.internalCode).toBe('')
		expect(data.name).toBe(product(3).name)
	})

	it("doesn't see .text() + JSON.parse without the jsonParse hook", async () => {
		h = setup({ apis: api(), baseUrl: server.origin, intercept: false })
		const data = JSON.parse(await (await h.analytics.fetch(`${api()}/products/2`)).text())
		expect(isTracked(data)).toBe(false)
	})

	it('does see it with only the fetch patch off (ky, axios)', async () => {
		h = setup({ apis: api(), baseUrl: server.origin, intercept: { fetch: false } })
		const data = JSON.parse(await (await h.analytics.fetch(`${api()}/products/2`)).text()) as {
			price: { amount: number }
		}
		expect(isTracked(data)).toBe(true)
		void data.price.amount
		expect(readPaths((await h.report())[ITEM]!)).toEqual(['price', 'price.amount'])
	})

	it('can be assigned to globalThis.fetch without calling itself', async () => {
		const original = globalThis.fetch
		h = setup({ apis: api(), baseUrl: server.origin, intercept: false })
		globalThis.fetch = h.analytics.fetch
		try {
			const data = await (await fetch(`${api()}/products/5`)).json()
			expect(isTracked(data)).toBe(true)
		} finally {
			globalThis.fetch = original
		}
	})

	it('passes everything straight through after uninstall', async () => {
		h = setup({ apis: api(), baseUrl: server.origin, intercept: false })
		const tracked = h.analytics.fetch
		h.uninstall()
		h = undefined
		const res = await tracked(`${api()}/products/1`)
		expect(Object.hasOwn(res, 'json')).toBe(false)
		expect(isTracked(await res.json())).toBe(false)
	})
})

describe('analytics.fetch alongside the global patch', () => {
	it('tracks each call once', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		const data = (await (await h.analytics.fetch(`${api()}/products/4`)).json()) as { slug: string }
		void data.slug
		const r = (await h.report())[ITEM]!
		expect(r.responses).toBe(1)
		expect(readPaths(r)).toEqual(['slug'])
	})
})

describe('analytics.fetch in an unsampled session', () => {
	it('is a plain fetch', async () => {
		const analytics = install({ apis: api(), baseUrl: server.origin, sampleRate: 0 })
		try {
			expect(analytics.enabled).toBe(false)
			const data = await (await analytics.fetch(`${api()}/products/1`)).json()
			expect(isTracked(data)).toBe(false)
			expect(data).toEqual(product(1))
		} finally {
			analytics.uninstall()
		}
	})
})

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { definePlugin, isTracked } from '../src/index'
import { type Harness, readPaths, setup, startServer, type TestServer } from './helpers'

let server: TestServer
let h: Harness
beforeAll(async () => {
	server = await startServer()
})
afterAll(() => server.close())
afterEach(() => h?.uninstall())

const api = () => `${server.origin}/api`
const LIST = 'GET /api/products'

describe('fetch interception', () => {
	it('tracks Response#json for fenced URLs', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		const res = await fetch(`${api()}/products?n=3`)
		expect(res).toBeInstanceOf(Response)
		const data = (await res.json()) as { items: Array<{ name: string }> }
		expect(isTracked(data)).toBe(true)
		void data.items[1]!.name
		const r = (await h.report())[LIST]!
		expect(readPaths(r)).toEqual(['items', 'items[*]', 'items[*].name'])
		expect(r.paths['items[*].slug']?.present).toBe(1)
	})

	it('passes unfenced and ignored requests through untouched', async () => {
		h = setup({ apis: api(), ignore: `${api()}/auth`, baseUrl: server.origin })
		const other = await fetch(`${server.origin}/other/thing`)
		expect(Object.hasOwn(other, 'json')).toBe(false)
		expect(isTracked(await other.json())).toBe(false)
		const auth = await fetch(`${api()}/auth/me`)
		expect(Object.hasOwn(auth, 'json')).toBe(false)
		expect(isTracked(await auth.json())).toBe(false)
		expect(await h.report()).toEqual({})
	})

	it('never adds request headers on its own', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		const before = server.hits.length
		await (await fetch(`${api()}/products/1`, { headers: { 'x-app': '1' } })).json()
		const hit = server.hits[before]!
		expect(Object.keys(hit.headers).filter((k) => k.startsWith('x-'))).toEqual(['x-app'])
	})

	it('tracks Response#text + JSON.parse (ky / hand-rolled clients)', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		const text = await (await fetch(`${api()}/products/2`)).text()
		expect(typeof text).toBe('string')
		const unrelated = JSON.parse('{"a":1}')
		expect(isTracked(unrelated)).toBe(false)
		const data = JSON.parse(text) as { price: { amount: number } }
		expect(isTracked(data)).toBe(true)
		void data.price.amount
		const r = (await h.report())['GET /api/products/:id']!
		expect(readPaths(r)).toEqual(['price', 'price.amount'])
	})

	it('tracks clones independently', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		const res = await fetch(`${api()}/products/3`)
		const copy = res.clone()
		const a = (await res.json()) as { name: string }
		const b = (await copy.json()) as { slug: string }
		void a.name
		void b.slug
		const r = (await h.report())['GET /api/products/:id']!
		expect(r.responses).toBe(2)
		expect(readPaths(r)).toEqual(['name', 'slug'])
	})

	it('skips error responses and non-JSON content types by default', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		const err = await fetch(`${api()}/error`)
		expect(isTracked(await err.json())).toBe(false)
		const txt = await fetch(`${api()}/text`)
		expect(isTracked(await txt.json())).toBe(false)
		expect(await h.report()).toEqual({})
	})

	it('can track error responses when asked', async () => {
		h = setup({ apis: api(), baseUrl: server.origin, trackErrors: true })
		const data = (await (await fetch(`${api()}/error`)).json()) as { code: number }
		void data.code
		expect(readPaths((await h.report())['GET /api/error'])).toEqual(['code'])
	})

	it('propagates JSON syntax errors like the native implementation', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		const res = await fetch(`${api()}/bad`)
		expect(Object.hasOwn(res, 'json')).toBe(true)
		await expect(res.json()).rejects.toBeInstanceOf(SyntaxError)
	})

	it('accepts Request objects and URL instances', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		const a = (await (await fetch(new Request(`${api()}/products/4`))).json()) as { id: number }
		const b = (await (await fetch(new URL(`${api()}/products/5`))).json()) as { id: number }
		void a.id
		void b.id
		expect((await h.report())['GET /api/products/:id']?.paths.id?.any).toBe(2)
	})

	it('restores the original fetch on uninstall', async () => {
		const original = globalThis.fetch
		const parse = JSON.parse
		const clone = globalThis.structuredClone
		h = setup({ apis: api(), baseUrl: server.origin })
		expect(globalThis.fetch).not.toBe(original)
		expect(JSON.parse).not.toBe(parse)
		h.uninstall()
		expect(globalThis.fetch).toBe(original)
		expect(JSON.parse).toBe(parse)
		expect(globalThis.structuredClone).toBe(clone)
	})
})

describe('plugin lifecycle', () => {
	it('runs hooks in order and lets plugins add headers, rewrite bodies and veto', async () => {
		const calls: string[] = []
		const plugin = definePlugin({
			name: 'test',
			setup(apiHandle) {
				calls.push(`setup:${typeof apiHandle.flush}`)
				return () => calls.push('teardown')
			},
			onRequest(e) {
				calls.push(`request:${e.endpoint}`)
				e.setHeader('x-plugin', 'yes')
			},
			onResponse(e) {
				calls.push(`response:${e.status}`)
				return e.url?.pathname !== '/api/products/9'
			},
			transformBody(body) {
				calls.push('body')
				return body.replace('"currency":"USD"', '"currency":"EUR"')
			},
			transformData(data) {
				calls.push('data')
				return data
			},
			onTrack(e) {
				calls.push(`track:${e.endpoint}`)
			},
			onFirstRead(e) {
				calls.push(`read:${e.path}:${e.kind}`)
			},
			onBatch(batch) {
				calls.push('batch')
				return { ...batch, meta: { from: 'plugin' } }
			},
		})
		h = setup({ apis: api(), baseUrl: server.origin, plugins: [plugin] })
		const before = server.hits.length
		const data = (await (await fetch(`${api()}/products/1`)).json()) as {
			price: { currency: string }
		}
		expect(server.hits[before]!.headers['x-plugin']).toBe('yes')
		expect(data.price.currency).toBe('EUR')
		const vetoed = await (await fetch(`${api()}/products/9`)).json()
		expect(isTracked(vetoed)).toBe(false)
		await h.report()
		h.uninstall()
		expect(calls).toEqual([
			'setup:function',
			'request:GET /api/products/:id',
			'response:200',
			'body',
			'data',
			'track:GET /api/products/:id',
			'read:price:direct',
			'read:price.currency:direct',
			'request:GET /api/products/:id',
			'response:200',
			'batch',
			'teardown',
		])
	})

	it('isolates throwing plugins', async () => {
		const errors: unknown[] = []
		h = setup({
			apis: api(),
			baseUrl: server.origin,
			onError: (e) => errors.push(e),
			plugins: [
				{
					name: 'bad',
					transformBody() {
						throw new Error('nope')
					},
				},
			],
		})
		const data = (await (await fetch(`${api()}/products/1`)).json()) as { id: number }
		expect(data.id).toBe(1)
		expect(errors).toHaveLength(1)
	})
})

describe('responses re-wrapped by frameworks', () => {
	// Next.js dedupes server fetches by teeing the body into new Response objects
	// (clone-response.js), so instance-level instrumentation never runs.
	const rewrap = (original: Response): Response => {
		const [a] = original.body!.tee()
		const copy = new Response(a, { status: original.status, headers: original.headers })
		Object.defineProperty(copy, 'url', { value: original.url, configurable: true, enumerable: true })
		return copy
	}

	it('tracks a fenced response whose body was teed into a new Response', async () => {
		h = setup({ apis: `${server.origin}/api`, baseUrl: server.origin })
		const res = rewrap(await fetch(`${server.origin}/api/products/5`, { method: 'POST' }))
		const data = (await res.json()) as { name: string }
		void data.name
		const r = await h.report()
		expect(r['POST /api/products/:id']?.paths.name).toMatchObject({ direct: 1 })
	})

	it('tracks text() + JSON.parse on a re-wrapped response (supabase-js / postgrest-js)', async () => {
		h = setup({ apis: `${server.origin}/api`, baseUrl: server.origin })
		const res = rewrap(await fetch(`${server.origin}/api/products/5`))
		const data = JSON.parse(await res.text()) as { slug: string }
		void data.slug
		const r = await h.report()
		expect(r['GET /api/products/:id']?.paths.slug).toMatchObject({ direct: 1 })
	})

	it('leaves constructed and unfenced responses alone', async () => {
		h = setup({ apis: `${server.origin}/api`, baseUrl: server.origin })
		const made = await new Response('{"a":1}', { headers: { 'content-type': 'application/json' } }).json()
		expect(isTracked(made)).toBe(false)
		const other = rewrap(await fetch(`${server.origin}/other/thing`))
		expect(isTracked(await other.json())).toBe(false)
	})

	it('restores Response.prototype on uninstall', async () => {
		const nativeJson = Response.prototype.json
		const nativeText = Response.prototype.text
		h = setup({ apis: `${server.origin}/api`, baseUrl: server.origin })
		expect(Response.prototype.json).not.toBe(nativeJson)
		h.uninstall()
		expect(Response.prototype.json).toBe(nativeJson)
		expect(Response.prototype.text).toBe(nativeText)
	})
})

describe('sampling and vetoes with re-wrapped responses', () => {
	it('never re-rolls sampling for a response the wrapper declined', async () => {
		h = setup({ apis: `${server.origin}/api`, baseUrl: server.origin, responseSampleRate: 0 })
		const res = await fetch(`${server.origin}/api/products/5`)
		const [a] = res.body!.tee()
		const copy = new Response(a, { status: res.status, headers: res.headers })
		Object.defineProperty(copy, 'url', { value: res.url })
		expect(isTracked(await copy.json())).toBe(false)
		expect(await h.report()).toEqual({})
	})
})

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { isTracked } from '../src/index'
import { startFilteringServer } from './filter-server'
import { type Harness, product, readPaths, setup } from './helpers'

let server: Awaited<ReturnType<typeof startFilteringServer>>
let h: Harness
beforeAll(async () => {
	server = await startFilteringServer()
})
afterAll(() => server.close())
afterEach(() => h?.uninstall())

const api = () => `${server.origin}/api`
const ENDPOINT = 'GET /api/products/:id'
const restored = (id: number) => ({
	...product(id),
	description: '',
	vendor: { ...product(id).vendor, internalCode: '' },
})

describe('responses filtered by the edge proxy', () => {
	it('come back with placeholders, so the app sees the shape it always did (Response#json)', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		const res = await fetch(`${api()}/products/3`)
		const data = (await res.json()) as ReturnType<typeof product>
		expect(isTracked(data)).toBe(true)
		expect(JSON.parse(JSON.stringify(data))).toEqual(restored(3))
		expect(data.description).toBe('')
	})

	it('count reads of a placeholder as reads, which is how the dashboard spots a removed field in use', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		const data = (await (await fetch(`${api()}/products/3`)).json()) as ReturnType<typeof product>
		void data.name
		void data.description
		const r = (await h.report())[ENDPOINT]!
		expect(readPaths(r)).toEqual(['description', 'name'])
		expect(r.paths.description?.present).toBe(1) // inventoried from the restored value, not the filtered text
		expect(r.paths['vendor.internalCode']?.present).toBe(1)
	})

	it('are restored on the Response#text + JSON.parse path too (ky, hand-rolled clients)', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		const text = await (await fetch(`${api()}/products/4`)).text()
		expect(JSON.parse(text)).toEqual(restored(4))
	})

	it('are restored even when sampling skips tracking them', async () => {
		h = setup({ apis: api(), responseSampleRate: 0 })
		const data = await (await fetch(`${api()}/products/5`)).json()
		expect(isTracked(data)).toBe(false)
		expect(data).toEqual(restored(5))
		expect(await h.report()).toEqual({})
	})

	it('are restored even when a plugin vetoes tracking, and skip body plugins', async () => {
		const transformBody = vi.fn((body: string) => body)
		h = setup({ apis: api(), plugins: [{ name: 'veto', onResponse: () => false, transformBody }] })
		const data = await (await fetch(`${api()}/products/6`)).json()
		expect(data).toEqual(restored(6))
		expect(transformBody).not.toHaveBeenCalled()
	})

	it("are passed on unchanged, with an error, when they don't verify", async () => {
		const onError = vi.fn()
		h = setup({ apis: api(), onError })
		const data = (await (await fetch(`${api()}/forged/products/7`)).json()) as Record<
			string,
			unknown
		>
		expect(data).not.toHaveProperty('description')
		expect(onError).toHaveBeenCalledWith(
			expect.objectContaining({ message: expect.stringMatching(/didn't verify/) }),
			'filter',
		)
	})

	it('leave responses from addresses outside `apis` alone', async () => {
		h = setup({ apis: `${server.origin}/elsewhere` })
		const data = await (await fetch(`${api()}/products/8`)).json()
		expect(data).not.toHaveProperty('description')
		expect(isTracked(data)).toBe(false)
	})
})

describe('asking for filtered responses (the Accept token)', () => {
	const TOKEN = 'application/vnd.proxy-analytics.filter+json;q=0'
	const accept = async (init?: RequestInit, input: string | Request = `${api()}/accept`) =>
		((await (await fetch(input, init)).json()) as { accept: string | null }).accept

	it('adds the token to GETs to your apis, after the default Accept', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		expect(await accept()).toBe(`*/*, ${TOKEN}`)
	})

	it("keeps the app's own Accept, in every form fetch takes headers", async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		expect(await accept({ headers: { Accept: 'application/json' } })).toBe(
			`application/json, ${TOKEN}`,
		)
		expect(await accept({ headers: [['accept', 'application/json']] })).toBe(
			`application/json, ${TOKEN}`,
		)
		expect(await accept({ headers: new Headers({ accept: 'text/plain' }) })).toBe(
			`text/plain, ${TOKEN}`,
		)
		const request = new Request(`${api()}/accept`, { headers: { accept: 'application/json' } })
		expect(await accept(undefined, request)).toBe(`application/json, ${TOKEN}`)
	})

	it('never adds it twice, or past the 128 bytes browsers allow without a preflight', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		expect(await accept({ headers: { accept: `application/json, ${TOKEN}` } })).toBe(
			`application/json, ${TOKEN}`,
		)
		const long = `application/json, ${'text/x-long-type-name, '.repeat(4)}*/*`
		expect(await accept({ headers: { accept: long } })).toBe(long)
	})

	it('leaves other methods, other addresses, and allowFiltering: false alone', async () => {
		h = setup({ apis: api(), baseUrl: server.origin })
		expect(await accept({ method: 'POST', body: '{}' })).not.toContain(TOKEN)
		h.uninstall()
		h = setup({ apis: `${server.origin}/elsewhere` })
		expect(await accept()).not.toContain(TOKEN)
		h.uninstall()
		h = setup({ apis: api(), allowFiltering: false })
		expect(await accept()).not.toContain(TOKEN)
	})

	it('runs after plugins, so a plugin-set Accept keeps the token too', async () => {
		h = setup({
			apis: api(),
			plugins: [
				{ name: 'accept', onRequest: (e) => e.setHeader('accept', 'application/hal+json') },
			],
		})
		expect(await accept()).toBe(`application/hal+json, ${TOKEN}`)
	})
})

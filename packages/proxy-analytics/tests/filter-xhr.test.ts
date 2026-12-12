// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { startFilteringServer } from './filter-server'
import { type Harness, product, setup } from './helpers'

let server: Awaited<ReturnType<typeof startFilteringServer>>
let h: Harness
beforeAll(async () => {
	server = await startFilteringServer()
})
afterAll(() => server.close())
afterEach(() => h?.uninstall())

const get = (url: string, responseType: XMLHttpRequestResponseType = ''): Promise<XMLHttpRequest> =>
	new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest()
		xhr.open('GET', url)
		xhr.responseType = responseType
		xhr.addEventListener('loadend', () => resolve(xhr))
		xhr.addEventListener('error', reject)
		xhr.send()
	})

describe('filtered responses over XMLHttpRequest (axios)', () => {
	it('restores placeholders for responseText + JSON.parse', async () => {
		h = setup({ apis: `${server.origin}/api` })
		const xhr = await get(`${server.origin}/api/products/2`)
		expect(JSON.parse(xhr.responseText)).toMatchObject({
			description: '',
			vendor: { internalCode: '' },
		})
	})

	it("restores placeholders for responseType 'json'", async () => {
		h = setup({ apis: `${server.origin}/api` })
		const xhr = await get(`${server.origin}/api/products/2`, 'json')
		expect(JSON.parse(JSON.stringify(xhr.response))).toEqual({
			...product(2),
			description: '',
			vendor: { ...product(2).vendor, internalCode: '' },
		})
	})

	it('needs the header exposed: cross-origin, an unexposed x-pa-filter is invisible to the page', async () => {
		h = setup({ apis: `${server.origin}/api` })
		const xhr = await get(`${server.origin}/api/hidden/products/2`)
		expect(xhr.getResponseHeader('x-pa-filter')).toBeNull()
		expect(JSON.parse(xhr.responseText)).not.toHaveProperty('description')
	})
})

describe('XHR header lookups', () => {
	it("never call getResponseHeader, so browsers don't log errors for unexposed headers", async () => {
		h = setup({ apis: `${server.origin}/api` })
		const spy = vi.spyOn(XMLHttpRequest.prototype, 'getResponseHeader')
		const xhr = await get(`${server.origin}/api/hidden/products/2`)
		void xhr.responseText
		expect(spy).not.toHaveBeenCalled()
		spy.mockRestore()
	})
})

describe('asking for filtered responses over XHR', () => {
	const TOKEN = 'application/vnd.proxy-analytics.filter+json;v=1;q=0'
	const acceptOf = (setup?: (xhr: XMLHttpRequest) => void): Promise<string | null> =>
		new Promise((resolve, reject) => {
			const xhr = new XMLHttpRequest()
			xhr.open('GET', `${server.origin}/api/accept`)
			setup?.(xhr)
			xhr.addEventListener('loadend', () =>
				resolve((JSON.parse(xhr.responseText) as { accept: string | null }).accept),
			)
			xhr.addEventListener('error', reject)
			xhr.send()
		})

	it('adds the token after the default, or after what the app set (axios sets its own)', async () => {
		h = setup({ apis: `${server.origin}/api` })
		expect(await acceptOf()).toBe(`*/*, ${TOKEN}`)
		expect(
			await acceptOf((x) => x.setRequestHeader('Accept', 'application/json, text/plain, */*')),
		).toBe(`application/json, text/plain, */*, ${TOKEN}`)
	})

	it('causes no CORS preflight (Accept stays a safelisted header)', async () => {
		h = setup({ apis: `${server.origin}/api` })
		server.preflights.length = 0
		await acceptOf()
		await acceptOf((x) => x.setRequestHeader('Accept', 'application/json'))
		expect(server.preflights).toEqual([])
	})

	it('is left off with allowFiltering: false', async () => {
		h = setup({ apis: `${server.origin}/api`, allowFiltering: false })
		expect(await acceptOf()).not.toContain(TOKEN)
	})
})

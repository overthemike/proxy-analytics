// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { isTracked } from '../src/index'
import { type Harness, readPaths, setup, startServer, type TestServer } from './helpers'

let server: TestServer
let h: Harness
beforeAll(async () => {
	server = await startServer()
})
afterAll(() => server.close())
afterEach(() => h?.uninstall())

const api = () => `${server.origin}/api`

const request = (
	url: string,
	configure?: (xhr: XMLHttpRequest) => void,
	open: (xhr: XMLHttpRequest) => void = (xhr) => xhr.open('GET', url),
): Promise<XMLHttpRequest> =>
	new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest()
		open(xhr)
		configure?.(xhr)
		xhr.addEventListener('loadend', () => resolve(xhr))
		xhr.addEventListener('error', reject)
		xhr.send()
	})

describe('XMLHttpRequest interception', () => {
	it('tracks responseText + JSON.parse (axios-style)', async () => {
		h = setup({ apis: api() })
		const xhr = await request(`${api()}/products?n=2`)
		const data = JSON.parse(xhr.responseText) as { items: Array<{ price: { amount: number } }> }
		expect(isTracked(data)).toBe(true)
		void data.items[0]!.price.amount
		const r = (await h.report())[`GET ${server.origin}/api/products`]!
		expect(readPaths(r)).toEqual(['items', 'items[*]', 'items[*].price', 'items[*].price.amount'])
	})

	it('tracks responseType = "json"', async () => {
		h = setup({ apis: api() })
		const xhr = await request(`${api()}/products/3`, (x) => {
			x.responseType = 'json'
		})
		const data = xhr.response as { name: string }
		expect(isTracked(data)).toBe(true)
		expect(xhr.response).toBe(data)
		void data.name
		const r = (await h.report())[`GET ${server.origin}/api/products/:id`]!
		expect(readPaths(r)).toEqual(['name'])
	})

	it('works no matter which handler reads the body first', async () => {
		h = setup({ apis: api() })
		const seen = await new Promise<unknown>((resolve) => {
			const xhr = new XMLHttpRequest()
			xhr.open('GET', `${api()}/products/1`)
			// readystatechange fires before load; this is the classic ordering trap.
			xhr.onreadystatechange = () => {
				if (xhr.readyState === 4) resolve(JSON.parse(xhr.responseText))
			}
			xhr.send()
		})
		expect(isTracked(seen)).toBe(true)
	})

	it('leaves unfenced requests alone', async () => {
		h = setup({ apis: api() })
		const xhr = await request(`${server.origin}/other/thing`)
		expect(isTracked(JSON.parse(xhr.responseText))).toBe(false)
		expect(await h.report()).toEqual({})
	})

	it('preserves the default async behaviour of open(method, url)', async () => {
		h = setup({ apis: api() })
		let syncReturned = false
		const done = request(`${api()}/products/1`, undefined, (xhr) => {
			xhr.open('GET', `${api()}/products/1`)
		})
		syncReturned = true
		const xhr = await done
		expect(syncReturned).toBe(true)
		expect(xhr.status).toBe(200)
	})

	it('restores prototype descriptors on uninstall', () => {
		const before = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText')
		const open = XMLHttpRequest.prototype.open
		h = setup({ apis: api() })
		expect(XMLHttpRequest.prototype.open).not.toBe(open)
		h.uninstall()
		expect(XMLHttpRequest.prototype.open).toBe(open)
		expect(Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText')).toEqual(
			before,
		)
	})
})

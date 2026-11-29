import { describe, expect, it } from 'vitest'
import { createFence } from '../src/fence'

const base = 'https://shop.test/products'

describe('fence', () => {
	it('requires apis', () => {
		expect(() => createFence({ apis: [], baseUrl: base })).toThrow(/apis.*required/)
	})

	it('matches relative roots on the page origin at segment boundaries', () => {
		const f = createFence({ apis: '/api', baseUrl: base })
		expect(f('/api', 'GET')).toBeDefined()
		expect(f('/api/products?x=1', 'GET')).toBeDefined()
		expect(f('https://shop.test/api/x', 'GET')).toBeDefined()
		expect(f('/apiary', 'GET')).toBeUndefined()
		expect(f('https://other.test/api/x', 'GET')).toBeUndefined()
		expect(f('https://www.google-analytics.com/g/collect', 'POST')).toBeUndefined()
	})

	it('matches absolute roots on other origins', () => {
		const f = createFence({ apis: ['https://api.shop.test/v2'], baseUrl: base })
		expect(f('https://api.shop.test/v2/items', 'GET')).toBeDefined()
		expect(f('https://api.shop.test/v1/items', 'GET')).toBeUndefined()
	})

	it('supports same-origin, RegExp and functions', () => {
		expect(createFence({ apis: 'same-origin', baseUrl: base })('/anything', 'GET')).toBeDefined()
		expect(createFence({ apis: /\/graph$/, baseUrl: base })('/x/graph', 'POST')).toBeDefined()
		const f = createFence({
			apis: (url, method) => method === 'GET' && url.pathname.startsWith('/q'),
			baseUrl: base,
		})
		expect(f('/q/1', 'GET')).toBeDefined()
		expect(f('/q/1', 'POST')).toBeUndefined()
	})

	it('ignores child paths, wildcards and method-specific patterns', () => {
		const f = createFence({
			apis: '/api',
			ignore: ['/api/auth', '/api/products/*/reviews', 'POST /api/upload'],
			baseUrl: base,
		})
		expect(f('/api/auth', 'GET')).toBeUndefined()
		expect(f('/api/auth/me', 'GET')).toBeUndefined()
		expect(f('/api/authors', 'GET')).toBeDefined()
		expect(f('/api/products/9/reviews', 'GET')).toBeUndefined()
		expect(f('/api/products/9/reviews/2', 'GET')).toBeUndefined()
		expect(f('/api/products/9', 'GET')).toBeDefined()
		expect(f('/api/upload', 'POST')).toBeUndefined()
		expect(f('/api/upload', 'GET')).toBeDefined()
	})

	it('builds endpoint keys with id segments collapsed and query dropped', () => {
		const f = createFence({ apis: ['/api', 'https://api.other.test'], baseUrl: base })
		expect(f('/api/products/123?ref=home', 'GET')?.endpoint).toBe('GET /api/products/:id')
		expect(f('/api/users/0b1f8e9a-58c1-4d2e-9f33-6a3c8f1d2e4b/orders', 'GET')?.endpoint).toBe(
			'GET /api/users/:id/orders',
		)
		expect(f('https://api.other.test/things/5', 'GET')?.endpoint).toBe(
			'GET https://api.other.test/things/:id',
		)
	})

	it('accepts a custom endpoint key', () => {
		const f = createFence({
			apis: '/api',
			baseUrl: base,
			endpointKey: ({ method, url }) => `${method} ${url.pathname}${url.search}`,
		})
		expect(f('/api/search?q=shoes', 'GET')?.endpoint).toBe('GET /api/search?q=shoes')
	})
})

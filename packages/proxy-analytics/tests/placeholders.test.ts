import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Batch, RemovedField } from '../src/index'
import { TYPE_BIT } from '../src/tracker/paths'
import { LIST_REMOVED, startFilteringServer } from './filter-server'
import { type Harness, product, type productList, readPaths, setup } from './helpers'

let server: Awaited<ReturnType<typeof startFilteringServer>>
let h: Harness
beforeAll(async () => {
	server = await startFilteringServer()
})
afterAll(() => server.close())
afterEach(() => h?.uninstall())

const api = () => `${server.origin}/api`
type Product = ReturnType<typeof product>
type Listing = ReturnType<typeof productList>

describe('the placeholder option', () => {
	it('replaces the default for the fields it returns a value for; undefined keeps the default', async () => {
		h = setup({
			apis: api(),
			baseUrl: server.origin,
			placeholder: ({ path }) => (path === 'description' ? 'N/A' : undefined),
		})
		const data = (await (await fetch(`${api()}/products/3`)).json()) as Product
		expect(JSON.parse(JSON.stringify(data))).toEqual({
			...product(3),
			description: 'N/A',
			vendor: { ...product(3).vendor, internalCode: '' },
		})
	})

	it('is called once per removed field, with its endpoint, path, type and URL, and fills every list item', async () => {
		const seen: RemovedField[] = []
		h = setup({
			apis: api(),
			baseUrl: server.origin,
			placeholder: (field) => {
				seen.push(field)
				return field.type === 'number' ? -1 : field.type === 'null' ? 'none' : undefined
			},
		})
		const data = (await (await fetch(`${api()}/listing`)).json()) as Listing
		expect(seen.map((f) => [f.endpoint, f.path, f.type]).sort()).toEqual(
			[
				['GET /api/listing', 'items[*].description', 'string'],
				['GET /api/listing', 'items[*].price.amount', 'number'],
				['GET /api/listing', 'items[*].price.compareAt', 'null'],
				['GET /api/listing', 'page', 'number'],
			].sort(),
		)
		expect(seen.length).toBe(LIST_REMOVED.length) // not once per item
		expect(seen[0]!.url?.pathname).toBe('/api/listing')
		expect(data.page).toBe(-1)
		expect(data.items.map((i) => [i.description, i.price.amount, i.price.compareAt])).toEqual([
			['', -1, 'none'],
			['', -1, 'none'],
			['', -1, 'none'],
		])
	})

	it("counts reads of custom placeholders, and reports the removed field's own type to the dashboard", async () => {
		h = setup({
			apis: api(),
			baseUrl: server.origin,
			placeholder: ({ path }) => (path === 'items[*].price.amount' ? '0' : undefined),
		})
		const data = (await (await fetch(`${api()}/listing`)).json()) as Listing
		expect(data.items[0]!.price.amount).toBe('0')
		const r = (await h.report())['GET /api/listing']!
		expect(readPaths(r)).toContain('items[*].price.amount')
		// "0" is a string, but the field is a number in the API: that's what the dashboard sees.
		expect(r.paths['items[*].price.amount']?.types).toBe(TYPE_BIT.number)
		expect(r.paths['items[*].price.amount']?.present).toBe(1)
		// The dashboard also learns that the app put its own placeholder there, and of which type.
		expect(r.paths['items[*].price.amount']?.placeholders).toEqual([1, TYPE_BIT.string])
		expect(r.paths['items[*].description']?.placeholders).toEqual([0, 0]) // default placeholder
	})

	it('gives every place its own copy of an object or array placeholder', async () => {
		const shared = { text: 'removed' }
		h = setup({
			apis: api(),
			baseUrl: server.origin,
			placeholder: ({ path }) => (path === 'items[*].description' ? shared : undefined),
		})
		const data = (await (await fetch(`${api()}/listing`)).json()) as unknown as {
			items: Array<{ description: { text: string } }>
		}
		data.items[0]!.description.text = 'changed by the app'
		expect(data.items[1]!.description.text).toBe('removed')
		expect(shared.text).toBe('removed')
		// An object placeholder for a string is inventoried as the string it replaced: nothing
		// nested is reported as present (the app's own read of .text is still a read).
		const r = (await h.report())['GET /api/listing']!
		expect(r.paths['items[*].description']?.types).toBe(TYPE_BIT.string)
		expect(r.paths['items[*].description.text']?.present ?? 0).toBe(0)
	})

	it('keeps the default, and reports, when the function throws or returns something that is not JSON', async () => {
		const onError = vi.fn()
		h = setup({
			apis: api(),
			baseUrl: server.origin,
			onError,
			placeholder: ({ path }) => {
				if (path === 'description') throw new Error('boom')
				if (path === 'vendor.internalCode') return () => 'nope'
				return undefined
			},
		})
		const data = (await (await fetch(`${api()}/products/4`)).json()) as Product
		expect(data.description).toBe('')
		expect(data.vendor.internalCode).toBe('')
		expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }), 'filter')
		expect(onError).toHaveBeenCalledWith(
			expect.objectContaining({
				message: expect.stringMatching(/vendor\.internalCode must be a JSON value/),
			}),
			'filter',
		)
	})

	it('applies to responses that are restored but not tracked (sampling, plugin vetoes)', async () => {
		h = setup({
			apis: api(),
			baseUrl: server.origin,
			responseSampleRate: 0,
			placeholder: () => 'x',
		})
		const data = (await (await fetch(`${api()}/products/5`)).json()) as Product
		expect([data.description, data.vendor.internalCode]).toEqual(['x', 'x'])
	})
	it('reports which fields got custom placeholders, never their values, and nothing without the option', async () => {
		const sent: string[] = []
		const spy = {
			name: 'spy',
			onBatch: (b: Batch) => {
				sent.push(JSON.stringify(b))
				return b
			},
		}
		h = setup({
			apis: api(),
			baseUrl: server.origin,
			plugins: [spy],
			placeholder: ({ path }) =>
				path === 'description' ? { note: 'secret-ish value' } : undefined,
		})
		await (await fetch(`${api()}/products/8`)).json()
		await (await fetch(`${api()}/products/9`)).json()
		const r = (await h.report())['GET /api/products/:id']!
		expect(r.paths.description?.placeholders).toEqual([2, TYPE_BIT.object])
		expect(r.paths['vendor.internalCode']?.placeholders).toEqual([0, 0])
		expect(sent.join('')).toContain('"placeholders"')
		expect(sent.join('')).not.toContain('secret-ish')
		h.uninstall()

		sent.length = 0
		h = setup({ apis: api(), baseUrl: server.origin, plugins: [spy] })
		await (await fetch(`${api()}/products/10`)).json()
		await h.report()
		expect(sent.join('')).not.toContain('placeholders')
	})
})

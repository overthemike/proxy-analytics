import { runInNewContext } from 'node:vm'
import { filter } from '@proxy-analytics/protocol'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_KEYS_PER_OBJECT } from '../src/constants'
import { wireSizes } from '../src/resource-timing'
import {
	DEFAULT_DYNAMIC_KEYS,
	inventoryPaths,
	leafChars,
	type PathConfig,
	TYPE_BIT,
} from '../src/tracker/paths'
import {
	createMainInventory,
	type InventorySnapshot,
	type OfferInfo,
	record,
} from '../src/transport/inventory'
import { createWorkerInventory } from '../src/transport/worker-inventory'
import type { FromWorker, ToWorker } from '../src/worker/protocol'
import { WORKER_SOURCE } from '../src/worker/source.generated'
import { startFilteringServer } from './filter-server'
import { type Harness, product, productList, setup, startServer, type TestServer } from './helpers'

const config: PathConfig = {
	dynamicKeys: DEFAULT_DYNAMIC_KEYS,
	maxKeysPerObject: DEFAULT_MAX_KEYS_PER_OBJECT,
	maxDepth: DEFAULT_MAX_DEPTH,
}
const facts = (data: unknown, maxArrayItems = 100) =>
	Object.fromEntries(inventoryPaths(data, config, maxArrayItems, true).sizes!)

describe('raw size facts', () => {
	it('count JSON characters of childless values exactly', () => {
		for (const v of ['', 'abc', 0, 7, -7, 12345, -0.5, 3.14159, 1e21, true, false, null])
			expect(leafChars(v), String(v)).toBe(JSON.stringify(v).length)
		expect(leafChars(Number.NaN)).toBe(4) // serialized as null
	})

	it('record occurrences, characters and extras per path, without modelling anything', () => {
		const data = {
			a: 'xy',
			b: [1, 22],
			c: {},
			d: [],
			e: { '123': 'v', '4567': 'w' },
			f: [{ g: true }, { g: false }],
		}
		expect(facts(data)).toEqual({
			a: [1, 4, 0], // "xy"
			b: [1, 0, 0], // an array with children: its own text isn't counted
			'b[*]': [2, 3, 2], // 1 and 22; 2 elements present
			c: [1, 2, 0], // {}
			d: [1, 2, 0], // []
			e: [1, 0, 0],
			'e.{*}': [2, 6, 11], // "v", "w"; keys "123" and "4567" with quotes
			f: [1, 0, 0],
			'f[*]': [2, 0, 2],
			'f[*].g': [2, 9, 0], // true, false
		})
	})

	it('count walked elements apart from present ones when arrays are cut off', () => {
		const list = productList(40)
		const f = facts(list, 10)
		expect(f['items[*]']).toEqual([10, 0, 40])
		expect(f['items[*].description']![0]).toBe(10) // only walked elements have facts
	})

	it('record the JSON types seen at each path, combined', () => {
		const found = inventoryPaths(
			{
				items: [
					{ price: 1, note: 'a' },
					{ price: '2', note: null },
				],
				meta: {},
			},
			config,
			100,
			false, // types are part of the shape: collected without size facts too
		)
		const { string, number, null: nul, object, array } = TYPE_BIT
		expect(Object.fromEntries(found.types)).toEqual({
			items: array,
			'items[*]': object,
			'items[*].price': number | string,
			'items[*].note': string | nul,
			meta: object,
		})
	})

	it('collapse keys past maxKeysPerObject and keep their lengths', () => {
		const wide = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, i]))
		const f = inventoryPaths(wide, config, 100, true).sizes!
		const overflow = f.get('{*}')!
		expect(overflow[0]).toBe(300 - DEFAULT_MAX_KEYS_PER_OBJECT)
		const expected = Object.keys(wide)
			.slice(DEFAULT_MAX_KEYS_PER_OBJECT)
			.reduce((s, k) => s + k.length + 2, 0)
		expect(overflow[2]).toBe(expected)
	})

	it('cost nothing extra when not measuring', () => {
		const found = inventoryPaths(productList(3), config, 100, false)
		expect(found.sizes).toBeUndefined()
		expect(found.paths.has('items[*].vendor.internalCode')).toBe(true)
	})
})

describe('the inventory keeps size facts and counters', () => {
	const info = (over: Partial<OfferInfo> = {}): OfferInfo => ({
		filtered: false,
		measure: true,
		bodyLength: undefined,
		wire: undefined,
		...over,
	})
	const walk = (data: unknown) => inventoryPaths(data, config, 100, true)

	it('sums facts over responses, with body length and Resource Timing when known', () => {
		const snap: InventorySnapshot = new Map()
		const body = product(1)
		const text = JSON.stringify(body)
		record(snap, 'GET /p', walk(body), info({ bodyLength: text.length, wire: [120, text.length] }))
		record(snap, 'GET /p', walk(body), info()) // no text (browser-parsed JSON)
		const e = snap.get('GET /p')!
		expect(e.inventoried).toBe(2)
		// [measured, bodies, bodyChars, timed, encoded, decoded, filtered, filteredChars]
		expect(e.totals).toEqual([2, 1, text.length, 1, 120, text.length, 0, 0])
		expect(e.sizes.get('description')).toEqual([2, 2 * JSON.stringify(body.description).length, 0])
	})

	it("doesn't measure filtered responses, but keeps their length as received", () => {
		const snap: InventorySnapshot = new Map()
		record(
			snap,
			'GET /p',
			walk(product(1)),
			info({ filtered: true, measure: false, bodyLength: 300 }),
		)
		const e = snap.get('GET /p')!
		expect(e.totals).toEqual([0, 0, 0, 0, 0, 0, 1, 300])
		expect(e.sizes.size).toBe(0)
	})

	it('gets the same facts from the worker as from the main thread', async () => {
		const fakeWorker = () => {
			const events = new EventTarget()
			const scope: {
				onmessage: ((e: { data: ToWorker }) => void) | null
				postMessage: (m: FromWorker) => void
			} = {
				onmessage: null,
				postMessage: (m) =>
					queueMicrotask(() =>
						events.dispatchEvent(new MessageEvent('message', { data: structuredClone(m) })),
					),
			}
			runInNewContext(WORKER_SOURCE, scope)
			return {
				postMessage: (m: ToWorker) =>
					queueMicrotask(() => scope.onmessage?.({ data: structuredClone(m) })),
				addEventListener: events.addEventListener.bind(events),
				removeEventListener: events.removeEventListener.bind(events),
				terminate() {},
			} as unknown as Worker
		}
		const list = productList(150) // past maxArrayItems
		const text = JSON.stringify(list)
		const main = createMainInventory(config, 100, (v) => v)
		const worker = createWorkerInventory(
			fakeWorker,
			config,
			100,
			createMainInventory(config, 100, (v) => v),
			() => {},
		)!
		const i = info({ bodyLength: text.length })
		main.offer('GET /l', text, list, i)
		worker.offer('GET /l', text, list, i)
		const [a, b] = [(await main.drain()).get('GET /l')!, (await worker.drain()).get('GET /l')!]
		expect(b.totals).toEqual(a.totals)
		expect(Object.fromEntries(b.sizes)).toEqual(Object.fromEntries(a.sizes))
		expect(Object.fromEntries(b.types)).toEqual(Object.fromEntries(a.types))
		worker.dispose()
	})
})

describe('size facts in batches', () => {
	let server: TestServer
	let h: Harness
	beforeAll(async () => {
		server = await startServer()
	})
	afterAll(() => server.close())
	afterEach(() => h?.uninstall())

	it('sends body length and per-path facts for a fetched response', async () => {
		h = setup({ apis: `${server.origin}/api`, baseUrl: server.origin })
		const res = await fetch(`${server.origin}/api/products?n=3`)
		const text = await res.clone().text()
		await res.json()
		const r = (await h.report())['GET /api/products']!
		expect(r.sized).toBe(1)
		expect(r.body).toEqual([1, text.length])
		const list = JSON.parse(text) as ReturnType<typeof productList>
		const chars = list.items.reduce((s, p) => s + JSON.stringify(p.description).length, 0)
		expect(r.paths['items[*].description']!.size).toEqual([3, chars, 0])
		expect(r.paths['items[*]']!.size).toEqual([3, 0, 3])
		expect(r.paths['items[*].price.compareAt']!.types).toBe(TYPE_BIT.null)
		expect(r.paths['items[*].tags']!.types).toBe(TYPE_BIT.array)
	})

	it('sends nothing about sizes with inventory.sizes off', async () => {
		h = setup({ apis: `${server.origin}/api`, baseUrl: server.origin, inventory: { sizes: false } })
		await (await fetch(`${server.origin}/api/products/1`)).json()
		const r = (await h.report())['GET /api/products/:id']!
		expect(r.inventoried).toBe(1)
		expect(r.sized).toBe(0)
		expect(r.body).toEqual([0, 0])
		expect(r.paths.name!.types).toBe(TYPE_BIT.string) // types still come with the inventory
		expect(Object.values(r.paths).every((p) => p.size[0] === 0)).toBe(true)
	})

	it('reports filtered responses by their length as received, without measuring placeholders', async () => {
		const edge = await startFilteringServer()
		try {
			h = setup({ apis: `${edge.origin}/api`, baseUrl: edge.origin })
			const res = await fetch(`${edge.origin}/api/products/1`)
			const text = await res.clone().text()
			await res.json()
			const r = (await h.report())['GET /api/products/:id']!
			expect(r.inventoried).toBe(1)
			expect(r.sized).toBe(0)
			expect(r.filtered).toEqual([1, text.length])
			expect(text.length).toBe(
				JSON.stringify(filter(product(1), ['description', 'vendor.internalCode']).value).length,
			)
		} finally {
			await edge.close()
		}
	})
})

describe('Resource Timing sizes', () => {
	const url = new URL('https://api.example.com/products')
	const stub = (entries: object[], now = 10_000) =>
		vi.stubGlobal('performance', { now: () => now, getEntriesByName: () => entries })
	afterEach(() => vi.unstubAllGlobals())

	it('reads the latest entry for the URL', () => {
		stub([
			{ encodedBodySize: 1, decodedBodySize: 2, responseEnd: 9_000 },
			{ encodedBodySize: 800, decodedBodySize: 4_000, responseEnd: 9_900 },
		])
		expect(wireSizes(url)).toEqual([800, 4_000])
	})

	it('ignores zeros (cross-origin without Timing-Allow-Origin) and stale entries', () => {
		stub([{ encodedBodySize: 0, decodedBodySize: 0, responseEnd: 9_900 }])
		expect(wireSizes(url)).toBeUndefined()
		stub([{ encodedBodySize: 800, decodedBodySize: 4_000, responseEnd: 1_000 }])
		expect(wireSizes(url)).toBeUndefined()
		stub([])
		expect(wireSizes(url)).toBeUndefined()
		expect(wireSizes(undefined)).toBeUndefined()
	})
})

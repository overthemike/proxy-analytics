import { afterEach, describe, expect, it } from 'vitest'
import { isTracked, unwrap } from '../src/index'
import { directPaths, type Harness, productList, readPaths, setup, tick } from './helpers'

const E = 'GET /api/products'
let h: Harness

const start = () => {
	h = setup({ apis: 'http://x.test/api' })
	return h
}
afterEach(() => h?.uninstall())

describe('tracker', () => {
	it('records only the properties that are read', async () => {
		start()
		const data = h.analytics.track(productList(3), { endpoint: E })
		for (const item of data.items) {
			void item.name
			void item.price.amount
		}
		const r = (await h.report())[E]!
		expect(r.responses).toBe(1)
		expect(readPaths(r)).toEqual([
			'items',
			'items[*]',
			'items[*].name',
			'items[*].price',
			'items[*].price.amount',
		])
	})

	it('counts each path once per response, not once per read', async () => {
		start()
		const a = h.analytics.track(productList(50), { endpoint: E })
		const b = h.analytics.track(productList(50), { endpoint: E })
		for (let i = 0; i < 3; i++) for (const item of a.items) void item.name
		void b.items[0]!.name
		const r = (await h.report())[E]!
		expect(r.responses).toBe(2)
		expect(r.paths['items[*].name']).toMatchObject({ any: 2, direct: 2 })
	})

	it('reports inventory so unread fields are visible', async () => {
		start()
		const data = h.analytics.track(productList(2), { endpoint: E })
		void data.total
		const r = (await h.report())[E]!
		expect(r.inventoried).toBe(1)
		expect(r.paths['items[*].vendor.internalCode']).toMatchObject({ present: 1, any: 0 })
		expect(r.paths.total).toMatchObject({ present: 1, any: 1 })
	})

	it('classifies spread, Object.entries and JSON.stringify as bulk reads', async () => {
		start()
		const data = h.analytics.track(productList(1), { endpoint: E })
		const item = data.items[0]!
		const copy = { ...item.price }
		void JSON.stringify(item.vendor)
		void Object.entries(item.rating)
		void copy
		await tick()
		void item.name // after the task: direct
		const r = (await h.report())[E]!
		expect(r.paths['items[*].price.amount']).toMatchObject({ bulk: 1, direct: 0 })
		expect(r.paths['items[*].vendor.internalCode']).toMatchObject({ bulk: 1, direct: 0 })
		expect(r.paths['items[*].rating.count']).toMatchObject({ bulk: 1, direct: 0 })
		expect(r.paths['items[*].name']).toMatchObject({ direct: 1, bulk: 0 })
	})

	it('treats array elements reached during JSON.stringify as part of the walk', async () => {
		start()
		const data = h.analytics.track(productList(2), { endpoint: E })
		void JSON.stringify(data)
		const r = (await h.report())[E]!
		expect(directPaths(r)).toEqual([])
		expect(r.paths['items[*]']).toMatchObject({ bulk: 1 })
	})

	it('counts `in` checks as reads and ignores prototype/symbol lookups', async () => {
		start()
		const data = h.analytics.track({ a: 1, b: { c: 2 } }, { endpoint: E })
		expect('a' in data).toBe(true)
		void data.toString
		void (data as { then?: unknown }).then
		void data.b.constructor
		const r = (await h.report())[E]!
		expect(readPaths(r)).toEqual(['a', 'b'])
	})

	it('collapses id-like keys to {*}', async () => {
		start()
		const data = h.analytics.track(
			{ byId: { '101': { name: 'a' }, '102': { name: 'b' } } },
			{ endpoint: E },
		)
		void data.byId['101']!.name
		void data.byId['102']!.name
		const r = (await h.report())[E]!
		expect(readPaths(r)).toEqual(['byId', 'byId.{*}', 'byId.{*}.name'])
	})

	it('keeps nested objects tracked after their parent is spread', async () => {
		start()
		const data = h.analytics.track(productList(1), { endpoint: E })
		const copy = { ...data.items[0]! }
		await tick()
		void copy.price.amount
		const r = (await h.report())[E]!
		expect(r.paths['items[*].price.amount']).toMatchObject({ direct: 1 })
	})

	it('treats a walk over id-keyed records as bulk', async () => {
		start()
		const data = h.analytics.track({ dist: { '1': 3, '2': 7, '3': 21 } }, { endpoint: E })
		void JSON.stringify(data)
		const r = (await h.report())[E]!
		expect(r.paths['dist.{*}']).toMatchObject({ bulk: 1, direct: 0 })
	})

	it('keeps object identity stable and arrays array-like', () => {
		start()
		const data = h.analytics.track(productList(2), { endpoint: E })
		expect(data.items).toBe(data.items)
		expect(data.items[0]).toBe(data.items[0])
		expect(Array.isArray(data.items)).toBe(true)
		expect(data.items.map((i) => i.id)).toEqual([1, 2])
		expect(data.items.length).toBe(2)
		expect(isTracked(data.items[0])).toBe(true)
	})

	it('survives deep freezing (Immer/RTK auto-freeze) and keeps tracking', async () => {
		start()
		const data = h.analytics.track(productList(1), { endpoint: E })
		const deepFreeze = (o: object) => {
			Object.freeze(o)
			for (const v of Object.values(o)) if (typeof v === 'object' && v !== null) deepFreeze(v)
		}
		deepFreeze(data)
		await tick()
		expect(Object.isFrozen(data)).toBe(true)
		expect(data.items[0]!.price.amount).toBe(10)
		expect(isTracked(data.items[0]!.price)).toBe(true)
		const r = (await h.report())[E]!
		expect(r.paths['items[*].price.amount']).toMatchObject({ direct: 1 })
	})

	it('allows writes and tracks app-added objects', async () => {
		start()
		const data = h.analytics.track({ a: { b: 1 } }, { endpoint: E }) as {
			a: { b: number }
			extra?: { x: number }
		}
		data.a.b = 5
		data.extra = { x: 1 }
		expect(data.a.b).toBe(5)
		expect(data.extra.x).toBe(1)
		const r = (await h.report())[E]!
		expect(readPaths(r)).toContain('extra.x')
	})

	it('unwrap returns raw data, shares untouched subtrees and makes structuredClone work', () => {
		start()
		const raw = productList(2)
		const data = h.analytics.track(raw, { endpoint: E })
		const plain = unwrap(data)
		expect(isTracked(plain)).toBe(false)
		expect(plain).toBe(raw)
		// A container holding proxies is copied only along the proxy path.
		const state = { selected: data.items[0], other: { keep: true } }
		const clean = unwrap(state)
		expect(clean.other).toBe(state.other)
		expect(isTracked(clean.selected)).toBe(false)
		// structuredClone is patched to unwrap automatically.
		expect(structuredClone(state).selected).toEqual(raw.items[0])
	})

	it('unwrap tolerates revoked proxies and foreign objects', () => {
		start()
		const { proxy, revoke } = Proxy.revocable({}, {})
		revoke()
		expect(unwrap({ a: proxy }).a).toBe(proxy)
		expect(isTracked(proxy)).toBe(false)
	})

	it('leaves non-plain objects and primitives alone', () => {
		start()
		const d = new Date()
		expect(h.analytics.track(d, { endpoint: E })).toBe(d)
		expect(h.analytics.track(5, { endpoint: E })).toBe(5)
		const nested = h.analytics.track({ when: d, m: new Map([[1, 2]]) }, { endpoint: E })
		expect(nested.when).toBe(d)
		expect(nested.m.get(1)).toBe(2)
	})
})

describe('copies the tracker cannot see through', () => {
	// Reads made on a copy are invisible. These flows must land in "bulk"
	// (review), never in "never read", or the report would suggest removing
	// fields the app uses.

	it('records structuredClone as a bulk read of the cloned subtree', async () => {
		start()
		const data = h.analytics.track(productList(1), { endpoint: E })
		const copy = structuredClone({ item: data.items[0] })
		void copy.item!.name // invisible to us
		await tick()
		const r = (await h.report())[E]!
		expect(r.paths['items[*].name']).toMatchObject({ any: 1, bulk: 1, direct: 0 })
		expect(r.paths['items[*].vendor.internalCode']).toMatchObject({ any: 1, bulk: 1 })
		expect(r.paths.total?.any ?? 0).toBe(0) // outside the cloned subtree
	})

	it('does not count a bare key listing as a read', async () => {
		start()
		const data = h.analytics.track(productList(1), { endpoint: E })
		void Object.keys(data.items[0]!).length
		await tick()
		const r = (await h.report())[E]!
		expect(r.paths['items[*].name']?.any ?? 0).toBe(0)
	})

	it('treats rest destructuring as targeted reads plus a bulk copy of the rest', async () => {
		start()
		const data = h.analytics.track(productList(1), { endpoint: E })
		const { name, slug, ...rest } = data.items[0]!
		void name
		void slug
		void rest
		await tick()
		const r = (await h.report())[E]!
		expect(r.paths['items[*].name']).toMatchObject({ direct: 1, bulk: 0 })
		expect(r.paths['items[*].slug']).toMatchObject({ direct: 1, bulk: 0 })
		expect(r.paths['items[*].price']).toMatchObject({ bulk: 1, direct: 0 })
		expect(r.paths['items[*].vendor']).toMatchObject({ bulk: 1, direct: 0 })
	})

	it('still treats Object.keys plus a few targeted reads as direct', async () => {
		start()
		const data = h.analytics.track(productList(1), { endpoint: E })
		const item = data.items[0]!
		if (Object.keys(item).includes('name')) void item.name
		await tick()
		const r = (await h.report())[E]!
		expect(r.paths['items[*].name']).toMatchObject({ direct: 1, bulk: 0 })
		expect(r.paths['items[*].slug']?.any ?? 0).toBe(0)
	})
})

describe('deep-equal of old vs new data (SWR, lodash isEqual)', () => {
	// The access pattern of dequal (SWR's compare): enumerate `a`, probe `b` with
	// `in` and `b[key]`, recurse, and list `b`'s keys only at the end.
	const dequal = (a: unknown, b: unknown): boolean => {
		if (a === b) return true
		if (a && b && typeof a === 'object' && typeof b === 'object') {
			const x = a as Record<string, unknown>
			const y = b as Record<string, unknown>
			if (Array.isArray(x)) {
				let len = x.length
				if (len !== (y as unknown as unknown[]).length) return false
				while (len-- && dequal(x[len], y[len]));
				return len === -1
			}
			let n = 0
			for (const k in x) {
				n++
				if (!(k in y) || !dequal(x[k], y[k])) return false
			}
			return Object.keys(y).length === n
		}
		return false
	}

	it('counts the side that is only probed as bulk, not direct', async () => {
		start()
		const old = h.analytics.track(productList(2), { endpoint: E })
		const next = h.analytics.track(productList(2), { endpoint: E })
		expect(dequal(old, next)).toBe(true)
		await tick()
		const r = (await h.report())[E]!
		expect(directPaths(r)).toEqual([])
		expect(r.paths['items[*].vendor.internalCode']).toMatchObject({ any: 2, direct: 0, bulk: 2 })
	})

	it('still counts a component reading a field of the new data as direct', async () => {
		start()
		const old = h.analytics.track(productList(2), { endpoint: E })
		const next = h.analytics.track(productList(2), { endpoint: E })
		dequal(old, next)
		await tick()
		void next.items[0]!.name
		const r = (await h.report())[E]!
		expect(directPaths(r)).toEqual(['items', 'items[*]', 'items[*].name'])
	})

	it('does not swallow a targeted read made while another response is being walked', async () => {
		start()
		const old = h.analytics.track(productList(2), { endpoint: E })
		const next = h.analytics.track(productList(2), { endpoint: E })
		void { ...old } // walk window open on `old` at the root path
		void next.total // same task, same path, only one key: a real read
		await tick()
		const r = (await h.report())[E]!
		expect(r.paths.total).toMatchObject({ direct: 1 })
	})
})

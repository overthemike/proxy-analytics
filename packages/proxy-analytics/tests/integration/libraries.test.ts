/**
 * Behaviour of the tracker inside popular data libraries. These tests double as
 * a compatibility matrix: each asserts both "nothing breaks" and what the
 * dashboard will report.
 */
import { configureStore, createSlice, type PayloadAction } from '@reduxjs/toolkit'
import { QueryClient } from '@tanstack/query-core'
import axios from 'axios'
import { produce } from 'immer'
import ky from 'ky'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { proxy as valtioProxy, snapshot as valtioSnapshot } from 'valtio/vanilla'
import { createStore } from 'zustand/vanilla'
import { isTracked } from '../../src/index'
import {
	directPaths,
	type Harness,
	type Product,
	readPaths,
	setup,
	startServer,
	type TestServer,
	tick,
} from '../helpers'

let server: TestServer
let h: Harness
beforeAll(async () => {
	server = await startServer()
})
afterAll(() => server.close())
afterEach(() => h?.uninstall())

const api = () => `${server.origin}/api`
const ONE = 'GET /api/products/:id'
const LIST = 'GET /api/products'
type List = { items: Product[]; total: number }

const start = () => {
	h = setup({ apis: api(), baseUrl: server.origin })
}

describe('@tanstack/query-core', () => {
	it('tracks reads of query data; refetch structural sharing shows up as bulk', async () => {
		start()
		const client = new QueryClient()
		const queryFn = async () => (await fetch(`${api()}/products?n=3`)).json() as Promise<List>
		const data = await client.fetchQuery({ queryKey: ['products'], queryFn })
		expect(isTracked(data)).toBe(true)
		for (const p of data.items) void p.name

		let r = (await h.report())[LIST]!
		expect(directPaths(r)).toEqual(['items', 'items[*]', 'items[*].name'])

		// A refetch runs replaceEqualDeep(old, new), which walks every key of both.
		await client.fetchQuery({ queryKey: ['products'], queryFn, staleTime: 0 })
		await tick()
		r = (await h.report())[LIST]!
		expect(r.responses).toBe(2)
		expect(r.paths['items[*].vendor.internalCode']?.bulk).toBeGreaterThan(0)
		expect(r.paths['items[*].vendor.internalCode']?.direct).toBe(0)
		client.clear()
	})
})

describe('ky', () => {
	it('tracks ky().json()', async () => {
		start()
		const data = await ky.get(`${api()}/products/2`).json<Product>()
		expect(isTracked(data)).toBe(true)
		void data.rating.average
		expect(readPaths((await h.report())[ONE])).toEqual(['rating', 'rating.average'])
	})
})

describe('axios (fetch adapter)', () => {
	it('tracks axios responses', async () => {
		start()
		const res = await axios.get<Product>(`${api()}/products/4`, { adapter: 'fetch' })
		expect(isTracked(res.data)).toBe(true)
		void res.data.images[0]!.url
		expect(readPaths((await h.report())[ONE])).toEqual(['images', 'images[*]', 'images[*].url'])
	})
})

describe('immer', () => {
	it('produce() reads through the tracked base and its frozen result stays usable', async () => {
		start()
		const base = (await (await fetch(`${api()}/products/1`)).json()) as Product
		const next = produce(base, (draft) => {
			draft.price.amount += 1
		})
		expect(next.price.amount).toBe(11)
		expect(Object.isFrozen(next)).toBe(true)
		// Untouched subtrees are structurally shared and still tracked, even when
		// read in the same task as Immer's deep freeze walk.
		expect(next.vendor).toBe(base.vendor)
		void next.vendor.name
		const r = (await h.report())[ONE]!
		expect(directPaths(r)).toEqual(['price', 'vendor', 'vendor.name'])
		// Known limitation: the recipe's read of price.amount happens in the same
		// task as Immer copying `price`, so it is folded into that bulk walk.
		expect(r.paths['price.amount']).toMatchObject({ any: 1, bulk: 1 })
		expect(r.paths['vendor.internalCode']).toMatchObject({ direct: 0 })
	})
})

describe('@reduxjs/toolkit', () => {
	it('works with auto-freeze and dev-mode checks; selectors are tracked', async () => {
		start()
		const slice = createSlice({
			name: 'catalog',
			initialState: { list: null as List | null },
			reducers: {
				loaded: (state, action: PayloadAction<List>) => {
					state.list = action.payload
				},
			},
		})
		const store = configureStore({ reducer: { catalog: slice.reducer } })
		const data = (await (await fetch(`${api()}/products?n=2`)).json()) as List
		store.dispatch(slice.actions.loaded(data))
		await tick()
		const names = store.getState().catalog.list?.items.map((p) => p.name)
		expect(names).toEqual(['Product 1', 'Product 2'])
		const r = (await h.report())[LIST]!
		expect(r.paths['items[*].name']?.direct).toBe(1)
		// The serializable/immutable middlewares walk payloads: counted as bulk, not direct.
		expect(r.paths['items[*].vendor.internalCode']?.direct ?? 0).toBe(0)
	})
})

describe('zustand', () => {
	it('stores references, so reads through the store are tracked', async () => {
		start()
		const store = createStore<{ product: Product | null }>(() => ({ product: null }))
		store.setState({ product: (await (await fetch(`${api()}/products/3`)).json()) as Product })
		void store.getState().product?.slug
		expect(readPaths((await h.report())[ONE])).toEqual(['slug'])
	})
})

describe('valtio', () => {
	it('keeps reading through tracked data: the initial copy is bulk, later reads are direct', async () => {
		start()
		const data = (await (await fetch(`${api()}/products/5`)).json()) as Product
		const state = valtioProxy({ product: data })
		await tick()
		void state.product.name
		await tick()
		void valtioSnapshot(state).product.slug
		const r = (await h.report())[ONE]!
		expect(r.paths.name).toMatchObject({ bulk: 1, direct: 1 })
		expect(r.paths['vendor.internalCode']?.direct ?? 0).toBe(0)
	})
})

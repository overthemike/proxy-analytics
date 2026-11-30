// @vitest-environment jsdom
/**
 * React is only used here to exercise SWR; the library itself is framework-agnostic.
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import axios from 'axios'
import useSWR, { SWRConfig } from 'swr'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { isTracked } from '../../src/index'
import {
	directPaths,
	type Harness,
	type Product,
	setup,
	startServer,
	type TestServer,
} from '../helpers'

let server: TestServer
let h: Harness
beforeAll(async () => {
	server = await startServer()
})
afterAll(() => server.close())
afterEach(() => {
	cleanup()
	h?.uninstall()
})

const api = () => `${server.origin}/api`
const key = (path: string) => `GET ${server.origin}${path}`
type List = { items: Product[]; total: number }

const fetcher = (url: string) => fetch(url).then((r) => r.json() as Promise<List>)

function ProductList({ url }: { url: string }) {
	const { data } = useSWR(url, fetcher)
	if (data === undefined) return <p>loading</p>
	return (
		<ul>
			{data.items.map((p) => (
				<li key={p.id}>
					{p.name} — ${p.price.amount}
					<img src={p.images[0]?.url} alt="" />
				</li>
			))}
		</ul>
	)
}

describe('SWR + React rendering', () => {
	it('reports exactly the fields a component renders', async () => {
		h = setup({ apis: api() })
		render(
			<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
				<ProductList url={`${api()}/products?n=4`} />
			</SWRConfig>,
		)
		await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(4))
		await act(async () => {})

		const r = (await h.report())[key('/api/products')]!
		expect(r.responses).toBe(1)
		expect(directPaths(r)).toEqual([
			'items',
			'items[*]',
			'items[*].id',
			'items[*].images',
			'items[*].images[*]',
			'items[*].images[*].url',
			'items[*].name',
			'items[*].price',
			'items[*].price.amount',
		])
		expect(r.paths['items[*].vendor.internalCode']).toMatchObject({ present: 1, any: 0 })
		expect(r.paths.total).toMatchObject({ present: 1, any: 0 })
	})
})

let revalidate: () => Promise<unknown> = async () => {}
function Title({ url }: { url: string }) {
	const { data, mutate } = useSWR(url, (u: string) =>
		fetch(u).then((r) => r.json() as Promise<Product>),
	)
	revalidate = mutate
	return data === undefined ? <p>loading</p> : <h2>{data.name}</h2>
}

describe('SWR revalidation', () => {
	// SWR compares old and new data with dequal, which enumerates only the old
	// side and probes the new one with `in` / `[key]`. Those probes must not
	// count as direct reads of every field in every revalidated response.
	it('still reports only the rendered field after revalidating', async () => {
		h = setup({ apis: api() })
		render(
			<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
				<Title url={`${api()}/products/7`} />
			</SWRConfig>,
		)
		await waitFor(() => screen.getByRole('heading'))
		for (let i = 0; i < 2; i++) {
			await act(async () => {
				await revalidate()
			})
		}
		await act(async () => {})
		const r = (await h.report())[key('/api/products/:id')]!
		expect(r.responses).toBe(3)
		expect(directPaths(r)).toEqual(['name'])
		expect(r.paths['vendor.internalCode']).toMatchObject({ direct: 0 })
		expect(r.paths['vendor.internalCode']!.bulk).toBeGreaterThan(0)
	})
})

describe('axios (XHR adapter)', () => {
	it('tracks axios over XMLHttpRequest', async () => {
		h = setup({ apis: api() })
		const res = await axios.get<Product>(`${api()}/products/2`, { adapter: 'xhr' })
		expect(isTracked(res.data)).toBe(true)
		void res.data.slug
		expect(directPaths((await h.report())[key('/api/products/:id')])).toEqual(['slug'])
	})

	it('tracks axios with responseType json', async () => {
		h = setup({ apis: api() })
		const res = await axios.get<Product>(`${api()}/products/3`, {
			adapter: 'xhr',
			responseType: 'json',
		})
		void res.data.tags[0]
		expect(directPaths((await h.report())[key('/api/products/:id')])).toEqual(['tags', 'tags[*]'])
	})
})

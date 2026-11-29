/**
 * Server-side use: Node (Next.js server components, server actions, route
 * handlers) reading from a PostgREST / Supabase backend through `fetch`.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { flush, install, postgrestEndpointKey } from '../src/index'
import type { Batch } from '../src/types'
import { type Harness, mergeBatches, setup, tick } from './helpers'

const row = (id: number) => ({
	id,
	title: `Case ${id}`,
	status: 'open',
	client_id: 7,
	notes: 'internal notes',
	billing: { rate: 350, currency: 'USD' },
})

let rest: Server
let base = ''
const batches: Batch[] = []

beforeAll(async () => {
	// A fake PostgREST that also acts as the collector.
	rest = createServer((req, res) => {
		if (req.method === 'POST' && req.url === '/collect') {
			let body = ''
			req.on('data', (c: Buffer) => {
				body += c.toString()
			})
			req.on('end', () => {
				batches.push(JSON.parse(body) as Batch)
				res.writeHead(204).end()
			})
			return
		}
		// Slow responses so concurrent requests really interleave.
		setTimeout(() => {
			res.setHeader('content-type', 'application/json; charset=utf-8')
			res.end(JSON.stringify([row(1), row(2), row(3)]))
		}, 5)
	})
	await new Promise<void>((resolve) => rest.listen(0, '127.0.0.1', resolve))
	base = `http://127.0.0.1:${(rest.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => rest.close(() => resolve())))

let h: Harness | undefined
afterEach(() => {
	h?.uninstall()
	h = undefined
	batches.length = 0
})

type Row = ReturnType<typeof row>
const query = async (select: string, params = ''): Promise<Row[]> =>
	(await fetch(`${base}/rest/v1/cases?select=${select}${params}`)).json() as Promise<Row[]>

describe('postgrestEndpointKey', () => {
	const key = (url: string, method = 'GET') => postgrestEndpointKey({ method, url: new URL(url) })

	it('keys by table and select list, dropping filters, ordering and paging', () => {
		expect(key('https://x.supabase.co/rest/v1/cases?select=*&status=eq.open&order=id&limit=10')).toBe(
			'GET cases?select=*',
		)
		expect(key('https://x.supabase.co/rest/v1/cases?select=id,%20title')).toBe('GET cases?select=id,title')
		expect(key('https://x.supabase.co/rest/v1/cases?select=*,client:clients(name)')).toBe(
			'GET cases?select=*,client:clients(name)',
		)
	})

	it('keeps tables without a select list and RPC calls apart', () => {
		expect(key('https://x.supabase.co/rest/v1/cases')).toBe('GET cases')
		expect(key('https://x.supabase.co/rest/v1/rpc/search_cases', 'POST')).toBe('POST rpc/search_cases')
	})

	it('falls back to the path outside /rest/v1', () => {
		expect(key('https://x.supabase.co/storage/v1/object/list', 'POST')).toBe('POST /storage/v1/object/list')
	})
})

describe('on the server', () => {
	it('tracks selected columns per query with no page origin', async () => {
		h = setup({ apis: `${base}/rest/v1`, endpointKey: postgrestEndpointKey })
		const rows = await query('*')
		for (const c of rows) void `${c.title} ${c.status}`
		const r = (await h.report())['GET cases?select=*']!
		expect(r.responses).toBe(1)
		expect(r.paths['[*].title']).toMatchObject({ direct: 1 })
		expect(r.paths['[*].notes']).toMatchObject({ present: 1, any: 0 })
		expect(r.paths['[*].billing.rate']).toMatchObject({ present: 1, any: 0 })
	})

	it('keeps concurrent requests apart', async () => {
		h = setup({ apis: `${base}/rest/v1`, endpointKey: postgrestEndpointKey })
		// Two "requests" in flight at once, each awaiting between reads.
		const a = async () => {
			const rows = await query('*', '&status=eq.open')
			await tick()
			for (const c of rows) void c.title
			await tick()
			return { ...rows[0]! } // a copy handed on, e.g. to a client component
		}
		const b = async () => {
			const rows = await query('id,status')
			await tick()
			for (const c of rows) void c.status
		}
		await Promise.all([a(), b(), a(), b()])
		await tick()
		const report = await h.report()
		const star = report['GET cases?select=*']!
		const narrow = report['GET cases?select=id,status']!
		expect(star.responses).toBe(2)
		expect(narrow.responses).toBe(2)
		expect(star.paths['[*].title']).toMatchObject({ any: 2, direct: 2 })
		expect(star.paths['[*].notes']).toMatchObject({ direct: 0, bulk: 2 }) // only the copy touched it
		expect(narrow.paths['[*].status']).toMatchObject({ any: 2, direct: 2 })
		expect(narrow.paths['[*].title']).toMatchObject({ any: 0 }) // the fake returns every column
	})

	it('samples per response with responseSampleRate and reports the effective rate', async () => {
		h = setup({ apis: `${base}/rest/v1`, endpointKey: postgrestEndpointKey, responseSampleRate: 0 })
		const rows = await query('*')
		void rows[0]!.title
		expect(await h.report()).toEqual({})

		h.uninstall()
		const seen: Batch[] = []
		const analytics = install({
			apis: `${base}/rest/v1`,
			worker: false,
			responseSampleRate: 0.5,
			plugins: [
				{
					name: 'capture',
					onBatch: (batch) => {
						seen.push(batch)
						return false
					},
				},
			],
		})
		// 20 responses at 50%: the chance that none is tracked is about one in a million.
		for (let i = 0; i < 20; i++) void (await query('*'))[0]!.title
		await analytics.flush()
		analytics.uninstall()
		const tracked = seen.flatMap((batch) => batch.endpoints).reduce((n, e) => n + (e.responses ?? 0), 0)
		expect(tracked).toBeGreaterThan(0)
		expect(tracked).toBeLessThan(20)
		expect(seen[0]!.rate).toBe(0.5)
	})

	it('rejects a responseSampleRate outside 0..1', () => {
		expect(() => install({ apis: `${base}/rest/v1`, responseSampleRate: 2 })).toThrow(/responseSampleRate/)
	})

	it('flush() sends from anywhere in the process (Next.js after(), waitUntil)', async () => {
		const analytics = install({
			apis: `${base}/rest/v1`,
			endpoint: `${base}/collect`,
			endpointKey: postgrestEndpointKey,
			worker: false,
			flushInterval: 60_000,
		})
		try {
			const rows = await query('*')
			void rows[0]!.status
			await tick()
			await flush() // no handle needed: instrumentation.ts and route code are separate bundles
			const r = mergeBatches(batches)['GET cases?select=*']!
			expect(r.paths['[*].status']).toMatchObject({ direct: 1 })
		} finally {
			analytics.uninstall()
		}
	})

	it('flush() is a no-op when nothing is installed', async () => {
		await expect(flush()).resolves.toBeUndefined()
	})
})

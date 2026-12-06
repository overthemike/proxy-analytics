import { runInNewContext } from 'node:vm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { FromWorker, ToWorker } from '../src/worker/protocol'
import { WORKER_SOURCE } from '../src/worker/source.generated'
import { createMainInventory } from '../src/transport/inventory'
import { createWorkerInventory } from '../src/transport/worker-inventory'
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_KEYS_PER_OBJECT } from '../src/constants'
import { DEFAULT_DYNAMIC_KEYS } from '../src/tracker/paths'
import { type Harness, readPaths, setup, startServer, type TestServer } from './helpers'

let server: TestServer
let h: Harness
beforeAll(async () => {
	server = await startServer()
})
afterAll(() => server.close())
afterEach(() => h?.uninstall())

/** Runs the real bundled worker script in a vm context behind a Worker-shaped object. */
const fakeWorker = (log: ToWorker[], { hang = false } = {}) => () => {
	const events = new EventTarget()
	const scope: {
		onmessage: ((e: { data: ToWorker }) => void) | null
		postMessage: (m: FromWorker) => void
	} = {
		onmessage: null,
		postMessage: (message) =>
			queueMicrotask(() =>
				events.dispatchEvent(new MessageEvent('message', { data: structuredClone(message) })),
			),
	}
	runInNewContext(WORKER_SOURCE, scope)
	return {
		postMessage(message: ToWorker) {
			log.push(message)
			if (hang && message.t !== 'init') return // a busy or stuck worker
			queueMicrotask(() => scope.onmessage?.({ data: structuredClone(message) }))
		},
		addEventListener: events.addEventListener.bind(events),
		removeEventListener: events.removeEventListener.bind(events),
		terminate() {},
	} as unknown as Worker
}

describe('worker inventory', () => {
	it('parses bodies off-thread and merges presence into the batch', async () => {
		const log: ToWorker[] = []
		h = setup({ apis: `${server.origin}/api`, baseUrl: server.origin, worker: fakeWorker(log) })
		const data = (await (await fetch(`${server.origin}/api/products?n=2`)).json()) as {
			items: Array<{ name: string }>
		}
		void data.items[0]!.name
		const r = (await h.report())['GET /api/products']!
		expect(log.some((m) => m.t === 'body')).toBe(true)
		expect(r.inventoried).toBe(1)
		expect(r.paths['items[*].vendor.internalCode']).toMatchObject({ present: 1, any: 0 })
		expect(readPaths(r)).toEqual(['items', 'items[*]', 'items[*].name'])
	})

	it('falls back to the main thread when the worker fails to start', async () => {
		const errors: unknown[] = []
		h = setup({
			apis: `${server.origin}/api`,
			baseUrl: server.origin,
			onError: (e) => errors.push(e),
			worker: () => {
				throw new Error('blocked by CSP')
			},
		})
		await (await fetch(`${server.origin}/api/products/1`)).json()
		const r = (await h.report())['GET /api/products/:id']!
		expect(errors).toHaveLength(1)
		expect(r.inventoried).toBe(1)
	})
})

describe('worker inventory at page unload', () => {
	// The unload flush is synchronous (pagehide / visibilitychange → sendBeacon),
	// so it can't wait for the worker. Nothing the worker was given may be lost.
	const config = {
		dynamicKeys: DEFAULT_DYNAMIC_KEYS,
		maxKeysPerObject: DEFAULT_MAX_KEYS_PER_OBJECT,
		maxDepth: DEFAULT_MAX_DEPTH,
	}
	const make = (hang: boolean) => {
		const log: ToWorker[] = []
		const main = createMainInventory(config, 100, (v) => v)
		const fallback = { offered: 0 }
		const counted: typeof main = {
			...main,
			offer(...args) {
				fallback.offered++
				main.offer(...args)
			},
		}
		const inv = createWorkerInventory(fakeWorker(log, { hang }), config, 100, counted, () => {})!
		return { inv, log, fallback }
	}
	const body = { id: 1, name: 'a', vendor: { code: 'x' } }
	const offer = (inv: ReturnType<typeof make>['inv']) =>
		inv.offer('GET /api/p', JSON.stringify(body), body, {
			filtered: false,
			measure: true,
			bodyLength: JSON.stringify(body).length,
			wire: undefined,
		})
	const tick = () => new Promise((r) => setTimeout(r, 0))

	it('keeps responses the worker already processed', async () => {
		const { inv, fallback } = make(false)
		offer(inv)
		offer(inv)
		await tick() // the worker has answered
		const snap = inv.drainSync()
		expect(fallback.offered).toBe(0) // the worker's own answers were used
		expect(snap.get('GET /api/p')?.inventoried).toBe(2)
		expect(snap.get('GET /api/p')?.present.get('vendor.code')).toBe(2)
		inv.dispose()
	})

	it('inventories responses still in the worker on the main thread', () => {
		const { inv, fallback } = make(true)
		offer(inv)
		const snap = inv.drainSync()
		expect(fallback.offered).toBe(1)
		expect(snap.get('GET /api/p')?.inventoried).toBe(1)
		expect(snap.get('GET /api/p')?.present.get('name')).toBe(1)
		inv.dispose()
	})

	it('never counts a response twice when the worker answers after an unload drain', async () => {
		const { inv } = make(false)
		offer(inv)
		expect(inv.drainSync().get('GET /api/p')?.inventoried).toBe(1)
		await tick() // late answer for the same response
		expect((await inv.drain()).get('GET /api/p')).toBeUndefined()
		inv.dispose()
	})

	it('does not wait forever for a stuck worker on a regular flush', async () => {
		const { inv } = make(true)
		offer(inv)
		const snap = await inv.drain()
		expect(snap.get('GET /api/p')?.inventoried).toBe(1)
		inv.dispose()
	}, 5_000)
})

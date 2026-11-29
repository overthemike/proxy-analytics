import { runInNewContext } from 'node:vm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { FromWorker, ToWorker } from '../src/worker/protocol'
import { WORKER_SOURCE } from '../src/worker/source.generated'
import { type Harness, readPaths, setup, startServer, type TestServer } from './helpers'

let server: TestServer
let h: Harness
beforeAll(async () => {
	server = await startServer()
})
afterAll(() => server.close())
afterEach(() => h?.uninstall())

/** Runs the real bundled worker script in a vm context behind a Worker-shaped object. */
const fakeWorker = (log: ToWorker[]) => () => {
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

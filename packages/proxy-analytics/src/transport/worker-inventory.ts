import { serializePathConfig, type PathConfig } from '../tracker/paths'
import type { FromWorker, ToWorker } from '../worker/protocol'
import { WORKER_SOURCE } from '../worker/source.generated'
import { type Inventory, type InventorySnapshot, mergeInto } from './inventory'

export type WorkerOption = true | string | URL | (() => Worker)

const DRAIN_TIMEOUT = 2000

function startWorker(option: WorkerOption): Worker {
	if (typeof option === 'function') return option()
	if (option === true) {
		const blob = new Blob([WORKER_SOURCE], { type: 'text/javascript' })
		const url = URL.createObjectURL(blob)
		try {
			return new Worker(url)
		} finally {
			// The worker has fetched the script by the time it runs; revoking later is safe either way.
			setTimeout(() => URL.revokeObjectURL(url), 10_000)
		}
	}
	return new Worker(option)
}

/**
 * Inventory that parses response text in a web worker. Bodies without text
 * (browser-parsed `responseType: 'json'`) and anything offered after the
 * worker fails go to `fallback`. Returns `undefined` if workers are unavailable.
 */
export function createWorkerInventory(
	option: WorkerOption,
	config: PathConfig,
	maxArrayItems: number,
	fallback: Inventory,
	onFailure: (error: unknown) => void,
): Inventory | undefined {
	if (typeof option !== 'function' && typeof Worker === 'undefined') return undefined
	let worker: Worker
	try {
		worker = startWorker(option)
	} catch (error) {
		onFailure(error)
		return undefined
	}

	let failed = false
	let nextId = 1
	const pending = new Map<number, (snapshot: InventorySnapshot) => void>()

	const post = (message: ToWorker) => worker.postMessage(message)

	const fail = (error: unknown) => {
		if (failed) return
		failed = true
		onFailure(error)
		for (const resolve of pending.values()) resolve(new Map())
		pending.clear()
		try {
			worker.terminate()
		} catch {
			// ignore
		}
	}

	worker.addEventListener('error', (event) => {
		event.preventDefault?.()
		fail(event)
	})
	worker.addEventListener('message', (event: MessageEvent<FromWorker>) => {
		const msg = event.data
		if (msg.t !== 'drained') return
		const resolve = pending.get(msg.id)
		if (resolve === undefined) return
		pending.delete(msg.id)
		const snapshot: InventorySnapshot = new Map()
		for (const [endpoint, inventoried, present] of msg.inventory) {
			snapshot.set(endpoint, { inventoried, present: new Map(present) })
		}
		resolve(snapshot)
	})

	try {
		post({ t: 'init', paths: serializePathConfig(config), maxArrayItems })
	} catch (error) {
		fail(error)
		return undefined
	}

	return {
		offer(endpoint, text, data) {
			if (failed || text === undefined) {
				fallback.offer(endpoint, text, data)
				return
			}
			try {
				post({ t: 'body', e: endpoint, text })
			} catch (error) {
				fail(error)
				fallback.offer(endpoint, text, data)
			}
		},
		async drain() {
			const local = await fallback.drain()
			if (failed) return local
			const id = nextId++
			const remote = await new Promise<InventorySnapshot>((resolve) => {
				pending.set(id, resolve)
				const timer = setTimeout(() => {
					if (pending.delete(id)) resolve(new Map())
				}, DRAIN_TIMEOUT) as unknown as { unref?: () => void }
				timer.unref?.()
				try {
					post({ t: 'drain', id })
				} catch (error) {
					fail(error)
				}
			})
			return mergeInto(local, remote)
		},
		drainSync() {
			// Worker results can't be awaited during unload; they ride along on the next flush.
			return fallback.drainSync()
		},
		dispose() {
			fallback.dispose()
			for (const resolve of pending.values()) resolve(new Map())
			pending.clear()
			try {
				worker.terminate()
			} catch {
				// ignore
			}
		},
	}
}

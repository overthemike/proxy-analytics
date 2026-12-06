import { serializePathConfig, type PathConfig, type SizeFacts } from '../tracker/paths'
import type { FromWorker, ToWorker } from '../worker/protocol'
import { WORKER_SOURCE } from '../worker/source.generated'
import {
	type Inventory,
	type InventorySnapshot,
	mergeInto,
	type OfferInfo,
	record,
} from './inventory'

export type WorkerOption = true | string | URL | (() => Worker)

/** How long a regular flush waits for the worker before inventorying leftovers itself. */
const DRAIN_TIMEOUT = 2000
/** Bodies awaiting the worker; past this, new ones go to the main-thread fallback. */
const MAX_PENDING = 200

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
 * Inventory that parses response text in a web worker. The worker answers each
 * body with its paths as soon as it's done, and those are kept here, so the
 * page always has everything processed so far. Bodies still in the worker keep
 * a reference to their parsed data: if the page unloads (a synchronous flush
 * that can't wait) or the worker is slow or dies, they're inventoried on the
 * main thread instead. Nothing is lost and nothing is counted twice.
 *
 * Bodies without text (browser-parsed `responseType: 'json'`) and everything
 * after a worker failure go to `fallback`. Returns `undefined` if workers are
 * unavailable.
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
	let done: InventorySnapshot = new Map()
	const pending = new Map<number, { endpoint: string; data: unknown; info: OfferInfo }>()
	let idle: Array<() => void> = []

	const wake = () => {
		const waiting = idle
		idle = []
		for (const resolve of waiting) resolve()
	}
	/** Hands every body still in the worker to the main-thread fallback. */
	const takeOver = () => {
		for (const { endpoint, data, info } of pending.values())
			fallback.offer(endpoint, undefined, data, info)
		pending.clear()
		wake()
	}

	const fail = (error: unknown) => {
		if (failed) return
		failed = true
		onFailure(error)
		takeOver()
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
		if (msg.t !== 'paths') return
		const item = pending.get(msg.id)
		if (item === undefined) return // already taken over (unload, timeout): don't count twice
		pending.delete(msg.id)
		if (msg.paths !== null) {
			const { paths, sizes: flat, types: bits = [] } = msg
			const sizes =
				flat === undefined
					? undefined
					: new Map(
							paths.map((p, i): [string, SizeFacts] => [
								p,
								[flat[3 * i]!, flat[3 * i + 1]!, flat[3 * i + 2]!],
							]),
						)
			const types = new Map(paths.map((p, i): [string, number] => [p, bits[i] ?? 0]))
			record(done, item.endpoint, { paths, types, sizes }, item.info)
		}
		if (pending.size === 0) wake()
	})

	try {
		worker.postMessage({
			t: 'init',
			paths: serializePathConfig(config),
			maxArrayItems,
		} satisfies ToWorker)
	} catch (error) {
		fail(error)
		return undefined
	}

	const take = (rest: InventorySnapshot): InventorySnapshot => {
		const out = mergeInto(done, rest)
		done = new Map()
		return out
	}

	return {
		offer(endpoint, text, data, info) {
			if (failed || text === undefined || pending.size >= MAX_PENDING) {
				fallback.offer(endpoint, text, data, info)
				return
			}
			const id = nextId++
			pending.set(id, { endpoint, data, info })
			try {
				worker.postMessage({ t: 'body', id, text, measure: info.measure } satisfies ToWorker)
			} catch (error) {
				fail(error) // takes this body over too
			}
		},
		async drain() {
			if (pending.size > 0) {
				await new Promise<void>((resolve) => {
					idle.push(resolve)
					const timer = setTimeout(resolve, DRAIN_TIMEOUT) as unknown as { unref?: () => void }
					timer.unref?.()
				})
				takeOver() // whatever the worker didn't answer in time
			}
			return take(await fallback.drain())
		},
		drainSync() {
			takeOver()
			return take(fallback.drainSync())
		},
		dispose() {
			fallback.dispose()
			pending.clear()
			done = new Map()
			wake()
			try {
				worker.terminate()
			} catch {
				// ignore
			}
		},
	}
}

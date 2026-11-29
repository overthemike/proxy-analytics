import { collectPaths, type PathConfig } from '../tracker/paths'

/** endpoint → responses inventoried + path → responses containing it */
export type InventorySnapshot = Map<string, { inventoried: number; present: Map<string, number> }>

export interface Inventory {
	/** Offer a response for inventory. `text` is used when a worker can parse it off-thread. */
	offer(endpoint: string, text: string | undefined, data: unknown): void
	/** Collect and reset everything inventoried so far. */
	drain(): Promise<InventorySnapshot>
	/** Synchronous variant for page unload; may omit work still in flight elsewhere. */
	drainSync(): InventorySnapshot
	dispose(): void
}

export function mergeInto(target: InventorySnapshot, source: InventorySnapshot): InventorySnapshot {
	for (const [endpoint, entry] of source) {
		let into = target.get(endpoint)
		if (into === undefined) {
			into = { inventoried: 0, present: new Map() }
			target.set(endpoint, into)
		}
		into.inventoried += entry.inventoried
		for (const [path, count] of entry.present) {
			into.present.set(path, (into.present.get(path) ?? 0) + count)
		}
	}
	return target
}

export function addPaths(
	snapshot: InventorySnapshot,
	endpoint: string,
	paths: Iterable<string>,
): void {
	let entry = snapshot.get(endpoint)
	if (entry === undefined) {
		entry = { inventoried: 0, present: new Map() }
		snapshot.set(endpoint, entry)
	}
	entry.inventoried++
	for (const path of paths) entry.present.set(path, (entry.present.get(path) ?? 0) + 1)
}

type IdleScheduler = (fn: () => void) => void

const scheduleIdle: IdleScheduler = (() => {
	const g = globalThis as {
		requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
	}
	if (typeof g.requestIdleCallback === 'function') {
		const ric = g.requestIdleCallback.bind(globalThis)
		return (fn) => {
			ric(fn, { timeout: 2000 })
		}
	}
	return (fn) => {
		const t = setTimeout(fn, 50) as unknown as { unref?: () => void }
		t.unref?.()
	}
})()

const MAX_QUEUE = 200

/**
 * Main-thread inventory: walks already-parsed data during idle time. Used when
 * no worker is available, and for bodies the browser parsed itself
 * (`xhr.responseType = 'json'`).
 */
export function createMainInventory(
	config: PathConfig,
	maxArrayItems: number,
	raw: (value: object) => object,
): Inventory {
	let snapshot: InventorySnapshot = new Map()
	let queue: Array<{ endpoint: string; data: unknown }> = []
	let scheduled = false

	const process = (budgetMs: number) => {
		const start = Date.now()
		while (queue.length > 0) {
			const item = queue.shift()!
			addPaths(
				snapshot,
				item.endpoint,
				collectPaths(item.data, config, maxArrayItems, new Set(), raw),
			)
			if (Date.now() - start > budgetMs) break
		}
	}

	const run = () => {
		scheduled = false
		process(8)
		if (queue.length > 0) schedule()
	}

	const schedule = () => {
		if (scheduled) return
		scheduled = true
		scheduleIdle(run)
	}

	return {
		offer(endpoint, _text, data) {
			if (typeof data !== 'object' || data === null) return
			if (queue.length >= MAX_QUEUE) return
			queue.push({ endpoint, data })
			schedule()
		},
		async drain() {
			process(Number.POSITIVE_INFINITY)
			const out = snapshot
			snapshot = new Map()
			return out
		},
		drainSync() {
			process(Number.POSITIVE_INFINITY)
			const out = snapshot
			snapshot = new Map()
			return out
		},
		dispose() {
			queue = []
			snapshot = new Map()
		},
	}
}

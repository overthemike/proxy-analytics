import { inventoryPaths, type PathConfig, type SizeFacts, type TypeHints } from '../tracker/paths'

/** What the inventory saw of one endpoint in a window. */
export interface EndpointInventory {
	/** Responses inventoried (the denominator for `present`). */
	inventoried: number
	/** path → responses containing it */
	present: Map<string, number>
	/** path → JSON types seen there (TYPE_BIT bits, combined) */
	types: Map<string, number>
	/** path → raw size facts, summed over measured responses */
	sizes: Map<string, SizeFacts>
	/** path → [responses where the app's own placeholder went there, JSON types of those placeholders] */
	custom: Map<string, [responses: number, types: number]>
	/**
	 * Counters, summed (an array so they merge in one loop):
	 * [measured, bodies, bodyChars, timed, encoded, decoded, filtered, filteredChars]
	 *   measured            responses walked for size facts (inventoried, not filtered)
	 *   bodies, bodyChars   of those, the ones whose text was available, and its length
	 *   timed, en/decoded   responses with Resource Timing sizes, and their body bytes
	 *   filtered, …Chars    responses the edge proxy filtered, and their length as received
	 */
	totals: number[]
}

/** endpoint → what the inventory saw of it */
export type InventorySnapshot = Map<string, EndpointInventory>

/** What the engine knows about a response besides its body. */
export interface OfferInfo {
	/** The edge proxy removed fields: its placeholders aren't real sizes, so it isn't measured. */
	readonly filtered: boolean
	/** Collect size facts for this response (inventory.sizes is on and it isn't filtered). */
	readonly measure: boolean
	/** Body length as received, when the text was available. */
	readonly bodyLength: number | undefined
	/** [encodedBodySize, decodedBodySize] from Resource Timing, when the browser exposes them. */
	readonly wire: readonly [encoded: number, decoded: number] | undefined
	/** Where the app's own placeholders went, with the original types to record there. */
	readonly hints?: TypeHints | undefined
	/** Fields that got the app's own placeholder → the placeholder's JSON type. */
	readonly custom?: ReadonlyMap<string, number> | undefined
}

/** What a walk found, on this thread or in the worker. */
export interface Found {
	readonly paths: Iterable<string>
	readonly types: ReadonlyMap<string, number>
	readonly sizes: ReadonlyMap<string, SizeFacts> | undefined
}

export interface Inventory {
	/** Offer a response for inventory. `text` is used when a worker can parse it off-thread. */
	offer(endpoint: string, text: string | undefined, data: unknown, info: OfferInfo): void
	/** Collect and reset everything inventoried so far. */
	drain(): Promise<InventorySnapshot>
	/** Synchronous variant for page unload; may omit work still in flight elsewhere. */
	drainSync(): InventorySnapshot
	dispose(): void
}

const entryOf = (snapshot: InventorySnapshot, endpoint: string): EndpointInventory => {
	let entry = snapshot.get(endpoint)
	if (entry === undefined) {
		entry = {
			inventoried: 0,
			present: new Map(),
			types: new Map(),
			sizes: new Map(),
			custom: new Map(),
			totals: [0, 0, 0, 0, 0, 0, 0, 0],
		}
		snapshot.set(endpoint, entry)
	}
	return entry
}

const addTypes = (into: Map<string, number>, from: Iterable<readonly [string, number]>) => {
	for (const [path, bits] of from) into.set(path, (into.get(path) ?? 0) | bits)
}

const addFacts = (into: Map<string, SizeFacts>, from: Iterable<readonly [string, SizeFacts]>) => {
	for (const [path, [n, chars, extra]] of from) {
		const facts = into.get(path)
		if (facts === undefined) into.set(path, [n, chars, extra])
		else {
			facts[0] += n
			facts[1] += chars
			facts[2] += extra
		}
	}
}

const addCustom = (
	into: Map<string, [number, number]>,
	from: Iterable<readonly [string, readonly [number, number]]>,
) => {
	for (const [path, [n, bits]] of from) {
		const current = into.get(path)
		if (current === undefined) into.set(path, [n, bits])
		else {
			current[0] += n
			current[1] |= bits
		}
	}
}

export function mergeInto(target: InventorySnapshot, source: InventorySnapshot): InventorySnapshot {
	for (const [endpoint, entry] of source) {
		const into = entryOf(target, endpoint)
		into.inventoried += entry.inventoried
		for (const [path, count] of entry.present)
			into.present.set(path, (into.present.get(path) ?? 0) + count)
		addTypes(into.types, entry.types)
		addFacts(into.sizes, entry.sizes)
		addCustom(into.custom, entry.custom)
		for (let i = 0; i < into.totals.length; i++) into.totals[i]! += entry.totals[i] ?? 0
	}
	return target
}

/** Adds one inventoried response. */
export function record(
	snapshot: InventorySnapshot,
	endpoint: string,
	found: Found,
	info: OfferInfo,
): void {
	const entry = entryOf(snapshot, endpoint)
	const t = entry.totals
	entry.inventoried++
	for (const path of found.paths) entry.present.set(path, (entry.present.get(path) ?? 0) + 1)
	addTypes(entry.types, found.types)
	if (info.measure && found.sizes !== undefined) {
		t[0]!++
		addFacts(entry.sizes, found.sizes)
		if (info.bodyLength !== undefined) {
			t[1]!++
			t[2]! += info.bodyLength
		}
	}
	if (info.wire !== undefined) {
		t[3]!++
		t[4]! += info.wire[0]
		t[5]! += info.wire[1]
	}
	if (info.custom !== undefined) {
		addCustom(
			entry.custom,
			[...info.custom].map(([path, bits]) => [path, [1, bits]] as const),
		)
	}
	if (info.filtered && info.bodyLength !== undefined) {
		t[6]!++
		t[7]! += info.bodyLength
	}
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
	let queue: Array<{ endpoint: string; data: unknown; info: OfferInfo }> = []
	let scheduled = false

	const process = (budgetMs: number) => {
		const start = Date.now()
		while (queue.length > 0) {
			const item = queue.shift()!
			record(
				snapshot,
				item.endpoint,
				inventoryPaths(
					item.data,
					config,
					maxArrayItems,
					item.info.measure,
					raw,
					undefined,
					item.info.hints,
				),
				item.info,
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
		offer(endpoint, _text, data, info) {
			if (typeof data !== 'object' || data === null) return
			if (queue.length >= MAX_QUEUE) return
			queue.push({ endpoint, data, info })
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

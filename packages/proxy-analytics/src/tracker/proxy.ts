import type { ReadKind } from '../types'
import { isIndexKey, type PathNode, type PathTable } from './paths'

// ---------------------------------------------------------------------------
// Aggregation state the tracker writes into
// ---------------------------------------------------------------------------

export interface Counter {
	/** Responses in which this path was read at all. */
	any: number
	/** Responses with at least one targeted read (`obj.price`, `'price' in obj`). */
	direct: number
	/** Responses with at least one read during a bulk walk (spread, JSON.stringify, store copies). */
	bulk: number
}

export interface EndpointStats {
	readonly key: string
	/** Responses tracked since the last flush. */
	responses: number
	/** pathId → counters since the last flush. */
	readonly counts: Map<number, Counter>
	/**
	 * Filtered responses watched since the last flush, sampled or not: every
	 * response the edge proxy removed fields from that verified.
	 */
	restored: number
	/** pathId → counters for removed paths only, over `restored` responses. */
	readonly restoredCounts: Map<number, Counter>
}

/** How a response is tracked. */
export interface WrapOptions {
	/**
	 * Path ids the edge proxy removed from this response. Reads of them also
	 * count toward `restored`, sampled or not.
	 */
	readonly removed?: ReadonlySet<number>
	/**
	 * False for a filtered response outside the sample: only reads of `removed`
	 * paths are recorded (into `restoredCounts`); the main counters and
	 * first-read hooks don't see it. Default true.
	 */
	readonly main?: boolean
}

export type FirstReadHook = (stats: EndpointStats, node: PathNode, kind: ReadKind) => void

/** One per tracked response; lives as long as the response's data does. */
interface TrackContext {
	readonly stats: EndpointStats
	readonly table: PathTable
	readonly onFirst: FirstReadHook | undefined
	/** pathId → bitmask of read kinds already recorded for this response. */
	readonly bits: Map<number, number>
	/** Removed path ids (filtered responses only). */
	readonly removed: ReadonlySet<number> | undefined
	/** Whether reads count toward the main (sampled) counters. */
	readonly main: boolean
}

export interface Tracker {
	readonly table: PathTable
	/** Wraps a parsed response body. Non-trackable values are returned as-is. */
	wrap<T>(data: T, stats: EndpointStats, options?: WrapOptions): T
}

interface HandlerState {
	readonly target: object
	readonly ctx: TrackContext
	readonly node: PathNode
	readonly isArray: boolean
	/**
	 * Child proxy cache for object-valued keys (primitives resolve via the path
	 * tree). Objects: flat [key, raw, proxy, ...] scanned linearly (JSON objects
	 * have few object-valued keys). Arrays: [raw, proxy] pairs at index * 2.
	 */
	kids: unknown[] | undefined
	/** Epoch in which this object's keys were last enumerated (see bulk detection). */
	bulkMark: number
	/** Keys the current walk would need to read to count as a full walk (-1: count at close). */
	walkExpected: number
	/** Reads held during the current walk window (path + key), classified when it closes. */
	heldNodes: PathNode[] | undefined
	heldKeys: string[] | undefined
	queued: boolean
	/** Epoch in which this subtree was last recorded via toJSON. */
	serializedMark: number
	/** Set once nested objects have been swapped for their proxies (before freezing). */
	materialized: boolean
}

// ---------------------------------------------------------------------------
// Registries (module-level so unwrap()/isTracked() work for every tracker)
// ---------------------------------------------------------------------------

/**
 * Private key the get trap answers with the handler state. Lets us identify
 * our proxies with a property read instead of a per-proxy WeakMap entry
 * (WeakMap entries are costly for the garbage collector).
 */
const STATE: unique symbol = Symbol('proxy-analytics/state')

const stateOf = (value: object): HandlerState | undefined =>
	(value as { [STATE]?: HandlerState })[STATE]

/** stateOf for arbitrary app values (revoked proxies throw on any property read). */
const safeStateOf = (value: object): HandlerState | undefined => {
	try {
		return stateOf(value)
	} catch {
		return undefined
	}
}
/** raw root → proxy, so tracking the same parsed body twice returns one proxy */
const ROOTS = new WeakMap<object, object>()
let proxiesCreated = 0

const DIRECT = 1
const BULK = 2
const hasOwn = Object.prototype.hasOwnProperty
const objectProto = Object.prototype

const isTrackable = (value: object): boolean => {
	if (Array.isArray(value)) return true
	const proto = Object.getPrototypeOf(value)
	return proto === objectProto || proto === null
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

const bump = (counts: Map<number, Counter>, id: number, prev: number, bit: number): void => {
	let counter = counts.get(id)
	if (counter === undefined) {
		counter = { any: 0, direct: 0, bulk: 0 }
		counts.set(id, counter)
	}
	if (prev === 0) counter.any++
	if (bit === DIRECT) counter.direct++
	else counter.bulk++
}

const record = (ctx: TrackContext, node: PathNode, bit: number): void => {
	// Outside the sample only removed paths matter; inside it, the check waits
	// until after the per-response dedupe below, so repeat reads skip it.
	if (!ctx.main && !(ctx.removed?.has(node.id) ?? false)) return
	let prev: number
	if (node.lastCtx === ctx) {
		prev = node.lastBits
		if ((prev & bit) !== 0) return
	} else {
		prev = ctx.bits.get(node.id) ?? 0
		node.lastCtx = ctx
		node.lastBits = prev
		if ((prev & bit) !== 0) return
	}
	const next = prev | bit
	node.lastBits = next
	ctx.bits.set(node.id, next)

	if (ctx.removed?.has(node.id)) bump(ctx.stats.restoredCounts, node.id, prev, bit)
	if (!ctx.main) return
	bump(ctx.stats.counts, node.id, prev, bit)
	if (ctx.onFirst !== undefined) ctx.onFirst(ctx.stats, node, bit === DIRECT ? 'direct' : 'bulk')
}

// ---------------------------------------------------------------------------
// Bulk-walk detection
//
// Spread, Object.assign, Object.entries, deep-equal helpers, structural-sharing
// caches and store copies enumerate keys ([[OwnPropertyKeys]]) and then read
// every one of them. Enumerating an object's keys opens a "walk window" for the
// rest of the synchronous task; its reads are held, then classified when the
// window closes (next microtask):
//   - the walk read every key → `bulk`
//   - fewer (freeze/seal, Object.keys + a targeted read) → `direct`
//   - a few keys read again on top of a full walk → those also `direct`
// Reads outside a window are recorded immediately. Hot-path cost: one integer
// compare (two when the object isn't in a window). JSON.stringify doesn't go
// through here at all: see toJSON.
//
// Deep-equal helpers that compare old and new data (dequal, used by SWR;
// lodash isEqual) enumerate only ONE side, then probe the other with `key in`
// and `other[key]`, listing its keys last if at all. So while an object at a
// path is in a window, reads on any other object at that same path are held
// too, and classified the same way: a component reading a few fields still
// comes out `direct`, only a read of every key counts as `bulk`.
// ---------------------------------------------------------------------------

let epoch = 1
let advanceScheduled = false
const walked: HandlerState[] = []

const countDistinct = (keys: string[]): number => {
	if (keys.length > 32) return new Set(keys).size
	let distinct = 0
	outer: for (let i = 0; i < keys.length; i++) {
		for (let j = 0; j < i; j++) if (keys[j] === keys[i]) continue outer
		distinct++
	}
	return distinct
}

/**
 * Rest destructuring (`const { a, ...rest } = obj`) reads `a` first, then walks
 * every other key. True when the keys the walk skipped were all read directly
 * earlier in this response, so the walk still counts as a full copy.
 */
const skippedWereRead = (h: HandlerState, held: string[], missing: number): boolean => {
	const children = h.node.children
	if (children === undefined) return false
	const heldSet = held.length > 32 ? new Set(held) : undefined
	const bits = h.ctx.bits
	const keys = Object.keys(h.target)
	let found = 0
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i]!
		if (heldSet !== undefined ? heldSet.has(key) : held.includes(key)) continue
		const node = children.get(key)
		if (node === undefined || ((bits.get(node.id) ?? 0) & DIRECT) === 0) return false
		if (++found >= missing) return true
	}
	return false
}

const classify = (h: HandlerState) => {
	const nodes = h.heldNodes!
	const keys = h.heldKeys!
	h.heldNodes = undefined
	h.heldKeys = undefined
	h.queued = false
	const ctx = h.ctx
	let expected = h.walkExpected
	if (expected < 0) {
		const t = h.target
		expected = Array.isArray(t) ? t.length : Object.keys(t).length
	}
	// Completeness is judged by distinct keys, not paths: id-like keys and array
	// indices share one path but each is a separate key the walker had to read.
	const distinct = h.isArray ? Math.min(nodes.length, expected) : countDistinct(keys)
	const repeats = nodes.length - distinct
	const full =
		distinct >= expected ||
		(!h.isArray && distinct > 0 && skippedWereRead(h, keys, expected - distinct))
	const bit = full ? BULK : DIRECT
	for (let i = 0; i < nodes.length; i++) record(ctx, nodes[i]!, bit)
	if (!full || repeats === 0 || repeats * 2 >= distinct) return
	// A few keys read again on top of a full walk: those were targeted reads.
	if (h.isArray) {
		record(ctx, nodes[0]!, DIRECT)
		return
	}
	for (let i = 0; i < keys.length; i++) {
		for (let j = 0; j < i; j++) {
			if (keys[j] === keys[i]) {
				record(ctx, nodes[i]!, DIRECT)
				break
			}
		}
	}
}

const closeWindow = () => {
	epoch++
	advanceScheduled = false
	for (let i = 0; i < walked.length; i++) classify(walked[i]!)
	walked.length = 0
}

const openWindow = (h: HandlerState, expected: number) => {
	h.node.walkEpoch = epoch
	if (h.bulkMark === epoch) {
		if (expected > h.walkExpected) h.walkExpected = expected
		else if (expected < 0 && h.walkExpected >= 0) return
	} else {
		h.bulkMark = epoch
		h.walkExpected = expected
	}
	if (!advanceScheduled) {
		advanceScheduled = true
		queueMicrotask(closeWindow)
	}
}

const hold = (h: HandlerState, node: PathNode, key: string) => {
	if (h.heldNodes === undefined) {
		h.heldNodes = [node]
		h.heldKeys = [key]
	} else {
		h.heldNodes.push(node)
		h.heldKeys!.push(key)
	}
	if (!h.queued) {
		h.queued = true
		walked.push(h)
	}
}

/** Record a read now, or hold it if a walk window is open on this object. */
const read = (h: HandlerState, node: PathNode, key: string, child: object | undefined) => {
	if (h.bulkMark !== epoch) {
		if (h.node.walkEpoch !== epoch) {
			record(h.ctx, node, DIRECT)
			return
		}
		// Another object at this path is being walked right now (old vs new data
		// in a deep-equal): hold this side's reads for the same classification.
		openWindow(h, -1)
	}
	hold(h, node, key)
	// Propagate the walk to children reached during it (array elements are read
	// by index without enumeration); their size is counted when the window closes.
	if (child !== undefined) {
		const meta = stateOf(child)
		if (meta !== undefined && meta.bulkMark !== epoch) openWindow(meta, -1)
	}
}

// ---------------------------------------------------------------------------
// Key resolution
// ---------------------------------------------------------------------------

const wrapValue = (ctx: TrackContext, node: PathNode, value: unknown): object | undefined => {
	if (typeof value !== 'object' || value === null) return undefined
	if (stateOf(value) !== undefined) return value
	return isTrackable(value) ? create(value, ctx, node) : undefined
}

/** Path node for an own field `key` (whose current value is `value`), or undefined if it isn't one. */
const nodeFor = (
	h: HandlerState,
	target: object,
	key: string,
	value: unknown,
): PathNode | undefined => {
	if (h.isArray) {
		if (value === undefined || !isIndexKey(key)) return undefined
		return h.node.star ?? h.ctx.table.star(h.node)
	}
	// Fast path: the shared path tree already knows this key at this path. JSON
	// never holds `undefined`, so a defined value here is an own field.
	const known = h.node.children?.get(key)
	if (known !== undefined && value !== undefined) return known
	if (!hasOwn.call(target, key)) return undefined
	return h.ctx.table.child(h.node, key)
}

/** Child proxy for an object value at `key`, cached per object so identity is stable. */
const childFor = (
	h: HandlerState,
	key: string,
	node: PathNode,
	value: object,
): object | undefined => {
	let kids = h.kids
	if (h.isArray) {
		const i = (key as unknown as number) * 2
		if (kids !== undefined) {
			const raw = kids[i]
			if (raw === value || kids[i + 1] === value) return kids[i + 1] as object | undefined
		} else {
			kids = h.kids = []
		}
		const proxy = wrapValue(h.ctx, node, value)
		kids[i] = value
		kids[i + 1] = proxy
		return proxy
	}
	if (kids !== undefined) {
		for (let i = 0; i < kids.length; i += 3) {
			if (kids[i] !== key) continue
			if (kids[i + 1] === value || kids[i + 2] === value) return kids[i + 2] as object | undefined
			// The app replaced the value: re-wrap.
			const proxy = wrapValue(h.ctx, node, value)
			kids[i + 1] = value
			kids[i + 2] = proxy
			return proxy
		}
	} else {
		kids = h.kids = []
	}
	const proxy = wrapValue(h.ctx, node, value)
	kids.push(key, value, proxy)
	return proxy
}

/**
 * Swap nested objects on the target for their proxies. Required before the
 * target becomes non-configurable (Object.freeze / seal / preventExtensions,
 * e.g. Immer's auto-freeze): after that, `get` must return exactly the stored
 * value, so the stored value has to already be the proxy.
 */
const materialize = (h: HandlerState): void => {
	if (h.materialized) return
	h.materialized = true
	const target = h.target as Record<string, unknown>
	const keys = Object.keys(target)
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i]!
		const value = target[key]
		if (typeof value !== 'object' || value === null) continue
		const node = nodeFor(h, target, key, value)
		if (node === undefined) continue
		const proxy = childFor(h, key, node, value)
		if (proxy !== undefined && proxy !== value) target[key] = proxy
	}
}

// ---------------------------------------------------------------------------
// JSON.stringify fast path
//
// JSON.stringify asks every object for `toJSON`. Tracked objects answer with a
// function returning their raw data, so serialisation runs at native speed
// instead of through traps, and we record the whole subtree as a bulk read
// with a plain walk (so read-modify-write flows still count as "used").
// ---------------------------------------------------------------------------

const walkBulk = (ctx: TrackContext, node: PathNode, input: object): void => {
	let target = input
	const meta = stateOf(input)
	if (meta !== undefined) {
		if (meta.serializedMark === epoch) return
		meta.serializedMark = epoch
		target = meta.target
		ctx = meta.ctx
		node = meta.node
	}
	const table = ctx.table
	if (Array.isArray(target)) {
		if (target.length === 0) return
		const star = table.star(node)
		if (star === undefined) return
		record(ctx, star, BULK)
		for (let i = 0; i < target.length; i++) {
			const v: unknown = target[i]
			if (typeof v === 'object' && v !== null) walkBulk(ctx, star, v)
		}
		return
	}
	if (!isTrackable(target)) return
	const record_ = target as Record<string, unknown>
	for (const key in record_) {
		if (!hasOwn.call(record_, key)) continue
		const child = table.child(node, key)
		if (child === undefined) continue
		record(ctx, child, BULK)
		const v = record_[key]
		if (typeof v === 'object' && v !== null) walkBulk(ctx, child, v)
	}
}

const scheduleEpoch = () => {
	if (!advanceScheduled) {
		advanceScheduled = true
		queueMicrotask(closeWindow)
	}
}

function toJSON(this: unknown): unknown {
	const h = typeof this === 'object' && this !== null ? stateOf(this) : undefined
	if (h === undefined) return this
	if (h.serializedMark !== epoch) {
		walkBulk(h.ctx, h.node, this as object)
		scheduleEpoch()
	}
	return h.target
}

// ---------------------------------------------------------------------------
// Traps. One shared handler prototype; per-proxy state lives on the handler
// object itself (traps run with the handler as `this`), so a proxy costs one
// small allocation and one WeakMap write.
// ---------------------------------------------------------------------------

const handlerProto: ProxyHandler<object> = {
	get(this: unknown, target, key) {
		if (typeof key !== 'string') {
			if (key === STATE) return this
			return (target as Record<symbol, unknown>)[key]
		}
		const h = this as HandlerState
		const value: unknown = (target as Record<string, unknown>)[key]
		const node = nodeFor(h, target, key, value)
		if (node === undefined) {
			if (key === 'toJSON' && value === undefined) return toJSON
			return value
		}
		if (typeof value !== 'object' || value === null || h.materialized) {
			read(h, node, key, undefined)
			return value
		}
		const child = childFor(h, key, node, value)
		read(h, node, key, child)
		return child ?? value
	},

	has(this: unknown, target, key) {
		const present = key in target
		if (!present || typeof key !== 'string') return present
		const h = this as HandlerState
		const node = nodeFor(h, target, key, (target as Record<string, unknown>)[key])
		if (node !== undefined) read(h, node, key, undefined)
		return present
	},

	ownKeys(this: unknown, target) {
		const h = this as HandlerState
		const keys = Reflect.ownKeys(target)
		// Arrays report a non-enumerable `length` that walkers don't read.
		openWindow(h, h.isArray ? keys.length - 1 : keys.length)
		return keys
	},

	// No getOwnPropertyDescriptor trap on purpose: spread and Object.assign call
	// it once per key, and even a trap that returns immediately roughly doubles
	// their cost (measured with bench/run.ts). Values are still wrapped because
	// copies read them through `get`. Known blind spot: descriptor copies
	// (Object.getOwnPropertyDescriptors + defineProperties) see raw values, so
	// reads on such a copy are not recorded. A trap can't fix that cheaply
	// anyway: Object.keys takes every descriptor too, so a descriptor copy and a
	// bare key listing look identical from here.

	set(target, key, value) {
		return Reflect.set(target, key, value)
	},

	defineProperty(this: unknown, target, key, desc) {
		if (desc.configurable === false || desc.writable === false) materialize(this as HandlerState)
		return Reflect.defineProperty(target, key, desc)
	},

	preventExtensions(this: unknown, target) {
		materialize(this as HandlerState)
		return Reflect.preventExtensions(target)
	},
}

/**
 * Handler state is built with a plain constructor function rather than an
 * object literal: V8 allocates these inline with a stable shape, which matters
 * because one is created per tracked object. It's an internal detail.
 */
function Handler(this: HandlerState, target: object, ctx: TrackContext, node: PathNode) {
	;(this as { target: object }).target = target
	;(this as { ctx: TrackContext }).ctx = ctx
	;(this as { node: PathNode }).node = node
	;(this as { isArray: boolean }).isArray = Array.isArray(target)
	this.kids = undefined
	this.bulkMark = 0
	this.walkExpected = 0
	this.heldNodes = undefined
	this.heldKeys = undefined
	this.queued = false
	this.serializedMark = 0
	this.materialized = false
}
Handler.prototype = handlerProto

type HandlerCtor = new (
	target: object,
	ctx: TrackContext,
	node: PathNode,
) => HandlerState & ProxyHandler<object>

const create = (target: object, ctx: TrackContext, node: PathNode): object => {
	proxiesCreated++
	return new Proxy(target, new (Handler as unknown as HandlerCtor)(target, ctx, node))
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function createTracker(table: PathTable, onFirst?: FirstReadHook): Tracker {
	return {
		table,
		wrap<T>(data: T, stats: EndpointStats, options?: WrapOptions): T {
			if (typeof data !== 'object' || data === null) return data
			if (stateOf(data) !== undefined) return data
			const existing = ROOTS.get(data)
			if (existing !== undefined) return existing as T
			if (!isTrackable(data)) return data
			const removed =
				options?.removed !== undefined && options.removed.size > 0 ? options.removed : undefined
			const ctx: TrackContext = {
				stats,
				table,
				onFirst,
				bits: new Map(),
				removed,
				main: options?.main ?? true,
			}
			const proxy = create(data, ctx, table.root)
			ROOTS.set(data, proxy)
			return proxy as T
		},
	}
}

/** True if `value` is a tracking proxy. */
export function isTracked(value: unknown): boolean {
	return typeof value === 'object' && value !== null && safeStateOf(value) !== undefined
}

/** The raw object behind a tracking proxy (or the value itself). Never records a read. */
export function rawOf(value: object): object {
	const meta = safeStateOf(value)
	return meta !== undefined ? meta.target : value
}

/**
 * Returns `value` with every tracking proxy replaced by its raw data. Untouched
 * subtrees are shared, not copied. Reading through this function is never
 * recorded. Use it before handing data to APIs that structured-clone.
 */
export function unwrap<T>(value: T): T {
	if (proxiesCreated === 0 || typeof value !== 'object' || value === null) return value
	return unwrapDeep(value, new Map(), false) as T
}

/**
 * `unwrap` for data about to be copied (structuredClone, postMessage, IndexedDB,
 * history state). Reads made on the copy are invisible, so every tracked subtree
 * that goes into it is recorded as a bulk read, the way JSON.stringify is.
 */
export function unwrapForCopy<T>(value: T): T {
	if (proxiesCreated === 0 || typeof value !== 'object' || value === null) return value
	return unwrapDeep(value, new Map(), true) as T
}

const unwrapDeep = (value: unknown, seen: Map<object, unknown>, copying: boolean): unknown => {
	if (typeof value !== 'object' || value === null) return value
	const meta = safeStateOf(value)
	const base: object = meta !== undefined ? meta.target : value
	if (copying && meta !== undefined && meta.serializedMark !== epoch) {
		walkBulk(meta.ctx, meta.node, value)
		scheduleEpoch()
	}
	if (meta === undefined) {
		try {
			if (!isTrackable(base)) return value
		} catch {
			return value // revoked proxy or exotic object: leave it to the caller
		}
	}
	const done = seen.get(value)
	if (done !== undefined) return done
	seen.set(value, base) // provisional, for cycles

	if (Array.isArray(base)) {
		let copy: unknown[] | undefined
		for (let i = 0; i < base.length; i++) {
			const item: unknown = base[i]
			const next = unwrapDeep(item, seen, copying)
			if (next !== item) {
				copy ??= base.slice()
				copy[i] = next
			}
		}
		const result = copy ?? base
		seen.set(value, result)
		return result
	}

	const obj = base as Record<string, unknown>
	let copy: Record<string, unknown> | undefined
	for (const key in obj) {
		if (!hasOwn.call(obj, key)) continue
		const item = obj[key]
		const next = unwrapDeep(item, seen, copying)
		if (next !== item) {
			copy ??= { ...obj }
			copy[key] = next
		}
	}
	const result = copy ?? base
	seen.set(value, result)
	return result
}

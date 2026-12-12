/**
 * Path normalisation shared by the main-thread tracker and the inventory walker
 * (which may run in a worker). Both must produce byte-identical path strings.
 *
 * Format:
 *   items            plain key
 *   items[*]         any array element
 *   items[*].price   nested key under array elements
 *   byId.{*}.name    dynamic (id-like) object keys collapsed
 *   ["a.b"]          keys that aren't simple identifiers are quoted
 */

export const STAR = '[*]'
export const DYNAMIC = '{*}'

export const DEFAULT_DYNAMIC_KEYS: readonly RegExp[] = [
	/^\d+$/,
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
	/^[0-9a-f]{16,}$/i,
]

const SIMPLE_KEY = /^[A-Za-z_$][\w$-]*$/

export function joinKey(parent: string, key: string): string {
	if (SIMPLE_KEY.test(key)) return parent === '' ? key : `${parent}.${key}`
	return `${parent}[${JSON.stringify(key)}]`
}

export function joinStar(parent: string): string {
	return parent + STAR
}

export function joinDynamic(parent: string): string {
	return parent === '' ? DYNAMIC : `${parent}.${DYNAMIC}`
}

export function isDynamicKey(key: string, patterns: readonly RegExp[]): boolean {
	for (let i = 0; i < patterns.length; i++) {
		if (patterns[i]!.test(key)) return true
	}
	return false
}

/** True for canonical array index strings ("0", "1", ... but not "01" or "-1"). */
export function isIndexKey(key: string): boolean {
	const len = key.length
	if (len === 0 || len > 10) return false
	const first = key.charCodeAt(0)
	if (first === 48) return len === 1 // "0"
	if (first < 49 || first > 57) return false
	for (let i = 1; i < len; i++) {
		const c = key.charCodeAt(i)
		if (c < 48 || c > 57) return false
	}
	return true
}

export interface PathConfig {
	readonly dynamicKeys: readonly RegExp[]
	readonly maxKeysPerObject: number
	readonly maxDepth: number
}

/** Serializable form for sending to a worker. */
export interface SerializedPathConfig {
	readonly dynamicKeys: ReadonlyArray<{ source: string; flags: string }>
	readonly maxKeysPerObject: number
	readonly maxDepth: number
}

export function serializePathConfig(config: PathConfig): SerializedPathConfig {
	return {
		dynamicKeys: config.dynamicKeys.map((r) => ({ source: r.source, flags: r.flags })),
		maxKeysPerObject: config.maxKeysPerObject,
		maxDepth: config.maxDepth,
	}
}

export function deserializePathConfig(config: SerializedPathConfig): PathConfig {
	return {
		dynamicKeys: config.dynamicKeys.map((r) => new RegExp(r.source, r.flags)),
		maxKeysPerObject: config.maxKeysPerObject,
		maxDepth: config.maxDepth,
	}
}

// ---------------------------------------------------------------------------
// Interned path tree (main thread hot path)
// ---------------------------------------------------------------------------

export interface PathNode {
	readonly id: number
	readonly path: string
	readonly depth: number
	/** key → child. Dynamic keys map to the shared `{*}` child. */
	children: Map<string, PathNode> | undefined
	/** Number of distinct named (non-dynamic) children; drives the overflow cap. */
	named: number
	star: PathNode | undefined
	dynamic: PathNode | undefined
	/**
	 * One-entry cache of the last response that read this path, and which read
	 * kinds it has recorded. Makes repeated reads in loops (`items.map(i => i.price)`)
	 * cost a pointer compare instead of a Map lookup.
	 */
	lastCtx: object | undefined
	lastBits: number
	/**
	 * Epoch in which some object at this path had its keys enumerated. Lets a
	 * deep-equal that walks one response and reads the other (old vs new data)
	 * classify both sides as one bulk walk; see `read` in proxy.ts.
	 */
	walkEpoch: number
}

export interface PathTable {
	readonly root: PathNode
	readonly byId: PathNode[]
	child(parent: PathNode, key: string): PathNode | undefined
	star(parent: PathNode): PathNode | undefined
	/** The shared `{*}` child, for paths written with it. */
	dynamic(parent: PathNode): PathNode | undefined
}

export function createPathTable(config: PathConfig): PathTable {
	const byId: PathNode[] = []

	const make = (path: string, depth: number): PathNode => {
		const node: PathNode = {
			id: byId.length,
			path,
			depth,
			children: undefined,
			named: 0,
			star: undefined,
			dynamic: undefined,
			lastCtx: undefined,
			lastBits: 0,
			walkEpoch: 0,
		}
		byId.push(node)
		return node
	}

	const root = make('', 0)

	const dynamicChild = (parent: PathNode): PathNode => {
		if (parent.dynamic === undefined)
			parent.dynamic = make(joinDynamic(parent.path), parent.depth + 1)
		return parent.dynamic
	}

	return {
		root,
		byId,
		child(parent, key) {
			const hit = parent.children?.get(key)
			if (hit !== undefined) return hit
			if (parent.depth >= config.maxDepth) return undefined
			if (parent.children === undefined) parent.children = new Map()
			const children = parent.children
			if (isDynamicKey(key, config.dynamicKeys) || parent.named >= config.maxKeysPerObject) {
				const node = dynamicChild(parent)
				// Cache id-like keys only while the map is small, so records keyed by
				// thousands of ids can't grow it without bound.
				if (children.size < config.maxKeysPerObject * 4) children.set(key, node)
				return node
			}
			const node = make(joinKey(parent.path, key), parent.depth + 1)
			parent.named++
			children.set(key, node)
			return node
		},
		star(parent) {
			if (parent.star !== undefined) return parent.star
			if (parent.depth >= config.maxDepth) return undefined
			parent.star = make(joinStar(parent.path), parent.depth + 1)
			return parent.star
		},
		dynamic(parent) {
			if (parent.dynamic !== undefined) return parent.dynamic
			if (parent.depth >= config.maxDepth) return undefined
			return dynamicChild(parent)
		},
	}
}

const PATH_SEGMENT = /\[\*\]|\{\*\}|\["(?:[^"\\]|\\.)*"\]|[^.[]+/g

/**
 * The node for a path written out (`items[*].price.amount`, `byId.{*}.name`,
 * `["odd key"]`), as the edge proxy's filter IDs write them. Keys go through
 * `child`, so id-like keys land on `{*}` exactly as reads do. Undefined past
 * `maxDepth` or for an unparseable path.
 */
export function nodeFor(table: PathTable, path: string): PathNode | undefined {
	let node: PathNode | undefined = table.root
	for (const segment of path.match(PATH_SEGMENT) ?? []) {
		if (node === undefined) return undefined
		if (segment === STAR) node = table.star(node)
		else if (segment === DYNAMIC) node = table.dynamic(node)
		else if (segment.startsWith('["')) {
			let key: unknown
			try {
				key = JSON.parse(segment.slice(1, -1))
			} catch {
				return undefined
			}
			if (typeof key !== 'string') return undefined
			node = table.child(node, key)
		} else node = table.child(node, segment)
	}
	return node === table.root ? undefined : node
}

// ---------------------------------------------------------------------------
// Inventory walker (worker or idle main thread)
// ---------------------------------------------------------------------------

/**
 * Raw size facts for one path, summed over every value seen at it:
 * [occurrences, chars, extra].
 *   occurrences  values at the path (for `[*]`: array elements walked)
 *   chars        JSON characters of values without children: primitives
 *                (strings with their quotes) and empty `{}` / `[]`
 *   extra        for `[*]`: elements present, walked or not; for `{*}`:
 *                JSON characters of the keys (with quotes); otherwise 0
 * The dashboard rebuilds sizes from these; the SDK does no modelling.
 */
export type SizeFacts = [occurrences: number, chars: number, extra: number]

/**
 * JSON types seen at a path, one bit each, combined with OR:
 * string 1, number 2, boolean 4, null 8, object 16, array 32.
 */
export const TYPE_BIT = {
	string: 1,
	number: 2,
	boolean: 4,
	null: 8,
	object: 16,
	array: 32,
} as const

const PRIMITIVE_BIT: Readonly<Record<string, number>> = { string: 1, number: 2, boolean: 4 }
/** The TYPE_BIT of a JSON value (written without the table, so the walk stays small). */
export const typeBit = (value: unknown): number =>
	value === null ? 8 : Array.isArray(value) ? 32 : (PRIMITIVE_BIT[typeof value] ?? 16)

/** What one inventory walk found. */
export interface PathInventory {
	/** Every normalised path present, once each however many array elements hold it. */
	readonly paths: Set<string>
	/** path → JSON types seen there (TYPE_BIT, combined). Part of the shape, so always collected. */
	readonly types: Map<string, number>
	/** When measured: raw size facts per path (see SizeFacts). */
	readonly sizes: Map<string, SizeFacts> | undefined
}

/** JSON characters of a value without children (strings count UTF-16 units and skip escapes). */
export const leafChars = (value: unknown): number =>
	typeof value === 'string'
		? value.length + 2
		: typeof value === 'number'
			? Number.isFinite(value)
				? String(value).length
				: 4 // serialized as null
			: typeof value === 'boolean'
				? value
					? 4
					: 5
				: 4 // null

/**
 * Walks `data` once, listing every normalised path present and, with
 * `measure`, raw size facts for each. Runs in the worker or in idle time on
 * the main thread.
 */
/**
 * Where the app's own placeholders went, with the removed values' original
 * types: parent object → key → TYPE_BIT. The inventory records those types
 * (and treats the field as a leaf), so a placeholder of another type (`"0"`
 * for a number) doesn't reach the dashboard as a change in the API.
 */
export type TypeHints = WeakMap<object, Map<string, number>>

export function inventoryPaths(
	data: unknown,
	config: PathConfig,
	maxArrayItems: number,
	measure: boolean,
	/** Resolves tracking proxies to raw data so the walk never triggers traps. */
	raw: (value: object) => object = (value) => value,
	out: Set<string> = new Set(),
	hints?: TypeHints,
): PathInventory {
	// Named-key count per path, mirroring PathTable's overflow cap. (Which keys
	// overflow can differ from the main thread when an object has more than
	// `maxKeysPerObject` keys, because reads and enumeration happen in different
	// orders; that only affects pathological objects.)
	const named = new Map<string, Set<string>>()
	const types = new Map<string, number>()
	const sizes = measure ? new Map<string, SizeFacts>() : undefined
	const note = (path: string, chars: number, extra: number) => {
		if (sizes === undefined || path === '') return
		const facts = sizes.get(path)
		if (facts === undefined) sizes.set(path, [1, chars, extra])
		else {
			facts[0]++
			facts[1] += chars
			facts[2] += extra
		}
	}
	const walk = (input: unknown, path: string, depth: number, keyChars: number, hint?: number) => {
		const value = input !== null && typeof input === 'object' ? raw(input) : input
		if (hint !== undefined) {
			// The app's own placeholder: record the removed value's type, not the placeholder's.
			types.set(path, (types.get(path) ?? 0) | hint)
			return note(path, 0, keyChars)
		}
		if (path !== '') types.set(path, (types.get(path) ?? 0) | typeBit(value))
		if (value === null || typeof value !== 'object') return note(path, leafChars(value), keyChars)
		if (depth >= config.maxDepth) return note(path, 0, keyChars)
		if (Array.isArray(value)) {
			note(path, value.length === 0 ? 2 : 0, keyChars)
			if (value.length === 0) return
			const childPath = joinStar(path)
			out.add(childPath)
			const n = Math.min(value.length, maxArrayItems)
			for (let i = 0; i < n; i++) walk(value[i], childPath, depth + 1, 0)
			// Elements present, walked or not: the dashboard scales from walked to present.
			const facts = sizes?.get(childPath)
			if (facts !== undefined) facts[2] += value.length
			return
		}
		const record = value as Record<string, unknown>
		const placed = hints?.get(record)
		let keys = 0
		for (const key in record) {
			if (!Object.hasOwn(record, key)) continue
			keys++
			let childPath: string
			let dynamic = isDynamicKey(key, config.dynamicKeys)
			if (dynamic) {
				childPath = joinDynamic(path)
			} else {
				let seen = named.get(path)
				if (seen === undefined) {
					seen = new Set()
					named.set(path, seen)
				}
				if (seen.has(key) || seen.size < config.maxKeysPerObject) {
					seen.add(key)
					childPath = joinKey(path, key)
				} else {
					childPath = joinDynamic(path)
					dynamic = true
				}
			}
			out.add(childPath)
			// A collapsed key's name isn't in the path, so its length is kept here.
			walk(record[key], childPath, depth + 1, dynamic ? key.length + 2 : 0, placed?.get(key))
		}
		note(path, keys === 0 ? 2 : 0, keyChars)
	}
	walk(data, '', 0, 0)
	return { paths: out, types, sizes }
}

/**
 * Collects every normalised path present in `data`. Each path appears once
 * regardless of how many array elements contain it.
 */
export function collectPaths(
	data: unknown,
	config: PathConfig,
	maxArrayItems: number,
	out: Set<string> = new Set(),
	/** Resolves tracking proxies to raw data so the walk never triggers traps. */
	raw: (value: object) => object = (value) => value,
): Set<string> {
	return inventoryPaths(data, config, maxArrayItems, false, raw, out).paths
}

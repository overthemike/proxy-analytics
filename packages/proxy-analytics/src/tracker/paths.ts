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
	}
}

// ---------------------------------------------------------------------------
// Inventory walker (worker or idle main thread)
// ---------------------------------------------------------------------------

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
	// Named-key count per path, mirroring PathTable's overflow cap. (Which keys
	// overflow can differ from the main thread when an object has more than
	// `maxKeysPerObject` keys, because reads and enumeration happen in different
	// orders; that only affects pathological objects.)
	const named = new Map<string, Set<string>>()
	const walk = (input: unknown, path: string, depth: number) => {
		if (input === null || typeof input !== 'object' || depth >= config.maxDepth) return
		const value = raw(input)
		if (Array.isArray(value)) {
			if (value.length === 0) return
			const childPath = joinStar(path)
			out.add(childPath)
			const n = Math.min(value.length, maxArrayItems)
			for (let i = 0; i < n; i++) walk(value[i], childPath, depth + 1)
			return
		}
		const record = value as Record<string, unknown>
		for (const key in record) {
			if (!Object.hasOwn(record, key)) continue
			let childPath: string
			if (isDynamicKey(key, config.dynamicKeys)) {
				childPath = joinDynamic(path)
			} else {
				let keys = named.get(path)
				if (keys === undefined) {
					keys = new Set()
					named.set(path, keys)
				}
				if (keys.has(key) || keys.size < config.maxKeysPerObject) {
					keys.add(key)
					childPath = joinKey(path, key)
				} else {
					childPath = joinDynamic(path)
				}
			}
			out.add(childPath)
			walk(record[key], childPath, depth + 1)
		}
	}
	walk(data, '', 0)
	return out
}

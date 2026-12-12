import { type LeafType, parseId } from '@proxy-analytics/protocol'
import type { ReportError } from './plugins'
import { TYPE_BIT, type TypeHints, typeBit } from './tracker/paths'
import type { RemovedField, ResponseEvent } from './types'

/** Where the app's own placeholders went: for the inventory's types, and its counts. */
export interface Placed {
	readonly hints: TypeHints
	/** removed path → JSON type of the placeholder used (TYPE_BIT) */
	readonly custom: ReadonlyMap<string, number>
}

const LEAF_BIT: Readonly<Record<LeafType, number>> = {
	string: TYPE_BIT.string,
	number: TYPE_BIT.number,
	boolean: TYPE_BIT.boolean,
	null: TYPE_BIT.null,
	emptyObject: TYPE_BIT.object,
	emptyArray: TYPE_BIT.array,
}

const SEGMENT = /\[\*\]|\{\*\}|\["(?:[^"\\]|\\.)*"\]|[^.[]+/g

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value)

/** The objects holding the last segment of `path` (expanding `[*]` and `{*}`), and that key. */
function holders(
	root: unknown,
	path: string,
): { parents: Record<string, unknown>[]; key: string } | undefined {
	const segments = path.match(SEGMENT)
	const last = segments?.pop()
	if (segments == null || last === undefined || last === '[*]' || last === '{*}') return undefined
	const key = last.startsWith('["') ? (JSON.parse(last) as string[])[0] : last
	if (key === undefined) return undefined
	let level: unknown[] = [root]
	for (const segment of segments) {
		const next: unknown[] = []
		for (const value of level) {
			if (segment === '[*]') {
				if (Array.isArray(value)) next.push(...value)
			} else if (segment === '{*}') {
				if (isRecord(value)) next.push(...Object.values(value))
			} else if (isRecord(value)) {
				const name = segment.startsWith('["') ? (JSON.parse(segment) as string[])[0] : segment
				if (name !== undefined && Object.hasOwn(value, name)) next.push(value[name])
			}
		}
		level = next
	}
	return { parents: level.filter(isRecord), key }
}

/** A copy for each place it goes: one response mutating its placeholder can't reach another. */
const copy = (value: unknown): unknown =>
	value !== null && typeof value === 'object' ? structuredClone(value) : value

/**
 * Swaps the protocol's placeholders for the app's own (the `placeholder` option),
 * in place, after `verify` filled them in. Called once per removed path;
 * `undefined` keeps the default. A throwing function, or a value that isn't
 * JSON (a function, symbol, bigint), is reported and that path keeps the
 * default. Returns, for the inventory, where custom values went (`hints`) and
 * which fields got one, with the JSON type of the value used (`custom`).
 */
export function applyPlaceholders(
	value: unknown,
	id: string,
	event: ResponseEvent,
	placeholder: (field: RemovedField) => unknown,
	report: ReportError,
): Placed | undefined {
	const removed = parseId(id)?.removed
	if (removed === undefined || removed.length === 0) return undefined
	let hints: TypeHints | undefined
	let used: Map<string, number> | undefined
	for (const { path, type } of removed) {
		let custom: unknown
		try {
			custom = placeholder({ endpoint: event.endpoint, path, type, url: event.url })
		} catch (error) {
			report(error, 'filter')
			continue
		}
		if (custom === undefined) continue
		if (typeof custom === 'function' || typeof custom === 'symbol' || typeof custom === 'bigint') {
			report(
				new TypeError(`placeholder for ${path} must be a JSON value, got a ${typeof custom}`),
				'filter',
			)
			continue
		}
		const found = holders(value, path)
		if (found === undefined) continue
		for (const parent of found.parents) {
			if (!Object.hasOwn(parent, found.key)) continue
			try {
				parent[found.key] = copy(custom)
			} catch (error) {
				report(error, 'filter') // not cloneable (a class instance with methods, say)
				break
			}
			hints ??= new WeakMap()
			let keys = hints.get(parent)
			if (keys === undefined) {
				keys = new Map()
				hints.set(parent, keys)
			}
			keys.set(found.key, LEAF_BIT[type])
			used ??= new Map()
			used.set(path, typeBit(parent[found.key]))
		}
	}
	return hints && used ? { hints, custom: used } : undefined
}

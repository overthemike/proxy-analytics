import { unwrapForCopy } from '../tracker/proxy'

type AnyFn = (this: unknown, ...args: unknown[]) => unknown

/**
 * Proxies can't be structured-cloned (DataCloneError). These APIs clone their
 * argument, so we hand them the raw data instead, and record what was cloned as
 * a bulk read (reads on the clone are invisible to us). Untouched subtrees are
 * shared, and this is a no-op until the first proxy exists.
 */
const TARGETS: ReadonlyArray<{ owner: string; method: string; arg: number; ownOnly?: boolean }> = [
	{ owner: 'globalThis', method: 'structuredClone', arg: 0 },
	{ owner: 'Window', method: 'postMessage', arg: 0 },
	// Some engines define postMessage on the window object itself.
	{ owner: 'globalThis', method: 'postMessage', arg: 0, ownOnly: true },
	{ owner: 'Worker', method: 'postMessage', arg: 0 },
	{ owner: 'MessagePort', method: 'postMessage', arg: 0 },
	{ owner: 'BroadcastChannel', method: 'postMessage', arg: 0 },
	{ owner: 'ServiceWorker', method: 'postMessage', arg: 0 },
	{ owner: 'IDBObjectStore', method: 'put', arg: 0 },
	{ owner: 'IDBObjectStore', method: 'add', arg: 0 },
	{ owner: 'IDBCursor', method: 'update', arg: 0 },
	{ owner: 'History', method: 'pushState', arg: 0 },
	{ owner: 'History', method: 'replaceState', arg: 0 },
]

export function patchCloneSafety(): () => void {
	const g = globalThis as unknown as Record<string, unknown>
	const restores: Array<() => void> = []

	for (const t of TARGETS) {
		const holder =
			t.owner === 'globalThis'
				? g
				: (g[t.owner] as { prototype?: Record<string, unknown> } | undefined)?.prototype
		if (holder === undefined || holder === null) continue
		if (t.ownOnly === true && !Object.hasOwn(holder, t.method)) continue
		const original = holder[t.method]
		if (typeof original !== 'function') continue
		const fn = original as AnyFn
		const patched = function (this: unknown, ...args: unknown[]): unknown {
			if (args.length > t.arg) args[t.arg] = unwrapForCopy(args[t.arg])
			return Reflect.apply(fn, this, args)
		}
		Object.defineProperty(patched, 'name', { value: t.method })
		holder[t.method] = patched
		restores.push(() => {
			if (holder[t.method] === patched) holder[t.method] = original
		})
	}

	return () => {
		for (const restore of restores.splice(0)) restore()
	}
}

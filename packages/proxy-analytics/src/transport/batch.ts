import { KEEPALIVE_LIMIT, PAYLOAD_VERSION } from '../constants'
import type { PathTable } from '../tracker/paths'
import type { EndpointStats } from '../tracker/proxy'
import type {
	Batch,
	EndpointBatch,
	PlaceholderTuple,
	PresenceTuple,
	ReadTuple,
	SizeTuple,
	TypeTuple,
} from '../types'
import type { InventorySnapshot } from './inventory'

/** Reads taken out of the live counters (which are reset). */
export type ReadsSnapshot = Array<{
	key: string
	responses: number
	reads: Array<[string, number, number, number]>
}>

export function takeReads(stats: Iterable<EndpointStats>, table: PathTable): ReadsSnapshot {
	const out: ReadsSnapshot = []
	for (const s of stats) {
		if (s.responses === 0 && s.counts.size === 0) continue
		const reads: Array<[string, number, number, number]> = []
		for (const [id, c] of s.counts) reads.push([table.byId[id]!.path, c.any, c.direct, c.bulk])
		out.push({ key: s.key, responses: s.responses, reads })
		s.responses = 0
		s.counts.clear()
	}
	return out
}

export function buildBatch(
	sid: string,
	rate: number,
	reads: ReadsSnapshot,
	inventory: InventorySnapshot,
): Batch | undefined {
	const dict = new Map<string, number>()
	const paths: string[] = []
	const idx = (path: string): number => {
		let i = dict.get(path)
		if (i === undefined) {
			i = paths.length
			paths.push(path)
			dict.set(path, i)
		}
		return i
	}

	const byKey = new Map<string, EndpointBatch>()
	const entry = (key: string): EndpointBatch => {
		let e = byKey.get(key)
		if (e === undefined) {
			e = { key }
			byKey.set(key, e)
		}
		return e
	}

	for (const r of reads) {
		const e = entry(r.key)
		e.responses = r.responses
		if (r.reads.length > 0) {
			e.reads = r.reads.map(([p, any, direct, bulk]): ReadTuple => [idx(p), any, direct, bulk])
		}
	}
	for (const [key, inv] of inventory) {
		if (inv.inventoried === 0) continue
		const e = entry(key)
		e.inventoried = inv.inventoried
		const present: PresenceTuple[] = []
		for (const [p, count] of inv.present) present.push([idx(p), count])
		e.present = present
		const types: TypeTuple[] = []
		for (const [p, bits] of inv.types) if (bits) types.push([idx(p), bits])
		if (types.length > 0) e.types = types
		const [measured, bodies, bodyChars, timed, encoded, decoded, filtered, filteredChars] =
			inv.totals
		if (measured) {
			e.sized = measured
			const sizes: SizeTuple[] = []
			for (const [p, [n, chars, extra]] of inv.sizes)
				sizes.push(extra ? [idx(p), n, chars, extra] : [idx(p), n, chars])
			e.sizes = sizes
		}
		if (bodies) e.body = [bodies, bodyChars!]
		if (timed) e.wire = [timed, encoded!, decoded!]
		if (filtered) e.filtered = [filtered, filteredChars!]
		if (inv.custom.size > 0) {
			const placeholders: PlaceholderTuple[] = []
			for (const [p, [n, bits]] of inv.custom) placeholders.push([idx(p), n, bits])
			e.placeholders = placeholders
		}
	}

	if (byKey.size === 0) return undefined
	return { v: PAYLOAD_VERSION, sid, ts: Date.now(), rate, paths, endpoints: [...byKey.values()] }
}

export type Sender = (batch: Batch, options: { unload: boolean }) => Promise<void>

/**
 * POSTs batches as `text/plain` JSON: a CORS "simple request", so cross-origin
 * collectors never trigger a preflight. Uses sendBeacon during unload and the
 * original (unpatched) fetch otherwise.
 */
export function createSender(endpoint: string, originalFetch: typeof fetch | undefined): Sender {
	return async (batch, { unload }) => {
		const body = JSON.stringify(batch)
		const nav = (
			globalThis as { navigator?: { sendBeacon?: (url: string, data: string) => boolean } }
		).navigator
		if (unload && typeof nav?.sendBeacon === 'function') {
			if (nav.sendBeacon(endpoint, body)) return
		}
		if (originalFetch === undefined) return
		const res = await originalFetch(endpoint, {
			method: 'POST',
			body,
			headers: { 'content-type': 'text/plain;charset=UTF-8' },
			credentials: 'omit',
			keepalive: body.length < KEEPALIVE_LIMIT,
		})
		if (!res.ok) throw new Error(`collector responded ${res.status}`)
	}
}

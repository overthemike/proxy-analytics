/**
 * Compressed and decoded body sizes of a response, from the browser's
 * Resource Timing entries. Best effort, and undefined whenever it can't tell:
 * - cross-origin APIs report zeros unless they send `Timing-Allow-Origin`;
 * - the entry is looked up by URL, so two requests to the same URL at the
 *   same moment can swap sizes (they're usually alike);
 * - pages that never clear the Resource Timing buffer stop getting entries once
 *   it's full, so only an entry that finished in the last few seconds counts.
 */

type Timing = { encodedBodySize?: number; decodedBodySize?: number; responseEnd?: number }
interface PerformanceLike {
	now(): number
	getEntriesByName(name: string, type?: string): ArrayLike<Timing>
}

/** An entry older than this belongs to an earlier request to the same URL. */
const RECENT_MS = 5_000

export function wireSizes(
	url: URL | undefined,
): readonly [encoded: number, decoded: number] | undefined {
	if (url === undefined) return undefined
	const perf = (globalThis as { performance?: Partial<PerformanceLike> }).performance
	if (typeof perf?.getEntriesByName !== 'function' || typeof perf.now !== 'function')
		return undefined
	try {
		const entries = perf.getEntriesByName(url.href, 'resource')
		const last = entries[entries.length - 1]
		if (last === undefined) return undefined
		const { encodedBodySize: encoded = 0, decodedBodySize: decoded = 0, responseEnd = 0 } = last
		if (encoded <= 0 || decoded <= 0 || perf.now() - responseEnd > RECENT_MS) return undefined
		return [encoded, decoded]
	} catch {
		return undefined
	}
}

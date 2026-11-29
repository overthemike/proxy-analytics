import type { Batch } from 'proxy-analytics'

export interface PathTotals {
	path: string
	/** Responses (among inventoried ones) that contained this path. */
	present: number
	/** Responses in which the path was read at all / directly / during a bulk walk. */
	any: number
	direct: number
	bulk: number
}

export interface EndpointTotals {
	key: string
	responses: number
	inventoried: number
	sessions: number
	firstSeen: number
	lastSeen: number
	paths: PathTotals[]
}

export interface Report {
	generatedAt: number
	batches: number
	sessions: number
	endpoints: EndpointTotals[]
}

/** Serializable state for persistence. */
export interface AggregatorState {
	batches: number
	sessions: string[]
	endpoints: Array<{
		key: string
		responses: number
		inventoried: number
		sessions: string[]
		firstSeen: number
		lastSeen: number
		paths: PathTotals[]
	}>
}

export interface Aggregator {
	ingest(batch: Batch): void
	report(): Report
	reset(): void
	toState(): AggregatorState
	load(state: AggregatorState): void
}

interface EndpointEntry {
	key: string
	responses: number
	inventoried: number
	sessions: Set<string>
	firstSeen: number
	lastSeen: number
	paths: Map<string, PathTotals>
}

/** In-memory aggregation. Counts are summed as sent; rates are derived at report time. */
export function createAggregator(): Aggregator {
	let batches = 0
	let sessions = new Set<string>()
	let endpoints = new Map<string, EndpointEntry>()

	const endpoint = (key: string, now: number): EndpointEntry => {
		let e = endpoints.get(key)
		if (e === undefined) {
			e = {
				key,
				responses: 0,
				inventoried: 0,
				sessions: new Set(),
				firstSeen: now,
				lastSeen: now,
				paths: new Map(),
			}
			endpoints.set(key, e)
		}
		return e
	}

	const path = (e: EndpointEntry, p: string): PathTotals => {
		let t = e.paths.get(p)
		if (t === undefined) {
			t = { path: p, present: 0, any: 0, direct: 0, bulk: 0 }
			e.paths.set(p, t)
		}
		return t
	}

	return {
		ingest(batch) {
			const now = Date.now()
			batches++
			sessions.add(batch.sid)
			for (const eb of batch.endpoints) {
				const e = endpoint(eb.key, now)
				e.lastSeen = now
				e.sessions.add(batch.sid)
				e.responses += eb.responses ?? 0
				e.inventoried += eb.inventoried ?? 0
				for (const [i, any, direct, bulk] of eb.reads ?? []) {
					const name = batch.paths[i]
					if (name === undefined) continue
					const t = path(e, name)
					t.any += any
					t.direct += direct
					t.bulk += bulk
				}
				for (const [i, count] of eb.present ?? []) {
					const name = batch.paths[i]
					if (name === undefined) continue
					path(e, name).present += count
				}
			}
		},

		report() {
			return {
				generatedAt: Date.now(),
				batches,
				sessions: sessions.size,
				endpoints: [...endpoints.values()]
					.map((e) => ({
						key: e.key,
						responses: e.responses,
						inventoried: e.inventoried,
						sessions: e.sessions.size,
						firstSeen: e.firstSeen,
						lastSeen: e.lastSeen,
						paths: [...e.paths.values()].sort((a, b) => a.path.localeCompare(b.path)),
					}))
					.sort((a, b) => b.responses - a.responses || a.key.localeCompare(b.key)),
			}
		},

		reset() {
			batches = 0
			sessions = new Set()
			endpoints = new Map()
		},

		toState() {
			return {
				batches,
				sessions: [...sessions],
				endpoints: [...endpoints.values()].map((e) => ({
					key: e.key,
					responses: e.responses,
					inventoried: e.inventoried,
					sessions: [...e.sessions],
					firstSeen: e.firstSeen,
					lastSeen: e.lastSeen,
					paths: [...e.paths.values()],
				})),
			}
		},

		load(state) {
			batches = state.batches
			sessions = new Set(state.sessions)
			endpoints = new Map(
				state.endpoints.map((e) => [
					e.key,
					{
						...e,
						sessions: new Set(e.sessions),
						paths: new Map(e.paths.map((p) => [p.path, { ...p }])),
					},
				]),
			)
		},
	}
}

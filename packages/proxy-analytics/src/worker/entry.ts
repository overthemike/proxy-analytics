/**
 * Worker entry. Bundled to a standalone script by scripts/build-worker.mjs and
 * shipped both inline (blob URL) and as dist/worker.js for self-hosting under
 * strict CSP. It only parses response bodies and inventories their paths, so
 * the main thread never pays for a second JSON.parse.
 */
import { collectPaths, deserializePathConfig, type PathConfig } from '../tracker/paths'
import type { FromWorker, ToWorker, WireInventory } from './protocol'

interface WorkerScope {
	onmessage: ((event: { data: ToWorker }) => void) | null
	postMessage(message: FromWorker): void
}

const scope = globalThis as unknown as WorkerScope

let config: PathConfig | undefined
let maxArrayItems = 100
let inventory = new Map<string, { inventoried: number; present: Map<string, number> }>()

scope.onmessage = (event) => {
	const msg = event.data
	switch (msg.t) {
		case 'init':
			config = deserializePathConfig(msg.paths)
			maxArrayItems = msg.maxArrayItems
			scope.postMessage({ t: 'ready' })
			return
		case 'body': {
			if (config === undefined) return
			let data: unknown
			try {
				data = JSON.parse(msg.text)
			} catch {
				return
			}
			const paths = collectPaths(data, config, maxArrayItems)
			let entry = inventory.get(msg.e)
			if (entry === undefined) {
				entry = { inventoried: 0, present: new Map() }
				inventory.set(msg.e, entry)
			}
			entry.inventoried++
			for (const path of paths) entry.present.set(path, (entry.present.get(path) ?? 0) + 1)
			return
		}
		case 'drain': {
			const wire: WireInventory = []
			for (const [endpoint, entry] of inventory) {
				wire.push([endpoint, entry.inventoried, [...entry.present]])
			}
			inventory = new Map()
			scope.postMessage({ t: 'drained', id: msg.id, inventory: wire })
			return
		}
	}
}

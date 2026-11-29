/**
 * Worker entry. Bundled to a standalone script by scripts/build-worker.mjs and
 * shipped both inline (blob URL) and as dist/worker.js for self-hosting under
 * strict CSP. It only parses response bodies and lists their paths, so the
 * main thread never pays for a second JSON.parse. Results go straight back
 * (see protocol.ts): the worker holds nothing that an unload could lose.
 */
import { collectPaths, deserializePathConfig, type PathConfig } from '../tracker/paths'
import type { FromWorker, ToWorker } from './protocol'

interface WorkerScope {
	onmessage: ((event: { data: ToWorker }) => void) | null
	postMessage(message: FromWorker): void
}

const scope = globalThis as unknown as WorkerScope

let config: PathConfig | undefined
let maxArrayItems = 100

scope.onmessage = (event) => {
	const msg = event.data
	if (msg.t === 'init') {
		config = deserializePathConfig(msg.paths)
		maxArrayItems = msg.maxArrayItems
		scope.postMessage({ t: 'ready' })
		return
	}
	if (msg.t === 'body') {
		let paths: string[] | null = null
		if (config !== undefined) {
			try {
				paths = [...collectPaths(JSON.parse(msg.text), config, maxArrayItems)]
			} catch {
				paths = null
			}
		}
		scope.postMessage({ t: 'paths', id: msg.id, paths })
	}
}

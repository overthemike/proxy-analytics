import type { SerializedPathConfig } from '../tracker/paths'

export type ToWorker =
	| { t: 'init'; paths: SerializedPathConfig; maxArrayItems: number }
	| { t: 'body'; id: number; text: string }

/**
 * The worker answers every body right away with its paths (`null` if it
 * couldn't parse it) and keeps no state, so the page always holds everything
 * processed so far: a synchronous unload flush loses nothing.
 */
export type FromWorker = { t: 'ready' } | { t: 'paths'; id: number; paths: string[] | null }

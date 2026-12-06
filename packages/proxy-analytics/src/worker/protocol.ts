import type { SerializedPathConfig } from '../tracker/paths'

export type ToWorker =
	| { t: 'init'; paths: SerializedPathConfig; maxArrayItems: number }
	| { t: 'body'; id: number; text: string; measure: boolean }

/**
 * The worker answers every body right away with its paths (`null` if it
 * couldn't parse it) and keeps no state, so the page always holds everything
 * processed so far: a synchronous unload flush loses nothing.
 */
export type FromWorker =
	| { t: 'ready' }
	| {
			t: 'paths'
			id: number
			/** `null` if the body couldn't be parsed. */
			paths: string[] | null
			/** JSON types seen per path (TYPE_BIT bits), in `paths` order. */
			types?: number[]
			/** When measured: size facts per path, flattened, three numbers per path in `paths` order. */
			sizes?: number[]
	  }

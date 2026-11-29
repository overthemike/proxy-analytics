import type { SerializedPathConfig } from '../tracker/paths'

export type ToWorker =
	| { t: 'init'; paths: SerializedPathConfig; maxArrayItems: number }
	| { t: 'body'; e: string; text: string }
	| { t: 'drain'; id: number }

/** Inventory as plain arrays so it structured-clones cheaply. */
export type WireInventory = Array<
	[endpoint: string, inventoried: number, present: Array<[string, number]>]
>

export type FromWorker = { t: 'ready' } | { t: 'drained'; id: number; inventory: WireInventory }

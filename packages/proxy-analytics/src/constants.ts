/**
 * The library name lives here and only here. It is deliberately NOT part of the
 * wire format (batches carry `v: 1` instead), so renaming the package before
 * publishing is a find-and-replace on this file plus package.json.
 */
export const LIBRARY_NAME = 'proxy-analytics'

/** Global registry slot used to prevent double installation. */
export const GLOBAL_KEY: symbol = Symbol.for(`${LIBRARY_NAME}/instance`)

/** Version of the batch payload sent to collectors. */
export const PAYLOAD_VERSION = 1 as const

export const DEFAULT_FLUSH_INTERVAL = 10_000
export const DEFAULT_PARSE_TTL = 10_000
export const DEFAULT_MAX_DEPTH = 32
export const DEFAULT_MAX_KEYS_PER_OBJECT = 256
export const DEFAULT_INVENTORY_MAX_ARRAY_ITEMS = 100
/** fetch keepalive bodies are capped at 64KiB by browsers; stay under it. */
export const KEEPALIVE_LIMIT = 60_000

/**
 * Set by proxy-analytics-edge on responses it removed fields from: a
 * genome/protocol ID naming each removed path and its type.
 */
export const FILTER_HEADER = 'x-pa-filter'

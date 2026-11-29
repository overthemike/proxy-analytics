import type { Engine } from '../engine'

/**
 * Lets JSON.parse recognise bodies that came from fenced responses (axios, ky
 * and anything else that reads text and parses it itself). Every other call
 * costs one `size` check: the hook only matches strings the engine registered.
 */
export function patchJsonParse(engine: Engine): () => void {
	const native = engine.nativeParse
	let active = true

	const parse = function parse(
		text: string,
		reviver?: (this: unknown, key: string, value: unknown) => unknown,
	): unknown {
		const result: unknown = reviver === undefined ? native(text) : native(text, reviver)
		if (!active || typeof text !== 'string' || !engine.hasExpected()) return result
		const event = engine.takeExpected(text)
		if (event === undefined) return result
		return engine.track(result, event, text)
	}

	JSON.parse = parse as typeof JSON.parse

	return () => {
		active = false
		if (JSON.parse === (parse as typeof JSON.parse)) JSON.parse = native
	}
}

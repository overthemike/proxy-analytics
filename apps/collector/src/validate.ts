import type { Batch, EndpointBatch } from 'proxy-analytics'

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
const isTuple = (v: unknown, length: number): v is number[] =>
	Array.isArray(v) && v.length === length && v.every(isCount)

const isEndpoint = (v: unknown, pathCount: number): v is EndpointBatch => {
	if (!isObject(v) || typeof v.key !== 'string' || v.key.length > 2048) return false
	if (v.responses !== undefined && !isCount(v.responses)) return false
	if (v.inventoried !== undefined && !isCount(v.inventoried)) return false
	if (v.reads !== undefined) {
		if (!Array.isArray(v.reads)) return false
		for (const r of v.reads) if (!isTuple(r, 4) || r[0]! >= pathCount) return false
	}
	if (v.present !== undefined) {
		if (!Array.isArray(v.present)) return false
		for (const p of v.present) if (!isTuple(p, 2) || p[0]! >= pathCount) return false
	}
	return true
}

/** Structural check for payload v1. Collectors should never trust clients. */
export function parseBatch(input: unknown): Batch | undefined {
	if (!isObject(input) || input.v !== 1) return undefined
	if (typeof input.sid !== 'string' || input.sid.length > 128) return undefined
	if (typeof input.ts !== 'number' || typeof input.rate !== 'number') return undefined
	if (!Array.isArray(input.paths) || !input.paths.every((p) => typeof p === 'string'))
		return undefined
	if (!Array.isArray(input.endpoints)) return undefined
	const pathCount = input.paths.length
	if (!input.endpoints.every((e) => isEndpoint(e, pathCount))) return undefined
	return input as unknown as Batch
}

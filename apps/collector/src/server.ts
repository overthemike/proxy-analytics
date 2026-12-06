import { readFile, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type Aggregator, type AggregatorState, createAggregator } from './aggregate'
import { parseBatch } from './validate'

export interface CollectorOptions {
	port?: number
	host?: string
	/** Persist aggregates to this JSON file (loaded on start, saved every few seconds). */
	dataFile?: string
	/** Max request body in bytes. Default 1 MiB. */
	maxBody?: number
	log?: (message: string) => void
}

export interface Collector {
	readonly url: string
	readonly aggregator: Aggregator
	close(): Promise<void>
}

const readBody = (req: IncomingMessage, limit: number): Promise<string> =>
	new Promise((resolve, reject) => {
		let size = 0
		const chunks: Buffer[] = []
		req.on('data', (chunk: Buffer) => {
			size += chunk.length
			if (size > limit) {
				reject(new Error('body too large'))
				req.destroy()
				return
			}
			chunks.push(chunk)
		})
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
		req.on('error', reject)
	})

const cors = (res: ServerResponse) => {
	res.setHeader('access-control-allow-origin', '*')
	res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
	res.setHeader('access-control-allow-headers', 'content-type')
}

const sendJson = (res: ServerResponse, status: number, body: unknown) => {
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store',
	})
	res.end(JSON.stringify(body))
}

/**
 * Reference collector:
 *   POST /collect       batches (text/plain or application/json)
 *   GET  /api/report    raw counts, summed per endpoint and path
 *   GET  /api/batches   the last batches as received
 *   POST /api/reset     clear everything
 *   GET  /              batch inspector
 */
export async function startCollector(options: CollectorOptions = {}): Promise<Collector> {
	const aggregator = createAggregator()
	const dashboard = await readFile(new URL('./dashboard.html', import.meta.url), 'utf8')
	const log = options.log ?? (() => {})
	const limit = options.maxBody ?? 1024 * 1024
	let dirty = false
	/** The most recent batches as received, newest first, for the inspector. */
	let recent: Array<{ receivedAt: number; bytes: number; batch: unknown }> = []

	if (options.dataFile !== undefined) {
		try {
			aggregator.load(JSON.parse(await readFile(options.dataFile, 'utf8')) as AggregatorState)
			log(`loaded ${options.dataFile}`)
		} catch {
			// first run
		}
	}

	const handle = async (req: IncomingMessage, res: ServerResponse) => {
		cors(res)
		const url = new URL(req.url ?? '/', 'http://collector')
		if (req.method === 'OPTIONS') {
			res.writeHead(204).end()
			return
		}
		if (req.method === 'POST' && url.pathname === '/collect') {
			let payload: unknown
			let body = ''
			try {
				body = await readBody(req, limit)
				payload = JSON.parse(body)
			} catch {
				sendJson(res, 400, { error: 'invalid JSON' })
				return
			}
			const batch = parseBatch(payload)
			if (batch === undefined) {
				sendJson(res, 422, { error: 'invalid batch' })
				return
			}
			aggregator.ingest(batch)
			recent = [{ receivedAt: Date.now(), bytes: body.length, batch: payload }, ...recent].slice(
				0,
				20,
			)
			dirty = true
			log(`batch from ${batch.sid.slice(0, 8)}: ${batch.endpoints.length} endpoint(s)`)
			res.writeHead(204).end()
			return
		}
		if (req.method === 'GET' && url.pathname === '/api/report') {
			sendJson(res, 200, aggregator.report())
			return
		}
		if (req.method === 'GET' && url.pathname === '/api/batches') {
			sendJson(res, 200, recent)
			return
		}
		if (req.method === 'POST' && url.pathname === '/api/reset') {
			aggregator.reset()
			recent = []
			dirty = true
			sendJson(res, 200, { ok: true })
			return
		}
		if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
			res.end(dashboard)
			return
		}
		sendJson(res, 404, { error: 'not found' })
	}

	const server: Server = createServer((req, res) => {
		handle(req, res).catch((error: unknown) => {
			log(`error: ${String(error)}`)
			if (!res.headersSent) sendJson(res, 500, { error: 'internal' })
		})
	})

	await new Promise<void>((resolve) =>
		server.listen(options.port ?? 4100, options.host ?? '127.0.0.1', resolve),
	)
	const { port, address } = server.address() as AddressInfo
	const host = address.includes(':') ? `[${address}]` : address

	const save = async () => {
		if (!dirty || options.dataFile === undefined) return
		dirty = false
		await writeFile(options.dataFile, JSON.stringify(aggregator.toState()))
	}
	const timer = setInterval(() => {
		save().catch((e: unknown) => log(`save failed: ${String(e)}`))
	}, 3000)
	timer.unref()

	return {
		url: `http://${host}:${port}`,
		aggregator,
		async close() {
			clearInterval(timer)
			await save()
			await new Promise<void>((resolve) => server.close(() => resolve()))
		},
	}
}

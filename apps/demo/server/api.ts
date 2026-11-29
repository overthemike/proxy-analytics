import type { IncomingMessage, ServerResponse } from 'node:http'
import { CATALOG_SIZE, CATEGORIES, me, product, productDetail, reviews } from './data.ts'

type Next = () => void

const json = (res: ServerResponse, status: number, body: unknown) => {
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store',
	})
	res.end(JSON.stringify(body))
}

const svg = (res: ServerResponse, hue: number, label: string) => {
	res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=3600' })
	res.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
<stop offset="0" stop-color="hsl(${hue} 60% 72%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360} 55% 48%)"/>
</linearGradient></defs><rect width="200" height="200" fill="url(#g)"/>
<circle cx="100" cy="92" r="46" fill="hsl(${hue} 70% 92% / .55)"/>
<text x="100" y="178" font-family="system-ui" font-size="14" text-anchor="middle" fill="white" opacity=".85">${label}</text></svg>`)
}

let cart: Array<{ productId: number; quantity: number }> = []

const cartBody = () => {
	const lines = cart.map((l) => {
		const p = product(l.productId)
		return {
			productId: l.productId,
			quantity: l.quantity,
			name: p.name,
			unitPrice: p.price,
			image: p.images[0],
			lineTotal: Math.round(p.price.amount * l.quantity * 100) / 100,
			addedAt: new Date().toISOString(),
		}
	})
	const subtotal = Math.round(lines.reduce((s, l) => s + l.lineTotal, 0) * 100) / 100
	return {
		id: 'cart-1',
		lines,
		itemCount: lines.reduce((s, l) => s + l.quantity, 0),
		totals: {
			subtotal,
			tax: Math.round(subtotal * 0.0825 * 100) / 100,
			shipping: subtotal > 100 ? 0 : 8,
			currency: 'USD',
		},
		promotions: [],
		updatedAt: new Date().toISOString(),
	}
}

const readJson = (req: IncomingMessage): Promise<unknown> =>
	new Promise((resolve) => {
		let body = ''
		req.on('data', (c: Buffer) => {
			body += c.toString()
		})
		req.on('end', () => {
			try {
				resolve(JSON.parse(body || '{}'))
			} catch {
				resolve({})
			}
		})
	})

/** Connect-style middleware for the demo REST API (mounted by Vite, or standalone). */
export function demoApi(req: IncomingMessage, res: ServerResponse, next: Next): void {
	const url = new URL(req.url ?? '/', 'http://demo')
	const path = url.pathname
	if (!path.startsWith('/api/')) {
		next()
		return
	}

	// Small artificial latency so loading states are visible.
	setTimeout(
		() => {
			void route(req, res, url, path)
		},
		80 + Math.random() * 120,
	)
}

async function route(req: IncomingMessage, res: ServerResponse, url: URL, path: string) {
	const img = /^\/api\/img\/([\w-]+)\.svg$/.exec(path)
	if (img) {
		const name = img[1]!
		return svg(
			res,
			Number(url.searchParams.get('h') ?? 200),
			name.startsWith('u') || name === 'me' ? '' : `#${name.split('-')[0]}`,
		)
	}
	if (req.method === 'GET' && path === '/api/products') {
		const page = Math.max(1, Number(url.searchParams.get('page') ?? 1))
		const pageSize = Math.min(48, Number(url.searchParams.get('pageSize') ?? 12))
		const category = url.searchParams.get('category')
		const ids = Array.from({ length: CATALOG_SIZE }, (_, i) => i + 1).filter(
			(id) => category === null || CATEGORIES[id % CATEGORIES.length]!.slug === category,
		)
		const slice = ids.slice((page - 1) * pageSize, page * pageSize)
		return json(res, 200, {
			page,
			pageSize,
			total: ids.length,
			totalPages: Math.ceil(ids.length / pageSize),
			items: slice.map(product),
			facets: {
				categories: CATEGORIES.map((c) => ({ ...c, count: CATALOG_SIZE / CATEGORIES.length })),
			},
			requestId: Math.random().toString(36).slice(2),
		})
	}
	const one = /^\/api\/products\/(\d+)$/.exec(path)
	if (req.method === 'GET' && one) {
		const id = Number(one[1])
		if (id < 1 || id > CATALOG_SIZE) return json(res, 404, { error: 'not found' })
		return json(res, 200, productDetail(id))
	}
	const rev = /^\/api\/products\/(\d+)\/reviews$/.exec(path)
	if (req.method === 'GET' && rev) {
		return json(res, 200, reviews(Number(rev[1])))
	}
	if (req.method === 'GET' && path === '/api/categories')
		return json(res, 200, { items: CATEGORIES })
	if (req.method === 'GET' && path === '/api/me') return json(res, 200, me)
	if (path === '/api/cart') {
		if (req.method === 'POST') {
			const body = (await readJson(req)) as { productId?: number; quantity?: number }
			if (typeof body.productId === 'number') {
				const line = cart.find((l) => l.productId === body.productId)
				if (line) line.quantity += body.quantity ?? 1
				else cart.push({ productId: body.productId, quantity: body.quantity ?? 1 })
			}
		} else if (req.method === 'DELETE') {
			cart = []
		}
		return json(res, 200, cartBody())
	}
	if (path === '/api/auth/session') return json(res, 200, { token: 'demo-token', expiresIn: 3600 })
	json(res, 404, { error: 'not found' })
}

/**
 * Deterministic fake catalog. The shapes are deliberately "enterprise REST":
 * every endpoint returns far more than the storefront renders, which is the
 * point of the demo.
 */

const mulberry32 = (initial: number) => {
	let seed = initial
	return () => {
		seed += 0x6d2b79f5
		let t = seed
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

const ADJ = [
	'Walnut',
	'Linen',
	'Copper',
	'Basalt',
	'Juniper',
	'Harbor',
	'Saffron',
	'Alder',
	'Slate',
	'Meadow',
]
const NOUN = [
	'Lamp',
	'Chair',
	'Kettle',
	'Throw',
	'Planter',
	'Clock',
	'Mug',
	'Shelf',
	'Rug',
	'Stool',
]
const CATEGORIES = [
	{ id: 1, name: 'Lighting', slug: 'lighting' },
	{ id: 2, name: 'Furniture', slug: 'furniture' },
	{ id: 3, name: 'Kitchen', slug: 'kitchen' },
	{ id: 4, name: 'Textiles', slug: 'textiles' },
]
const HUES = [12, 28, 45, 95, 160, 195, 220, 260, 300, 340]
const NAMES = [
	'Ada',
	'Grace',
	'Linus',
	'Margaret',
	'Ken',
	'Barbara',
	'Dennis',
	'Frances',
	'Alan',
	'Radia',
]

const iso = (r: () => number) =>
	new Date(Date.UTC(2024, Math.floor(r() * 12), 1 + Math.floor(r() * 27))).toISOString()

export function product(id: number) {
	const r = mulberry32(id * 7919)
	const name = `${ADJ[id % ADJ.length]} ${NOUN[Math.floor(id / ADJ.length) % NOUN.length]}`
	const category = CATEGORIES[id % CATEGORIES.length]!
	const amount = Math.round((19 + r() * 280) * 100) / 100
	const hue = HUES[id % HUES.length]!
	return {
		id,
		sku: `SKU-${(100000 + id * 37).toString(36).toUpperCase()}`,
		slug: `${name.toLowerCase().replace(/\s+/g, '-')}-${id}`,
		name,
		subtitle: `${category.name} · handmade`,
		description: `The ${name} is a quiet, well-made object for everyday use. Designed in small batches.`,
		longDescription: `Long-form marketing copy for the ${name}. `.repeat(6).trim(),
		price: {
			amount,
			currency: 'USD',
			compareAt: r() > 0.6 ? Math.round(amount * 1.25 * 100) / 100 : null,
			taxRate: 0.0825,
			formatted: `$${amount.toFixed(2)}`,
		},
		images: Array.from({ length: 4 }, (_, i) => ({
			url: `/api/img/${id}-${i}.svg?h=${hue + i * 18}`,
			alt: `${name} view ${i + 1}`,
			width: 800,
			height: 800,
			blurhash: `L${id}${i}fSa{ay~qof`,
		})),
		rating: {
			average: Math.round((3 + r() * 2) * 10) / 10,
			count: Math.floor(r() * 900),
			distribution: { '1': 3, '2': 7, '3': 21, '4': 88, '5': 140 },
		},
		inventory: {
			inStock: r() > 0.15,
			quantity: Math.floor(r() * 120),
			warehouse: { id: 3, code: 'LAS-02', region: 'us-west' },
			restockDate: iso(r),
		},
		category: { ...category, path: ['Home', category.name] },
		tags: ['new', r() > 0.5 ? 'bestseller' : 'limited', 'eco'],
		vendor: {
			id: 40 + (id % 5),
			name: ['Fjord & Co', 'Kiln House', 'Northwind', 'Atelier Ro', 'Bramble'][id % 5],
			internalCode: `V-${id % 5}-INT`,
			contactEmail: `vendor${id % 5}@example.com`,
			payoutAccount: { bank: 'Example Bank', last4: '4242' },
		},
		shipping: {
			weightKg: Math.round(r() * 120) / 10,
			dimensionsCm: { w: 30, h: 45, d: 20 },
			freeShipping: amount > 100,
			ships: ['US', 'CA'],
		},
		seo: {
			title: `${name} | Demo Store`,
			description: `Buy the ${name}.`,
			keywords: [name, category.name, 'home'],
		},
		createdAt: iso(r),
		updatedAt: iso(r),
		_links: { self: `/api/products/${id}`, reviews: `/api/products/${id}/reviews` },
	}
}

export function productDetail(id: number) {
	return {
		...product(id),
		specs: [
			{ label: 'Material', value: ['Oak', 'Linen', 'Steel', 'Clay'][id % 4] },
			{ label: 'Finish', value: 'Matte' },
			{ label: 'Care', value: 'Wipe clean' },
		],
		relatedIds: [((id + 3) % 60) + 1, ((id + 11) % 60) + 1, ((id + 17) % 60) + 1],
		warranty: { years: 2, provider: 'In-house', terms: 'https://example.com/warranty' },
		audit: { createdBy: 'importer-bot', revision: 14, lastIndexedAt: '2024-11-02T10:00:00Z' },
	}
}

export function reviews(id: number) {
	const r = mulberry32(id * 104729)
	const count = 3 + Math.floor(r() * 4)
	return {
		productId: id,
		total: count,
		page: 1,
		items: Array.from({ length: count }, (_, i) => {
			const name = NAMES[(id + i) % NAMES.length]!
			return {
				id: id * 100 + i,
				rating: 3 + Math.floor(r() * 3),
				title: ['Love it', 'Solid', 'Pretty good', 'Exactly as pictured'][i % 4],
				body: 'Arrived quickly, looks great, would buy again. '.repeat(1 + (i % 3)).trim(),
				helpfulCount: Math.floor(r() * 40),
				verified: r() > 0.3,
				createdAt: iso(r),
				author: {
					id: 900 + i,
					name,
					avatarUrl: `/api/img/u${i}.svg?h=${HUES[i % HUES.length]}`,
					joinedAt: iso(r),
					reviewCount: Math.floor(r() * 30),
				},
				moderation: { status: 'approved', flags: 0, reviewedBy: 'mod-7' },
			}
		}),
	}
}

export const me = {
	id: 1,
	firstName: 'Michael',
	lastName: 'Demo',
	email: 'michael@example.com',
	avatarUrl: '/api/img/me.svg?h=220',
	locale: 'en-US',
	currency: 'USD',
	addresses: [
		{
			id: 1,
			line1: '1 Strip Ave',
			city: 'Las Vegas',
			region: 'NV',
			postalCode: '89101',
			country: 'US',
			default: true,
		},
	],
	preferences: {
		newsletter: true,
		theme: 'system',
		notifications: { email: true, sms: false, push: false },
	},
	loyalty: { tier: 'gold', points: 1280, memberSince: '2021-05-01T00:00:00Z' },
	flags: { beta: true, internal: false },
	createdAt: '2021-05-01T00:00:00Z',
	lastLoginAt: '2026-11-27T18:00:00Z',
}

export const CATALOG_SIZE = 60
export { CATEGORIES }

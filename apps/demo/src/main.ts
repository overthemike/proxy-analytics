// Must be first: installs tracking before any client module loads.
import { analytics, COLLECTOR_URL } from './analytics'
import { CLIENTS, type ClientName, getJson, postJson } from './clients'
import './style.css'
import type { Cart, Category, Me, ProductDetail, ProductPage, Reviews } from './types'

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!
const h = <K extends keyof HTMLElementTagNameMap>(
	tag: K,
	props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> } = {},
	...children: Array<Node | string>
): HTMLElementTagNameMap[K] => {
	const { dataset, ...rest } = props
	const node = Object.assign(document.createElement(tag), rest)
	if (dataset) Object.assign(node.dataset, dataset)
	node.append(...children)
	return node
}
const money = (amount: number, currency: string) =>
	new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount)

const state = {
	client: (localStorage.getItem('demo.client') as ClientName | null) ?? 'fetch',
	category: null as string | null,
	page: 1,
}

// ---------------------------------------------------------------------------
// Header: user + cart
// ---------------------------------------------------------------------------

async function loadHeader() {
	const me = await getJson<Me>('fetch', '/api/me')
	$('#user').replaceChildren(
		h('img', { src: me.avatarUrl, alt: '', className: 'avatar' }),
		h('span', {}, `Hi, ${me.firstName}`),
		h('span', { className: 'tier' }, me.loyalty.tier),
	)
	await refreshCart()
	// Ignored endpoint: passes straight through, never shows up on the dashboard.
	await fetch('/api/auth/session').then((r) => r.json())
}

async function refreshCart(cart?: Cart) {
	const c = cart ?? (await getJson<Cart>('ky', '/api/cart'))
	$('#cart').textContent = `Cart · ${c.itemCount} · ${money(c.totals.subtotal, c.totals.currency)}`
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

async function loadCategories() {
	const { items } = await getJson<{ items: Category[] }>('fetch', '/api/categories')
	const bar = $('#categories')
	const chip = (slug: string | null, label: string) =>
		h('button', {
			className: `chip${state.category === slug ? ' on' : ''}`,
			textContent: label,
			onclick: () => {
				state.category = slug
				state.page = 1
				void loadCategories()
				void loadProducts()
			},
		})
	bar.replaceChildren(chip(null, 'All'), ...items.map((c) => chip(c.slug, c.name)))
}

async function loadProducts() {
	const grid = $('#grid')
	grid.setAttribute('aria-busy', 'true')
	const q = new URLSearchParams({ page: String(state.page), pageSize: '12' })
	if (state.category) q.set('category', state.category)
	const data = await getJson<ProductPage>(state.client, `/api/products?${q}`)
	grid.removeAttribute('aria-busy')
	grid.replaceChildren(
		...data.items.map((p) =>
			h(
				'article',
				{ className: 'card', onclick: () => void openProduct(p.id) },
				h('img', { src: p.images[0]?.url ?? '', alt: p.images[0]?.alt ?? '', loading: 'lazy' }),
				h('h3', {}, p.name),
				h(
					'p',
					{ className: 'price' },
					money(p.price.amount, p.price.currency),
					...(p.price.compareAt
						? [' ', h('s', {}, money(p.price.compareAt, p.price.currency))]
						: []),
				),
				h('p', { className: 'rating' }, `★ ${p.rating.average}`),
			),
		),
	)
	$('#pager').replaceChildren(
		h('button', {
			textContent: '← Prev',
			disabled: data.page <= 1,
			onclick: () => {
				state.page--
				void loadProducts()
			},
		}),
		h('span', {}, `Page ${data.page} of ${data.totalPages}`),
		h('button', {
			textContent: 'Next →',
			disabled: data.page >= data.totalPages,
			onclick: () => {
				state.page++
				void loadProducts()
			},
		}),
	)
}

// ---------------------------------------------------------------------------
// Product drawer
// ---------------------------------------------------------------------------

async function openProduct(id: number) {
	const drawer = $<HTMLDialogElement>('#drawer')
	const body = $('#drawer-body')
	body.replaceChildren(h('p', { className: 'muted' }, 'Loading…'))
	if (!drawer.open) drawer.showModal()

	const [p, reviews] = await Promise.all([
		getJson<ProductDetail>(state.client, `/api/products/${id}`),
		getJson<Reviews>('axios', `/api/products/${id}/reviews`),
	])

	body.replaceChildren(
		h(
			'div',
			{ className: 'gallery' },
			...p.images.slice(0, 2).map((img) => h('img', { src: img.url, alt: img.alt })),
		),
		h('h2', {}, p.name),
		h('p', { className: 'muted' }, p.subtitle),
		h('p', { className: 'price big' }, money(p.price.amount, p.price.currency)),
		h('p', {}, p.description),
		h(
			'ul',
			{ className: 'specs' },
			...p.specs.map((s) => h('li', {}, h('b', {}, `${s.label}: `), s.value)),
		),
		h(
			'p',
			{ className: p.inventory.inStock ? 'stock' : 'stock out' },
			p.inventory.inStock ? 'In stock' : 'Out of stock',
		),
		h(
			'div',
			{ className: 'actions' },
			h('button', {
				className: 'primary',
				textContent: 'Add to cart',
				disabled: !p.inventory.inStock,
				onclick: async () =>
					refreshCart(await postJson<Cart>('/api/cart', { productId: p.id, quantity: 1 })),
			}),
			h('button', {
				textContent: 'Copy JSON',
				title: 'JSON.stringify walks every field: watch these show up as "bulk" reads',
				onclick: () => void navigator.clipboard?.writeText(JSON.stringify(p, null, 2)),
			}),
		),
		h('h3', {}, `Reviews (${reviews.total})`),
		...reviews.items.map((r) =>
			h(
				'div',
				{ className: 'review' },
				h('img', { src: r.author.avatarUrl, alt: '', className: 'avatar' }),
				h(
					'div',
					{},
					h('b', {}, `${'★'.repeat(r.rating)} ${r.title}`),
					h('p', {}, r.body),
					h('small', { className: 'muted' }, r.author.name),
				),
			),
		),
	)
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function renderClientPicker() {
	const wrap = $('#client')
	wrap.replaceChildren(
		h('span', { className: 'muted' }, 'HTTP client:'),
		...(Object.keys(CLIENTS) as ClientName[]).map((name) =>
			h('button', {
				className: `chip${state.client === name ? ' on' : ''}`,
				textContent: CLIENTS[name].label,
				title: CLIENTS[name].note,
				onclick: () => {
					state.client = name
					localStorage.setItem('demo.client', name)
					renderClientPicker()
					void loadProducts()
				},
			}),
		),
	)
}

$('#dashboard-link').setAttribute('href', `${COLLECTOR_URL}/`)
$('#flush').addEventListener('click', () => {
	void analytics.flush().then(() => {
		$('#flush').textContent = 'Flushed ✓'
		setTimeout(() => ($('#flush').textContent = 'Flush now'), 1200)
	})
})
$('#drawer-close').addEventListener('click', () => $<HTMLDialogElement>('#drawer').close())
$('#session').textContent = analytics.enabled
	? `session ${analytics.sessionId.slice(0, 8)}`
	: 'not sampled'

renderClientPicker()
void loadHeader()
void loadCategories()
void loadProducts()

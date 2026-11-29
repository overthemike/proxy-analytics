// Only the fields the storefront uses are typed; the API returns far more.
export interface Price {
	amount: number
	currency: string
	compareAt: number | null
}
export interface Image {
	url: string
	alt: string
}
export interface ProductSummary {
	id: number
	name: string
	subtitle: string
	price: Price
	images: Image[]
	rating: { average: number; count: number }
	inventory: { inStock: boolean }
}
export interface ProductDetail extends ProductSummary {
	description: string
	specs: Array<{ label: string; value: string }>
	tags: string[]
}
export interface ProductPage {
	page: number
	totalPages: number
	total: number
	items: ProductSummary[]
}
export interface Review {
	id: number
	rating: number
	title: string
	body: string
	author: { name: string; avatarUrl: string }
}
export interface Reviews {
	total: number
	items: Review[]
}
export interface Me {
	firstName: string
	avatarUrl: string
	loyalty: { tier: string }
}
export interface Cart {
	itemCount: number
	totals: { subtotal: number; currency: string }
}
export interface Category {
	id: number
	name: string
	slug: string
}

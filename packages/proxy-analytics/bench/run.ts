/**
 * Tracker overhead benchmark. Run with `pnpm bench`. Numbers are machine-specific;
 * the ratio column is what matters.
 */
import { createPathTable, DEFAULT_DYNAMIC_KEYS } from '../src/tracker/paths'
import { createTracker, type EndpointStats } from '../src/tracker/proxy'

const table = createPathTable({
	dynamicKeys: DEFAULT_DYNAMIC_KEYS,
	maxKeysPerObject: 256,
	maxDepth: 32,
})
const tracker = createTracker(table)
const stats = (): EndpointStats => ({ key: 'bench', responses: 0, counts: new Map(), restored: 0, restoredCounts: new Map() })

const makeList = (n: number) => ({
	page: 1,
	items: Array.from({ length: n }, (_, i) => ({
		id: i,
		name: `Product ${i}`,
		price: { amount: i * 1.5, currency: 'USD' },
		images: [{ url: `/img/${i}.jpg`, alt: 'x' }],
		vendor: { id: 1, name: 'Acme', internalCode: 'A' },
		tags: ['a', 'b'],
	})),
})
type List = ReturnType<typeof makeList>

let sink = 0
const render = (data: List) => {
	let sum = 0
	for (const item of data.items)
		sum += item.price.amount + item.name.length + (item.images[0]?.url.length ?? 0)
	sink += sum
}

/** Median time per call in microseconds. */
const measure = (fn: () => void, ms = 600): number => {
	for (let i = 0; i < 50; i++) fn()
	const samples: number[] = []
	const end = performance.now() + ms
	while (performance.now() < end) {
		const t = performance.now()
		fn()
		samples.push((performance.now() - t) * 1000)
	}
	samples.sort((a, b) => a - b)
	return samples[Math.floor(samples.length / 2)]!
}

const rows: Array<[string, number, number]> = []
const compare = (name: string, raw: () => void, tracked: () => void) => {
	rows.push([name, measure(raw), measure(tracked)])
}

const text = JSON.stringify(makeList(1000))
compare(
	'JSON.parse + first render, 1,000 items (page-load cost)',
	() => render(JSON.parse(text) as List),
	() => render(tracker.wrap(JSON.parse(text) as List, stats())),
)
{
	const raw = makeList(1000)
	const tracked = tracker.wrap(makeList(1000), stats())
	render(tracked)
	compare(
		're-render same 1,000 items (3 fields each)',
		() => render(raw),
		() => render(tracked),
	)
	compare(
		'JSON.stringify 1,000 items',
		() => void JSON.stringify(raw),
		() => void JSON.stringify(tracked),
	)
}
compare(
	'parse + spread-copy every item (normalizers, store copies)',
	() => void (JSON.parse(text) as List).items.map((i) => ({ ...i, price: { ...i.price } })),
	() =>
		void tracker
			.wrap(JSON.parse(text) as List, stats())
			.items.map((i) => ({ ...i, price: { ...i.price } })),
)
{
	const raw = makeList(20)
	compare(
		'typical page: parse + render 20 items',
		() => render(JSON.parse(JSON.stringify(raw)) as List),
		() => render(tracker.wrap(JSON.parse(JSON.stringify(raw)) as List, stats())),
	)
}

const pad = (s: string, n: number) => s.padEnd(n)
console.log(`\n${pad('scenario', 58)}${pad('raw µs', 12)}${pad('tracked µs', 14)}overhead`)
for (const [name, raw, tracked] of rows) {
	console.log(
		`${pad(name, 58)}${pad(raw.toFixed(1), 12)}${pad(tracked.toFixed(1), 14)}${(tracked / raw).toFixed(2)}x  (+${(tracked - raw).toFixed(1)} µs)`,
	)
}
if (sink === -1) console.log(sink)

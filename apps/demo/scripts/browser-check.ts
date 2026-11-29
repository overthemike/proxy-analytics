/**
 * Drives the demo in a real headless Chrome and prints what the collector saw.
 * Requires the demo to be running (`pnpm demo`) and a local Chrome/Chromium:
 *   CHROME_PATH=/path/to/chrome pnpm --filter @proxy-analytics/demo check
 */
import { chromium } from 'playwright-core'

const APP = process.env.APP_URL ?? 'http://localhost:5173/'
const COLLECTOR = process.env.COLLECTOR_URL ?? 'http://127.0.0.1:4100'
const SHOTS = process.env.SCREENSHOTS

interface PathTotals {
	path: string
	present: number
	any: number
	direct: number
	bulk: number
}
interface Report {
	sessions: number
	batches: number
	endpoints: Array<{ key: string; responses: number; inventoried: number; paths: PathTotals[] }>
}

await fetch(`${COLLECTOR}/api/reset`, { method: 'POST' })

const browser = await chromium.launch({
	executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome',
	headless: true,
})
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
// Count Worker constructions so we can confirm inventory ran off the main thread.
await page.addInitScript(() => {
	const Native = window.Worker
	const w = window as unknown as { __workers: number }
	w.__workers = 0
	window.Worker = new Proxy(Native, {
		construct(target, args: ConstructorParameters<typeof Worker>) {
			w.__workers++
			return new target(...args)
		},
	})
})
const problems: string[] = []
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
page.on('console', (m) => {
	if (m.type() === 'error' || (m.type() === 'warning' && m.text().includes('proxy-analytics'))) {
		problems.push(`console.${m.type()}: ${m.text()}`)
	}
})

await page.goto(APP)
await page.waitForSelector('.card')
await page.waitForSelector('#user img')

const openFirstProduct = async () => {
	await page.locator('.card').first().click()
	await page.waitForSelector('#drawer .review')
}

// fetch client
await openFirstProduct()
await page.getByRole('button', { name: 'Add to cart' }).click()
await page.waitForFunction(() => document.querySelector('#cart')?.textContent?.includes('· 1 ·'))
if (SHOTS) await page.screenshot({ path: `${SHOTS}/store-drawer.png` })
await page.locator('#drawer-close').click()

// axios (XHR) client + a category filter + paging
await page.getByRole('button', { name: 'axios' }).click()
await page.getByRole('button', { name: 'Kitchen' }).click()
await page.waitForSelector('.card')
await openFirstProduct()
await page.locator('#drawer-close').click()

// ky client + page 2 + "Copy JSON" (a bulk walk)
await page.getByRole('button', { name: 'ky' }).click()
await page.getByRole('button', { name: 'All' }).click()
await page.getByRole('button', { name: 'Next →' }).click()
await page.waitForFunction(() =>
	document.querySelector('#pager span')?.textContent?.startsWith('Page 2'),
)
await openFirstProduct()
await page.getByRole('button', { name: 'Copy JSON' }).click()
await page.locator('#drawer-close').click()
if (SHOTS) await page.screenshot({ path: `${SHOTS}/store.png` })

await page.getByRole('button', { name: 'Flush now' }).click()
await page.waitForTimeout(1500)
const workers = await page.evaluate(() => (window as unknown as { __workers: number }).__workers)
if (workers < 1) problems.push('no web worker was started')

const report = (await (await fetch(`${COLLECTOR}/api/report`)).json()) as Report

if (SHOTS) {
	const dash = await browser.newPage({ viewport: { width: 1400, height: 1000 } })
	await dash.goto(`${COLLECTOR}/`)
	await dash.waitForSelector('.ep')
	await dash.locator('.ep', { hasText: 'GET /api/products' }).first().click()
	await dash.waitForTimeout(300)
	await dash.screenshot({ path: `${SHOTS}/dashboard.png`, fullPage: false })
	await dash.locator('.ep', { hasText: '/api/products/:id' }).first().click()
	await dash.getByRole('button', { name: 'Never read' }).click()
	await dash.waitForTimeout(300)
	await dash.screenshot({ path: `${SHOTS}/dashboard-unused.png`, fullPage: false })
}
await browser.close()

console.log(`sessions=${report.sessions} batches=${report.batches} workers=${workers}`)
for (const ep of report.endpoints) {
	const leaves = ep.paths.filter((p) => p.present > 0)
	const read = leaves.filter((p) => p.direct > 0).map((p) => p.path)
	const bulkOnly = leaves.filter((p) => p.direct === 0 && p.bulk > 0).length
	const never = leaves.filter((p) => p.any === 0).length
	console.log(
		`\n${ep.key}  responses=${ep.responses} inventoried=${ep.inventoried}  fields=${leaves.length} direct=${read.length} bulkOnly=${bulkOnly} never=${never}`,
	)
	console.log(`  read: ${read.join(', ')}`)
}
const keys = report.endpoints.map((e) => e.key)
const failures = [
	...problems,
	...(keys.some((k) => k.includes('/api/auth')) ? ['ignored /api/auth endpoint was tracked'] : []),
	...(keys.some((k) => k.includes('/api/img')) ? ['images were tracked'] : []),
	...[
		'GET /api/products',
		'GET /api/products/:id',
		'GET /api/products/:id/reviews',
		'GET /api/me',
		'GET /api/cart',
		'POST /api/cart',
	]
		.filter((k) => !keys.includes(k))
		.map((k) => `missing endpoint ${k}`),
]
if (failures.length > 0) {
	console.error(`\nPROBLEMS:\n- ${failures.join('\n- ')}`)
	process.exit(1)
}
console.log('\nbrowser check passed')

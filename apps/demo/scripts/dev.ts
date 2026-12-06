/**
 * One command for the whole demo: the collector + batch inspector on :4100 and the
 * storefront (with its REST API) on :5173.
 */
import { startCollector } from '@proxy-analytics/collector'
import { createServer } from 'vite'

const collectorPort = Number(process.env.COLLECTOR_PORT ?? 4100)
const collector = await startCollector({
	port: collectorPort,
	dataFile: process.env.COLLECTOR_DATA,
	log: (m) => console.log(`\x1b[2m[collector] ${m}\x1b[0m`),
})
process.env.VITE_COLLECTOR_URL = collector.url

const vite = await createServer({
	configFile: new URL('../vite.config.ts', import.meta.url).pathname,
})
await vite.listen()
const app = vite.resolvedUrls?.local[0] ?? 'http://localhost:5173/'

console.log(`
  Demo store:  ${app}
  Inspector:   ${collector.url}/
  API:         ${app}api/products
`)

const stop = async () => {
	await vite.close()
	await collector.close()
	process.exit(0)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())

import { startCollector } from './server'

const arg = (name: string): string | undefined => {
	const i = process.argv.indexOf(`--${name}`)
	return i === -1 ? undefined : process.argv[i + 1]
}

const collector = await startCollector({
	port: Number(arg('port') ?? process.env.PORT ?? 4100),
	host: arg('host') ?? process.env.HOST ?? '127.0.0.1',
	dataFile: arg('data'),
	log: (m) => console.log(`[collector] ${m}`),
})

console.log(`[collector] dashboard: ${collector.url}/`)
console.log(`[collector] endpoint:  ${collector.url}/collect`)

const stop = () => {
	collector.close().finally(() => process.exit(0))
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

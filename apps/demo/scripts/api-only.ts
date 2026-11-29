/** Runs just the demo REST API on its own port (e.g. to point another app at it). */
import { createServer } from 'node:http'
import { demoApi } from '../server/api.ts'

const port = Number(process.env.PORT ?? 4000)
createServer((req, res) => {
	res.setHeader('access-control-allow-origin', '*')
	demoApi(req, res, () => {
		res.writeHead(404).end()
	})
}).listen(port, '127.0.0.1', () => console.log(`demo API on http://127.0.0.1:${port}/api/products`))

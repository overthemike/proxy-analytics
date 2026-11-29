import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import { demoApi } from './server/api.ts'

/** Mounts the demo REST API on the Vite dev server so the app and API share an origin. */
const api = (): Plugin => ({
	name: 'demo-api',
	configureServer(server) {
		server.middlewares.use(demoApi)
	},
	configurePreviewServer(server) {
		server.middlewares.use(demoApi)
	},
})

export default defineConfig({
	plugins: [api()],
	resolve: {
		alias: {
			// Use the library source directly so edits hot-reload without a rebuild.
			'proxy-analytics': fileURLToPath(
				new URL('../../packages/proxy-analytics/src/index.ts', import.meta.url),
			),
		},
	},
	server: { port: 5173, strictPort: false },
})

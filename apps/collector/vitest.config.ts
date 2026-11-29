import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
	resolve: {
		alias: {
			'proxy-analytics': fileURLToPath(
				new URL('../../packages/proxy-analytics/src/index.ts', import.meta.url),
			),
		},
	},
	test: { environment: 'node' },
})

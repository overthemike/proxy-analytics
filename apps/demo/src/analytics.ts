import { install } from 'proxy-analytics'

/**
 * Install before anything else makes requests. This module is imported first
 * by main.ts so it runs before the HTTP clients are even loaded.
 */
export const COLLECTOR_URL: string = import.meta.env.VITE_COLLECTOR_URL ?? 'http://127.0.0.1:4100'

export const analytics = install({
	// Only the demo API is tracked; images, the collector and everything else pass through.
	apis: '/api',
	// Demonstrates the escape hatch: auth responses are never touched.
	ignore: ['/api/auth', '/api/img'],
	endpoint: `${COLLECTOR_URL}/collect`,
	flushInterval: 3000,
	debug: true,
	plugins: [
		{
			name: 'demo-logger',
			onTrack: (e) => console.debug('[demo] tracking', e.endpoint),
		},
	],
})

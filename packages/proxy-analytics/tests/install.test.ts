import { afterEach, describe, expect, it } from 'vitest'
import { install } from '../src/index'

const secret = `pa_sec_47rL${'x'.repeat(28)}`
let handle: { uninstall(): void } | undefined
afterEach(() => {
	handle?.uninstall()
	handle = undefined
})

const errorOf = (fn: () => unknown): string => {
	try {
		handle = fn() as { uninstall(): void }
	} catch (error) {
		return (error as Error).message
	}
	throw new Error('expected install() to throw')
}

describe('install() options', () => {
	it('explains a bare key passed as `endpoint`, without printing it', () => {
		const message = errorOf(() => install({ apis: 'https://api.test', endpoint: secret }))
		expect(message).toMatch(/endpoint must be a URL/)
		expect(message).toMatch(/looks like a key/)
		expect(message).toContain('pa_sec_47rL…')
		expect(message).not.toContain(secret)
	})

	it('still catches a bare key when a base URL would make it "valid"', () => {
		const message = errorOf(() =>
			install({ apis: 'https://api.test', endpoint: secret, baseUrl: 'https://app.test/' }),
		)
		expect(message).toMatch(/looks like a key/)
	})

	it('needs a base for relative endpoints outside browsers', () => {
		expect(errorOf(() => install({ apis: 'https://api.test', endpoint: '/collect' }))).toMatch(/baseUrl/)
	})

	it('accepts relative endpoints with a base, and absolute ones', () => {
		handle = install({ apis: 'https://api.test', endpoint: '/_pa', baseUrl: 'https://app.test/', worker: false })
		handle.uninstall()
		handle = install({ apis: 'https://api.test', endpoint: `https://dash.test/api/collect?key=${secret}`, worker: false })
	})

	it('never prints a key from a bad `apis` pattern either', () => {
		const message = errorOf(() => install({ apis: secret }))
		expect(message).not.toContain(secret)
		expect(message).toContain('pa_sec_47rL…')
	})
})

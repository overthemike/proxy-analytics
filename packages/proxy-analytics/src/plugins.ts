import type {
	Batch,
	ErrorPhase,
	FirstReadEvent,
	PluginApi,
	ProxyAnalyticsPlugin,
	RequestEvent,
	ResponseEvent,
} from './types'

export type ReportError = (error: unknown, phase: ErrorPhase) => void

/**
 * Hooks are pre-sorted into arrays at install so the request path only pays
 * for hooks that exist (`length === 0` checks), and every call is isolated.
 */
export interface PluginRunner {
	readonly hasRequestHooks: boolean
	readonly hasFirstReadHooks: boolean
	setup(api: PluginApi): void
	teardown(): void
	onRequest(event: RequestEvent): void
	/** `false` if any plugin vetoed tracking. */
	onResponse(event: ResponseEvent): boolean
	transformBody(body: string, event: ResponseEvent): string
	transformData(data: unknown, event: ResponseEvent): unknown
	onTrack(event: ResponseEvent): void
	onFirstRead(event: FirstReadEvent): void
	/** `undefined` if a plugin dropped the batch. */
	onBatch(batch: Batch): Batch | undefined
}

type Hook<K extends keyof ProxyAnalyticsPlugin> = NonNullable<ProxyAnalyticsPlugin[K]>

const collect = <K extends keyof ProxyAnalyticsPlugin>(
	plugins: readonly ProxyAnalyticsPlugin[],
	key: K,
): Array<{ plugin: ProxyAnalyticsPlugin; hook: Hook<K> }> => {
	const out: Array<{ plugin: ProxyAnalyticsPlugin; hook: Hook<K> }> = []
	for (const plugin of plugins) {
		const hook = plugin[key]
		if (typeof hook === 'function') out.push({ plugin, hook: hook as Hook<K> })
	}
	return out
}

export function createPluginRunner(
	plugins: readonly ProxyAnalyticsPlugin[],
	report: ReportError,
): PluginRunner {
	const setupHooks = collect(plugins, 'setup')
	const requestHooks = collect(plugins, 'onRequest')
	const responseHooks = collect(plugins, 'onResponse')
	const bodyHooks = collect(plugins, 'transformBody')
	const dataHooks = collect(plugins, 'transformData')
	const trackHooks = collect(plugins, 'onTrack')
	const firstReadHooks = collect(plugins, 'onFirstRead')
	const batchHooks = collect(plugins, 'onBatch')
	const teardowns: Array<() => void> = []

	const fail = (plugin: ProxyAnalyticsPlugin, hook: string, error: unknown) => {
		report(
			error instanceof Error
				? Object.assign(error, { plugin: plugin.name, hook })
				: { plugin: plugin.name, hook, error },
			'plugin',
		)
	}

	return {
		hasRequestHooks: requestHooks.length > 0,
		hasFirstReadHooks: firstReadHooks.length > 0,

		setup(api) {
			for (const { plugin, hook } of setupHooks) {
				try {
					const teardown = hook.call(plugin, api)
					if (typeof teardown === 'function') teardowns.push(teardown)
				} catch (error) {
					fail(plugin, 'setup', error)
				}
			}
		},

		teardown() {
			for (const teardown of teardowns.splice(0)) {
				try {
					teardown()
				} catch (error) {
					report(error, 'plugin')
				}
			}
		},

		onRequest(event) {
			for (const { plugin, hook } of requestHooks) {
				try {
					hook.call(plugin, event)
				} catch (error) {
					fail(plugin, 'onRequest', error)
				}
			}
		},

		onResponse(event) {
			for (const { plugin, hook } of responseHooks) {
				try {
					if (hook.call(plugin, event) === false) return false
				} catch (error) {
					fail(plugin, 'onResponse', error)
				}
			}
			return true
		},

		transformBody(body, event) {
			let out = body
			for (const { plugin, hook } of bodyHooks) {
				try {
					const next = hook.call(plugin, out, event)
					if (typeof next === 'string') out = next
				} catch (error) {
					fail(plugin, 'transformBody', error)
				}
			}
			return out
		},

		transformData(data, event) {
			let out = data
			for (const { plugin, hook } of dataHooks) {
				try {
					out = hook.call(plugin, out, event)
				} catch (error) {
					fail(plugin, 'transformData', error)
				}
			}
			return out
		},

		onTrack(event) {
			for (const { plugin, hook } of trackHooks) {
				try {
					hook.call(plugin, event)
				} catch (error) {
					fail(plugin, 'onTrack', error)
				}
			}
		},

		onFirstRead(event) {
			for (const { plugin, hook } of firstReadHooks) {
				try {
					hook.call(plugin, event)
				} catch (error) {
					fail(plugin, 'onFirstRead', error)
				}
			}
		},

		onBatch(batch) {
			let out: Batch = batch
			for (const { plugin, hook } of batchHooks) {
				try {
					const next = hook.call(plugin, out)
					if (next === false) return undefined
					if (next !== undefined) out = next
				} catch (error) {
					fail(plugin, 'onBatch', error)
				}
			}
			return out
		},
	}
}

/** Identity helper for authoring plugins with full type inference. */
export function definePlugin<P extends ProxyAnalyticsPlugin>(plugin: P): P {
	return plugin
}

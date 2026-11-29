/**
 * Endpoint keys for PostgREST, the REST layer behind Supabase
 * (`/rest/v1/<table>?select=...`).
 *
 * Each table + select list becomes its own endpoint, so one report row maps to
 * one query in code (`supabase.from('cases').select('*')` →
 * `GET cases?select=*`). Filters, ordering and paging are dropped. RPC calls
 * keep their function name (`POST rpc/search_cases`). Anything outside
 * `/rest/v1/` falls back to `METHOD /path`.
 *
 * ```ts
 * install({ apis: `${SUPABASE_URL}/rest/v1`, endpointKey: postgrestEndpointKey })
 * ```
 */
export function postgrestEndpointKey({ method, url }: { method: string; url: URL }): string {
	const match = /\/rest\/v1\/(.+?)\/?$/.exec(url.pathname)
	if (match === null) return `${method} ${url.pathname}`
	let resource: string
	try {
		resource = decodeURIComponent(match[1]!)
	} catch {
		resource = match[1]!
	}
	const select = url.searchParams.get('select')
	if (select === null) return `${method} ${resource}`
	// PostgREST ignores whitespace in select lists; supabase-js strips most of it.
	return `${method} ${resource}?select=${select.replace(/\s+/g, '')}`
}

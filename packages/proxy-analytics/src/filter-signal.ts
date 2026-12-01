/**
 * How the SDK tells proxy-analytics-edge "I can restore filtered responses":
 * one extra media type on the Accept header of GETs to your `apis`.
 *
 *   Accept: application/json, application/vnd.proxy-analytics.filter+json;q=0
 *
 * - The proxy only filters requests that carry it, so clients without the SDK
 *   (mobile apps, other services, curl) always get full responses.
 * - q=0 means "never actually send this type", so an API that negotiates on
 *   Accept ignores it. The proxy strips it before forwarding anyway.
 * - Accept is a CORS-safelisted header: browsers don't send a preflight for
 *   it, as long as the value stays plain and at most 128 bytes. If adding the
 *   token would go past that, it's left off and that request isn't filtered.
 */
export const FILTER_MEDIA_TYPE = 'application/vnd.proxy-analytics.filter+json'

const TOKEN = `${FILTER_MEDIA_TYPE};q=0`

/** Browsers only skip the preflight for an Accept value up to this many bytes. */
const SAFELISTED_MAX = 128

/**
 * The Accept value to send instead of `current` (null: the app set none, so
 * the browser default `*\/*` is kept), or undefined to leave it alone.
 */
export function withFilterToken(current: string | null): string | undefined {
	const base = current?.trim() || '*/*'
	if (base.toLowerCase().includes(FILTER_MEDIA_TYPE)) return undefined
	const next = `${base}, ${TOKEN}`
	return next.length <= SAFELISTED_MAX ? next : undefined
}

/** The token alone, for appending where the platform joins values (XMLHttpRequest). */
export const FILTER_TOKEN = TOKEN

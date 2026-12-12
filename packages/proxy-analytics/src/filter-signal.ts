/**
 * How the SDK tells the edge proxy "I can restore filtered responses":
 * one extra media type on the Accept header of GETs to your `apis`.
 *
 *   Accept: application/json, application/vnd.proxy-analytics.filter+json;v=1;q=0
 *
 * The token and these helpers are @proxy-analytics/protocol's, so the SDK and
 * the proxy always agree on the format.
 * - The proxy only filters requests that carry it, so clients without the SDK
 *   (mobile apps, other services, curl) always get full responses.
 * - v is the protocol version the SDK reads. The proxy filters only for a
 *   version it writes IDs for.
 * - q=0 means "never actually send this type", so an API that negotiates on
 *   Accept ignores it. The proxy strips it before forwarding anyway.
 * - Accept is a CORS-safelisted header: browsers don't send a preflight for
 *   it, as long as the value stays plain and at most 128 bytes. If adding the
 *   token would go past that, `withFilterToken` leaves it off and that request
 *   isn't filtered. It returns undefined then, and when the token is already
 *   there; null `current` means the app set no Accept, so the browser default
 *   `*\/*` is kept.
 */
export { FILTER_MEDIA_TYPE, FILTER_TOKEN, withFilterToken } from '@proxy-analytics/protocol'

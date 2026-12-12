# proxy-analytics

## 0.5.0

### Minor Changes

- b973afa: Restore filtered responses with `@proxy-analytics/protocol` 1.0, which replaces `genome/protocol`. The Accept token now carries the protocol version (`application/vnd.proxy-analytics.filter+json;v=1;q=0`), and `x-pa-filter` IDs use the `genome` 3 format. This SDK can't read IDs from a proxy on `genome` 2: upgrade the edge proxy to protocol 1 before this release. A protocol 1 proxy sends SDK 0.4 and earlier full responses, so the proxy can go first.
- b973afa: Watch removed fields on every filtered response, not only sampled ones. Batches gain an optional per-endpoint `restored: [responses, reads]`: every response the edge proxy filtered, and reads of the fields it removed, never sampled (so not scaled by `rate`). Responses outside `responseSampleRate` record only those reads; the main counts and the meaning of `rate` are unchanged. A plugin's `onResponse` is now also asked about filtered responses outside the sample, and its veto keeps them unwatched.

## 0.4.0

### Minor Changes

- 412c9d4: Add `analytics.fetch`, a tracking `fetch` that needs no patching: use it directly or hand it to any client that takes a custom fetch (supabase-js, ky, openapi-fetch, tRPC). `intercept: false` installs no global patches at all, for apps that track only through `analytics.fetch` and `track()`.

## 0.3.1

### Patch Changes

- 06754e0: README: "Filtered responses" (was "Behind the edge proxy") describes the protocol any edge proxy can follow (the `Accept` token, the `x-pa-filter` header and its exposure), with proxyanalytics.dev as one that does.

## 0.3.0

### Minor Changes

- cc4353a: New `placeholder` option: choose your own placeholders for fields the edge proxy removed. It's called once per removed field with its endpoint, path, original type and URL; return a value to use, or `undefined` for the default. Reads of custom placeholders are tracked as before, and the inventory keeps recording each field's original type. Batches gain an optional `placeholders` list per endpoint: which fields got a custom placeholder, in how many responses, and its JSON type (never the value). Collectors that don't know it can ignore it.

## 0.2.0

### Minor Changes

- 33ef7c5: Ask for filtered responses instead of getting them unasked. On GET requests to your `apis`, the SDK now adds `application/vnd.proxy-analytics.filter+json;q=0` to the `Accept` header, keeping whatever the app sent. proxy-analytics-edge only removes fields from requests that carry it, so clients without the SDK (mobile apps, other services) always get full responses. `Accept` stays CORS-safelisted (the token is left off rather than push it past 128 bytes), so no preflight is added. New option `allowFiltering` (default `true`) turns it off. Request bodies are never changed.
- 609cc1f: Send raw size facts and field types, so a dashboard can work out what each field costs and how a response's shape changes over time. The inventory now records the JSON types seen at each path (string, number, boolean, null, object, array), always, as part of the shape. While inventorying, the SDK now records, per path, how many values it saw and how many JSON characters the values without children took (plus array lengths and the length of collapsed keys), each response's body length, and, where the browser exposes it through Resource Timing, the compressed size on the wire. Responses filtered by proxy-analytics-edge are reported by their length as received, not measured. The SDK only counts: sizes of fields, objects and responses are rebuilt from these facts by whatever receives them. It runs with the inventory, in the worker by default. Batches gain optional `types`, `sized`, `sizes`, `body`, `wire` and `filtered` fields; collectors that don't know them ignore them. New option `inventory.sizes` (default `true`) turns size facts off.
- fa404d9: Restore responses filtered by proxy-analytics-edge. When a response carries an `x-pa-filter` header, the SDK puts a typed placeholder (`''`, `0`, `false`, `null`, `{}`, `[]`) back at every removed field, after checking the result with `genome/protocol`, so the app sees the shape it always did. This happens even for responses that sampling or a plugin skipped. Reads of those placeholders are tracked like any other read, which is how the dashboard can tell a removed field is still in use. Adds `genome` as a dependency (about 3 KB gzipped in browsers).
  
  XHR responses are now read with `getAllResponseHeaders()` instead of `getResponseHeader()`, so browsers no longer log "Refused to get unsafe header" for cross-origin headers that aren't exposed.

## 0.1.2

### Patch Changes

- c9c4413: Deep-equal comparisons of old vs new data (SWR revalidation via dequal) no longer count every field of the new response as a direct read. Fields are now reported as bulk unless your code reads them.

## 0.1.1

### Patch Changes

- a79c381: adding CI/CD

# proxy-analytics

## 0.2.0

### Minor Changes

- 33ef7c5: Ask for filtered responses instead of getting them unasked. On GET requests to your `apis`, the SDK now adds `application/vnd.proxy-analytics.filter+json;q=0` to the `Accept` header, keeping whatever the app sent. proxy-analytics-edge only removes fields from requests that carry it, so clients without the SDK (mobile apps, other services) always get full responses. `Accept` stays CORS-safelisted (the token is left off rather than push it past 128 bytes), so no preflight is added. New option `allowFiltering` (default `true`) turns it off. Request bodies are never changed.
- fa404d9: Restore responses filtered by proxy-analytics-edge. When a response carries an `x-pa-filter` header, the SDK puts a typed placeholder (`''`, `0`, `false`, `null`, `{}`, `[]`) back at every removed field, after checking the result with `genome/protocol`, so the app sees the shape it always did. This happens even for responses that sampling or a plugin skipped. Reads of those placeholders are tracked like any other read, which is how the dashboard can tell a removed field is still in use. Adds `genome` as a dependency (about 3 KB gzipped in browsers).
  
  XHR responses are now read with `getAllResponseHeaders()` instead of `getResponseHeader()`, so browsers no longer log "Refused to get unsafe header" for cross-origin headers that aren't exposed.

## 0.1.2

### Patch Changes

- c9c4413: Deep-equal comparisons of old vs new data (SWR revalidation via dequal) no longer count every field of the new response as a direct read. Fields are now reported as bulk unless your code reads them.

## 0.1.1

### Patch Changes

- a79c381: adding CI/CD

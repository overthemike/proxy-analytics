---
"proxy-analytics": minor
---

Restore responses filtered by proxy-analytics-edge. When a response carries an `x-pa-filter` header, the SDK puts a typed placeholder (`''`, `0`, `false`, `null`, `{}`, `[]`) back at every removed field, after checking the result with `genome/protocol`, so the app sees the shape it always did. This happens even for responses that sampling or a plugin skipped. Reads of those placeholders are tracked like any other read, which is how the dashboard can tell a removed field is still in use. Adds `genome` as a dependency (about 3 KB gzipped in browsers).

XHR responses are now read with `getAllResponseHeaders()` instead of `getResponseHeader()`, so browsers no longer log "Refused to get unsafe header" for cross-origin headers that aren't exposed.

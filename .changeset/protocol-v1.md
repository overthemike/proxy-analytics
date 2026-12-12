---
"proxy-analytics": minor
---

Restore filtered responses with `@proxy-analytics/protocol` 1.0, which replaces `genome/protocol`. The Accept token now carries the protocol version (`application/vnd.proxy-analytics.filter+json;v=1;q=0`), and `x-pa-filter` IDs use the `genome` 3 format. This SDK can't read IDs from a proxy on `genome` 2: upgrade the edge proxy to protocol 1 before this release. A protocol 1 proxy sends SDK 0.3 and earlier full responses, so the proxy can go first.

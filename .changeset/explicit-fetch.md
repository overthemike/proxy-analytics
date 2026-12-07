---
"proxy-analytics": minor
---

Add `analytics.fetch`, a tracking `fetch` that needs no patching: use it directly or hand it to any client that takes a custom fetch (supabase-js, ky, openapi-fetch, tRPC). `intercept: false` installs no global patches at all, for apps that track only through `analytics.fetch` and `track()`.

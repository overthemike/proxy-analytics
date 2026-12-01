---
"proxy-analytics": minor
---

Ask for filtered responses instead of getting them unasked. On GET requests to your `apis`, the SDK now adds `application/vnd.proxy-analytics.filter+json;q=0` to the `Accept` header, keeping whatever the app sent. proxy-analytics-edge only removes fields from requests that carry it, so clients without the SDK (mobile apps, other services) always get full responses. `Accept` stays CORS-safelisted (the token is left off rather than push it past 128 bytes), so no preflight is added. New option `allowFiltering` (default `true`) turns it off. Request bodies are never changed.

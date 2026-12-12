---
"proxy-analytics": minor
---

Watch removed fields on every filtered response, not only sampled ones. Batches gain an optional per-endpoint `restored: [responses, reads]`: every response the edge proxy filtered, and reads of the fields it removed, never sampled (so not scaled by `rate`). Responses outside `responseSampleRate` record only those reads; the main counts and the meaning of `rate` are unchanged. A plugin's `onResponse` is now also asked about filtered responses outside the sample, and its veto keeps them unwatched.

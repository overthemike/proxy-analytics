---
"proxy-analytics": patch
---

Deep-equal comparisons of old vs new data (SWR revalidation via dequal) no longer count every field of the new response as a direct read. Fields are now reported as bulk unless your code reads them.

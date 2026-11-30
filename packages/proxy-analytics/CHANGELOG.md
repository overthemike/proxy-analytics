# proxy-analytics

## 0.1.2

### Patch Changes

- c9c4413: Deep-equal comparisons of old vs new data (SWR revalidation via dequal) no longer count every field of the new response as a direct read. Fields are now reported as bulk unless your code reads them.

## 0.1.1

### Patch Changes

- a79c381: adding CI/CD

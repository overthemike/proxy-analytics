# proxy-analytics workspace

Field-level usage analytics for JSON REST APIs: which properties of each API
response does the frontend actually read?

| Package                                                | What it is                                                                                                                                                     |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/proxy-analytics`](packages/proxy-analytics) | The client library: tracking proxies, fetch/XHR/JSON.parse interception, batching, plugins. **Start with its [README](packages/proxy-analytics/README.md).**   |
| [`apps/collector`](apps/collector)                     | Reference collector: receives batches, aggregates in memory (optional JSON file persistence), serves a per-field dashboard. For local testing, not production. |
| [`apps/demo`](apps/demo)                               | A small storefront (vanilla TypeScript, no framework) plus a deliberately over-fetching REST API, wired to the collector.                                      |

## Requirements

Node 20+ and pnpm. The workspace was built with pnpm 10+. If pnpm asks you to
approve build scripts, approve `esbuild`.

```sh
pnpm install
```

## See it working

```sh
pnpm demo
```

This starts:

- **Demo store:** http://localhost:5173/
- **Dashboard:** http://127.0.0.1:4100/

Browse the store, open products, add to cart, and switch the "HTTP client"
chips (fetch / axios / ky) to exercise every interception path. Counts flush
every 3 seconds, or press "Flush now". Then open the dashboard:

- The left column lists endpoints with "N/M fields unused".
- Selecting one shows every field with its counts:
  - **Present in:** how many inventoried responses contained the field.
  - **Read in:** how many of those responses read it, with a bar.
  - **Direct / Bulk:** targeted reads vs reads during spreads, `JSON.stringify` and store copies.
- Filters: All / Never read / Bulk only / Read. Toggle whether bulk reads count as "used".

Things to try:

- **Copy JSON** in a product drawer runs `JSON.stringify` on the product.
  Its fields jump to "bulk only". Untick "count bulk reads as used" to hide that.
- `/api/auth/session` is fetched on every load but is listed in `ignore`, so it
  never appears on the dashboard. Neither do images or the collector itself.
- `/api/me` returns 32 fields; the header reads 4 of them.

To persist collected data between runs: `COLLECTOR_DATA=./data.json pnpm demo`.

The demo API can also run on its own (`pnpm --filter @proxy-analytics/demo api`,
port 4000), and so can the collector (`pnpm collector`, or
`pnpm collector -- --port 4100 --data ./data.json`).

## Development

```sh
pnpm test            # library unit + integration tests, collector end-to-end
pnpm typecheck
pnpm lint            # biome
pnpm build           # builds packages/proxy-analytics/dist (ESM, CJS, d.ts, worker.js)
pnpm bench           # tracker overhead benchmark
pnpm check:browser   # drives the running demo in headless Chrome (needs `pnpm demo` running)
```

`check:browser` uses `playwright-core` with your installed Chrome
(`CHROME_PATH=/path/to/chrome` to override). Set `SCREENSHOTS=./shots` to save
screenshots of the store and dashboard.

### Library layout

```
packages/proxy-analytics/src/
  install.ts              wires everything together; returns the handle
  fence.ts                apis/ignore matching, endpoint keys
  engine.ts               what "tracking a response" means; JSON.parse expectations
  plugins.ts              lifecycle hook runner
  tracker/proxy.ts        the proxies: hot path, bulk-walk detection, freeze safety, toJSON fast path
  tracker/paths.ts        path normalisation + interned path tree + inventory walker
  intercept/fetch.ts      fetch + Response#json/text/clone
  intercept/xhr.ts        XMLHttpRequest via responseText/response getters
  intercept/json-parse.ts scoped JSON.parse hook
  intercept/clone-safety.ts  unwrap before structuredClone/postMessage/IndexedDB/history
  transport/              batching, inventory (main thread + worker), sending
  worker/                 worker entry (bundled by scripts/build-worker.mjs)
```

The package name lives in `src/constants.ts` and `package.json` only, and isn't
part of the wire format, so renaming before publishing is a quick find-and-replace.

### Tests worth knowing about

- `tests/integration/libraries.test.ts`: TanStack Query, ky, axios (fetch),
  Immer, Redux Toolkit, Zustand, Valtio. Each test checks two things: that
  nothing breaks, and what the dashboard would report.
- `tests/integration/browser-libs.test.tsx`: SWR + React rendering (asserts the
  exact rendered fields) and axios over XHR, under jsdom.
- `tests/worker.test.ts`: runs the real bundled worker script in a `vm` context.
- `apps/collector/tests/e2e.test.ts`: library → HTTP → collector → report.

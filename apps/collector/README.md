# @proxy-analytics/collector

Reference collector and dashboard for `proxy-analytics`. In-memory, single
process, no auth: meant for local testing and as a reference for the wire
format, not for production.

```sh
pnpm collector                      # http://127.0.0.1:4100
pnpm collector -- --port 4200 --host 0.0.0.0 --data ./data.json
```

| Route             |                                                                                 |
| ----------------- | ------------------------------------------------------------------------------- |
| `POST /collect`   | batches (`text/plain` or `application/json`, validated against payload v1)      |
| `GET /api/report` | aggregated report: endpoints → fields with present / any / direct / bulk counts |
| `POST /api/reset` | clear everything                                                                |
| `GET /`           | dashboard                                                                       |

Programmatic use (the demo does this):

```ts
import { startCollector } from '@proxy-analytics/collector'
const collector = await startCollector({ port: 4100, dataFile: './data.json' })
collector.aggregator.report()
await collector.close()
```

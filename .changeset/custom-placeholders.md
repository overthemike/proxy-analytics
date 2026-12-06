---
"proxy-analytics": minor
---

New `placeholder` option: choose your own placeholders for fields the edge proxy removed. It's called once per removed field with its endpoint, path, original type and URL; return a value to use, or `undefined` for the default. Reads of custom placeholders are tracked as before, and the inventory keeps recording each field's original type. Batches gain an optional `placeholders` list per endpoint: which fields got a custom placeholder, in how many responses, and its JSON type (never the value). Collectors that don't know it can ignore it.

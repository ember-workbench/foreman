---
'@foreman-ts/memory': minor
---

`scribeMemoryStore` fits Scribe 1.1.0. Before, it needed a client with a shape that Scribe does not
have. It now takes `provider` (a Scribe search provider), `engine` (a Scribe index engine) and
`embedder`, with `index` and `vectorField` as options. The options `client` and `collection`, and
the types `ScribeClient`, `ScribeSearchOptions`, `ScribeSearchResult` and `ScribeSelector`, are gone.

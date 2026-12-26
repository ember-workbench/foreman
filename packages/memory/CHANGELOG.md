# @foreman-ts/memory

## 0.3.0

### Minor Changes

- 420d23d: `scribeMemoryStore` fits Scribe 1.1.0. Before, it needed a client with a shape that Scribe does not
  have. It now takes `provider` (a Scribe search provider), `engine` (a Scribe index engine) and
  `embedder`, with `index` and `vectorField` as options. The options `client` and `collection`, and
  the types `ScribeClient`, `ScribeSearchOptions`, `ScribeSearchResult` and `ScribeSelector`, are gone.

### Patch Changes

- @foreman-ts/core@0.3.0
  - @foreman-ts/protocol@0.3.0

## 0.2.0

### Patch Changes

- @foreman-ts/core@0.2.0
  - @foreman-ts/protocol@0.2.0

## 0.1.0

### Minor Changes

- 60f5d2f: The first release of Foreman: the agent runtime, the providers and agent adapters, the skill stores, the server, the Ember components, the voice, the CLI, the inspector, the evals and the memory.

### Patch Changes

- Updated dependencies [60f5d2f]
  - @foreman-ts/core@0.1.0
  - @foreman-ts/protocol@0.1.0

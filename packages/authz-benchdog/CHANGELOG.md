# @foreman-ts/authz-benchdog

## 0.3.0

### Minor Changes

- 420d23d: `benchdogAuthorize` fits `@benchdog-ts/authz` 0.9.0. Before, it refused each request, because it
  expected a boolean and Benchdog gives a decision object. `onError` now also gets a failure of the
  policy engine. The option `subjects` is now `kinds`, `actor` is now `principal`,
  `BENCHDOG_SUBJECTS` is now `BENCHDOG_KINDS`, and `defaultActor` is now `defaultPrincipal`. The kind
  of a resource is the Foreman type, for example `tool-call` and not `ToolCall`.

### Patch Changes

- Updated dependencies [7d6cc2e]
- Updated dependencies [234525d]
  - @foreman-ts/server@0.3.0
  - @foreman-ts/protocol@0.3.0

## 0.2.0

### Patch Changes

- @foreman-ts/protocol@0.2.0
  - @foreman-ts/server@0.2.0

## 0.1.0

### Minor Changes

- 60f5d2f: The first release of Foreman: the agent runtime, the providers and agent adapters, the skill stores, the server, the Ember components, the voice, the CLI, the inspector, the evals and the memory.

### Patch Changes

- Updated dependencies [60f5d2f]
  - @foreman-ts/protocol@0.1.0
  - @foreman-ts/server@0.1.0

# @foreman-ts/server

## 0.3.0

### Patch Changes

- 7d6cc2e: The server publishes each turn and each message that the JSON:API create route makes, and each patch that changes one, to the Dovetail feed of its session. It uses the same path as the runtime. A browser client now gets the user turn and the user message before the agent turn, so `ChatSession.path` shows the turns. The server does not publish to a session that the principal cannot read. `SessionRuntime.publish` is new.
- 234525d: The vault checks the format of a sealed value: an IV of 12 bytes and a tag of 16 bytes. The secrets
  that the vault sealed open as before.
- Updated dependencies [420d23d]
  - @foreman-ts/memory@0.3.0
  - @foreman-ts/core@0.3.0
  - @foreman-ts/machines@0.3.0
  - @foreman-ts/protocol@0.3.0
  - @foreman-ts/registry@0.3.0
  - @foreman-ts/skills@0.3.0

## 0.2.0

### Patch Changes

- @foreman-ts/core@0.2.0
  - @foreman-ts/machines@0.2.0
  - @foreman-ts/memory@0.2.0
  - @foreman-ts/protocol@0.2.0
  - @foreman-ts/registry@0.2.0
  - @foreman-ts/skills@0.2.0

## 0.1.0

### Minor Changes

- 60f5d2f: The first release of Foreman: the agent runtime, the providers and agent adapters, the skill stores, the server, the Ember components, the voice, the CLI, the inspector, the evals and the memory.

### Patch Changes

- Updated dependencies [60f5d2f]
  - @foreman-ts/core@0.1.0
  - @foreman-ts/machines@0.1.0
  - @foreman-ts/memory@0.1.0
  - @foreman-ts/protocol@0.1.0
  - @foreman-ts/registry@0.1.0
  - @foreman-ts/skills@0.1.0

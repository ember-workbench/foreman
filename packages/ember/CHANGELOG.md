# @foreman-ts/ember

## 0.3.0

### Patch Changes

- 7d6cc2e: `ForemanConnection` gives the document of each successful create to the chat session, so a new turn shows with no wait for the feed. A resource that also comes on the feed changes the same turn, and does not make a second turn. When the feed gives a resource first, the answer of the create does not change it back to an old state. `ForemanFeed.deliver` is new.
- @foreman-ts/core@0.3.0
  - @foreman-ts/livery@0.3.0
  - @foreman-ts/machines@0.3.0
  - @foreman-ts/protocol@0.3.0
  - @foreman-ts/voice@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [041c33e]
  - @foreman-ts/voice@0.2.0
  - @foreman-ts/core@0.2.0
  - @foreman-ts/livery@0.2.0
  - @foreman-ts/machines@0.2.0
  - @foreman-ts/protocol@0.2.0

## 0.1.0

### Minor Changes

- 60f5d2f: The first release of Foreman: the agent runtime, the providers and agent adapters, the skill stores, the server, the Ember components, the voice, the CLI, the inspector, the evals and the memory.

### Patch Changes

- Updated dependencies [60f5d2f]
  - @foreman-ts/core@0.1.0
  - @foreman-ts/livery@0.1.0
  - @foreman-ts/machines@0.1.0
  - @foreman-ts/protocol@0.1.0
  - @foreman-ts/voice@0.1.0

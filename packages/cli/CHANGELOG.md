# @foreman-ts/cli

## 0.3.0

### Minor Changes

- c71e452: Add `foreman add` and `foreman list`. They copy the source of the Ember components into your app, as the `add` command of shadcn/ui does: `npx @foreman-ts/cli add chat`. `list` shows the components: the parts of the chat, the voice components, the livery, the launcher, the inspector, and `styles` (the style sheet of the chat). `add` again updates a copy that you did not change, and `--dry-run`, `--diff` and `--view` show the changes first. These commands do not use a server. The registry commands stay `foreman <kind> add` and `foreman <kind> list`.

### Patch Changes

- @foreman-ts/core@0.3.0
  - @foreman-ts/evals@0.3.0
  - @foreman-ts/livery@0.3.0
  - @foreman-ts/protocol@0.3.0
  - @foreman-ts/registry@0.3.0
  - @foreman-ts/server@0.3.0
  - @foreman-ts/skills@0.3.0

## 0.2.0

### Patch Changes

- @foreman-ts/core@0.2.0
  - @foreman-ts/evals@0.2.0
  - @foreman-ts/livery@0.2.0
  - @foreman-ts/protocol@0.2.0
  - @foreman-ts/registry@0.2.0
  - @foreman-ts/server@0.2.0
  - @foreman-ts/skills@0.2.0

## 0.1.0

### Minor Changes

- 60f5d2f: The first release of Foreman: the agent runtime, the providers and agent adapters, the skill stores, the server, the Ember components, the voice, the CLI, the inspector, the evals and the memory.

### Patch Changes

- Updated dependencies [60f5d2f]
  - @foreman-ts/core@0.1.0
  - @foreman-ts/evals@0.1.0
  - @foreman-ts/livery@0.1.0
  - @foreman-ts/protocol@0.1.0
  - @foreman-ts/registry@0.1.0
  - @foreman-ts/server@0.1.0
  - @foreman-ts/skills@0.1.0

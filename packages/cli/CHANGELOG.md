# @foreman-ts/cli

## 0.3.0

### Minor Changes

- c71e452: Add `foreman add` and `foreman list`. They copy the source of the Ember components into your app, as the `add` command of shadcn/ui does: `npx @foreman-ts/cli add chat`. `list` shows the components: the parts of the chat, the voice components, the livery, the launcher, the inspector, and `styles` (the style sheet of the chat). `add` again updates a copy that you did not change, and `--dry-run`, `--diff` and `--view` show the changes first. These commands do not use a server. The registry commands stay `foreman <kind> add` and `foreman <kind> list`.

### Patch Changes

- 69a57a1: `foreman dev` listens on localhost when you give no `--host`, as its help says.

  The terminal chat takes `Y` and `N` for an approval, and goes on when an approval has an answer
  already. `foreman bridge` tries again to join a session that the server refused. A command names the
  server that does not answer and the format of a data file that is not valid, and it refuses an entry
  file that reads itself.

- f0b21db: `add` finds the package manager of a monorepo: it looks for the lockfile, or for `packageManager`
  in `package.json`, from the folder of your app up to the root of your Git repo. Before, it ran
  `npm install` in an app of a pnpm, yarn or bun monorepo.

  It also stops when the folder of `--cwd` does not exist, and when `--path` is empty and the record
  has another path. It names the JSON file that is not valid, and it accepts a folder such as `..foo`.

- Updated dependencies [7d6cc2e]
- Updated dependencies [234525d]
  - @foreman-ts/server@0.3.0
  - @foreman-ts/core@0.3.0
  - @foreman-ts/evals@0.3.0
  - @foreman-ts/livery@0.3.0
  - @foreman-ts/protocol@0.3.0
  - @foreman-ts/registry@0.3.0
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

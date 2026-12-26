---
'@foreman-ts/cli': patch
---

`add` finds the package manager of a monorepo: it looks for the lockfile, or for `packageManager`
in `package.json`, from the folder of your app up to the root of your Git repo. Before, it ran
`npm install` in an app of a pnpm, yarn or bun monorepo.

It also stops when the folder of `--cwd` does not exist, and when `--path` is empty and the record
has another path. It names the JSON file that is not valid, and it accepts a folder such as `..foo`.

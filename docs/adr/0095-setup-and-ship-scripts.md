# 0095: The setup and ship scripts

Status: accepted, 2026-12-04. Milestone M12. Decisions 29 and 30.

## Context

M12 asks for `scripts/setup-foreman.sh` and `scripts/ship-foreman.sh`, modeled on
`setup-dovetail.sh` and Scribe's `ship-scribe.sh`. Neither model was available to the wave 6
coordinator: the Dovetail repo has no `setup-dovetail.sh` on its branches, and the Scribe repo
is not in the scope of the cloud session. The coordinator used the `release-workbench.sh`
script of the site repo as the model for the shape (flags, `say`, `die`, strict mode).

Foreman has no release workflow in `.github/workflows/` yet. The `oss-release` skill releases
the packages.

## Decision

- **`setup-foreman.sh`** checks the npm login and the npm org `foreman-ts` (npm has no command
  that makes an org, so the script stops and gives the page). Then it adds a trusted publisher
  (`npm trust github <package> --repo ember-workbench/foreman --file release.yml --yes`) for each
  package in `packages/` that is not private and is on npm. It shows the pages for the trusted
  publishers of the gems and of the PyPI package. `--workflow` changes the workflow file.
- **`ship-foreman.sh`** runs `bash ~/.claude/skills/oss-release/release.sh --merge
feat/joe/foreman-v1` in `~/dev/foreman` (or `FOREMAN_DIR`), merges the `feat/joe/foreman`
  PRs of the site repo and the Jig repo, then runs `release-workbench.sh --no-release` to bring
  the site up to date.
- **Both scripts have `--dry-run`.** A dry run shows the commands and runs none of them.
  `scripts/release-scripts.test.mjs` uses it, so the gate checks the scripts and never runs
  them.

## Consequences

The workflow name `release.yml` is a guess. If the `oss-release` skill publishes from another
workflow, run `setup-foreman.sh --workflow <file>`. A package must be on npm before it can get a
trusted publisher, so run the setup script again after the first release. The maintainer must
check both scripts before the first run.

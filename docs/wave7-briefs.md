# Wave 7 briefs

Each wave 7 agent reads `docs/agents.md`, `AGENTS.md`, `docs/plan.md` ("Wave 7" and "Changes
to the plan"), `docs/progress.md` (open items), `docs/protocol.md` and the ADRs of its
packages. The scope and the features of each agent are in the "Wave 7" table of the plan.

## The worktree of an agent

The coordinator makes the worktree and branch `wave7/<scope>` from `feat/joe/foreman-v1` at
`~/dev/wt-foreman-<scope>`. In the worktree:

```bash
ln -s ~/dev/foreman/.vendor .vendor        # the built Dovetail packages
# Python 3.12 with foreman-fastapi is in ~/dev/.venvs/foreman (outside the repo)
export PATH="$HOME/dev/.venvs/foreman/bin:$HOME/.volta/bin:$PATH"
volta run --node 24.11.1 pnpm install --offline
```

The venv has the FastAPI package installed in editable mode from the main checkout. A
`polyglot` agent runs `pip install -e 'python/foreman-fastapi[test]'` again from its worktree.

## Rules for wave 7

- Work only in your scope. If you must change a file outside it (a shared root file, the
  lockfile, another package), stop that item and ask in your report.
- New dependencies: add the range to your own `package.json`, run
  `volta run --node 24.11.1 pnpm install --offline`, and say so in the report. The coordinator
  checks the lockfile at merge time.
- TDD: each feature has a test that you saw fail before the code. Say in the report which
  tests did not fail first, and why. Do not write a test after the code.
- Run the gate steps of your packages before each commit, and the full gate before the last
  commit: `volta run --node 24.11.1 pnpm gate`. Give the counts of each step.
- Commit on your branch with explicit paths. Do not push, merge or open a PR.
- Record each new decision as an ADR from your number block: 7a 0100–0109, loop 0110–0119,
  node 0120–0129, polyglot 0130–0139, ember 0140–0149, adapters 0150–0159, voice 0160–0169,
  cli 0170–0179, 7c 0180–0189. Add one line for each ADR to a file
  `docs/wave7/<scope>.md` (not to `docs/plan.md`, which the coordinator owns).
- Live tests go in a `test:live:<area>` script in your package. List the root script that the
  coordinator must add.

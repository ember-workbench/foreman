# Rules for every Foreman agent

Each agent that works on Foreman (local or in the cloud) follows these rules.

- Read `AGENTS.md`, `docs/plan.md`, `docs/protocol.md`, `docs/gate.md`, `docs/progress.md` and
  `docs/adr/` first.
- Work only in the file scope of your brief. Do not edit shared files (see `AGENTS.md`).
- Write all prose (comments, docs, READMEs, commit messages, PR bodies) in ASD-STE100 Simplified
  Technical English.
- TDD for every behavior: write the test, run it, see it fail, then make it pass.
- No suppression: no `@ts-ignore`, no `@ts-expect-error` to hide an error, no `eslint-disable`,
  no `.skip`, no `.todo`, no wider types. Never `--no-verify`.
- Component tests, guide samples and demo tests use the harnesses in `@foreman-ts/test-support`
  and `@harnessed-ts/should` matchers (`await h.turn.status.should.equal('streaming')`). Never
  `assert.*`, `expect(...)` or raw DOM queries in component tests. Unit tests of plain logic may
  use Vitest `expect`.
- Every component has Jig stories, uses Joinery, and reads state from Switchyard machines.
- Tests need no network, no Docker and no keys. Live tests go in opt-in `test:live:*` scripts.
- Check library APIs with the package source in `node_modules` or the official docs, not memory.
- Run the gate before each commit. It must pass.
- Commit with explicit paths (never `git add .`). Messages end with
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Never merge to `main`, tag, publish, or run a release or ship script.
- Record each design decision that the plan does not cover as a new ADR, and add a line to
  "Changes to the plan".
- Report honestly: branch, last SHA, gate result with counts for each step, what is done, what
  is not, and each decision you made.

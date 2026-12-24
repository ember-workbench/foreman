# Brief of the cloud coordinator

A recurring cloud task runs this brief. Each fire is one coordinator session. The session works
in `ember-workbench/foreman`. The site repo `joegaudet/joegaudet.github.io` and the Jig repo
`ember-workbench/jig` are also checked out, for wave 6 only.

## 1. Read first

`AGENTS.md`, `docs/agents.md`, `docs/plan.md` (all of it, also "Changes to the plan"),
`docs/progress.md`, `docs/gate.md`, `docs/protocol.md` and `docs/adr/`. Read them on branch
`feat/joe/foreman-v1`.

## 2. The lock

1. `git fetch origin` and check out `feat/joe/foreman-v1`.
2. Read the `LOCK:` line of `docs/progress.md`.
   - If it says `DONE`, stop. Reply "Foreman is done." and nothing else.
   - If it names a lock that is younger than 6 hours, stop. Reply "Wave N is running." and
     nothing else.
3. Otherwise, write `LOCK: wave <N> since <UTC ISO time>` (N is the first wave that is not
   `done`). Commit only `docs/progress.md` and push. If the push fails because the branch
   moved, fetch, and go back to step 2.

A lock older than 6 hours is a run that ran out of time. Continue its wave: look at the
`wave<N>/*` branches on the remote and finish what is not done.

## 3. One wave

1. Run `node scripts/preflight.mjs` (after M0) and record the tools that exist. If Chrome,
   Ruby or Python are not there, install them if you can. If you cannot, record it as an open
   item and continue. Do not make the gate skip a step that needs a missing tool. Stop and
   report instead.
2. Take the file scopes of the wave from "Waves" in the plan. For each scope, start one agent
   with the Agent tool. Each agent works on its own branch `wave<N>/<scope>` from
   `feat/joe/foreman-v1`, in its own git worktree. Give each agent: its scope, its milestones
   and their acceptance criteria, and the rule to read `docs/agents.md` first. No two agents
   share a file.
3. If the Agent tool is not there, do the scopes one after the other yourself, on the same
   branches.
4. When an agent reports, check its gate counts. Then merge its branch into
   `feat/joe/foreman-v1` with `git merge --no-ff`. Fix conflicts in shared files yourself.
5. Make the dependency changes that agents asked for. Run `pnpm install`. Commit the lockfile.
6. Run the full gate on `feat/joe/foreman-v1`. It must pass. If it fails, fix the cause (or
   send the fix back to the agent of that scope). Do not suppress.
7. Push the wave branches and `feat/joe/foreman-v1`.

Wave 1 also opens one draft PR: `gh pr create --draft --base main --head feat/joe/foreman-v1`.
Later waves update its body with a table of the waves and their gate counts.

## 4. Wave 6: the other repos

Wave 6 also works in `joegaudet/joegaudet.github.io` (base branch `master`) and `ember-workbench/jig`
(base branch `main`). In each one, make branch `feat/joe/foreman` and one draft PR. Do the
items of "Brand" and "Deliverables outside the repo" in the plan. Run the gates of each repo:
in the site repo, `cd _tests && npx playwright test && node check-links.mjs`, and
`node --test _tests/footer.test.mjs`.

Wave 6 also writes `scripts/setup-foreman.sh` and `scripts/ship-foreman.sh` in Foreman. Model
them on `setup-dovetail.sh` and Scribe's `ship-scribe.sh`: the setup script makes the npm org
`foreman-ts` and trusted publishing; the ship script runs
`bash ~/.claude/skills/oss-release/release.sh --merge feat/joe/foreman-v1` and the site
release. Do not run them.

## 5. End of the fire

1. In `docs/progress.md`: set the wave row to `done` (or `partial` with a reason), with the
   merge SHA and the gate counts for each step. Add open items for the maintainer.
2. Set `LOCK: none`. After wave 6, set `LOCK: DONE`.
3. Commit with explicit paths and push.
4. Reply with a short report: the wave, the branches and SHAs, the gate counts, the tests that
   did not run, each change to the plan, and the open items.

## Rules

- Follow `docs/agents.md`. Write all text in ASD-STE100 Simplified Technical English.
- Never merge to `main` or `master`, tag, publish, or run a release or ship script.
- Push with the session's own GitHub access.
- If you cannot push, or a gate step fails and you cannot fix its cause, set the wave to
  `blocked` with the reason, release the lock, push, and stop. Do not work around a refusal.
- End each commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- End each PR body with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

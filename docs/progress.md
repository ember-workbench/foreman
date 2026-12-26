# Progress

The cloud coordinator updates this file. See `docs/remote.md`.

LOCK: DONE

| Wave | Milestones                 | Status | Merge SHA | Gate counts                                                                                                                                                                                                                             | Notes                                                                                                                                                                                  |
| ---- | -------------------------- | ------ | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | M0                         | done   | e9bd24a   | format pass; build 4/4; lint 0 problems; typecheck 0 errors; unit 100/100 + scripts 16/16; ember 3/3; guide 14/14; ruby 36 runs, 0 failures; python 36/36; conformance 75/75                                                            | Branch `wave1/m0` at 6ce1d8c. ADRs 0012 to 0014.                                                                                                                                       |
| 2    | M1–M3                      | done   | 01ccc0d   | format pass; build 16/16; lint 0 problems; typecheck 0 errors; unit 597/597 + scripts 16/16; ember 3/3; guide 14/14; ruby 36 runs, 0 failures; python 36/36; conformance 90/90 (15 on the Node server)                                  | Branches `wave2/core` 0b0c08e, `wave2/skills` 36cd472, `wave2/server` 923bf09. Last commit eb66f19. ADRs 0015 to 0029.                                                                 |
| 3    | M4–M6                      | done   | c086f64   | format pass; build 19/19; lint 0 problems; typecheck 0 errors; unit 767/767 + scripts 17/17; ember 96/96; guide 14/14; ruby 36 runs, 0 failures; python 36/36; conformance 90/90                                                        | Scaffold abeb5b8. Branches `wave3/chat` 76db1e0, `wave3/voice` 9040f35, `wave3/livery` f81d865. ADRs 0030 to 0040.                                                                     |
| 4    | M7–M9                      | done   | 0581edb   | format pass; build 24/24; lint 0 problems; typecheck 0 errors; unit 957/957 + scripts 17/17; ember 96/96; guide 14/14; ruby 42 + 100 + 20 runs, 0 failures; python 43/43 + 132/132; conformance 90/90 + Rails 15/15 + FastAPI 15/15     | Scaffold 57f8926. Branches `wave4/adapters` 6891675, `wave4/polyglot` 2756299, `wave4/cli` 91f95c5. ADRs 0041 to 0059.                                                                 |
| 5    | M10                        | done   | c723f38   | format pass; build 29/29; lint 0 problems; typecheck 0 errors; unit 1113/1113 + scripts 17/17; ember 109/109; guide 14/14; ruby 42 + 105 + 21 runs, 0 failures; python 43/43 + 138/138; conformance 90/90 + Rails 15/15 + FastAPI 15/15 | Scaffold f708db1. Branches `wave5/memory` 87df498, `wave5/inspector` 54cb215, `wave5/evals` 3e4e5d7. ADRs 0060, 0061, 0065 to 0068, 0070 to 0074.                                      |
| 6    | M11–M12                    | done   | e195909   | format pass; build 29/29; lint 0 problems; typecheck 0 errors; unit 1114/1114 + scripts 22/22; ember 151/151; guide 51/51; ruby 42 + 105 + 21 runs, 0 failures; python 43/43 + 138/138; conformance 90/90 + Rails 15/15 + FastAPI 15/15 | Branches `wave6/docs` 22147c1 (merge 8a5efa5), `wave6/stories` fabe273. Last commit 7705c26. Site PR joegaudet.github.io#31, Jig PR jig#13 (CI 5/5). ADRs 0075, 0090, 0095.            |
| 7    | Remaining features (local) | done   | 0c739bb   | format pass; build pass; lint pass; typecheck pass; unit 1373/1373 + scripts 100/100; ember 178/178; guide 174/174; ruby 47 + 155 + 23 runs, 0 failures; python 48/48 + 215/215; conformance 123/123 + Rails 29/29 + FastAPI 29/29      | Branches `wave7/*` (contract, release, loop, node, polyglot, ember, cli, integrate, adapters, voice, polish, docs, ember2, server2). ADRs 0100–0196. Notes per scope in `docs/wave7/`. |

## Open items for the maintainer

### After wave 7 (2026-12-04)

Wave 7 closed the open items of waves 1 to 6 below, except the items in this list. The notes
files in `docs/wave7/` have the details of each scope.

- A release waits for Dovetail on npm (ADR 0190). Then delete the vendor link and set the gem
  and PyPI versions (see `docs/wave7/release.md`).
- Budgets with `user` scope need a protocol decision (ADR 0109).
- Core has no `ui` content part, so the gen-UI demo scene uses `RecordedConnection` (ADR 0184).
- `LocalConnection` does not upload file bytes, toggle skills or run client tools.
- No live test ran against a real provider, agent, voice API or Postgres. The opt-in
  `test:live:*` scripts are in `docs/gate.md`.
- Shortcuts with a `shortcut:` comment: Node list pages read the full list, the webhook check
  is open to DNS rebinding, the hook cache is per process, a kept ACP agent keeps the tools of
  its first turn.
- The site text Brevity pass of the other Workbench repos is in `~/dev/wt-ste-*`;
  `bash ~/dev/ste-sites-pr.sh` opens their draft PRs.

### Before wave 7

- Wave 1: run `node scripts/vendor-link.mjs` before `pnpm install` on each machine. CI does
  this. The agent asked to add this step to the gate section of `AGENTS.md`. The coordinator
  did not change `AGENTS.md`. Please agree or refuse.
- Wave 1: the cloud machine had Node 22 and no Volta. The coordinator installed Node 24.11.1
  and pnpm 10.28.0 in `/opt/node24` for the run.
- Wave 1: names in the plan changed (ADR 0012): Jig is `@jig-ts/*` 0.2.0 (npm `jig` is a
  different tool), ACP is `@agentclientprotocol/sdk`, OpenTelemetry uses
  `@opentelemetry/sdk-trace`. All `@switchyard-ts/*` packages are overridden to 0.6.0.
- Wave 1: some peer-dependency warnings stay (`langsmith` and `@opentelemetry/api`, Kolay
  `typedoc` and TypeScript 5, `codemirror-lang-*`).
- Wave 3: machine context fields are not tracked. Check that Ember renders again after a
  transition that changes only context.
- Wave 2: the provider recordings are written by hand from the documented stream formats. They
  do not come from live accounts. There is no `test:live:providers` script yet.
- Wave 2: the server agent asks for `ws` (`^8.23.1`, as in `@dovetail-ts/server`) so that
  `listen()` can make its own WebSocket server. Now the host must give one, or clients use SSE.
  The coordinator did not add it. Please agree or refuse.
- Wave 2: proposed opt-in scripts, not added: `test:live:mcp` (a real MCP server) and
  `test:live:server` (a real provider key). `test:live:store-sql` is added.
- Wave 2: not done in M3: presence leave events (Dovetail does not report a leave), an HTTP
  route to stop a turn (the protocol has none), machine state after a restart, tool results in
  the model history (`MessagePart` has no tool-result part), a server `budget-exceeded` 429, and
  the `load_skill` tool for agents. Not done in M1: JSON Schema checks of tool arguments,
  `ScriptedAgent`, Anthropic thinking blocks in the history.
- Wave 2: `pnpm build` now builds one package at a time, because parallel `tsc --build --force`
  runs failed at random. The build step takes about 30 s.
- Wave 3: the coordinator added the scaffold first (abeb5b8): `@foreman-ts/ember` as a v2 addon
  (rollup, `@embroider/addon-dev` 8.6.0, `@ember/library-tsconfig` 3.0.0), and empty
  `@foreman-ts/voice` and `@foreman-ts/livery`. Each scope had its own folder in the ember
  package and in test-support. The story `Foreman/Workbench` joins Livery, Launcher, Chat and
  VoiceButton.
- Wave 3: the voice API formats (OpenAI, ElevenLabs, Deepgram, OpenAI Realtime, Gemini Live,
  whisper.cpp, Kokoro, Piper) and their recordings are written from the documented formats as
  known. They are not checked against a live API. Proposed opt-in scripts, not added:
  `test:live:voice`, `test:live:voice-realtime`, `test:live:voice-local`. The browser audio glue
  (MediaRecorder, AudioWorklet, PCM player) is tested only with fakes.
- Wave 3: not done in M5: Deepgram live streaming STT (only a recorded fixture), realtime over
  WebRTC (WebSocket only), and a change of `prefers-reduced-motion` while the indicator shows.
- Wave 3: not done in M4: a test with a real WarpDrive store (test-app has no WarpDrive build
  config; the chat agent asks for `setConfig` of `@warp-drive/core/build-config` in
  `ember-cli-build` and `@warp-drive/ember`), stop (no HTTP route), a multi-agent agent turn over
  HTTP (the server takes one agent per agent turn), a skill toggle for one session, and an upload
  route for attachments. Form steps use the Marquetry Joinery `Input`, not Formwright. Please
  agree to add `@ember-formwright/ember` and `@ember-marquetry/formwright` to `packages/ember`.
- Wave 3: not done in M6: YAML liveries. The livery agent asks for `yaml` (and, as an option,
  `ajv`) in `@foreman-ts/livery`. The coordinator did not add them, because no code uses them
  yet.
- Wave 3: TDD was not complete. The chat agent did not see each Composer, TurnBar and Presence
  test fail one at a time, and wrote one round robin test after the code. The voice agent did
  not run the VoiceButton and SpeechIndicator render tests before the code. The coordinator
  story `Foreman/Workbench` passed at its first run.
- Wave 3: the story names do not have one pattern (`Chat/*`, `Voice/*`, `Ember/Launcher/*`,
  `Foreman/Workbench`). The wave 6 stories audit can make them the same.
- Wave 3: `Livery`, `Launcher` and the indicator story write inline styles. A host with a strict
  CSP must allow them. Ember shows a warning for a bound `style` in one voice story.
- Wave 4: the cloud machine had Node 22 again. The coordinator installed Node 24.11.1 and pnpm
  10.28.0 in `/opt/node24`.
- Wave 4: the coordinator added the scaffold first (57f8926): empty `agent-ag-ui`, `agent-a2a`,
  `agent-sdk`, `agent-acp`, `provider-webllm` and `cli` packages. CI now installs the gems
  (`bundle install --gemfile ruby/foreman-*/Gemfile`) and `python/foreman-fastapi[test]` before
  the gate, and `scripts/gate.test.mjs` allows these install steps.
- Wave 4: the recordings of AG-UI, A2A, the Claude Agent SDK, LangGraph and WebLLM are written
  from the documented formats. For A2A, AG-UI and LangGraph the real SDK client parses them. No
  real Claude Code, Codex or Gemini CLI, and no GPU, was used. Proposed opt-in scripts, not
  added: `test:live:ag-ui`, `test:live:a2a`, `test:live:agent-sdk`, `test:live:acp`,
  `test:live:webllm`.
- Wave 4: the adapters agent asks to add `@foreman-ts/core` and `@foreman-ts/test-support` to
  `packages/agent-mcp`, for an `McpAgent` (a remote agent over MCP) that runs the contract suite.
  The coordinator did not add them, because no code uses them yet. Please agree or refuse.
- Wave 4: the adapters agent added `AgentTurn` and `runAgentTurn` to `@foreman-ts/core`, outside
  its brief, because all adapters need the same turn logic (ADR 0041).
- Wave 4: not done in M7: Foreman tools given to the agent SDKs, ACP sessions kept open between
  turns, AG-UI interrupts, A2A `input-required` tasks in the next turn, MCP elicitation for
  approvals, and tool-call repair for WebLLM.
- Wave 4: not done in M8: no agent loop in Ruby or Python (`run_turn` is a host hook), no
  machines (no busy-session 409), no stop, webhook tools, hooks, vault, budgets or OTel. An
  approval answer does not resume a tool call. The Python Dovetail server has no notifications
  and is single-process. Lists filter in code, with no SQL filters or pages.
- Wave 4: the gems take `dovetail` and `dovetail-rails` from `.vendor/src/dovetail/ruby/`, so
  `scripts/vendor-link.mjs` must keep that checkout. The Gemfile.lock files say
  `BUNDLED WITH 4.0.18`; CI downloads that bundler at install time. `pnpm preflight` does not
  check bundler or the FastAPI package yet.
- Wave 4: the CLI asks for `@dovetail-ts/core` and `@dovetail-ts/transport-sse` (to replace its
  own small SSE client and get reconnect), `ink` and `react` (a richer chat UI), and `ws` (the
  same request as wave 2). The coordinator did not add them. Please agree or refuse.
- Wave 4: the workbench plugin shape (ADR 0058, `apiVersion: 1`) is a proposal, because the
  workbench CLI is not in this repo. Wave 6 must agree it. A `whoami` route would remove the
  `--user` flag of `foreman chat`. Chat has no stop and shows text only.
- Wave 4: TDD was not complete. The contract suite and the AI SDK adapter were written before
  their tests ran (the agent then broke the AI SDK code on purpose and saw 4 tests fail). The CLI
  agent wrote `parseSseText` and `DovetailLink` with their tests in one step, and has no test of
  `bin.ts`. The Rails and FastAPI conformance runs passed at their first run (the agent changed a
  bucket capacity and saw 2 failures on each). `EngineMigrationTest` never failed.
- Wave 5: the cloud machine had Node 22 again. The coordinator used Node 24.22.3 and pnpm
  10.28.0 from `/opt/node24`.
- Wave 5: `@benchdog-ts/authz` and `@scribe-ts/*` are still not on npm, and their repos were not
  available. The Benchdog adapter (`can(actor, action, subject)`) and the Scribe adapter
  (`index`, `search`, `delete`) use guessed structural types (ADRs 0060, 0073, 0074). Please
  check them against the real APIs. Update, 2026-12-24: `@benchdog-ts/authz` 0.9.0 and
  `@scribe-ts/*` 1.1.0 are on npm now. Update, 2026-12-25: the two
  adapters fit these versions, and their tests run on the real packages (ADRs 0073, 0074).
- Wave 5: PGlite 0.6 has no `vector` extension, so the gate tests the pgvector memory store with
  a SQL stand-in. The memory agent asks for `@electric-sql/pglite-pgvector` 0.1.1 as a dev
  dependency of `@foreman-ts/memory`, so that the gate loads the real extension. The coordinator
  did not add it, because no code uses it yet. Please agree or refuse. The store never ran
  against real pgvector. The coordinator added `pnpm test:live:memory` (Postgres with pgvector
  and `FOREMAN_PG_URL`).
- Wave 5: proposed opt-in scripts, not added: `test:live:otel` (a real OTLP collector) and
  `test:live:record` (record a real Anthropic session, then replay it).
- Wave 5: not done in M10: a session cost field in the protocol (the totals are only in the
  in-memory `CostTracker` of the Node server), OpenAI and other prices in `MODEL_PRICES`, a
  `foreman eval` CLI command and an LLM judge, a link from the Node `invoke_agent` span to the
  `POST /turns` span, a `remember` tool, an embedding API for providers, and memory in the server
  by default (a host wraps its agents with `withMemory`). In Ruby and Python, the `invoke_agent`
  span covers only the call of the `run_turn` hook.
- Wave 5: the inspector does not get the full prompt (it shows the nearest user message), and
  latency needs `InspectorTrace` around the connection. The inspector agent asks that
  `ChatSession` keeps the time of each event, and that the turn resource has its end time.
- Wave 5: the Ruby and Python span code with the real `opentelemetry-api` packages has no test in
  the gate (the tests use fake tracers). The evals agent checked the Python path by hand with
  `opentelemetry-api` 1.45.
- Wave 5: TDD was not complete. The inspector agent wrote the harnesses before the components,
  and 9 of 10 render tests passed at their first run (the agent then broke the code on purpose
  and saw 4 tests fail). The three inspector stories, the evals round-trip test and the sample
  recording test passed at their first run. The Node telemetry tests failed first partly because
  the test was wrong. The memory type test of `pg` passed before the code (tsc checks it).
- Wave 6: the cloud machine had Node 22 again. The coordinator used Node 24.22.3 and pnpm
  10.28.0 from `/opt/node24`.
- Wave 6: the site PR (joegaudet.github.io#31) adds Foreman to `footer/family.json` as a bench
  tool with a `site` (its own commit, 3145c55). The site rule was "only shipped tools in the
  family", and the footer test now allows a bench tool with a `site`. Merge the PR only when
  `joegaudet.com/foreman/` is live, or drop that commit. The homepage and the sitemaps do not
  list Foreman until it ships. The site repo has no CI on the PR.
- Wave 6: the site link check could not reach `joegaudet.com` and the social hosts (the agent
  proxy blocked them): 39 "fetch failed" (38 before). Playwright 28/28, footer 19/19,
  workbench CLI 8/8. Playwright used the pre-installed Chromium through
  `PLAYWRIGHT_BROWSERS_PATH`; the committed config did not change. `render-cards.sh` has the
  macOS Chrome path, so the agent used a wrapper; only the Foreman card and `og-image.png` are
  committed.
- Wave 6: the `workbench` CLI had no plugin mechanism. The site PR adds a plugin table, and
  `workbench foreman <args>` finds `@foreman-ts/cli/workbench` from the current folder. It does
  not use `commands()`, `summary` or `version` yet. ADR 0058 can add: "install
  `@foreman-ts/cli` in the repo where you use the workbench CLI". Please agree.
- Wave 6: the Jig PR (jig#13) links to `joegaudet.com/foreman/stories/`. Merge it after the
  stories are live. The footers of Jig and the other Workbench repos do not show Foreman until
  each repo runs `footer.mjs --from` again.
- Wave 6: `scripts/setup-foreman.sh` and `scripts/ship-foreman.sh` are written and tested with
  `--dry-run` only. They were not run. No `setup-dovetail.sh` or `ship-scribe.sh` was
  available as a model (ADR 0095). Foreman has no release workflow, so the workflow name
  `release.yml` for trusted publishing is a guess. Please check both scripts.
- Wave 6: the maintainer must still add `ember-workbench/foreman:~/dev/foreman` to `repos.txt` of the
  `release-workbench` skill, and copy `scripts/ship-foreman.sh` to `~/dev/ship-foreman.sh`.
- Wave 6: the live demo was never run against a real provider. It has no multi-agent turns,
  history operations, gen-UI parts or approvals (it refuses them with a message). The docs
  agent proposes to move `LocalConnection` (the browser-only connection) from `docs-app` into
  `@foreman-ts/ember`. The guide groups providers and adapters on feature pages, with no page
  for each one.
- Wave 6: the stories now have one name pattern, `<Package>/<Component>/<Variant>` (ADR 0090),
  and write no inline styles. The wave 3 items about story names and the bound-style warning
  are closed. `<Livery>` and `<Launcher>` still write `<style>` elements, and
  `<SpeechIndicator>` and `<Turn>` bind `style` with `htmlSafe`, so a strict CSP must allow
  inline styles.
- Wave 6: the story name test (`test-app/tests/stories/story-names-test.ts`) and the demo
  `live.ts` unit test use QUnit `assert` on plain data, because `.should` exists only on
  harness values.
- Wave 6: TDD was not complete. `live.ts` and the `titles.ts` change were written before their
  tests. The `/demo` acceptance test passed at its first run. `LocalConnection` and the
  recordings have no unit tests of their own (the demo tests cover them). The new stories
  failed against an empty template first, but they cover components that already existed. The
  Jig link has no test (the Jig repo has none for that section).

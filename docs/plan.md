# Foreman plan

Foreman is the Ember Workbench agent harness. It connects any agent to an Ember app: model
providers, open-weight models, agent protocols, agent SDKs and CLI agents. It ships a
turn-based chat on Joinery that renders generative UI with Ember Marquetry, voice in and out,
a branded livery, a skill store with many backends and formats, and a registry for tools,
rules, skills, agents, MCP servers, hooks and liveries. You use the registry through a
JSON:API, the `foreman` CLI, or code. Switchyard owns all state. Dovetail carries all
realtime traffic.

A foreman directs the crew at the bench. The crew here is the agents.

The user made the decisions below through 30 questions on 2026-12-03. Each decision group has
an ADR in `docs/adr/`. Change a decision only with the maintainer's agreement, and record the
change in "Changes to the plan" at the end of this file.

## Decisions

| #   | Topic                | Decision                                                                                                                                                                                                                        |
| --- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Name                 | Foreman. Repo `ember-workbench/foreman` (public), npm scope `@foreman-ts`, CLI `foreman` (package `@foreman-ts/cli`; the bare npm name `foreman` is taken), gems `foreman-harness` and `foreman-rails`, PyPI `foreman-fastapi`. |
| 2   | Gen-UI library       | Ember Marquetry (`@ember-marquetry/*` 1.0). Foreman renders every generative UI part with the Marquetry renderer and catalog.                                                                                                   |
| 3   | UI stack             | Ember 6.12+, Joinery components and tokens, WarpDrive, Glint, `.gts`.                                                                                                                                                           |
| 4   | Servers              | A Node server, a Rails gem, a FastAPI package, and a browser-only mode (the loop runs in the browser; a thin proxy or the user's own key calls the model). One conformance suite.                                               |
| 5   | Chat                 | Foreman has its own thread and composer. It renders gen-UI parts with Marquetry. Gaps in Marquetry go upstream as issues, not forks.                                                                                            |
| 6   | Chat features        | Agent configuration per thread, speech to text, text to speech, an audio-reactive speech indicator, and a branded livery. The user said: "do the whole thing".                                                                  |
| 7   | Turn model           | Strict turns with stop, multi-agent turns (round robin, moderator, handoff), human-in-the-loop steps (approval, form, choice), and history operations (edit, regenerate, branch).                                               |
| 8   | Agents               | Model providers, agent protocols (AG-UI, A2A, MCP), agent SDKs (Claude Agent SDK, Vercel AI SDK, LangGraph, OpenAI Agents SDK), CLI agents (ACP and stdio), open-weight models.                                                 |
| 9   | State                | Switchyard machines: one session machine, one turn machine per turn, one tool-call machine per call. Server and client share the definitions in `@foreman-ts/machines`.                                                         |
| 10  | Voice                | Web Speech, cloud APIs (OpenAI, ElevenLabs, Deepgram), realtime duplex (OpenAI Realtime, Gemini Live) with barge-in, and local or open-weight (whisper.cpp, Kokoro, Piper, WASM).                                               |
| 11  | Speech indicator     | Driven by live amplitude (Web Audio analyser) of the microphone and of the TTS output. Presets: orb, bars, ring, waveform. Colors and shape come from the livery.                                                               |
| 12  | Livery               | Theme tokens (light and dark), agent persona (name, avatar, accent, greeting, voice, indicator), launcher shell (bubble, side panel, full page, inline), and a livery file with a JSON Schema.                                  |
| 13  | Open-weight models   | Ollama, vLLM and llama.cpp servers, WebLLM in the browser, and hosted open models (Groq, Together, Fireworks, OpenRouter).                                                                                                      |
| 14  | Skill model          | The Agent Skills format (`SKILL.md` folder) is native. Foreman adds optional fields: tools, rules, livery, model hints, triggers.                                                                                               |
| 15  | Skill store backends | Files (folder and git), database (Postgres and SQLite, with versions), HTTP registry and npm packages, browser (IndexedDB and memory).                                                                                          |
| 16  | Skill formats        | Read and write: `SKILL.md`, Cursor `.mdc` rules, `AGENTS.md`, `CLAUDE.md`, Copilot instructions, MCP prompts and tools, JSON and YAML.                                                                                          |
| 17  | Skill activation     | Progressive disclosure (`load_skill` tool), user toggles, rule triggers (glob, route, keyword, agent), and admin pinning.                                                                                                       |
| 18  | Registry             | Tools, rules, skills, agents, providers (credential references), MCP servers, hooks, liveries.                                                                                                                                  |
| 19  | Tool execution       | In the server process, by webhook, in the client over Dovetail, and on a developer machine through the CLI bridge.                                                                                                              |
| 20  | API                  | JSON:API resources with an OpenAPI document and one conformance suite, as in Scribe.                                                                                                                                            |
| 21  | CLI                  | `foreman` registers and manages from files or flags (`foreman apply`), chats in the terminal, runs a dev server and a bridge, and plugs into the `workbench` CLI.                                                               |
| 22  | Dovetail             | Token streams and turn state, presence and co-view, the offline queue, and notifications go over Dovetail.                                                                                                                      |
| 23  | Persistence          | Sessions, turns and messages are JSON:API resources in WarpDrive. Servers keep them in Postgres or SQLite. Dovetail pushes changes into the store.                                                                              |
| 24  | Safety               | Tool approval policy (auto, ask, deny, argument rules), host auth hooks and RBAC (Benchdog Authz adapter), budgets and limits, and an encrypted secrets vault.                                                                  |
| 25  | Observability        | An inspector panel, OpenTelemetry GenAI spans, session record and replay with an eval runner, and cost tracking.                                                                                                                |
| 26  | Token economy        | Prompt caching (stable prefix order and cache breakpoints), rolling summaries of old turns, trimmed tool output with a fetch handle, and retrieval memory (pgvector; Scribe when installed).                                    |
| 27  | Rate limits          | Token buckets per user and per API key (429 and `Retry-After`), provider limits with backoff, stricter limits on registry writes, and a pluggable store (memory, Redis, Postgres).                                              |
| 28  | Demo                 | As in Marquetry: recorded replays by default, the visitor's own key or OpenRouter sign-in for live calls, a voice demo, and a livery switcher.                                                                                  |
| 29  | Execution            | Cloud tasks, one wave at a time. A coordinator merges each wave into `feat/joe/foreman-v1` after the gate passes. See "Remote execution".                                                                                       |
| 30  | Autonomy and brand   | No check-ins. One draft PR. No merge, tag or publish. Return with `~/dev/ship-foreman.sh`. Follow the Workbench brand rules (see "Brand").                                                                                      |

The user also said: "follow standard practice security to rate limit and keep tokens down, use
normal compression strategies." Decisions 26 and 27 and ADR 0009 apply that.

## Quality bar for every component

A component task is done only when all of these items are true.

1. The component has a harness that extends `ComponentHarness` from `@harnessed-ts/core`. The
   harness ships in `@foreman-ts/test-support`.
2. All tests of the component use the harness and `@harnessed-ts/should` matchers
   (`await h.composer.should.equal('')`). Component tests do not use `assert.*`, `expect(...)`
   or raw DOM queries. Unit tests of plain logic may use Vitest `expect`.
3. Each guide sample, README sample and demo test uses the same harnesses and matchers.
4. The component has Jig stories in `test-app/app/stories/<package>/`. The stories are live at
   `ember-workbench.dev/foreman/stories/`, and the Jig homepage links to them.
5. The component uses Joinery components and tokens. Demos and stories use Joinery too.
6. State changes go through a Switchyard machine. A component does not keep its own ad hoc
   status flags.

The TDD rhythm applies to every behavior task. Write the test first, see it fail, then make it
pass.

## Dependencies that are not on npm yet

On 2026-12-03, `npm view` showed these versions: `@ember-marquetry/*` 1.0.0,
`@switchyard-ts/*` 0.6.0, `@harnessed-ts/*` 0.10.0, `@ember-joinery/ember` 1.1.0, `jig` 0.3.0,
`@benchdog-ts/ember` 0.4.0. These packages were NOT on npm: `@dovetail-ts/*`,
`@benchdog-ts/authz`, `@scribe-ts/*`.

- **Dovetail.** M0 adds `scripts/vendor-link.mjs` and `vendor-link.json`. The script clones
  `ember-workbench/dovetail` at a pinned commit (first pin: `3eca71d4a6196a04c264725704b1a1dc995f32e7`
  on `feat/joe/dovetail-v1`), builds it, and packs each needed package into `.vendor/`.
  `overrides` in `pnpm-workspace.yaml` point at those folders. Packages declare npm ranges.
  When Dovetail is on npm, delete the overrides, the script and the JSON file. Marquetry used
  the same pattern for Joinery (see its plan, 2026-12-01).
- **Benchdog Authz.** Foreman defines its own `authorize(principal, action, resource)` host hook.
  `@foreman-ts/authz-benchdog` is an optional adapter in the last code wave. It uses the vendor
  link if `@benchdog-ts/authz` is still not on npm.
- **Scribe.** Retrieval memory uses pgvector directly. A Scribe adapter is optional and comes
  last, the same way.

On 2026-12-24, `npm view` showed `@benchdog-ts/authz` 0.9.0 (and the other `@benchdog-ts/*`
packages at 0.9.0) and `@scribe-ts/*` 1.1.0. Thus these two are on npm now. On 2026-12-25, the
two adapters were checked against these versions and changed to fit (ADRs 0073 and 0074).

Do not add a git URL dependency. pnpm cannot install a monorepo package from git when the
package must build first.

## Packages

| Package                                      | Contents                                                                                                                                              |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@foreman-ts/protocol`                       | Session event types, `parseEvent` (the trust boundary), JSON:API resource types, the OpenAPI document.                                                |
| `@foreman-ts/machines`                       | Switchyard definitions of the session, turn and tool-call machines. No DOM, no Node APIs.                                                             |
| `@foreman-ts/core`                           | The agent loop: `Provider` and `Agent` interfaces, turn runner, tool router, approvals, budgets, context builder, prompt cache layout, compression.   |
| `@foreman-ts/provider-anthropic`             | Anthropic Messages API, with cache breakpoints.                                                                                                       |
| `@foreman-ts/provider-openai`                | OpenAI and every OpenAI-compatible endpoint: OpenRouter, Ollama, vLLM, llama.cpp, Groq, Together, Fireworks. Tool-call format repair for open models. |
| `@foreman-ts/provider-ollama`                | The native Ollama API (model pull, list, keep-alive).                                                                                                 |
| `@foreman-ts/provider-webllm`                | WebLLM in the browser (WebGPU).                                                                                                                       |
| `@foreman-ts/agent-ag-ui`                    | Remote agents over AG-UI.                                                                                                                             |
| `@foreman-ts/agent-a2a`                      | Remote agents over A2A.                                                                                                                               |
| `@foreman-ts/agent-mcp`                      | An agent exposed as an MCP server, and the MCP client (stdio, Streamable HTTP) for tools, prompts and resources.                                      |
| `@foreman-ts/agent-sdk`                      | Subpaths for the Claude Agent SDK, Vercel AI SDK agents, LangGraph and the OpenAI Agents SDK.                                                         |
| `@foreman-ts/agent-acp`                      | CLI agents (Claude Code, Codex, Gemini CLI) over ACP and plain stdio. Node only.                                                                      |
| `@foreman-ts/skills`                         | The skill model and JSON Schema, activation, and the format codecs (subpaths per format).                                                             |
| `@foreman-ts/store-fs`                       | Skill store on a folder or a git repo.                                                                                                                |
| `@foreman-ts/store-sql`                      | Skill store on Postgres and SQLite, with versions.                                                                                                    |
| `@foreman-ts/store-http`                     | Skill store on a JSON:API registry, and skills from npm packages.                                                                                     |
| `@foreman-ts/store-browser`                  | Skill store on IndexedDB and memory.                                                                                                                  |
| `@foreman-ts/registry`                       | The registry of tools, rules, skills, agents, providers, MCP servers, hooks and liveries.                                                             |
| `@foreman-ts/voice`                          | STT and TTS adapter interfaces, Web Speech, cloud, realtime and local adapters, and the amplitude source.                                             |
| `@foreman-ts/livery`                         | The livery JSON Schema, token mapping onto Joinery, and personas.                                                                                     |
| `@foreman-ts/server`                         | The Node server: JSON:API, sessions, the Dovetail bridge, rate limits, the vault, auth hooks, OTel.                                                   |
| `@foreman-ts/ember`                          | Services, resources and the Joinery components (see "Components").                                                                                    |
| `@foreman-ts/inspector`                      | The inspector panel (Ember addon).                                                                                                                    |
| `@foreman-ts/evals`                          | Session recorder, replay provider and eval runner.                                                                                                    |
| `@foreman-ts/cli`                            | The `foreman` binary and the `workbench` plugin.                                                                                                      |
| `@foreman-ts/authz-benchdog`                 | Optional Benchdog Authz adapter.                                                                                                                      |
| `@foreman-ts/test-support`                   | Harnesses, `FakeProvider`, `ScriptedAgent`, recorded streams, fake audio, and Dovetail fakes.                                                         |
| `@foreman-ts/conformance`                    | The server conformance suite: HTTP requests and JSON fixtures, so Node, Ruby and Python run the same cases.                                           |
| `ruby/foreman-harness`, `ruby/foreman-rails` | The Ruby core and the Rails engine (ActiveRecord, ActionCable through Dovetail, Pundit hook).                                                         |
| `python/foreman-fastapi`                     | The FastAPI package (SQLAlchemy, SSE and WebSocket through Dovetail, a policy hook).                                                                  |

## Components

All components are in `@foreman-ts/ember` unless the row names another package.

| Component                          | What it does                                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `<Foreman::Chat>`                  | The full chat: thread, composer, turn bar, agent picker, skills panel. It yields each part.                             |
| `<Foreman::Thread>`                | The turns of a session, with branches. Renders text as Marquetry markdown and gen-UI parts with the Marquetry renderer. |
| `<Foreman::Turn>`                  | One turn: author, persona, status from the turn machine, tool calls, cost.                                              |
| `<Foreman::Composer>`              | Text input, attachments, voice button. Locks when the agent holds the turn. Queues offline.                             |
| `<Foreman::TurnBar>`               | Stop, regenerate, edit, branch navigator, and who holds the turn.                                                       |
| `<Foreman::AgentPicker>`           | Selects and configures the agents of a thread, and the multi-agent mode.                                                |
| `<Foreman::SkillsPanel>`           | Lists skills; toggles; shows pinned and triggered skills.                                                               |
| `<Foreman::ToolCall>`              | One tool call from the tool-call machine: arguments, progress, result, trimmed output handle.                           |
| `<Foreman::Approval>`              | A human-in-the-loop step: approve or deny, a Formwright form through Marquetry, or a choice.                            |
| `<Foreman::VoiceButton>`           | Push to talk, toggle, and duplex modes.                                                                                 |
| `<Foreman::SpeechIndicator>`       | The audio-reactive indicator, presets orb, bars, ring, waveform, and a component slot.                                  |
| `<Foreman::Launcher>`              | The embeddable shell: bubble, side panel, full page, inline.                                                            |
| `<Foreman::Livery>`                | Applies a livery: tokens, persona, launcher options.                                                                    |
| `<Foreman::Presence>`              | The people in a session and who holds the turn (Dovetail presence).                                                     |
| `<Foreman::Inspector>` (inspector) | Turns, prompts, cache hits, tool calls, tokens, cost, latency, machine state.                                           |

## Milestones

Each milestone has acceptance criteria. A milestone is done when its criteria pass in the gate.

- **M0, the scaffold and the contracts.** Root files, the gate, CI, Changesets, the vendor
  link for Dovetail, `test-app` and `docs-app`, `@foreman-ts/protocol`, `@foreman-ts/machines`
  (all states and events, with model tests), the skill and livery JSON Schemas, the OpenAPI
  document, the conformance runner with its first cases, and the base of `test-support`
  (`FakeProvider`, `ForemanHarness`). The lockfile has every third-party dependency that later
  waves need (see "Dependencies of later waves"). A preflight script `scripts/preflight.mjs`
  reports Node, pnpm, Ruby, Python, Chrome and Docker.
- **M1, the agent loop.** `core` with turn runner, tool router, approvals, budgets, the prompt
  cache layout, rolling summaries and tool-output trimming. `provider-anthropic`,
  `provider-openai`, `provider-ollama`. Tests run on recorded streams and `FakeProvider`.
- **M2, skills.** `skills` (model, activation, all format codecs with round-trip tests) and the
  four store packages. `store-sql` tests use SQLite and PGlite; real Postgres only in an opt-in
  script.
- **M3, registry and Node server.** `registry`, `agent-mcp` (client part), `server` with
  JSON:API, sessions, the Dovetail bridge, rate limits, the vault, auth hooks, webhook tools and
  client tools over Dovetail. The Node server passes the conformance suite.
- **M4, the chat UI.** `ember`: Chat, Thread, Turn, Composer, TurnBar, AgentPicker,
  SkillsPanel, ToolCall, Approval, Presence. All four turn modes. WarpDrive resources. The
  offline queue and notifications through Dovetail.
- **M5, voice.** `voice` and VoiceButton and SpeechIndicator. Tests use a fake audio source and
  recorded transcripts. Realtime duplex has barge-in.
- **M6, livery.** `livery`, Livery and Launcher. Light and dark. One example livery per launcher
  mode in the stories.
- **M7, agent adapters.** `agent-ag-ui`, `agent-a2a`, `agent-mcp` (server part), `agent-sdk`,
  `agent-acp`, `provider-webllm`. Each passes the agent contract suite in `test-support`.
- **M8, Rails and FastAPI.** Both pass the conformance suite.
- **M9, the CLI.** `foreman` commands: `tool`, `rule`, `skill`, `agent`, `provider`, `mcp`,
  `hook`, `livery` (add, list, show, remove), `apply -f foreman.config.(ts|json|yaml)`, `chat`
  (terminal UI on the same protocol), `dev`, `bridge`, and the `workbench` plugin entry.
- **M10, observability and memory.** `inspector`, OTel GenAI spans in all three servers,
  `evals` (record, replay, eval runner), cost tracking, retrieval memory, the optional
  `authz-benchdog` adapter, and the optional Scribe adapter.
- **M11, docs, site and demo.** `docs-app` guide (tutorial, one guide per feature, server
  guides for Node, Rails and FastAPI, CLI guide, testing guide), marketing site with the live
  demo (replay by default, own key or OpenRouter sign-in, voice, livery switcher), all Jig
  stories, and the README.
- **M12, the Workbench outside the repo.** See "Brand" and "Deliverables outside the repo".
  Also `scripts/ship-foreman.sh` and `scripts/setup-foreman.sh` in the repo, modeled on Scribe
  and Dovetail.

## Waves

Each wave is one cloud run. Inside a run, agents work in parallel on non-overlapping file
scopes, each on its own branch from `feat/joe/foreman-v1`. The coordinator merges them, runs
the gate, and pushes.

| Wave | Milestones | File scopes (one agent each)                                                             |
| ---- | ---------- | ---------------------------------------------------------------------------------------- |
| 1    | M0         | One agent: all shared files and the contract packages.                                   |
| 2    | M1, M2, M3 | `core` + providers; `skills` + stores; `registry` + `server` + `agent-mcp`.              |
| 3    | M4, M5, M6 | `ember` thread and turns; `voice` + voice components; `livery` + Livery + Launcher.      |
| 4    | M7, M8, M9 | agent adapters + `provider-webllm`; `ruby/` + `python/`; `cli`.                          |
| 5    | M10        | `inspector`; `evals` + OTel + cost; memory + `authz-benchdog` + Scribe adapter.          |
| 6    | M11, M12   | `docs-app` + site + demo; stories audit; the site repo and the Jig repo (other sources). |

Only the coordinator changes shared root files and the lockfile, and only between merges. A
package agent that needs a new dependency asks in its report.

### Wave 7: the remaining features (local, 2026-12-04)

Waves 1 to 6 left features that are not done (see `docs/progress.md`). On 2026-12-04 the
maintainer said: "Add the remaining features here." Wave 7 runs on the maintainer's machine,
not in the cloud. The maintainer agreed to every dependency request of waves 1 to 6 with that
instruction.

**7a, the contract (one agent, first).** `protocol`, `machines`, `conformance`,
`docs/protocol.md`:

- `POST /foreman/turns/{id}/stop` (turn goes to `cancelled`; running tool calls go to
  `cancelled`); `GET /foreman/whoami`; the `attachment` resource and an upload route; a
  per-session skill toggle (`session.skills` with `enabled` and `disabled` lists); a multi-agent
  agent turn (`agents: [...]` and `mode` on `POST /foreman/turns`).
- A `tool-result` message part, and `thinking` parts with their signature.
- Session cost and token totals on the `session` and `turn` resources; `startedAt` and
  `endedAt` on turns; a time on each session event.
- Error codes: `session-busy` (409) and `budget-exceeded` (429 with `Retry-After` where a reset
  time exists).
- An event that resumes a tool call after an approval answer.
- A conformance case for each item. Each case must fail on the current servers first.

**7b, the features (parallel agents, after 7a).**

| Scope      | Files                                                                                                                      | Features                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loop`     | `core`, `provider-anthropic`, `provider-openai`, `provider-ollama`, `skills`, `memory`, `evals`, `test-support/src/agents` | Tool results in the model history; JSON Schema checks of tool arguments (`ajv`); Anthropic thinking blocks in the history; the `load_skill` tool; a `remember` tool; an embedding API for providers; `ScriptedAgent`; prices for OpenAI and hosted open models; an LLM judge and an eval API.                                                                                                                                       |
| `node`     | `server`, `registry`, `authz-benchdog`                                                                                     | The 7a routes and errors; machine state after a restart; approval resumes the tool call; a multi-agent agent turn; uploads; per-session skills; `listen()` with `ws`; memory on by default when a store is given; the `invoke_agent` span linked to the `POST /turns` span; presence leave by heartbeat timeout.                                                                                                                    |
| `polyglot` | `ruby/`, `python/`                                                                                                         | An agent loop in Ruby and Python (Anthropic and OpenAI-compatible over HTTP, recorded fixtures); machines and `session-busy`; stop; webhook tools; hooks; the vault; budgets; OTel with the real API packages; approval resume; Python notifications and a multi-process broker (Postgres `LISTEN`/`NOTIFY`, memory in tests); SQL filters and pages; every 7a conformance case.                                                    |
| `ember`    | `ember`, `inspector`, `livery`, `test-support` harnesses, `test-app` stories and tests                                     | A real WarpDrive store test; stop; Formwright form steps through Marquetry; per-session skill toggles; attachment upload; multi-agent turns over HTTP; history operations over HTTP; a test that a context-only transition renders again; `LocalConnection` moved from `docs-app` into `ember`; the full prompt and the latency in the inspector; YAML liveries; a `nonce` option for strict CSP (no `<style>` element without it). |
| `adapters` | `agent-*`, `provider-webllm`                                                                                               | Foreman tools in the agent SDKs; ACP sessions kept open between turns; AG-UI interrupts; A2A `input-required` in the next turn; MCP elicitation for approvals; `McpAgent` with the contract suite; tool-call repair for WebLLM.                                                                                                                                                                                                     |
| `voice`    | `voice`, voice components                                                                                                  | Deepgram live streaming STT; realtime over WebRTC; a change of `prefers-reduced-motion` while the indicator shows; a shipped WASM STT loader (transformers.js Whisper) behind the loader hook.                                                                                                                                                                                                                                      |
| `cli`      | `cli`                                                                                                                      | Dovetail SSE transport with reconnect; an Ink chat UI with stop, tool calls and approvals; `whoami`; `foreman eval`; the workbench plugin `commands()`, `summary` and `version`.                                                                                                                                                                                                                                                    |

**7c, the guide and the demo (one agent, after 7b).** `docs-app`, `docs/site`: a guide page for
each provider and adapter; the demo with multi-agent turns, history operations, gen-UI parts
and approvals on recorded sessions; guide tests for each new page. All site and guide text
follows the Skillsaw STE rule with its Brevity section
(`skillsaw/rules/simplified-technical-english.md`, commit c076526): say each fact one time,
use a table for options and fields, and cut each sentence that does not change what the
reader does.

**Coordinator.** All dependency changes; `AGENTS.md` (the `vendor-link` step); the WarpDrive
build config of `test-app`; a `release.yml` workflow and checked `setup-foreman.sh` and
`ship-foreman.sh`; the opt-in `test:live:*` root scripts that agents propose; `docs/gate.md`.

Every feature has a test that failed first. Each opt-in live test is a `test:live:*` script.

### Dependencies of later waves

M0 installs these so that later waves do not change the lockfile: `@anthropic-ai/sdk`,
`openai`, `@modelcontextprotocol/sdk`, `@ag-ui/client`, `@a2a-js/sdk`,
`@anthropic-ai/claude-agent-sdk`, `ai`, `@langchain/langgraph-sdk`, `@openai/agents`,
`@zed-industries/agent-client-protocol` (check the real package name of ACP), `@mlc-ai/web-llm`,
`gray-matter`, `yaml`, `ajv`, `better-sqlite3`, `@electric-sql/pglite`, `pg`, `idb`,
`fake-indexeddb`, `@opentelemetry/api`, `@opentelemetry/sdk-trace-base`, `commander`, `ink`,
`hono` and `@hono/node-server`, `@ember-marquetry/*`, `@switchyard-ts/*`, `@harnessed-ts/*`,
`@ember-joinery/*`, `@ember-formwright/ember`, `jig`. Check each name and version with
`npm view` before you add it. Record any change in "Changes to the plan".

M0 changed some names of this list (ADR 0012): ACP is `@agentclientprotocol/sdk`,
`@opentelemetry/sdk-trace` replaces the deprecated `@opentelemetry/sdk-trace-base`, and Jig is
`@jig-ts/*` (the npm package `jig` is another tool).

## Tests that need live services

The gate must pass with no network, no Docker and no keys. Do not use `.skip` or `.todo` for
live tests. Put them in separate opt-in scripts (`pnpm test:live:<area>`) that the gate does
not run, and list them in `docs/gate.md`. The gate uses recorded fixtures (`recordings/`),
`FakeProvider`, `ScriptedAgent`, fake audio, SQLite and PGlite.

## Brand

Foreman follows the Ember Workbench brand. The source of the brand is the `ember-workbench/`
folder of `joegaudet/joegaudet.github.io` (branch `master`).

- **Gem.** Add a `foreman` gem spec to `ember-workbench/_src/gems/build.mjs` and run
  `node build.mjs`. Do not draw or edit an SVG by hand. Follow the motif rules in
  `ember-workbench/_src/gems/README.md`: one solid object, dark sides on one plane, white faces,
  the accent on one part only, a hue that no other library uses, readable at 16 px. A suggested
  object: a foreman's clipboard with one amber check mark. Copy the gem and its favicon into
  `docs/site/` and the docs-app.
- **Footer.** Copy the footer kit to `scripts/workbench-footer/` with
  `node scripts/workbench-footer/footer.mjs --from <site folder>`, add `workbench-footer.json`,
  and add Foreman to `family.json` in the site repo.
- **Site.** The marketing site follows the layout, type and tokens of the other Workbench sites
  (for example `ember-workbench.dev/ember-marquetry/` and `dovetail/docs/site`). It uses the
  Workbench light and dark theme switch.
- **Cards.** Add `ember-workbench/_src/foreman-card.html` and run
  `bash ember-workbench/_src/render-cards.sh`.
- **Text.** All text is in ASD-STE100 Simplified Technical English.
- **Default livery.** The default Foreman livery uses the Workbench tokens and the Foreman gem
  colors, so the demo looks like part of the bench.

## Deliverables outside the repo

The last wave makes a branch `feat/joe/foreman` and a draft PR in each repo below.

- `joegaudet/joegaudet.github.io`: the gem, `footer/family.json`, a Foreman card on the
  Workbench page (status "On the bench"), the homepage card, `_tests/tools.mjs`, the sitemap,
  the hero and share cards, and the Foreman plugin entry in the `workbench` CLI.
- `ember-workbench/jig`: a link from the Jig homepage to `ember-workbench.dev/foreman/stories/`.

These steps stay local for the maintainer, because they are on the maintainer's machine:
add `ember-workbench/foreman:~/dev/foreman` to `repos.txt` of the `release-workbench` skill, and copy
`scripts/ship-foreman.sh` to `~/dev/ship-foreman.sh`.

## Remote execution

`docs/remote.md` is the brief of the cloud task. `docs/progress.md` is the state. Summary:

- A recurring cloud task fires every three hours. Each fire reads `docs/progress.md` on
  `feat/joe/foreman-v1`.
- If the file has a lock that is younger than six hours, the fire stops at once.
- Otherwise the fire writes a lock (wave, start time, session link), commits and pushes it,
  then does the next wave. At the end it merges, runs the gate, updates `docs/progress.md`,
  releases the lock, and pushes.
- A wave that runs out of time leaves its lock. After six hours the next fire continues the
  same wave from its branches.
- When all waves are done, `docs/progress.md` says `DONE`, and each later fire stops at once.
  The maintainer then disables the task.

## Changes to the plan

- 2026-12-03, M0 (ADR 0012): Jig is `@jig-ts/*` 0.2.0, not `jig` 0.3.0 (the npm package `jig`
  is an unrelated tool). ACP is `@agentclientprotocol/sdk` (the Zed package is deprecated).
  OpenTelemetry uses `@opentelemetry/sdk-trace` (the `-base` package is deprecated).
  `@ember-formwright/ember` is ^1.3.0, because the Joinery and Marquetry Formwright adapters
  ask for it. Each `@switchyard-ts/*` package is overridden to 0.6.0 for Jig, Marquetry and
  Dovetail too.
- 2026-12-03, M0 (ADR 0012): the third-party dependencies of later waves are `devDependencies`
  of the root (Node) and of `test-app` (Ember). A later package adds the same range, and the
  coordinator runs `pnpm install`, which changes only the importers of the lockfile. The
  workspace uses pnpm 10.28.0. Dovetail packages are declared as `^1.0.0` and overridden to
  `.vendor/`.
- 2026-12-03, M0 (ADR 0013): the machine contract (states, events and their arguments), the
  provider stream contract (`ProviderRequest`, `ProviderChunk`) and the skill and livery JSON
  Schemas are in `@foreman-ts/protocol`. `@foreman-ts/skills` and `@foreman-ts/livery`
  re-export the schemas. M0 chose the names of the machine events.
- 2026-12-03, M0 (ADR 0014): the conformance cases are JSON with a matcher that has
  placeholders. The session events are covered by `fixtures/events.json`. Until the gems and
  the FastAPI package exist, the `ruby` and `python` steps test the Ruby and Python readers of
  the suite in `packages/conformance/`, and the `conformance` step checks the cases against
  the OpenAPI document and the fixtures.
- 2026-12-04, M1 (ADR 0017): the system prompt keeps the order of ADR 0009 (system and rules,
  then skill index, then summary). The tools go in their own `tools` field, sorted by name,
  which is ahead of the system prompt in the cache order of Anthropic. Breakpoints go at the end
  of the stable prefix, on the summary, and on the last message.
- 2026-12-04, M1 (ADR 0018): the providers use an injected `fetch`, not `@anthropic-ai/sdk` or
  `openai`. The recorded streams follow the documented formats. They do not come from live
  accounts.
- 2026-12-04, M1 (ADR 0015): `Usage.inputTokens` includes the cache reads and the cache writes.
- 2026-12-04, M2 (ADR 0020): the skill model uses `yaml` for the frontmatter. `gray-matter`
  stays in the root dependencies, but no package uses it. Skill files are text.
- 2026-12-04, M2 (ADRs 0021 to 0024): each codec reports the fields that its format cannot hold
  in `lost`. Skill versions are whole numbers in every store, and the git store counts commits.
  The store contract suite is the public subpath `@foreman-ts/skills/contract`. The npm store
  reads `foreman.skills` in `package.json`. Real Postgres runs only in `pnpm test:live:store-sql`.
- 2026-12-04, M3 (ADR 0026): session events go over Dovetail as `foreman-event` resources in the
  store feed of the room `session:<id>`. A client sends `tool.result` as a Dovetail write. The
  Dovetail routes are at `/foreman/dovetail`.
- 2026-12-04, M3 (ADR 0025): a `credentialRef` must be `<scheme>:<name>` (for example `vault:`
  or `env:`). The registry refuses a raw key.
- 2026-12-04, M3 (ADR 0027): `POST /foreman/turns` with `author: 'agent'` starts an agent turn.
  `PATCH /foreman/approvals/{id}` answers an approval. Stop has no HTTP route yet.
- 2026-12-04, M3: `pnpm build` builds one package at a time (`--workspace-concurrency=1`).
  Parallel `tsc --build --force` runs on shared project references failed at random.
- 2026-12-04, M4 (ADR 0030): the chat UI has three local Switchyard machines in
  `@foreman-ts/ember`: `OutboxMachine` (the offline queue), `ApprovalMachine` (the answer of a
  human step) and `ComposerMachine` (new message or edit). The machines of the server stay in
  `@foreman-ts/machines`.
- 2026-12-04, M4 (ADR 0031): `ChatSession` is the client copy of a session on a
  `ChatConnection`. In a multi-agent reply, the client sends the agents in order. A new turn
  becomes the chosen branch of its parent.
- 2026-12-04, M4 (ADR 0032): Foreman renders the Marquetry markdown tree with its own small
  Joinery renderer, because `@ember-marquetry/chat` is not a dependency. The `options` of a
  `form` approval are the names of its fields.
- 2026-12-04, M4 (ADR 0033): `ForemanFeed` is the StoreSink of the Dovetail SyncClient. Commands
  go over the JSON:API, and tool results go as Dovetail writes. User messages wait in the
  `OutboxMachine` while offline. The protocol still needs a stop route, a multi-agent agent
  turn, a skill toggle for one session, and an upload route.
- 2026-12-04, M4 (ADR 0034): `foremanSchemas(withDefaults)` gives the WarpDrive schemas of
  session, turn, message, tool-call and approval. The package imports no WarpDrive module.
- 2026-12-04, M5 (ADR 0035): the voice machine (`VoiceMachine`) is in `@foreman-ts/voice`, not in
  `@foreman-ts/machines`, because only the client has voice state. The protocol has no voice
  events.
- 2026-12-04, M5 (ADR 0036): the voice adapters use an injected `fetch` or WebSocket factory and
  injected browser APIs. Cloud APIs and local servers are clip adapters (`Transcriber`,
  `Synthesizer`) joined to the microphone and the player. Realtime uses a WebSocket only, not
  WebRTC. The WASM option is a loader hook with no shipped build. The API formats and the
  recordings follow the documented formats as known; they are not checked against a live API.
- 2026-12-04, M5 (ADR 0037): the SpeechIndicator reads the amplitude on each animation frame
  into the CSS custom properties `--foreman-indicator-*`. A livery sets the colors and the shape
  with those properties. VoiceButton and SpeechIndicator take a `VoiceSession`.
- 2026-12-04, M6 (ADR 0038): the launcher machine (`closed`, `open`, `embedded`) is in
  `@foreman-ts/ember`, not in `@foreman-ts/machines`. It is a UI machine that is not part of the
  protocol. The launcher layout is a style element, because the addon build cannot type a CSS
  import.
- 2026-12-04, M6 (ADR 0039): a livery maps onto the Joinery tokens. Dark values apply under
  `.dark`. Density sets `--foreman-density` and `--foreman-space`. `<Livery>` sets
  `--foreman-accent` and `--foreman-indicator-color` and `--foreman-indicator-track` for the
  speech indicator. A livery value must not contain `; { } < > \` or `/*`.
- 2026-12-04, M6 (ADR 0040): `@foreman-ts/livery` reads JSON only, with a small check of the
  schema keywords. YAML waits for the `yaml` dependency. The default livery uses the Workbench
  tokens with a stone primary and an amber accent until wave 6 makes the gem.
- 2026-12-04, wave 3: `@foreman-ts/ember` is a v2 addon that rollup and `@embroider/addon-dev`
  build, as in Marquetry. It exports each component by name (`Chat`, `Thread`, `VoiceButton`,
  `Livery`, `Launcher` and the others), not as `Foreman::*` app re-exports. Stories import the
  harnesses from `test-app/tests/`, because the lint rule `ember/no-test-support-import`
  refuses `@foreman-ts/test-support` in `app/`.
- 2026-12-04, M9 (ADR 0055): `runCli(argv, io)` is the `foreman` program, with `fetch`, the
  output, stdin, env, cwd and the dev and bridge hooks injected. The global flags are
  `--server` and `--token`, then `FOREMAN_URL` and `FOREMAN_TOKEN`, with the default
  `http://localhost:4000`. The flags of `add` come from `RESOURCES`. A relationship takes a name
  or an id, and `@path` reads a value from a file.
- 2026-12-04, M9 (ADR 0056): the config of `apply` has one list for each kind (`providers`,
  `tools`, `rules`, `liveries`, `skills`, `mcpServers`, `hooks`, `agents`). A resource is the
  same resource when it has the same kind and name. Apply creates, updates or does not touch
  each one, and it does not prune. Node 24 loads a `.ts` config with its own type stripping.
- 2026-12-04, M9 (ADR 0057): the CLI speaks Dovetail over SSE with its own small client, with no
  `@dovetail-ts` dependency. `foreman chat` is a readline UI, not `ink`, and needs `--user` or
  `FOREMAN_USER`. `foreman dev` has an echo agent and a `--module` of server options.
- 2026-12-04, M9 (ADR 0058): `@foreman-ts/cli/workbench` exports the workbench plugin, contract
  version 1: `{ apiVersion, name, version, summary, commands(), run(argv, io?) }`.
- 2026-12-04, M9 (ADR 0059): `foreman bridge` joins the room of each session with `since: c0`,
  and polls for new sessions. It runs only the calls of `bridge` tools of its module that are
  still `running`.
- 2026-12-04, M8 (ADR 0050): `foreman-harness` is a Rack app of the HTTP API with the rules of
  the Node server, and `foreman-rails` is an engine whose endpoint is that app. The Gemfiles
  take `dovetail` and `dovetail-rails` from `.vendor/src/dovetail/ruby/` until they are on
  rubygems.org. The policy hook is Pundit-style (`index?` … `join?`, `write?` for `send`) and
  does not need the `pundit` gem. Ruby has no agent loop: `run_turn` is a host hook.
- 2026-12-04, M8 (ADR 0051): the Rails engine and the FastAPI package keep each resource in one
  table, `foreman_records` (type, id, JSON payload).
- 2026-12-04, M8 (ADR 0052): `foreman-fastapi` gives one `APIRouter`; the hooks are synchronous
  and run in the thread pool.
- 2026-12-04, M8 (ADR 0053): Dovetail has no Python package, so `foreman-fastapi` has a small
  Dovetail server (no notifications) with SSE and WebSocket routes.
- 2026-12-04, M8 (ADR 0054): the gem and the package check bodies with a copy of the OpenAPI
  schemas and a small checker in Ajv order. Ruby and Python runners run the conformance cases in
  process against the Rails engine and the FastAPI app. CI installs the gems and the FastAPI
  package before the gate.
- 2026-12-04, M7 (ADR 0041): the agent contract suite and `ScriptedAgent` are in the subpath
  `@foreman-ts/core/contract`, not in `@foreman-ts/test-support`, because test-support cannot
  depend on core. Core exports `AgentTurn` and `runAgentTurn`, which give the turn events of an
  agent adapter. An adapter runs only the scenarios that its protocol can give (A2A and plain
  stdio have no tool calls).
- 2026-12-04, M7 (ADRs 0042, 0043): AG-UI runs Foreman tools as frontend tools and starts a new
  run with their results. A2A sends the last user message, and the remote side keeps the
  conversation of `contextId`.
- 2026-12-04, M7 (ADR 0044): `@foreman-ts/agent-sdk` has the subpaths `claude`, `ai`,
  `langgraph` and `openai-agents`. Each adapter takes the SDK object by injection, and the SDKs
  stay optional peers. The SDKs run their own tools; Foreman tools are not given to them yet.
- 2026-12-04, M7 (ADR 0045): a CLI agent starts for each turn and gets the earlier history as a
  transcript. An ACP permission request goes to the `approve` function of the run.
- 2026-12-04, M7 (ADR 0046): `WebLLMProvider` takes an engine or a loader from the app. It has no
  tool-call repair.
- 2026-12-04, M7 (ADR 0047): `agentMcpServer` serves a Foreman agent as one MCP tool, on a
  structural agent type, because `@foreman-ts/agent-mcp` does not depend on core.
- 2026-12-04, M7: the recordings of AG-UI, A2A, the Claude Agent SDK, LangGraph and WebLLM are
  written from the documented formats. They do not come from live services.
- 2026-12-04, M10 (ADR 0060): retrieval memory is in a new package `@foreman-ts/memory`, with the
  Scribe adapter in its subpath `scribe`. The Benchdog Authz and Scribe adapters take the client
  by injection on a structural type, with no vendor link, because neither is on npm.
- 2026-12-04, M10 (ADR 0061): `<Inspector>` reads a `ChatSession` and an optional `InspectorTrace`,
  which wraps the `ChatConnection` and keeps the times of the events, because the session keeps
  no event times. The prompt is the nearest user message, because the client does not get the
  full prompt. `InspectorMachine` (`turns`, `turn`, `machines`, `events`) is in
  `@foreman-ts/inspector`, and the panel has no open or closed state. The parts are exported by
  name.
- 2026-12-04, M10 (ADR 0065): OTel GenAI spans. Core has a `TurnTracer` interface with no
  dependency (`chat`, `execute_tool`). The Node server makes `invoke_agent` and HTTP spans with
  `@opentelemetry/api`. Ruby and Python take a tracer from the host with the OTel API shape, with
  no new gem or pip package.
- 2026-12-04, M10 (ADR 0066): `MODEL_PRICES` and `priceOf` are in core (Anthropic list prices
  only). A `LoopAgent` with no `price` uses the table, and `price: null` turns the cost off.
  `CostTracker` in the server keeps totals per session, user, agent and turn in memory. The
  protocol has no cost field for a session.
- 2026-12-04, M10 (ADR 0067): the recording format version 1 holds the provider requests and
  chunks and the session events. `ReplayProvider` has the `sequence` and `request` match modes
  and `chunkDelayMs`.
- 2026-12-04, M10 (ADR 0068): the eval runner is a library. A case is one turn, and a check is
  `{ name, test }`. There is no CLI command and no LLM judge.
- 2026-12-04, M10 (ADRs 0070, 0071): a memory has a scope of `session`, `user` and `agent`. The
  embedder is injected, and `HashEmbedder` is the test embedder. The contract suite is
  `@foreman-ts/memory/contract`. The pgvector store takes any `query(sql, params)` client. PGlite
  0.6 has no `vector` extension, so the gate uses a SQL stand-in. Real pgvector runs only in
  `pnpm test:live:memory`.
- 2026-12-04, M10 (ADR 0072): `withMemory` puts the recalled memories in the last user message,
  not in the system prompt, to keep the cache prefix stable. `recallTool` has a scope that the
  host sets.
- 2026-12-04, M10 (ADRs 0073, 0074): the Scribe adapter uses a guessed `ScribeClient` (`index`,
  `search`, `delete`). The Benchdog adapter uses a guessed `can(actor, action, subject)`, maps
  `list`, `read` and `join` to `read` and `send` to `update`, and fails closed.
- 2026-12-04, M11 (ADR 0075): the live demo is the route `/demo` of `docs-app`, and the site
  shows `guide/demo` in a frame. `LocalConnection` runs a core `LoopAgent` in the page as the
  browser-only mode. It supports message, stop and answer. The replays are hand-written
  recordings in the evals format, played by `ReplayProvider`. Live calls use the visitor's key,
  or an OpenRouter PKCE sign-in, from the browser only. `docs-app` depends on the workspace
  packages core, ember, evals, livery, provider-anthropic, provider-openai and voice. Its build
  copies the Joinery CSS into `docs/site/joinery/`.
- 2026-12-04, M11 (ADR 0090): a Jig story name is `<Package>/<Component>/<Variant>`. The story
  folder is the package (`ember`, `inspector`, `machines`). Stories write no inline style
  (`story.css` with Joinery tokens). A test checks the names, and that each component,
  inspector part and machine has a story.
- 2026-12-04, M12: the gem is a clipboard with one amber check mark on a blue tile (light
  `#1e40af`, dark `#93c5fd`), because sky is Jig and indigo is Switchyard. The default livery
  uses this blue as the primary color, not stone (it replaces the colors of ADR 0040).
- 2026-12-04, M12: Foreman is in `footer/family.json` of the site repo as a bench tool with a
  `site`, so the Foreman footer can name it. The homepage and the sitemaps list only shipped
  tools, so they get Foreman when it ships. The `workbench` CLI has a new plugin table:
  `workbench foreman <args>` loads `@foreman-ts/cli/workbench` (ADR 0058) from the current
  folder with `createRequire`, because the CLI has no `node_modules`.
- 2026-12-04, M12 (ADR 0095): `scripts/setup-foreman.sh` and `scripts/ship-foreman.sh` have a
  dry run, and a test checks them. No `setup-dovetail.sh` or `ship-scribe.sh` was available, so
  `release-workbench.sh` of the site repo is the model. The trusted publishing workflow name
  `release.yml` is a guess.
- 2026-12-04, wave 7 (ADRs 0100–0196): the remaining features of waves 1 to 6 are built on the
  maintainer's machine. Each scope has a notes file in `docs/wave7/` with its decisions and the
  items that are not done. `docs/progress.md` lists the open items.
- 2026-12-05 (ADR 0197): Foreman releases with the Ember Workbench release kit.
  `release.yml` comes from `release-kit.json`, the kit publishes the npm packages, and the
  `build:release` script runs the release check and copies the `LICENSE`. The PyPI and RubyGems
  jobs use the environment `release`.
- 2026-12-12 (ADR 0198): `foreman add` and `foreman list` copy the source of the Ember
  components (the components of `@foreman-ts/ember`, the style sheet of the chat and the
  inspector) into an app, with the copy engine of the Ember Workbench libraries. The registry
  commands stay `foreman <kind> add|list`.
- 2026-12-25 (ADRs 0073 and 0074): the Scribe and Benchdog Authz adapters fit the real npm
  packages, which are dev dependencies of the tests. `scribeMemoryStore` takes a search provider,
  an index engine and an `Embedder`. `benchdogAuthorize` reads the `Decision` of Benchdog, and
  its resource kinds are the Foreman resource types.
- 2026-12-26 (ADR 0075): the site and the guide have the shared look of the Workbench: the dark
  page, the shared header, footer and search. The site has no light theme and no theme button.
  `guide/demo` has the header and the footer when it is not in the frame of the site.
- 2026-12-31 (adds to ADR 0012): `@harnessed-ts/*` is 0.11.0 in the tests, and
  `pnpm-workspace.yaml` overrides each package to one copy, because Jig 0.2.0 asks for ^0.10.0.
  From this version, a passed `.should` check is a QUnit assertion. So the test helpers do not
  accept a test with no check any more. The range of `@foreman-ts/test-support` does not change.

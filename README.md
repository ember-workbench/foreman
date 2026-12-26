# Foreman

Foreman is the agent harness of the Ember Workbench. It connects any agent to an Ember app:
model providers, open-weight models, agent protocols (AG-UI, A2A, MCP), agent SDKs and CLI
agents. It gives the app a turn-based chat on Joinery that renders generative UI with Ember
Marquetry, voice in and out, a branded livery, skills in many formats and stores, and a
registry for tools, rules, skills, agents, providers, MCP servers, hooks and liveries.
Switchyard machines hold the state. Dovetail carries the realtime traffic.

- Site and live demo: [ember-workbench.dev/foreman](https://ember-workbench.dev/foreman/)
- Guide: [ember-workbench.dev/foreman/guide](https://ember-workbench.dev/foreman/guide/)
- Stories: [ember-workbench.dev/foreman/stories](https://ember-workbench.dev/foreman/stories/)

## Status: released

Foreman is released. The first release is 0.1.0. The `@foreman-ts/*` packages are on npm. The
gems `foreman-harness` and `foreman-rails` are on RubyGems.org, and `foreman-fastapi` is on
PyPI. [The releases](https://github.com/ember-workbench/foreman/releases) list each version. The plan is
in [docs/plan.md](docs/plan.md), the decisions are in [docs/adr/](docs/adr/), and
[docs/progress.md](docs/progress.md) lists what is not done. Some examples: the HTTP API has no
stop route, liveries are JSON only, and the Rails and FastAPI servers have no agent loop.

## Install

Use Node 24 and Ember 6.12 or later.

```bash
pnpm add @foreman-ts/ember @foreman-ts/livery @foreman-ts/voice @ember-joinery/ember
pnpm add @foreman-ts/server @foreman-ts/core @foreman-ts/provider-anthropic
```

Or copy the source of the Ember components into your app, so that you can change them, as with
shadcn/ui ([Copy the source](https://ember-workbench.dev/foreman/guide/getting-started/copy.md)):

```bash
npx @foreman-ts/cli add chat
```

For a Rails or FastAPI server:

```bash
bundle add foreman-rails
pip install foreman-fastapi
```

## Quick start

A Node server with one loop agent:

```ts
import { createForemanServer, listen, loopAgents, Vault } from '@foreman-ts/server'
import { AnthropicProvider } from '@foreman-ts/provider-anthropic'

const vault = new Vault({ key: hostKey }) // 32 bytes
const server = createForemanServer({
  authenticate: async token => users.findByToken(token), // { id } or null
  vault,
  agents: loopAgents({
    vault,
    createProvider: ({ secret }) => new AnthropicProvider({ apiKey: secret ?? '' }),
  }),
})
await listen(server, { port: 4000 })
```

Register a provider and an agent with the CLI:

```bash
foreman provider add anthropic --kind anthropic --credential-ref vault:anthropic
foreman agent add Helper --kind loop --model claude-sonnet-4-5 --provider anthropic
```

The chat in an Ember component, on a `ChatSession` (see the
[tutorial](https://ember-workbench.dev/foreman/guide/tutorial/index.md) for the connection):

```gts
import { Chat, Launcher, Livery } from '@foreman-ts/ember'

<template>
  <Livery as |l|>
    <Launcher @options={{l.launcher}} @header='Helper'>
      <Chat @session={{this.session}} />
    </Launcher>
  </Livery>
</template>
```

Test it with the harnesses of `@foreman-ts/test-support` and the `@harnessed-ts/should`
matchers:

```ts
const chat = new ChatHarness(ember())
await chat.composer.write('Hello')
await chat.thread.bodies.should.eql(['Hello', 'Hi, Joe.'])
```

## Packages

| Package                                                                          | What it is                                                                                                                                                                       |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@foreman-ts/protocol`](packages/protocol)                                      | Session event types, parseEvent (the trust boundary), JSON:API resource types, the OpenAPI document and the JSON Schemas of Foreman.                                             |
| [`@foreman-ts/machines`](packages/machines)                                      | The Switchyard machines of Foreman: session, turn and tool call. No DOM and no Node API.                                                                                         |
| [`@foreman-ts/core`](packages/core)                                              | The agent loop of Foreman: the Provider and Agent interfaces, the turn runner, the tool router, approvals, budgets, the context builder and compression. No DOM and no Node API. |
| [`@foreman-ts/provider-anthropic`](packages/provider-anthropic)                  | The Anthropic Messages API provider of Foreman, with streaming and cache breakpoints.                                                                                            |
| [`@foreman-ts/provider-openai`](packages/provider-openai)                        | The OpenAI provider of Foreman, for OpenAI and every OpenAI-compatible endpoint, with tool-call repair for open models.                                                          |
| [`@foreman-ts/provider-ollama`](packages/provider-ollama)                        | The native Ollama provider of Foreman: chat stream, model pull, list and keep-alive.                                                                                             |
| [`@foreman-ts/provider-webllm`](packages/provider-webllm)                        | The WebLLM provider of Foreman: open-weight models in the browser on WebGPU.                                                                                                     |
| [`@foreman-ts/agent-ag-ui`](packages/agent-ag-ui)                                | Remote agents over AG-UI for Foreman.                                                                                                                                            |
| [`@foreman-ts/agent-a2a`](packages/agent-a2a)                                    | Remote agents over A2A for Foreman.                                                                                                                                              |
| [`@foreman-ts/agent-mcp`](packages/agent-mcp)                                    | MCP for Foreman: the MCP client over stdio and Streamable HTTP for tools, prompts and resources, and the MCP server of a Foreman agent.                                          |
| [`@foreman-ts/agent-sdk`](packages/agent-sdk)                                    | Foreman agents on the Claude Agent SDK, the Vercel AI SDK, LangGraph and the OpenAI Agents SDK.                                                                                  |
| [`@foreman-ts/agent-acp`](packages/agent-acp)                                    | CLI agents (Claude Code, Codex, Gemini CLI) over ACP and plain stdio for Foreman. Node only.                                                                                     |
| [`@foreman-ts/skills`](packages/skills)                                          | The Foreman skill model and JSON Schema, skill activation, the format codecs and the SkillStore interface.                                                                       |
| [`@foreman-ts/store-fs`](packages/store-fs)                                      | Foreman skill stores on a folder and on a git repository (versions from git history). Node only.                                                                                 |
| [`@foreman-ts/store-sql`](packages/store-sql)                                    | Foreman skill stores on SQL with versions: SQLite (better-sqlite3), PGlite and Postgres (pg).                                                                                    |
| [`@foreman-ts/store-http`](packages/store-http)                                  | Foreman skill stores on a JSON:API registry (any fetch) and on npm packages in node_modules.                                                                                     |
| [`@foreman-ts/store-browser`](packages/store-browser)                            | Foreman skill stores for the browser: IndexedDB and memory, with versions.                                                                                                       |
| [`@foreman-ts/registry`](packages/registry)                                      | The registry of Foreman: tools, rules, skills, agents, providers, MCP servers, hooks and liveries, with a pluggable store.                                                       |
| [`@foreman-ts/server`](packages/server)                                          | The Node server of Foreman: the JSON:API, sessions, the Dovetail bridge, rate limits, the secrets vault, auth hooks, webhook tools and client tools.                             |
| [`@foreman-ts/ember`](packages/ember)                                            | The Ember components of Foreman: chat, thread, turns, composer, voice, livery and launcher.                                                                                      |
| [`@foreman-ts/livery`](packages/livery)                                          | The livery of Foreman: the JSON Schema, the token mapping onto Joinery, and personas.                                                                                            |
| [`@foreman-ts/voice`](packages/voice)                                            | Speech to text, text to speech, realtime duplex and the amplitude source of Foreman.                                                                                             |
| [`@foreman-ts/inspector`](packages/inspector)                                    | The inspector panel of Foreman: turns, prompts, cache hits, tool calls, tokens, cost, latency and machine state.                                                                 |
| [`@foreman-ts/evals`](packages/evals)                                            | The session recorder, the replay provider and the eval runner of Foreman.                                                                                                        |
| [`@foreman-ts/memory`](packages/memory)                                          | The retrieval memory of Foreman: a memory store on pgvector, a store in memory, and a Scribe adapter.                                                                            |
| [`@foreman-ts/cli`](packages/cli)                                                | The foreman CLI: manage the registry, chat in the terminal, run a dev server and a bridge, and copy the source of the components into your app (`npx @foreman-ts/cli add chat`). |
| [`@foreman-ts/authz-benchdog`](packages/authz-benchdog)                          | The optional Benchdog Authz adapter of the Foreman authorize hook.                                                                                                               |
| [`@foreman-ts/test-support`](packages/test-support)                              | Harnesses, FakeProvider and fakes for Foreman tests.                                                                                                                             |
| [`@foreman-ts/conformance`](packages/conformance)                                | The server conformance suite of Foreman: HTTP requests and JSON fixtures, so Node, Ruby and Python run the same cases.                                                           |
| [`foreman-harness`](ruby/foreman-harness), [`foreman-rails`](ruby/foreman-rails) | The Ruby core and the Rails engine.                                                                                                                                              |
| [`foreman-fastapi`](python/foreman-fastapi)                                      | The FastAPI package.                                                                                                                                                             |

## Develop

```bash
pnpm install
pnpm gate # format, build, lint, typecheck, unit, ember, guide, ruby, python, conformance
```

[docs/gate.md](docs/gate.md) has each step. Read [docs/agents.md](docs/agents.md) before you
change the code.

## License

MIT. See [LICENSE](LICENSE).

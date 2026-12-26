# Introduction

Foreman is the agent harness of the Ember Workbench. It connects an agent to an Ember app: model
providers, open-weight models, agent protocols, agent SDKs and CLI agents. It gives the app a
turn-based chat, voice, a branded livery, a skill store, and a registry for tools, rules,
skills, agents, providers, MCP servers, hooks and liveries.

A foreman directs the crew at the bench. The crew here is the agents.

## Status

Foreman is released. The first release is 0.1.0. The `@foreman-ts/*` packages are on npm, the
gems `foreman-harness` and `foreman-rails` are on RubyGems.org, and `foreman-fastapi` is on PyPI.
[Installation](installation.md) gives the install commands. The
[plan](https://github.com/ember-workbench/foreman/blob/main/docs/plan.md) has each decision, and
[the progress file](https://github.com/ember-workbench/foreman/blob/main/docs/progress.md) lists
what is not done. Each page of this guide tells you when a part is not done.

## The parts

| Part         | Packages                                                                      |
| ------------ | ----------------------------------------------------------------------------- |
| Contracts    | `@foreman-ts/protocol`, `@foreman-ts/machines`                                |
| The loop     | `@foreman-ts/core`, the provider packages, the agent adapters                 |
| Skills       | `@foreman-ts/skills` and the four store packages                              |
| The registry | `@foreman-ts/registry`                                                        |
| Servers      | `@foreman-ts/server` (Node), `foreman-rails` (Rails), `foreman-fastapi`       |
| The UI       | `@foreman-ts/ember`, `@foreman-ts/livery`, `@foreman-ts/voice`, the inspector |
| Tools        | `@foreman-ts/cli`, `@foreman-ts/evals`, `@foreman-ts/memory`                  |
| Tests        | `@foreman-ts/test-support`, `@foreman-ts/conformance`                         |

## The rules of the design

- **Switchyard holds the state.** A session machine, a turn machine for each turn, and a
  tool-call machine for each call. The server and the client share the definitions in
  `@foreman-ts/machines`. The server is the authority. A client applies each machine event.
- **Dovetail carries the realtime traffic.** Tokens, machine events, presence and
  notifications go to the room `session:<id>`.
- **One protocol.** A JSON:API with an OpenAPI document, and one set of session events.
  `parseEvent` is the trust boundary. The [protocol page](../servers/protocol.md) has the
  details.
- **Joinery draws the UI.** Each component uses the Joinery components and tokens, and has a
  harness and Jig stories.

## Next steps

- Do the [tutorial](../tutorial/index.md): your first chat in an Ember app.
- Try the [live demo](https://ember-workbench.dev/foreman/guide/demo). It runs in the page.
- See each component in the [stories](https://ember-workbench.dev/foreman/stories/).

# Installation

Foreman needs Node 24 or later, Ember 6.12 or later, and Joinery.

## The Ember app

```bash
pnpm add @foreman-ts/ember @foreman-ts/livery @foreman-ts/voice @ember-joinery/ember
```

`@foreman-ts/ember` is a v2 addon. Import the Joinery styles once, for example in `app/app.ts`:

```ts
import '@ember-joinery/ember/tokens.css'
import '@ember-joinery/ember/joinery.css'
```

Add `@foreman-ts/inspector` for the inspector panel.

Or copy the source of the components into your app, so that you can change them
([Copy the source](copy.md)):

```bash
npx @foreman-ts/cli add chat
```

## The Node server

```bash
pnpm add @foreman-ts/server @foreman-ts/core @foreman-ts/provider-anthropic
```

Add the provider packages and the agent adapters that you use:

| Package                          | Use it for                                                 |
| -------------------------------- | ---------------------------------------------------------- |
| `@foreman-ts/provider-anthropic` | The Anthropic Messages API                                 |
| `@foreman-ts/provider-openai`    | OpenAI and each OpenAI-compatible endpoint                 |
| `@foreman-ts/provider-ollama`    | The native Ollama API                                      |
| `@foreman-ts/provider-webllm`    | WebLLM in the browser                                      |
| `@foreman-ts/agent-ag-ui`        | Remote agents over AG-UI                                   |
| `@foreman-ts/agent-a2a`          | Remote agents over A2A                                     |
| `@foreman-ts/agent-mcp`          | MCP tools, prompts and resources, and an agent over MCP    |
| `@foreman-ts/agent-sdk`          | The Claude Agent SDK, the AI SDK, LangGraph, OpenAI Agents |
| `@foreman-ts/agent-acp`          | CLI agents over ACP or stdio                               |

## Rails and FastAPI

The Rails engine is the gem `foreman-rails`. The FastAPI package is `foreman-fastapi`. See
[Rails](../servers/rails.md) and [FastAPI](../servers/fastapi.md).

```bash
bundle add foreman-rails
pip install foreman-fastapi
```

## The CLI

```bash
npm install --global @foreman-ts/cli
```

See [the CLI](../cli/index.md).

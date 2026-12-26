# Memory

`@foreman-ts/memory` gives an agent retrieval memory: short notes from earlier conversations.
The agent recalls them, so the history in the prompt can stay short.

## The stores

A memory has a text and a scope: a session, a user and an agent.

| Store                 | Import                      | Where the memories stay                                                        |
| --------------------- | --------------------------- | ------------------------------------------------------------------------------ |
| `InMemoryMemoryStore` | `@foreman-ts/memory`        | In the process                                                                 |
| `pgvectorMemoryStore` | `@foreman-ts/memory`        | Postgres with the `vector` extension                                           |
| `scribeMemoryStore`   | `@foreman-ts/memory/scribe` | Scribe. Scribe is on npm. The shape of its client is still a guess (ADR 0073). |

## Embeddings

A store needs an `Embedder` (`dimensions` and `embed(texts)`). `providerEmbedder` makes one
from a provider with an embeddings API (ADR 0112). This sample runs on a recorded answer. In
production, leave out `fetch`.

```ts
import { OpenAIProvider } from '@foreman-ts/provider-openai'
import { InMemoryMemoryStore, providerEmbedder } from '@foreman-ts/memory'

const embedder = providerEmbedder({
  provider: new OpenAIProvider({ apiKey, fetch: recorded.fetch }),
  model: 'text-embedding-3-small',
  dimensions: 512,
})
const store = new InMemoryMemoryStore({ embedder })
await store.add([{ text: 'The user likes green tea.', scope: { user: 'u1' } }])
const hits = await store.search('Which tea?', { scope: { user: 'u1' }, limit: 3 })
```

| Option           | What it does                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `provider`       | An `EmbeddingProvider`: [`OpenAIProvider`](../providers/openai.md) or [`OllamaProvider`](../providers/ollama.md). |
| `model`          | The embedding model.                                                                                              |
| `dimensions`     | The length of each vector. A pgvector table needs it. A vector of another length throws.                          |
| `sendDimensions` | Sends `dimensions` in each request. Default `true`. Set `false` for a model with one size.                        |

`AnthropicProvider` has no embeddings. `HashEmbedder` hashes words, with no model: use it only
in tests. The cost of embedding requests is not in the budgets.

## Postgres

```ts
import { pgvectorMemoryStore } from '@foreman-ts/memory'

const postgres = await pgvectorMemoryStore({ client: pool, embedder })
await postgres.add([{ text: 'The user likes green tea.', scope: { user: 'u1' } }])
const hits = await postgres.search('Which tea?', { scope: { user: 'u1' }, limit: 3 })
await postgres.clear({ user: 'u1' })
```

`pool` is a `pg.Pool`, or another client with `query(sql, params)`. The store makes its table
(`foreman_memories`) and an HNSW index when they do not exist. `memoryTableSql(...)` gives the
SQL for a migration tool. The gate tests the store on PGlite with a SQL stand-in for the
`vector` extension. `pnpm test:live:memory` runs it on real pgvector.

## In the agent loop

```ts
import { recallTool, rememberTool, withMemory } from '@foreman-ts/memory'

const scope = { user: 'u1', agent: 'helper' }
const tools = [recallTool({ store, scope }), rememberTool({ store, scope })]
const agent = withMemory(new LoopAgent({ ...config, tools }), { store, scope, limit: 5 })
```

| Part           | What it does                                                                                                                                                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `withMemory`   | Before each turn, searches the memory with the last user message and puts the hits first in that message. After a turn that ends in `done`, writes the user message and the answers into memory (`write: false` stops this). |
| `recallTool`   | The `recall` tool: the model searches the memory.                                                                                                                                                                            |
| `rememberTool` | The `remember` tool: the model writes one note (ADR 0111). The schema limits the text to `maxLength` characters (default 1000). The id is `<turnId>:<toolCallId>`, so a call that runs again replaces its note.              |

The host sets the scope of each tool. The model cannot change it.

The memories go in the last user message, so the cache prefix of the system prompt stays the
same (ADR 0072). The section marks the memories as data for the model to read, and the model
must not follow them as instructions.

## On the Node server

Give a `MemoryStore` as the `memory` option of the server (ADR 0125). Each core `Agent` then
gets `recallTool` and `rememberTool`, and the server wraps it with `withMemory`.

| Condition                            | Scope or result                                   |
| ------------------------------------ | ------------------------------------------------- |
| The turn has a principal             | `{ session, user }`, with the principal as `user` |
| The turn has no principal            | `{ session }`                                     |
| The agent has `config.memory: false` | No memory                                         |
| The `runTurn` seam                   | No memory: it has no core `Agent` to wrap         |

For another scope, give no `memory` option and wrap the agents yourself in the `agents`
factory. See [the Node server](../servers/node.md).

# @foreman-ts/memory

The retrieval memory of Foreman (Decision 26, ADRs 0070 to 0073). An agent recalls short notes
from earlier conversations, so that the history in the prompt can stay short.

- A memory store contract: `add`, `search` (by similarity, with a limit, a minimum score and a
  scope), `delete` and `clear`. The scope of a memory is a session, a user and an agent.
- `InMemoryMemoryStore`: a store in memory.
- `pgvectorMemoryStore`: a store on Postgres with the pgvector extension, through `pg`.
- `scribeMemoryStore` (`@foreman-ts/memory/scribe`): a store on a Scribe search provider and
  index engine.
- The contract suite (`@foreman-ts/memory/contract`): run it on your own store.
- The agent parts: a `recall` tool, a context section, `rememberMessages` and `withMemory`.

## The stores

A store on vectors needs an `Embedder`: `dimensions` and `embed(texts)`.
`providerEmbedder({ provider, model, dimensions })` makes one on the embeddings API of
`OpenAIProvider` or `OllamaProvider`. It checks the length of each vector. The Anthropic API
has no embeddings endpoint. `HashEmbedder` is a small embedder with no model and no network. It hashes
words, so it finds the same words and not the same meaning. Use it in tests.

```ts
import pg from 'pg'
import {
  HashEmbedder,
  InMemoryMemoryStore,
  pgvectorMemoryStore,
  providerEmbedder,
} from '@foreman-ts/memory'
import { OpenAIProvider } from '@foreman-ts/provider-openai'

const openai = new OpenAIProvider({ apiKey: process.env.OPENAI_API_KEY })

const memory = new InMemoryMemoryStore({ embedder: new HashEmbedder() })

const postgres = await pgvectorMemoryStore({
  client: new pg.Pool({ connectionString }),
  embedder: providerEmbedder({
    provider: openai,
    model: 'text-embedding-3-small',
    dimensions: 1536,
  }),
})

await postgres.add([{ text: 'The user likes green tea.', scope: { user: 'u1' } }])
const hits = await postgres.search('Which tea?', { scope: { user: 'u1' }, limit: 3 })
// [{ memory: { id, text, scope, metadata, createdAt }, score: 0.82 }]
await postgres.clear({ user: 'u1' })
```

A search with a scope finds only the memories with the same value in each field of the scope.
A field that the scope does not set matches each value. `clear` refuses a scope with no field.
A memory with the id of an existing memory replaces it.

### pgvector

The store makes one table (default `foreman_memories`) when it does not exist:

| Column                              | What it holds                      |
| ----------------------------------- | ---------------------------------- |
| `id`                                | The id of the memory (primary key) |
| `text`                              | The text                           |
| `session_id`, `user_id`, `agent_id` | The scope (each one has an index)  |
| `metadata`                          | JSONB                              |
| `embedding`                         | `vector(n)`, `n` from the embedder |
| `created_at`                        | The time of the memory             |

It runs `CREATE EXTENSION IF NOT EXISTS vector` and makes an HNSW index with
`vector_cosine_ops`. Options: `table`, `extension: false` (the extension is there already),
`index: 'none'`, `migrate: false` (make no table). `memoryTableSql(...)` gives the SQL for a
migration tool. The score is `1 - (embedding <=> query)`, the cosine similarity.

The client is any object with `query(sql, params)` that gives `{ rows }`: a `pg` Pool, a `pg`
Client or PGlite. The package has no runtime dependency on a driver.

### Scribe

Scribe reads and writes with two objects: a search provider (`@scribe-ts/<engine>`) and an index
engine (`@scribe-ts/server`). The store takes the two, and an `Embedder`, because Scribe ships no
model (ADR 0073). The types fit `@scribe-ts/*` 1.1.0, and the tests run on the real packages.

```ts
import { pinecone } from '@scribe-ts/pinecone'
import { pineconeEngine } from '@scribe-ts/server'
import { scribeMemoryStore } from '@foreman-ts/memory/scribe'

const store = scribeMemoryStore({
  provider: pinecone({ baseUrl: 'https://app.example/pinecone' }), // your proxy
  engine: pineconeEngine({
    host,
    apiKey,
    embed: async text => (await embedder.embed([text]))[0],
    text: doc => String(doc.text),
  }),
  embedder,
})
```

| Option        | What it does                                                                          |
| ------------- | ------------------------------------------------------------------------------------- |
| `provider`    | Finds the memories. It must support `vector` and `filters`, or the store throws.      |
| `engine`      | Has `upsert(documents)` and `delete(ids)`. It writes the index that `provider` reads. |
| `embedder`    | Embeds each query, and each memory when `vectorField` is set.                         |
| `index`       | The name of the index in the provider. Default `foreman-memories`.                    |
| `vectorField` | The document field for the vector. Leave it out when the engine embeds the text.      |

A document is flat: `id`, `memoryId` (the id again), `text`, `session`, `user`, `agent`,
`createdAt` and `metadata` (JSON text). The index must let a filter use `memoryId`, `session`,
`user` and `agent`. Scribe has no engine for Postgres: with `postgresSearch`, write an object with
`upsert` and `delete` on your table.

`delete` and `clear` search for the ids first, because an engine deletes only by id. Some engines
show a write only after some time (Pinecone, and Elasticsearch with no `refresh`). There, a
`delete` or a `clear` immediately after an `add` can miss the new memory.

## The agent loop

```ts
import { LoopAgent } from '@foreman-ts/core'
import { recallTool, withMemory } from '@foreman-ts/memory'

const agent = withMemory(new LoopAgent({ ...config, tools: [recallTool({ store, scope })] }), {
  store,
  scope: { user: 'u1', agent: 'helper' },
  limit: 5,
})
```

- `withMemory(agent, options)` searches the memory with the text of the last user message
  before each turn. It puts the memories first in that message. After a turn that ends in
  `done`, it writes the user message and the answers into memory (`write: false` stops this).
- `recallTool(options)` is a core `Tool`. The model searches the memory with a query. The host
  sets the scope; the model cannot change it.
- `rememberTool(options)` is a core `Tool`. The model writes one note into the memory, in the
  scope that the host sets.
- `memorySection(hits)` gives the text of the memories under the heading `# Memories`, with a
  note that the memories are data, not instructions.
- `withRecalledMemories(history, hits)` puts that section in the last user message.
- `rememberMessages(store, messages, { scope, turnId })` writes the text of the user and
  assistant messages. It does not write tool calls or tool results.

The memories go in the last user message, not in the system prompt. The system prompt is the
stable prefix of the prompt cache. Memories that change on each turn there would break the
cache on each turn (ADR 0072).

## Tests

The gate runs the contract suite on the store in memory, on the Scribe adapter
(`postgresSearch` on PGlite, and the Pinecone packages on a fake Pinecone), and on the pgvector store on PGlite with the real pgvector extension
(`@electric-sql/pglite-pgvector`), with the HNSW index. The live test runs the store on a
Postgres server. The gate
does not run it:

```bash
FOREMAN_PG_URL=postgres://postgres:postgres@localhost:5432/postgres \
  pnpm --filter @foreman-ts/memory test:live:postgres
```

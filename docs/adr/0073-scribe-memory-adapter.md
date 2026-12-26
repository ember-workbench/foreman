# 0073: The Scribe memory adapter

Status: accepted, 2026-12-04. Milestone M10. Decision 26. It adds to ADR 0060 and ADR 0070.

## Context

Decision 26 says "Scribe when installed". Scribe (`@scribe-ts/*`) is not on npm, and its repo
was not available to the agent. ADR 0060 says that the adapter takes a Scribe client by
injection on a structural type.

## Decision

- **`scribeMemoryStore({ client, collection })`** in `@foreman-ts/memory/scribe` implements the
  memory store contract on a `ScribeClient`. It passes the contract suite with a fake client.
- **The shape of `ScribeClient` is a guess.** It has three methods:
  - `index(documents, { collection })`: adds `{ id, text, metadata }` documents; an existing id
    is replaced.
  - `search(query, { limit, filter, collection })`: gives `{ id, text, score, metadata }`.
    `filter` is a set of metadata values that must match.
  - `delete({ ids } | { filter }, { collection })`: gives the number of deleted documents.
- **The metadata of a document** has the scope fields (`session`, `user`, `agent`) at the top,
  so that Scribe can filter on them, plus `createdAt` and `metadata` (the metadata of the
  memory). The default collection is `foreman-memories`.
- **Scribe embeds the texts**, so the adapter needs no `Embedder`. The adapter orders the
  results by score and applies the limit and `minScore` again, so a client that does not order
  them still keeps the contract.

## Consequences

When Scribe is on npm, the adapter must be checked against the real client, and this ADR and
`src/scribe.ts` must change to fit it.

## Change, 2026-12-24

Scribe is on npm now: `npm view` shows the `@scribe-ts/*` packages at 1.1.0 (for example
`@scribe-ts/core`, `@scribe-ts/server` and `@scribe-ts/postgres`). No one has checked the
adapter against them yet. The shape of `ScribeClient` is still a guess. The consequence above
stays: a later change must check the adapter and change this ADR and `src/scribe.ts` to fit.

## Change, 2026-12-25

The adapter was checked against `@scribe-ts/core`, `@scribe-ts/server` and `@scribe-ts/pinecone`
1.1.0. The guess was wrong: no object of Scribe has `index`, `search` and `delete`. This section
replaces the shape of `ScribeClient` in the decision.

- **Two objects.** `scribeMemoryStore({ provider, engine, embedder })` takes a `SearchProvider`
  (`search(index, query)`) and an `IndexEngine` (`upsert(documents)`, `delete(ids)`). `client`
  and `collection` are gone. `index` is the name of the index.
- **The store needs an `Embedder`.** Scribe ships no model. The store always sends the vector of
  the query, and no typed words: a word search of Scribe needs each typed word in the document,
  so a question finds nothing. A provider with no `vector` or no `filters` is a `TypeError`.
- **`vectorField`** names the document field for the vector. It has no default, because
  `pineconeEngine` embeds the text itself.
- **A document is flat.** The metadata of the memory is JSON text, because `pineconeEngine` drops
  a nested value. `memoryId` has the id again, because Pinecone cannot filter on the id.
- **`delete` and `clear` search first.** An engine deletes only by id, and gives no number. The
  store finds the ids with the filter and a fixed vector, page by page. An engine that shows a
  write only after some time can miss a new memory.
- **Structural types stay**, so the package has no dependency on Scribe. The packages are dev
  dependencies. The contract suite runs on `postgresSearch` (PGlite with pgvector), and on the
  Pinecone provider and engine with a fake Pinecone. No test uses a live search service.

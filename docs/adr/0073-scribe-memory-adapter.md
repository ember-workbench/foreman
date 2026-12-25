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

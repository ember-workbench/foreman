# 0198: Copy the source of the components

Status: accepted, 2026-12-12. Adds to decision 21 and to ADR 0055 and ADR 0058.

## Context

The maintainer asked that each Ember Workbench library has a vendoring command: `add` copies
the source of the library into the app of the user, and `list` shows what it can copy, as the
`add` command of shadcn/ui does. Joinery and Marquetry have one. The libraries share one copy
engine: `lib/copy.mjs` (the CLI) and `lib/build-registry.mjs` (the registry), with the same
bytes in each repo. Foreman already has a CLI, `foreman`, and its registry commands are
`foreman <kind> add|list`. The top-level `add` and `list` are free.

## Decision

- **The commands.** `foreman add [components...]` and `foreman list` run `run()` of the copy
  engine. They do not use a server. Commander gives the engine each argument after the command
  name, in the same order, `--help` included, so the engine reads its own options. The help of
  both commands says that they copy source and that `foreman <kind> add|list` are the registry
  commands. The workbench plugin lists `add` and `list`, and `workbench foreman add chat` runs
  them (contract version 1 does not change).
- **The engine in the package.** `packages/cli/lib/` holds the two engine files, unchanged. The
  build does not bundle them: `src/copy.ts` loads `../lib/copy.mjs` with `import()` when the
  command runs. That path is the same folder from `src` and from `dist`, as `../package.json`
  is for the version (ADR 0174). The engine reads `../registry` next to it.
- **The registry.** `copy.config.json` names the items. The `build` and `prepack` scripts of
  `@foreman-ts/cli` write `registry/` from the source of the commit. Git ignores it. The
  package publishes `lib` and `registry`.
- **The items.** The 15 components of `@foreman-ts/ember` (`chat`, `thread`, `turn`,
  `composer`, `turn-bar`, `agent-picker`, `skills-panel`, `tool-call`, `approval`, `presence`,
  `markdown`, `voice-button`, `speech-indicator`, `livery`, `launcher`), `styles` (the style
  sheet of the chat, `chat/chat.css`, which no component imports), and `inspector` (the whole
  panel of `@foreman-ts/inspector`, in its own folder). The plan lists these components. The
  servers, providers, agent adapters, stores, evals, conformance, test support and the CLI are
  not items: they do not go into an Ember app as source.
- **The record and the folder.** `foreman.json` and `app/foreman`.
- **The connections stay on npm.** A copy of a chat part has its own `ChatSession`
  (`chat/session.ts`). `ForemanFeed` and `LocalConnection` are not items. They implement the
  `ChatConnection` interface, so they work with a copied session.
- **`npx`.** The documents use `npx @foreman-ts/cli add <component>`. The npm name `foreman` is
  a different package (decision 1), so `npx foreman` does not run this CLI.

## Consequences

The copy engine is a shared file: a change goes into each Ember Workbench library together.
A copy of the inspector imports the types of `@foreman-ts/ember` from npm; with a copied chat,
the user changes those imports. The gate runs the engine tests and the registry test with
`node --test` in the `unit` step.

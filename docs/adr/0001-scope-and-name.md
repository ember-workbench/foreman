# 0001: Scope, name and packages

Status: accepted, 2026-12-03. Decisions 1, 3, 4 and 30.

## Context

The Workbench has chat and generative UI (Marquetry), state machines (Switchyard) and realtime
sync (Dovetail). It has no harness that connects agents, skills and tools to an app.

## Decision

- The name is Foreman. The repo is `ember-workbench/foreman` (public). The npm scope is
  `@foreman-ts`. The bare npm name `foreman` is taken, so the CLI package is `@foreman-ts/cli`
  and its binary is `foreman`.
- The UI is Ember 6.12+ on Joinery, WarpDrive and Glint.
- There are four hosts: a Node server, a Rails gem, a FastAPI package and a browser-only mode.
  All servers pass one conformance suite.
- The repo is a pnpm monorepo on the Millwork and Dovetail template, with `ruby/` and `python/`.

## Consequences

Each host needs the same protocol and fixtures. The conformance suite is HTTP plus JSON, so
Ruby and Python can run it.

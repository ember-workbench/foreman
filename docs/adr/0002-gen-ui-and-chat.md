# 0002: Chat on Marquetry

Status: accepted, 2026-12-03. Decisions 2, 5 and 6.

## Decision

- Foreman has its own thread, turn and composer components. They are built on Switchyard
  machines (ADR 0003), which `@ember-marquetry/chat` does not use.
- Foreman renders every gen-UI part (specs, tool-call components, MCP Apps, markdown) with the
  Marquetry renderer and catalog. Foreman does not copy Marquetry code.
- A gap in Marquetry goes upstream as an issue in `ember-workbench/ember-marquetry`. Foreman may
  ship a small adapter until the upstream fix ships, and records it in the plan.
- The chat also has agent configuration, voice (ADR 0005), the speech indicator and the livery
  (ADR 0006).

## Consequences

A Marquetry catalog that a host already has works in Foreman with no change.

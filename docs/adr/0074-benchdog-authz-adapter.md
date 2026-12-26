# 0074: The Benchdog Authz adapter

Status: accepted, 2026-12-04. Milestone M10. Decision 24. It adds to ADR 0009 and ADR 0060.

## Context

`@foreman-ts/authz-benchdog` gives the `authorize(principal, action, resource)` hook of
`@foreman-ts/server` from Benchdog Authz. `@benchdog-ts/authz` is not on npm. The Benchdog
packages on npm (`@benchdog-ts/ember`, `@benchdog-ts/core`, `@benchdog-ts/client` 0.4.0) are
feature flags, and have no authorization types to copy.

## Decision

- **The shape of `BenchdogAuthz` is a guess:** one method
  `can(actor, action, subject)` that gives a boolean or a promise of one. The actor is
  `{ id, roles?, attributes? }`. The subject is `{ type, id? }`.
- **`benchdogAuthorize(authz, options)`** gives an `Authorize` function.
- **The default action map** uses the four record actions: `list` and `read` are `read`,
  `create`, `update` and `delete` stay the same, `join` (the room of a session) is `read`, and
  `send` (a write into the room) is `update`.
- **The default subject map** is the resource type in PascalCase (`tool-call` is `ToolCall`).
- **Options** change the maps (`actions`, `subjects`). A value of `null` refuses at once, with
  no question to Benchdog. `actor(principal)` replaces the default actor (the id, the strings
  of `data.roles`, and `data` as the attributes).
- **The adapter fails closed.** When `can` throws or rejects, the adapter refuses and gives the
  error to `onError`. Only the value `true` allows.

## Consequences

When `@benchdog-ts/authz` is on npm, the adapter must be checked against it, and this ADR and
`src/index.ts` must change to fit it.

## Change, 2026-12-24

`@benchdog-ts/authz` is on npm now: `npm view` shows version 0.9.0, and the other Benchdog
packages are at 0.9.0 too. No one has checked the adapter against it yet. The shape of
`BenchdogAuthz` is still a guess. The consequence above stays: a later change must check the
adapter and change this ADR and `src/index.ts` to fit.

## Change, 2026-12-25

The adapter was checked against `@benchdog-ts/authz` 0.9.0. The guess was wrong. `can` gives a
`Decision` object and not a boolean, so the adapter refused each request. This section replaces
the shape of `BenchdogAuthz` and the subject map in the decision.

- **The shape** is `can(principal, action, resource)`, which gives a promise of
  `{ allow, reason }`. The principal is `{ id, kind, tenant?, roles, permissions?, attributes }`.
  The resource is `{ kind, id?, attributes }`. The names in the adapter follow Benchdog:
  `BenchdogPrincipal`, `BenchdogResource`, `defaultPrincipal`, `BENCHDOG_KINDS`, and the options
  `principal` and `kinds`.
- **The kind of a resource** is the Foreman type with no change (`tool-call`). A permission of
  Benchdog is `<kind>.<action>`, and its documents write the kind in lower case.
- **`onError` also gets a decision with the reason `ERROR`.** Benchdog does not throw when its
  engine or its grant store fails.
- **`resource.attributes` is empty**, because the hook gets only the type and the id.
- **Structural types stay**, so the package has no dependency on Benchdog. The package is a dev
  dependency, and the tests run on it.

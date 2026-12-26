---
'@foreman-ts/authz-benchdog': minor
---

`benchdogAuthorize` fits `@benchdog-ts/authz` 0.9.0. Before, it refused each request, because it
expected a boolean and Benchdog gives a decision object. `onError` now also gets a failure of the
policy engine. The option `subjects` is now `kinds`, `actor` is now `principal`,
`BENCHDOG_SUBJECTS` is now `BENCHDOG_KINDS`, and `defaultActor` is now `defaultPrincipal`. The kind
of a resource is the Foreman type, for example `tool-call` and not `ToolCall`.

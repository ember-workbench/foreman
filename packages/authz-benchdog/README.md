# @foreman-ts/authz-benchdog

The optional Benchdog Authz adapter of the Foreman `authorize` hook (Decision 24, ADR 0074).
It gives the `authorize(principal, action, resource)` hook of `@foreman-ts/server` from a
Benchdog Authz object.

`@benchdog-ts/authz` 0.9.0 is on npm now, but no one has checked this adapter against it.
**The shape of the Benchdog Authz object in this adapter is still a guess.** A later change
will check the adapter against the real package, and change it to fit.

```ts
import { createForemanServer } from '@foreman-ts/server'
import { benchdogAuthorize } from '@foreman-ts/authz-benchdog'

const server = createForemanServer({
  authenticate,
  authorize: benchdogAuthorize(authz),
})
```

The adapter expects one method:

```ts
interface BenchdogAuthz {
  can(actor: BenchdogActor, action: string, subject: BenchdogSubject): boolean | Promise<boolean>
}
// actor: { id, roles?, attributes? }   subject: { type, id? }
```

## The mapping

| Foreman action | Benchdog action |
| -------------- | --------------- |
| `list`, `read` | `read`          |
| `create`       | `create`        |
| `update`       | `update`        |
| `delete`       | `delete`        |
| `join`         | `read`          |
| `send`         | `update`        |

To join the room of a session is to read its events. To send into the room is to change the
session. Each resource type is a subject type in PascalCase: `session` is `Session`,
`tool-call` is `ToolCall`, `mcp-server` is `McpServer`. `BENCHDOG_ACTIONS` and
`BENCHDOG_SUBJECTS` have the full maps.

The default actor has the id of the principal, the strings of `principal.data.roles` as
`roles`, and `principal.data` as `attributes`.

## Options

```ts
benchdogAuthorize(authz, {
  actions: { join: 'join', delete: null }, // null: refuse at once
  subjects: { session: 'foreman:session', budget: null },
  actor: principal => ({ id: `user:${principal.id}` }),
  onError: error => log(error),
})
```

The adapter fails closed. When `can` throws or rejects, the adapter refuses the action and
gives the error to `onError`. Only the value `true` allows an action.

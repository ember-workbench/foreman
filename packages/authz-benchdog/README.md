# @foreman-ts/authz-benchdog

The optional Benchdog Authz adapter of the Foreman `authorize` hook (Decision 24, ADR 0074).
It gives the `authorize(principal, action, resource)` hook of `@foreman-ts/server` from a
Benchdog Authz object.

The types fit `@benchdog-ts/authz` 0.9.0, and the tests run the adapter on the real package.

```ts
import { createAuthz, memoryEngine } from '@benchdog-ts/authz'
import { createForemanServer } from '@foreman-ts/server'
import { benchdogAuthorize } from '@foreman-ts/authz-benchdog'

const authz = createAuthz({
  engine: memoryEngine({
    roles: {
      admin: { permissions: ['*'] },
      reader: { permissions: ['session.read', 'turn.read', 'message.read'] },
    },
    rules: [],
  }),
})

const server = createForemanServer({
  authenticate,
  authorize: benchdogAuthorize(authz),
})
```

The adapter calls `authz.can(principal, action, resource)` and reads `allow` and `reason` of the
decision.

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
session. The resource kind is the Foreman resource type with no change: `session`, `tool-call`,
`mcp-server`. A Benchdog permission is `<kind>.<action>`, for example `session.read` or
`tool-call.*`. `BENCHDOG_ACTIONS` and `BENCHDOG_KINDS` have the full maps.

The default principal is a `user` with the id of the Foreman principal, the strings of
`principal.data.roles` as `roles`, and `principal.data` as `attributes`. It has no tenant.

Foreman gives only the type and the id of a resource, so `resource.attributes` is always empty.
Do not write a rule on `resource.attributes`: a deny rule on an attribute never matches.

## Options

```ts
benchdogAuthorize(authz, {
  actions: { join: 'join', delete: null }, // null: refuse at once
  kinds: { session: 'chat', budget: null },
  principal: principal => ({ ...defaultPrincipal(principal), tenant: 'acme' }),
  onError: error => log(error),
})
```

The adapter fails closed. When `can` throws or rejects, the adapter refuses the action and
gives the error to `onError`. When the policy engine or the grant store fails, Benchdog does not
throw. It gives a decision with the reason `ERROR`. The adapter then also refuses and calls
`onError`. Only `allow: true` allows an action.

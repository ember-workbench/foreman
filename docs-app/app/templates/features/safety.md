# Safety

Read this page before you put Foreman in production. Foreman checks each request, each event
and each tool call. Your host code gives the identity and the policy.

## Auth

The Node server takes two hooks:

```ts
const server = createForemanServer({
  // The principal of a bearer token, or null to refuse it: { id, apiKey?, data? }
  authenticate: async token => users.findByToken(token),
  // Decides each request and each Dovetail join and write.
  authorize: async (principal, action, resource) => can(principal, action, resource),
})
```

The actions are `list`, `read`, `create`, `update`, `delete`, `join` and `send`. No token or a
refused token gives 401. A refusal of `authorize` gives 403. Only `GET /foreman/version` needs
no token. The Dovetail `hello` carries the same token.

The Rails engine has a Pundit-style policy class (`index?` … `join?`, `write?`). The FastAPI
package has an `authorize` hook. `@foreman-ts/authz-benchdog` gives the hook from a Benchdog
Authz object. Benchdog is on npm, but the shape of this object is still a guess (ADR 0074).

## Tool approval

Each tool has a policy: `auto` runs it, `ask` waits for a person, `deny` refuses it. Argument
rules change the policy for some calls. When rules match, the strictest one wins.

```ts
import type { Tool } from '@foreman-ts/core'

const deleteFile: Tool = {
  name: 'delete_file',
  description: 'Deletes a file.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  approval: {
    policy: 'ask',
    rules: [
      { argument: 'path', prefix: '/tmp/', policy: 'auto' },
      { argument: 'path', pattern: '^/etc/', policy: 'deny' },
    ],
  },
  run: async ({ path }) => remove(String(path)),
}
```

A rule matches when each of its tests passes: `equals`, `oneOf`, `pattern` or `prefix`.
`decideApproval` gives the decision. With no `approve` function, an `ask` call is denied. The
arguments must match the `inputSchema` of the tool before the policy applies. See
[tool execution](tool-execution.md).

## Budgets

```ts
import { Budget } from '@foreman-ts/core'

const agent = new LoopAgent({
  ...config,
  budgets: [
    new Budget({ maxInputTokens: 200_000, maxCostUsd: 2, maxSteps: 20, timeoutMs: 120_000 }),
  ],
})
```

The runner checks each budget before each step, and adds the usage after it. A budget that is
spent stops the turn.

The `budget` resource of a session is the budget of the servers. Each model request adds its
tokens, its cost and one step to `used`. When `used` gets to a limit, the next agent turn gets
429 `budget-exceeded`, with no `Retry-After`. The runtimes of Rails and FastAPI also stop the
turn that runs.

## Rate limits

`RateLimiter` has token buckets for each user, each API key, and the registry writes (stricter).
An empty bucket gives 429 with `Retry-After`.

```ts
import { RateLimiter } from '@foreman-ts/server'

const server = createForemanServer({
  authenticate,
  rateLimits: new RateLimiter({
    perUser: { capacity: 120, refillPerSecond: 2 },
    limitsFor: principal =>
      isPro(principal) ? { perUser: { capacity: 600, refillPerSecond: 10 } } : {},
  }),
})
```

`MemoryRateLimitStore` is for one process. For many processes, give a `RateLimitStore` on
Redis or Postgres. Foreman ships only the memory store. A provider rate limit waits and tries
again with backoff.

## The vault

```ts
import { Vault } from '@foreman-ts/server'

const vault = new Vault({ key: hostKey, env }) // 32 bytes, or `kms: { wrap, unwrap }`
await vault.put('anthropic', apiKey)
await vault.resolve('vault:anthropic') // the key
await vault.resolve('env:ANTHROPIC_API_KEY') // ANTHROPIC_API_KEY of env
```

Each secret has its own data key (AES-256-GCM). The host key or your KMS wraps it. A provider
resource holds a `credentialRef` (`vault:<name>` or `env:<NAME>`), never the secret. The
registry refuses a raw key, and the API never sends a secret.

The Rails engine (`Foreman::Harness::Vault`) and the FastAPI package (`Vault`) have the same
vault. The three servers seal and open the same secrets.

## The trust boundary

`parseEvent` of `@foreman-ts/protocol` checks each session event that arrives: the type, the
side, each field, and the limits (1 MiB, 32 levels, 256 characters for a name). The system
prompt marks tool results as data. Recalled memories are data too.

## Not done

The allow list of the webhooks checks the host name only. A host on the list that resolves to a
private address is not refused.

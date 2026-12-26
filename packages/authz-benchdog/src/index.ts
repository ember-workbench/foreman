// The optional Benchdog Authz adapter of the Foreman `authorize` hook (ADR 0074). It gives an
// `Authorize` function of `@foreman-ts/server` from the object of `createAuthz` of
// `@benchdog-ts/authz`.
//
// The adapter takes the Authz object by injection, on the structural types below. They are the
// part of the types of `@benchdog-ts/authz` 0.9.0 that the adapter uses, so this package has no
// dependency on Benchdog. The tests run the adapter on the real package.
import type { ResourceType } from '@foreman-ts/protocol'
import type { Action, Authorize, Principal } from '@foreman-ts/server'

/** Who does the action: the `Principal` of Benchdog. */
export interface BenchdogPrincipal {
  id: string
  /** `service` for a machine. */
  kind: 'user' | 'service'
  tenant?: string
  roles: string[]
  /** Permission patterns that the principal has with no role, for example `session.read`. */
  permissions?: string[]
  attributes: Record<string, unknown>
}

/** What the action is on: the `Resource` of Benchdog. */
export interface BenchdogResource {
  kind: string
  id?: string
  attributes: Record<string, unknown>
}

/** The part of the `Decision` of Benchdog that the adapter reads. */
export interface BenchdogDecision {
  allow: boolean
  /** `ERROR` when the policy engine or the grant store failed. */
  reason: string
}

/** The part of the `Authz` object of Benchdog that the adapter uses. */
export interface BenchdogAuthz {
  can(
    principal: BenchdogPrincipal,
    action: string,
    resource: BenchdogResource,
  ): Promise<BenchdogDecision>
}

/**
 * The default Benchdog action of each Foreman action. Benchdog uses the four record actions. A
 * list is a read. To join the room of a session is to read its events. To send into the room is
 * to change the session.
 */
export const BENCHDOG_ACTIONS: Readonly<Record<Action, string>> = {
  list: 'read',
  read: 'read',
  create: 'create',
  update: 'update',
  delete: 'delete',
  join: 'read',
  send: 'update',
}

/**
 * The default Benchdog resource kind of each Foreman resource type: the same name. A permission
 * of Benchdog is `<kind>.<action>`, for example `session.read` or `tool-call.*`.
 */
export const BENCHDOG_KINDS: Readonly<Record<ResourceType, string>> = {
  session: 'session',
  turn: 'turn',
  message: 'message',
  'tool-call': 'tool-call',
  tool: 'tool',
  rule: 'rule',
  skill: 'skill',
  agent: 'agent',
  provider: 'provider',
  'mcp-server': 'mcp-server',
  hook: 'hook',
  livery: 'livery',
  approval: 'approval',
  budget: 'budget',
  attachment: 'attachment',
}

export interface BenchdogAuthorizeOptions {
  /** Changes to the action map. `null` refuses the action at once, with no question. */
  actions?: Partial<Record<Action, string | null>>
  /** Changes to the kind map. `null` refuses each action on the type, with no question. */
  kinds?: Partial<Record<ResourceType, string | null>>
  /** Makes the Benchdog principal of a Foreman principal. Default: `defaultPrincipal`. */
  principal?: (principal: Principal) => BenchdogPrincipal
  /** Gets an error of Benchdog. The adapter then refuses the action. */
  onError?: (error: unknown) => void
}

/**
 * The default principal: a user with the id of the principal, the strings of `data.roles`, and
 * `data` as the attributes.
 */
export function defaultPrincipal(principal: Principal): BenchdogPrincipal {
  const data = principal.data ?? {}
  const roles = Array.isArray(data['roles'])
    ? data['roles'].filter((role): role is string => typeof role === 'string')
    : []
  return { id: principal.id, kind: 'user', roles, attributes: data }
}

/** The `authorize` hook of the server on a Benchdog Authz object. It fails closed. */
export function benchdogAuthorize(
  authz: BenchdogAuthz,
  options: BenchdogAuthorizeOptions = {},
): Authorize {
  const actions: Record<Action, string | null> = { ...BENCHDOG_ACTIONS, ...options.actions }
  const kinds: Record<ResourceType, string | null> = { ...BENCHDOG_KINDS, ...options.kinds }
  const principalOf = options.principal ?? defaultPrincipal
  return async (principal, action, resource) => {
    const benchdogAction = actions[action]
    const kind = kinds[resource.type]
    if (benchdogAction == null || kind == null) return false
    const id = resource.id === undefined ? {} : { id: resource.id }
    try {
      const decision = await authz.can(principalOf(principal), benchdogAction, {
        kind,
        ...id,
        attributes: {},
      })
      // Benchdog does not throw when its engine or its store fails: it decides `ERROR`.
      if (decision.reason === 'ERROR')
        options.onError?.(new Error(`Benchdog could not decide ${benchdogAction} on ${kind}.`))
      return decision.allow === true
    } catch (error) {
      options.onError?.(error)
      return false
    }
  }
}

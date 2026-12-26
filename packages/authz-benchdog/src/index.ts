// The optional Benchdog Authz adapter of the Foreman `authorize` hook (ADR 0074). It gives an
// `Authorize` function of `@foreman-ts/server` from a Benchdog Authz object.
//
// The adapter takes the Authz object by injection, on the small structural type `BenchdogAuthz`
// below. `@benchdog-ts/authz` 0.9.0 is on npm now, but no one has checked this adapter against
// it. Thus THE SHAPE OF `BenchdogAuthz` IS STILL A GUESS. A later change checks the type against
// the real package, and changes it to fit.
import type { ResourceType } from '@foreman-ts/protocol'
import type { Action, Authorize, Principal } from '@foreman-ts/server'

/** Who does the action, for Benchdog. */
export interface BenchdogActor {
  id: string
  roles?: readonly string[]
  attributes?: Record<string, unknown>
}

/** What the action is on, for Benchdog: a subject type, and the id for one record. */
export interface BenchdogSubject {
  type: string
  id?: string
}

/** The part of a Benchdog Authz object that the adapter uses. A guess: see the top of this file. */
export interface BenchdogAuthz {
  can(actor: BenchdogActor, action: string, subject: BenchdogSubject): boolean | Promise<boolean>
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

/** The default Benchdog subject type of each Foreman resource type: the name in PascalCase. */
export const BENCHDOG_SUBJECTS: Readonly<Record<ResourceType, string>> = {
  session: 'Session',
  turn: 'Turn',
  message: 'Message',
  'tool-call': 'ToolCall',
  tool: 'Tool',
  rule: 'Rule',
  skill: 'Skill',
  agent: 'Agent',
  provider: 'Provider',
  'mcp-server': 'McpServer',
  hook: 'Hook',
  livery: 'Livery',
  approval: 'Approval',
  budget: 'Budget',
  attachment: 'Attachment',
}

export interface BenchdogAuthorizeOptions {
  /** Changes to the action map. `null` refuses the action at once, with no question. */
  actions?: Partial<Record<Action, string | null>>
  /** Changes to the subject map. `null` refuses each action on the type, with no question. */
  subjects?: Partial<Record<ResourceType, string | null>>
  /** Makes the actor of a principal. Default: `defaultActor`. */
  actor?: (principal: Principal) => BenchdogActor
  /** Gets an error of Benchdog. The adapter then refuses the action. */
  onError?: (error: unknown) => void
}

/**
 * The default actor: the id of the principal, the strings of `data.roles`, and `data` as the
 * attributes.
 */
export function defaultActor(principal: Principal): BenchdogActor {
  const data = principal.data ?? {}
  const roles = Array.isArray(data['roles'])
    ? data['roles'].filter((role): role is string => typeof role === 'string')
    : []
  return { id: principal.id, roles, attributes: data }
}

/** The `authorize` hook of the server on a Benchdog Authz object. It fails closed. */
export function benchdogAuthorize(
  authz: BenchdogAuthz,
  options: BenchdogAuthorizeOptions = {},
): Authorize {
  const actions: Record<Action, string | null> = { ...BENCHDOG_ACTIONS, ...options.actions }
  const subjects: Record<ResourceType, string | null> = {
    ...BENCHDOG_SUBJECTS,
    ...options.subjects,
  }
  const actorOf = options.actor ?? defaultActor
  return async (principal, action, resource) => {
    const benchdogAction = actions[action]
    const type = subjects[resource.type]
    if (benchdogAction == null || type == null) return false
    const subject: BenchdogSubject =
      resource.id === undefined ? { type } : { type, id: resource.id }
    try {
      return (await authz.can(actorOf(principal), benchdogAction, subject)) === true
    } catch (error) {
      options.onError?.(error)
      return false
    }
  }
}

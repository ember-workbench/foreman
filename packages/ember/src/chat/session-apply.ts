// The plain functions that the chat session uses to apply events and resources. They have no
// Ember decorator, so a unit test can import them. `session.ts` keeps the state and calls them.
import type {
  HumanKind,
  JsonObject,
  JsonValue,
  MachineEvent,
  NotificationEvent,
  NotificationKind,
  SessionSkills,
  Usage,
} from '@foreman-ts/protocol'

/** The machine events that end a turn and a tool call (ADR 0144). */
const TURN_ENDS: ReadonlySet<string> = new Set(['finish', 'fail', 'cancel'])
const CALL_ENDS: ReadonlySet<string> = new Set(['succeed', 'fail', 'deny', 'cancel'])

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** True for a resource object: it has an id and attributes. */
export const isResource = (
  value: unknown,
): value is Record<string, unknown> & { id: string; attributes: Record<string, unknown> } =>
  isObject(value) && typeof value['id'] === 'string' && isObject(value['attributes'])

/** The id of a to-one relationship of a resource, or null. */
export function related(resource: Record<string, unknown>, name: string): string | null {
  const relationships = resource['relationships']
  if (!isObject(relationships)) return null
  const relationship = relationships[name]
  if (!isObject(relationship) || !isObject(relationship['data'])) return null
  const id = relationship['data']['id']
  return typeof id === 'string' ? id : null
}

/** Puts a machine in the state that a resource gives, when it is in another state. */
export function restore(
  machine: { state: { value: string }; restore(snapshot: { configuration: string[] }): unknown },
  state: string,
): void {
  if (machine.state.value !== state) machine.restore({ configuration: [state] })
}

/**
 * Sets context fields of a machine with no event. A plain write does not make the state dirty,
 * so Ember would not render it (ADR 0030). `restore` with the same configuration and the new
 * context does, and it runs no action.
 */
export function setContext(
  machine: {
    snapshot(): { configuration: string[]; context?: Record<string, unknown> }
    restore(snapshot: { configuration: string[]; context?: Record<string, unknown> }): unknown
  },
  fields: Record<string, unknown>,
): void {
  const snapshot = machine.snapshot()
  machine.restore({ ...snapshot, context: { ...snapshot.context, ...fields } })
}

/** The fields of a turn that a resource sets. */
export interface TurnFields {
  author: 'user' | 'agent'
  authorId: string
  usage: Usage | null
  costUsd: number | null
  startedAt: string | null
  endedAt: string | null
}

/** Sets the fields of a turn that the attributes of a resource give. Other fields stay. */
export function applyTurnFields(turn: TurnFields, a: Record<string, unknown>): void {
  if (a['author'] === 'user' || a['author'] === 'agent') turn.author = a['author']
  if (typeof a['authorId'] === 'string') turn.authorId = a['authorId']
  if (isObject(a['usage'])) turn.usage = a['usage'] as unknown as Usage
  if (typeof a['costUsd'] === 'number') turn.costUsd = a['costUsd']
  if (typeof a['startedAt'] === 'string') turn.startedAt = a['startedAt']
  if (typeof a['endedAt'] === 'string') turn.endedAt = a['endedAt']
}

/** The fields of a tool call that a resource sets. */
export interface ToolCallFields {
  name: string
  arguments: JsonObject
  result: JsonValue
  trimmed: boolean
  outputHandle: string | null
  machine: Parameters<typeof restore>[0] &
    Parameters<typeof setContext>[0] & { reason: string | null }
}

/** Sets a tool call from the attributes of a resource. */
export function applyToolCallFields(call: ToolCallFields, a: Record<string, unknown>): void {
  if (typeof a['name'] === 'string') call.name = a['name']
  if (isObject(a['arguments'])) call.arguments = a['arguments'] as JsonObject
  if ('result' in a) call.result = a['result'] as JsonValue
  call.trimmed = a['trimmed'] === true
  call.outputHandle = typeof a['outputHandle'] === 'string' ? a['outputHandle'] : null
  if (typeof a['state'] === 'string') restore(call.machine, a['state'])
  if (typeof a['error'] === 'string' && a['error'] !== call.machine.reason) {
    setContext(call.machine, { reason: a['error'] })
  }
}

/** The fields of an approval that a resource sets. */
export interface ApprovalFields {
  kind: HumanKind
  prompt: string
  options: readonly string[]
  toolCallId: string | null
  machine: { can: { readonly [event: string]: boolean }; confirm(): unknown }
}

const isHumanKind = (kind: unknown): kind is HumanKind =>
  kind === 'approval' || kind === 'form' || kind === 'choice'

/** Sets an approval from the attributes of a resource. */
export function applyApprovalFields(
  approval: ApprovalFields,
  a: Record<string, unknown>,
  toolCallId: string | null,
): void {
  if (isHumanKind(a['kind'])) approval.kind = a['kind']
  if (typeof a['prompt'] === 'string') approval.prompt = a['prompt']
  if (Array.isArray(a['options'])) {
    approval.options = a['options'].filter(option => typeof option === 'string')
  }
  approval.toolCallId = toolCallId
  if (a['state'] === 'answered' && approval.machine.can.confirm) approval.machine.confirm()
}

/** Sets the times of a turn from a machine event. The first value of each time stays. */
export function stampTurnEvent(
  turn: { startedAt: string | null; endedAt: string | null },
  event: MachineEvent,
): void {
  turn.startedAt ??= event.at
  if (TURN_ENDS.has(event.event)) turn.endedAt ??= event.at
}

/** Sets the times of a tool call from a machine event. */
export function stampCallEvent(
  call: { startedAt: string | null; endedAt: string | null },
  event: MachineEvent,
): void {
  if (event.event === 'run' || event.event === 'approve') call.startedAt = event.at
  else call.startedAt ??= event.at
  if (CALL_ENDS.has(event.event)) call.endedAt ??= event.at
}

/** The notice that a notification event gives to the listeners. */
export function noticeOf(event: NotificationEvent): {
  kind: NotificationKind
  title: string
  turn?: string
  toolCall?: string
} {
  const notice: { kind: NotificationKind; title: string; turn?: string; toolCall?: string } = {
    kind: event.kind,
    title: event.title,
  }
  if (event.turn !== undefined) notice.turn = event.turn
  if (event.toolCall !== undefined) notice.toolCall = event.toolCall
  return notice
}

const names = (list: unknown): string[] =>
  Array.isArray(list) ? list.filter((name): name is string => typeof name === 'string') : []

/** Reads `session.skills`: the names that the session turns on and off. */
export function skillLists(value: Record<string, unknown>): SessionSkills {
  return { enabled: names(value['enabled']), disabled: names(value['disabled']) }
}

/** Turns each skill of the lists on or off. A pinned skill stays on. */
export function switchSkills<S extends { name: string; pinned: boolean; enabled: boolean }>(
  skills: readonly S[],
  lists: SessionSkills,
): S[] {
  return skills.map(skill => {
    if (skill.pinned) return skill
    if (lists.enabled.includes(skill.name)) return { ...skill, enabled: true }
    if (lists.disabled.includes(skill.name)) return { ...skill, enabled: false }
    return skill
  })
}

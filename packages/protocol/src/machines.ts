// The contract of the three Switchyard machines (ADR 0003): their states, their events and the
// arguments of each event. `@foreman-ts/machines` implements the machines, and its tests check
// them against these lists. The server sends machine events over Dovetail, and parseEvent
// checks each one against these lists before a client applies it.

/** The states of the session machine. */
export const SESSION_STATES = [
  'idle',
  'userTurn',
  'agentTurn',
  'handoff',
  'paused',
  'closed',
] as const
export type SessionState = (typeof SESSION_STATES)[number]

/** The states of the turn machine. */
export const TURN_STATES = [
  'pending',
  'streaming',
  'awaitingTool',
  'awaitingHuman',
  'done',
  'error',
  'cancelled',
] as const
export type TurnState = (typeof TURN_STATES)[number]

/** The states of the tool-call machine. */
export const TOOL_CALL_STATES = [
  'proposed',
  'awaitingApproval',
  'running',
  'succeeded',
  'failed',
  'denied',
  'cancelled',
] as const
export type ToolCallState = (typeof TOOL_CALL_STATES)[number]

/** How the agents of a session take turns. */
export const TURN_MODES = ['strict', 'round-robin', 'moderator', 'handoff'] as const
export type TurnMode = (typeof TURN_MODES)[number]

/** The kinds of human-in-the-loop step (the `awaitingHuman` state of a turn). */
export const HUMAN_KINDS = ['approval', 'form', 'choice'] as const
export type HumanKind = (typeof HUMAN_KINDS)[number]

/**
 * The type of one argument of an event: a name (a non-empty string), an optional name, a list
 * of one or more names, a free text, or one value of a list.
 */
export type ArgumentType = 'name' | 'name?' | 'names' | 'text' | { oneOf: readonly string[] }

/** The events of the session machine, with the type of each argument. */
export const SESSION_EVENTS = {
  /** A user takes the turn. */
  claim: ['name'],
  /** The user gives the turn back. */
  release: [],
  /** The user sends a message. The agents answer in this order. */
  submit: ['names'],
  /** The agent gives the turn to another agent (moderator and handoff modes). */
  handOff: ['name'],
  /** The other agent takes the turn. */
  acceptHandoff: [],
  /** The agent ends its turn. The next agent of the list starts, or the session goes idle. */
  agentDone: [],
  /** The user stops the agents. */
  stop: [],
  pause: [],
  resume: [],
  /** Sets the turn mode, when the session is idle. */
  setMode: [{ oneOf: TURN_MODES }],
  close: [],
} as const satisfies Record<string, readonly ArgumentType[]>

/** The events of the turn machine, with the type of each argument. */
export const TURN_EVENTS = {
  /** The first token arrives. */
  stream: [],
  /** The model calls a tool. The argument is the id of the tool call. */
  requestTool: ['name'],
  /** A tool call ends. The argument is the id of the tool call. */
  receiveToolResult: ['name'],
  /** The turn waits for a person: an approval, a form or a choice. */
  requestHuman: [{ oneOf: HUMAN_KINDS }],
  /** The person answers. */
  answerHuman: [],
  finish: [],
  /** The turn fails. The argument is the message. */
  fail: ['text'],
  /** The user stops the turn. */
  cancel: [],
} as const satisfies Record<string, readonly ArgumentType[]>

/** The events of the tool-call machine, with the type of each argument. */
export const TOOL_CALL_EVENTS = {
  /** The approval policy of the tool is `ask`. */
  requestApproval: [],
  approve: [],
  /** The policy or a person denies the call. The argument is the reason. */
  deny: ['name?'],
  /** The policy of the tool is `auto`: the call runs at once. */
  run: [],
  succeed: [],
  /** The call fails. The argument is the message. */
  fail: ['text'],
  cancel: [],
} as const satisfies Record<string, readonly ArgumentType[]>

export type SessionEventName = keyof typeof SESSION_EVENTS
export type TurnEventName = keyof typeof TURN_EVENTS
export type ToolCallEventName = keyof typeof TOOL_CALL_EVENTS

/** Each machine, with its states and its events. */
export const MACHINES = {
  session: { states: SESSION_STATES, events: SESSION_EVENTS },
  turn: { states: TURN_STATES, events: TURN_EVENTS },
  'tool-call': { states: TOOL_CALL_STATES, events: TOOL_CALL_EVENTS },
} as const

export type MachineName = keyof typeof MACHINES
export const MACHINE_NAMES = Object.keys(MACHINES) as MachineName[]

/** The longest name that the protocol accepts. */
export const MAX_NAME_LENGTH = 256

const isName = (value: unknown) =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_NAME_LENGTH

const isNames = (value: unknown) => Array.isArray(value) && value.length > 0 && value.every(isName)

/** The check and the problem of each argument type that is not a list of choices. */
const ARGUMENT_CHECKS: Record<
  Exclude<ArgumentType, { oneOf: readonly string[] }>,
  { valid: (value: unknown) => boolean; problem: string }
> = {
  name: { valid: isName, problem: 'must be a name' },
  'name?': { valid: isName, problem: 'must be a name' },
  names: { valid: isNames, problem: 'must be a list of one or more names' },
  text: { valid: value => typeof value === 'string', problem: 'must be a string' },
}

function checkArgument(type: ArgumentType, value: unknown, path: string): string | null {
  if (typeof type === 'object')
    return typeof value === 'string' && type.oneOf.includes(value)
      ? null
      : `${path} must be one of ${type.oneOf.join(', ')}`
  const check = ARGUMENT_CHECKS[type]
  return check.valid(value) ? null : `${path} ${check.problem}`
}

/**
 * Checks an event of a machine and its arguments against the contract. Returns null when the
 * event is valid, or the reason when it is not.
 */
export function checkMachineEvent(
  machine: MachineName,
  event: string,
  args: readonly unknown[],
): string | null {
  const events: Record<string, readonly ArgumentType[]> = MACHINES[machine].events
  if (!Object.hasOwn(events, event)) return `${machine} has no event ${event}`
  const types = events[event]
  const required = types.filter(type => type !== 'name?').length
  if (args.length < required || args.length > types.length) {
    const count = required === types.length ? `${required}` : `${required} to ${types.length}`
    return `${event} takes ${count} arguments, not ${args.length}`
  }
  for (const [index, value] of args.entries()) {
    const problem = checkArgument(types[index], value, `args[${index}]`)
    if (problem) return problem
  }
  return null
}

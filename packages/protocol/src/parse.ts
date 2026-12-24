// parseEvent: the trust boundary of the session events (ADR 0009). Each server, each client
// and each transport calls it on every event that arrives, before the event goes anywhere
// else. It returns a new event with only the fields of the protocol.
import { CLIENT_EVENT_TYPES, NOTIFICATION_KINDS, SERVER_EVENT_TYPES } from './events'
import type {
  ErrorEvent,
  EventEnvelope,
  NotificationEvent,
  PresenceEvent,
  PresenceMember,
  SessionEvent,
  TokenDeltaEvent,
  ToolCallEvent,
  ToolResultEvent,
  ToolResumeEvent,
} from './events'
import type { JsonObject, JsonValue } from './json'
import { MACHINE_NAMES, MAX_NAME_LENGTH, checkMachineEvent } from './machines'
import type { MachineName } from './machines'

/** The limits that parseEvent applies. */
export interface Limits {
  /** The maximum size of an event as JSON text, in UTF-8 bytes. */
  maxEventBytes: number
  /** The maximum length of a name: an id, a tool name or a code. */
  maxNameLength: number
  /** The maximum depth of nested JSON objects and arrays. */
  maxDepth: number
}

export const DEFAULT_LIMITS: Limits = Object.freeze({
  maxEventBytes: 1024 * 1024,
  maxNameLength: MAX_NAME_LENGTH,
  maxDepth: 32,
})

export interface ParseOptions {
  /** The side that sent the event. An event type of the other side is invalid. */
  from?: 'client' | 'server'
  limits?: Partial<Limits>
}

export interface ParseError {
  code: 'invalid-event' | 'too-large'
  /** The path of the wrong field, as `members[0].kind`. Empty for the event itself. */
  path: string
  message: string
}

export type ParseResult = { ok: true; event: SessionEvent } | { ok: false; error: ParseError }

class Failure extends Error {
  constructor(
    readonly code: ParseError['code'],
    readonly path: string,
    message: string,
  ) {
    super(message)
  }
}

const join = (path: string, key: string | number) =>
  typeof key === 'number' ? `${path}[${key}]` : path ? `${path}.${key}` : key

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as unknown
  return proto === Object.prototype || proto === null
}

/** True for a JSON value that holds no other value. NaN and the infinities are not JSON. */
const isScalar = (value: unknown): value is string | number | boolean | null =>
  value === null ||
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value))

/** Sets an own field. A `__proto__` key stays a field and does not change the prototype. */
function define(target: Record<string, unknown>, key: string, value: unknown) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

/** The checks of one event, with the limits and the path of each field. */
class Checker {
  constructor(readonly limits: Limits) {}

  fail(path: string, message: string, code: ParseError['code'] = 'invalid-event'): never {
    throw new Failure(code, path, message)
  }

  object(value: unknown, path: string): Record<string, unknown> {
    if (!isRecord(value)) this.fail(path, 'must be an object')
    return value
  }

  /** An own field of `source`. A field that the object inherits is not read. */
  field(source: Record<string, unknown>, key: string): unknown {
    return Object.hasOwn(source, key) ? source[key] : undefined
  }

  string(value: unknown, path: string): string {
    if (typeof value !== 'string') this.fail(path, 'must be a string')
    return value
  }

  name(value: unknown, path: string): string {
    if (typeof value !== 'string' || value.length === 0 || value.length > this.limits.maxNameLength)
      this.fail(path, 'must be a name')
    return value
  }

  oneOf<T extends string>(value: unknown, choices: readonly T[], path: string): T {
    if (typeof value !== 'string' || !(choices as readonly string[]).includes(value))
      this.fail(path, `must be one of ${choices.join(', ')}`)
    return value as T
  }

  /** A copy of a JSON value, within the depth limit. */
  json(value: unknown, path: string, depth: number): JsonValue {
    if (depth > this.limits.maxDepth)
      this.fail(path, `is nested deeper than ${this.limits.maxDepth} levels`)
    if (isScalar(value)) return value
    if (Array.isArray(value))
      return value.map((item, index) => this.json(item, join(path, index), depth + 1))
    if (isRecord(value)) return this.jsonObject(value, path, depth)
    return this.fail(path, 'must be JSON data')
  }

  jsonObject(value: unknown, path: string, depth: number): JsonObject {
    const source = this.object(value, path)
    const copy: JsonObject = {}
    for (const key of Object.keys(source))
      define(copy, key, this.json(source[key], join(path, key), depth + 1))
    return copy
  }
}

const ALL_TYPES: readonly string[] = [...SERVER_EVENT_TYPES, ...CLIENT_EVENT_TYPES]
const CLIENT_TYPES: readonly string[] = CLIENT_EVENT_TYPES

/** What each builder reads: the checker, the fields of the event and its envelope. */
interface Fields {
  c: Checker
  fields: Record<string, unknown>
}

interface Source extends Fields {
  envelope: EventEnvelope
}

const get = (s: Fields, key: string) => s.c.field(s.fields, key)

function tokenDelta(s: Source): TokenDeltaEvent {
  const c: Checker = s.c
  return {
    ...s.envelope,
    type: 'token.delta',
    turn: c.name(get(s, 'turn'), 'turn'),
    message: c.name(get(s, 'message'), 'message'),
    text: c.string(get(s, 'text'), 'text'),
  }
}

/** Fails with the path that goes with a problem of `checkMachineEvent`. */
function failMachine(c: Checker, machine: string, problem: string): never {
  if (problem.startsWith(`${machine} has no event`)) c.fail('event', problem)
  const argument = /^(args\[\d+\]) (.*)$/.exec(problem)
  if (argument) c.fail(argument[1], argument[2])
  return c.fail('args', problem)
}

function machineEvent(s: Source): SessionEvent {
  const c: Checker = s.c
  const machine: MachineName = c.oneOf(get(s, 'machine'), MACHINE_NAMES, 'machine')
  const id = c.name(get(s, 'id'), 'id')
  const event = c.name(get(s, 'event'), 'event')
  const rawArgs = get(s, 'args')
  if (!Array.isArray(rawArgs)) c.fail('args', 'must be a list')
  const args = rawArgs.map((arg, index) => c.json(arg, `args[${index}]`, 2))
  const problem = checkMachineEvent(machine, event, args)
  if (problem !== null) failMachine(c, machine, problem)
  // checkMachineEvent checked the name of the event against the machine.
  return { ...s.envelope, type: 'machine', machine, id, event, args } as SessionEvent
}

function toolCall(s: Source): ToolCallEvent {
  const c: Checker = s.c
  return {
    ...s.envelope,
    type: 'tool.call',
    toolCall: c.name(get(s, 'toolCall'), 'toolCall'),
    turn: c.name(get(s, 'turn'), 'turn'),
    name: c.name(get(s, 'name'), 'name'),
    arguments: c.jsonObject(get(s, 'arguments'), 'arguments', 2),
  }
}

function toolResult(s: Source): ToolResultEvent {
  const c: Checker = s.c
  const call = c.name(get(s, 'toolCall'), 'toolCall')
  const ok = get(s, 'ok')
  if (ok === true) {
    if (!Object.hasOwn(s.fields, 'result')) c.fail('result', 'must be JSON data')
    return {
      ...s.envelope,
      type: 'tool.result',
      toolCall: call,
      ok,
      result: c.json(get(s, 'result'), 'result', 2),
    }
  }
  if (ok !== false) c.fail('ok', 'must be true or false')
  const error = c.object(get(s, 'error'), 'error')
  const message = c.string(c.field(error, 'message'), 'error.message')
  const code = c.field(error, 'code')
  return {
    ...s.envelope,
    type: 'tool.result',
    toolCall: call,
    ok,
    error: code === undefined ? { message } : { message, code: c.name(code, 'error.code') },
  }
}

function presenceMember(c: Checker, value: unknown, index: number): PresenceMember {
  const path = `members[${index}]`
  const member = c.object(value, path)
  const id = c.name(c.field(member, 'id'), `${path}.id`)
  const kind = c.oneOf(c.field(member, 'kind'), ['user', 'agent'] as const, `${path}.kind`)
  const name = c.field(member, 'name')
  return name === undefined ? { id, kind } : { id, kind, name: c.string(name, `${path}.name`) }
}

function presence(s: Source): PresenceEvent {
  const c: Checker = s.c
  const members = get(s, 'members')
  if (!Array.isArray(members)) c.fail('members', 'must be a list')
  const holder = get(s, 'holder')
  return {
    ...s.envelope,
    type: 'presence',
    members: members.map((value, index) => presenceMember(c, value, index)),
    holder: holder === null ? null : c.name(holder, 'holder'),
  }
}

function notification(s: Source): NotificationEvent {
  const c: Checker = s.c
  const event: NotificationEvent = {
    ...s.envelope,
    type: 'notification',
    kind: c.oneOf(get(s, 'kind'), NOTIFICATION_KINDS, 'kind'),
    title: c.string(get(s, 'title'), 'title'),
  }
  const turn = get(s, 'turn')
  const call = get(s, 'toolCall')
  if (turn !== undefined) event.turn = c.name(turn, 'turn')
  if (call !== undefined) event.toolCall = c.name(call, 'toolCall')
  return event
}

function toolResume(s: Source): ToolResumeEvent {
  const c: Checker = s.c
  const approved = get(s, 'approved')
  if (typeof approved !== 'boolean') c.fail('approved', 'must be a boolean')
  const event: ToolResumeEvent = {
    ...s.envelope,
    type: 'tool.resume',
    toolCall: c.name(get(s, 'toolCall'), 'toolCall'),
    turn: c.name(get(s, 'turn'), 'turn'),
    approval: c.name(get(s, 'approval'), 'approval'),
    approved,
  }
  const reason = get(s, 'reason')
  if (reason !== undefined) event.reason = c.string(reason, 'reason')
  return event
}

function errorEvent(s: Source): ErrorEvent {
  const c: Checker = s.c
  return {
    ...s.envelope,
    type: 'error',
    code: c.name(get(s, 'code'), 'code'),
    message: c.string(get(s, 'message'), 'message'),
  }
}

const BUILDERS: Record<SessionEvent['type'], (s: Source) => SessionEvent> = {
  'token.delta': tokenDelta,
  machine: machineEvent,
  'tool.call': toolCall,
  'tool.result': toolResult,
  presence,
  notification,
  'tool.resume': toolResume,
  error: errorEvent,
}

/** Checks the type of the event against the event types and the side that sent it. */
function checkType(c: Checker, type: unknown, from: ParseOptions['from']): SessionEvent['type'] {
  if (typeof type !== 'string' || !ALL_TYPES.includes(type)) c.fail('type', 'is not an event type')
  if (from === 'client' && !CLIENT_TYPES.includes(type))
    c.fail('type', `a client cannot send ${type}`)
  if (from === 'server' && CLIENT_TYPES.includes(type))
    c.fail('type', `the server cannot send ${type}`)
  return type as SessionEvent['type']
}

function checkEnvelope(s: Fields): EventEnvelope {
  const c: Checker = s.c
  const session = c.name(get(s, 'session'), 'session')
  const seq = get(s, 'seq')
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0)
    c.fail('seq', 'must be a whole number, 0 or more')
  const at = get(s, 'at')
  if (typeof at !== 'string' || !ISO_TIME.test(at) || Number.isNaN(Date.parse(at)))
    c.fail('at', 'must be an ISO 8601 time')
  return { v: 1, session, seq, at }
}

function check(c: Checker, input: unknown, from: ParseOptions['from']): SessionEvent {
  const fields = c.object(input, '')
  const source = { c, fields }
  if (get(source, 'v') !== 1) c.fail('v', 'must be 1')
  const type = checkType(c, get(source, 'type'), from)
  return BUILDERS[type]({ ...source, envelope: checkEnvelope(source) })
}

/** Refuses an event whose JSON text is larger than the limit. */
function checkSize(c: Checker, text: string): void {
  const { maxEventBytes } = c.limits
  if (new TextEncoder().encode(text).length > maxEventBytes)
    c.fail('', `is larger than ${maxEventBytes} bytes`, 'too-large')
}

function parseText(c: Checker, text: string): unknown {
  checkSize(c, text)
  try {
    return JSON.parse(text) as unknown
  } catch {
    return c.fail('', 'is not JSON')
  }
}

function checkInput(c: Checker, input: unknown, from: ParseOptions['from']): SessionEvent {
  if (typeof input === 'string') return check(c, parseText(c, input), from)
  const event = check(c, input, from)
  checkSize(c, JSON.stringify(event))
  return event
}

/**
 * Checks an event that arrived, as JSON text or as a parsed value. Returns a new event with
 * only the fields of the protocol, or the first problem.
 */
export function parseEvent(input: unknown, options: ParseOptions = {}): ParseResult {
  const c = new Checker({ ...DEFAULT_LIMITS, ...options.limits })
  try {
    return { ok: true, event: checkInput(c, input, options.from) }
  } catch (error) {
    if (error instanceof Failure)
      return { ok: false, error: { code: error.code, path: error.path, message: error.message } }
    throw error
  }
}

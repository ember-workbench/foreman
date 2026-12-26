// The view model of the chat (ADR 0172): a plain reducer over the session events and the
// resources of the store feed. The Ink UI renders its state; the tests check it with no terminal.
import type { JsonValue, SessionEvent } from '@foreman-ts/protocol'
import type { ApiRecord } from './api'

/** One line of the chat. */
export type ChatLine =
  | { kind: 'user'; text: string }
  | { kind: 'agent'; turn: string; name: string; text: string }
  | { kind: 'thinking'; id: string; text: string }
  | { kind: 'tool'; id: string; name: string; arguments: string; state: string }
  | { kind: 'notice'; text: string }

/** A tool call that waits for the answer of the user. */
export interface PendingApproval {
  id: string
  prompt: string
  arguments: string
}

export interface ChatState {
  lines: ChatLine[]
  /** The agent turn that runs now, or null. A stop goes to this turn. */
  current: string | null
  approval: PendingApproval | null
  /** The names of the members of the session, from the last `presence` event. */
  members: string[]
  /** The names of the agents, by id. */
  names: Record<string, string>
  /** The agent of each agent turn, by turn id. */
  authors: Record<string, string>
}

export type ChatAction =
  | { type: 'user'; text: string }
  | { type: 'event'; event: SessionEvent }
  | { type: 'record'; record: ApiRecord }
  | { type: 'notice'; text: string }

export function initialChat(names: Record<string, string> = {}): ChatState {
  return { lines: [], current: null, approval: null, members: [], names, authors: {} }
}

const END_TEXT: Record<string, (args: readonly unknown[]) => string> = {
  cancel: () => 'The turn stopped.',
  fail: args => `The turn failed: ${typeof args[0] === 'string' ? args[0] : 'no reason'}`,
}

const relatedId = (record: ApiRecord, name: string): string | undefined => {
  const data = record.relationships?.[name]?.data
  return data === null || data === undefined || Array.isArray(data) ? undefined : data.id
}

/** Replaces the line that `match` finds, or adds the line at `at` (default: the end). */
function upsert(
  lines: ChatLine[],
  change: { line: ChatLine; match: (line: ChatLine) => boolean; at?: number },
): ChatLine[] {
  const { line, match, at = lines.length } = change
  const index = lines.findIndex(match)
  if (index >= 0) return lines.map((item, i) => (i === index ? line : item))
  return [...lines.slice(0, at), line, ...lines.slice(at)]
}

type EventOf<T extends SessionEvent['type']> = Extract<SessionEvent, { type: T }>

/** A token of an agent turn: it goes to the last line when that is the same turn. */
function onToken(state: ChatState, event: EventOf<'token.delta'>): ChatState {
  const last = state.lines.at(-1)
  if (last?.kind === 'agent' && last.turn === event.turn)
    return {
      ...state,
      current: event.turn,
      lines: [...state.lines.slice(0, -1), { ...last, text: last.text + event.text }],
    }
  const author = state.authors[event.turn]
  const name = (author === undefined ? undefined : state.names[author]) ?? 'Agent'
  return {
    ...state,
    current: event.turn,
    lines: [...state.lines, { kind: 'agent', turn: event.turn, name, text: event.text }],
  }
}

/** A change of the turn machine: a stream starts, or a turn ends with a notice. */
function onMachine(state: ChatState, event: EventOf<'machine'>): ChatState {
  if (event.machine !== 'turn') return state
  if (event.event === 'stream') return { ...state, current: event.id }
  if (!['finish', 'fail', 'cancel'].includes(event.event)) return state
  const text = END_TEXT[event.event]?.(event.args)
  return {
    ...state,
    current: state.current === event.id ? null : state.current,
    lines: text === undefined ? state.lines : [...state.lines, { kind: 'notice', text }],
  }
}

function onEvent(state: ChatState, event: SessionEvent): ChatState {
  switch (event.type) {
    case 'token.delta':
      return onToken(state, event)
    case 'machine':
      return onMachine(state, event)
    case 'presence':
      return { ...state, members: event.members.map(member => member.name ?? member.id) }
    case 'error':
      return { ...state, lines: [...state.lines, { kind: 'notice', text: event.message }] }
    default:
      return state
  }
}

/** A turn record: it tells which agent wrote the turn. */
function onTurnRecord(state: ChatState, record: ApiRecord): ChatState {
  const { attributes } = record
  if (attributes['author'] !== 'agent' || typeof attributes['authorId'] !== 'string') return state
  return { ...state, authors: { ...state.authors, [record.id]: attributes['authorId'] } }
}

function onToolCallRecord(state: ChatState, record: ApiRecord): ChatState {
  const { attributes } = record
  const line: ChatLine = {
    kind: 'tool',
    id: record.id,
    name: String(attributes['name']),
    arguments: JSON.stringify(attributes['arguments'] ?? {}),
    state: String(attributes['state']),
  }
  return {
    ...state,
    lines: upsert(state.lines, {
      line,
      match: item => item.kind === 'tool' && item.id === record.id,
    }),
  }
}

function onApprovalRecord(state: ChatState, record: ApiRecord): ChatState {
  const { attributes } = record
  if (attributes['state'] !== 'pending')
    return state.approval?.id === record.id ? { ...state, approval: null } : state
  const call = relatedId(record, 'toolCall')
  const tool = state.lines.find(line => line.kind === 'tool' && line.id === call)
  const prompt = attributes['prompt']
  return {
    ...state,
    approval: {
      id: record.id,
      prompt: typeof prompt === 'string' ? prompt : 'Approve?',
      arguments: tool?.kind === 'tool' ? tool.arguments : '',
    },
  }
}

/** The text of the thinking parts of a message, or '' when it has none. */
function thinkingOf(parts: JsonValue[]): string {
  return parts
    .flatMap(part =>
      typeof part === 'object' &&
      part !== null &&
      !Array.isArray(part) &&
      part['type'] === 'thinking' &&
      typeof part['text'] === 'string'
        ? [part['text']]
        : [],
    )
    .join('\n')
}

/** A message record: its thinking text goes in a line before the answer of the same turn. */
function onMessageRecord(state: ChatState, record: ApiRecord): ChatState {
  const { attributes } = record
  const parts = attributes['parts']
  if (attributes['role'] !== 'assistant' || !Array.isArray(parts)) return state
  const text = thinkingOf(parts)
  if (text === '') return state
  const turn = relatedId(record, 'turn')
  const answer = state.lines.findIndex(line => line.kind === 'agent' && line.turn === turn)
  const line: ChatLine = { kind: 'thinking', id: record.id, text }
  return {
    ...state,
    lines: upsert(state.lines, {
      line,
      match: item => item.kind === 'thinking' && item.id === record.id,
      at: answer >= 0 ? answer : state.lines.length,
    }),
  }
}

function onRecord(state: ChatState, record: ApiRecord): ChatState {
  switch (record.type) {
    case 'turn':
      return onTurnRecord(state, record)
    case 'tool-call':
      return onToolCallRecord(state, record)
    case 'approval':
      return onApprovalRecord(state, record)
    case 'message':
      return onMessageRecord(state, record)
    default:
      return state
  }
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'user':
      return { ...state, lines: [...state.lines, { kind: 'user', text: action.text }] }
    case 'event':
      return onEvent(state, action.event)
    case 'record':
      return onRecord(state, action.record)
    case 'notice':
      return { ...state, lines: [...state.lines, { kind: 'notice', text: action.text }] }
  }
}

/** The state of one chat, with its listeners. */
export class ChatStore {
  #state: ChatState
  readonly #listeners = new Set<() => void>()

  constructor(state: ChatState = initialChat()) {
    this.#state = state
  }

  get state(): ChatState {
    return this.#state
  }

  dispatch(action: ChatAction): void {
    this.#state = chatReducer(this.#state, action)
    for (const listener of [...this.#listeners]) listener()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }
}

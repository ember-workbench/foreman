// The views of the inspector: plain values that the templates show, made from the session and
// the trace. Each getter of a component calls these functions, so the values follow the
// tracked state of the session.
import type { ChatSession, ChatToolCall, ChatTurn } from '@foreman-ts/ember'
import type { TurnState } from '@foreman-ts/protocol'
import {
  cacheHitRate,
  formatClock,
  formatCount,
  formatDuration,
  formatPercent,
  formatUsd,
  sumUsage,
} from './format.ts'
import type { InspectorTrace } from './trace.ts'

/** The text for a value that the turn does not have (for example the usage of a user turn). */
export const NONE = 'None'

const ENDED: readonly TurnState[] = ['done', 'error', 'cancelled']

/** One turn, as the table and the detail show it. */
export interface TurnView {
  id: string
  /** `#1`, `#2`…: the place of the turn in the session. */
  number: string
  author: string
  /** The author with its kind and id: `Ada (agent planner)`. */
  authorDetail: string
  state: TurnState
  tokens: string
  cache: string
  cost: string
  latency: string
  started: string
  firstToken: string
  inputTokens: string
  outputTokens: string
  cacheRead: string
  cacheWrite: string
  cacheHitRate: string
  /**
   * The messages that the turn answers: the turns of the path before it, or the user turn
   * itself. The server adds the system prompt, the skills and the tools (ADR 0144).
   */
  prompt: PromptMessage[]
  output: string
  error: string | null
  toolCalls: ToolCallView[]
}

/** One message of the prompt of a turn. */
export interface PromptMessage {
  id: string
  author: string
  text: string
}

export interface ToolCallView {
  id: string
  name: string
  state: string
  latency: string
}

/** The milliseconds between two ISO times, or null. */
function between(start: string | null, end: string | null): number | null {
  if (start === null || end === null) return null
  const ms = Date.parse(end) - Date.parse(start)
  return Number.isNaN(ms) ? null : ms
}

/**
 * The milliseconds of a turn: from the trace when the host gives one, else from the times of
 * the turn (`startedAt` and `endedAt` of the resource, or the event times) (ADR 0144).
 */
function turnMs(turn: ChatTurn, trace: InspectorTrace | undefined): number | null {
  return trace?.turn(turn.id).latencyMs ?? between(turn.startedAt, turn.endedAt)
}

/** The latency of a turn: a duration, `Running` before its end, or `Not known`. */
function latencyOf(turn: ChatTurn, trace: InspectorTrace | undefined): string {
  if (turn.author === 'user') return NONE
  const ms = turnMs(turn, trace)
  if (ms !== null) return formatDuration(ms)
  return ENDED.includes(turn.state) || trace === undefined ? 'Not known' : 'Running'
}

/**
 * The prompt of a turn: the turns of the visible path before it, from the first one. A user
 * turn is its own prompt, after the turns before it.
 */
function promptOf(session: ChatSession, turn: ChatTurn): PromptMessage[] {
  const path: ChatTurn[] = []
  const seen = new Set<string>()
  let current: ChatTurn | undefined =
    turn.author === 'user' ? turn : session.turns.find(other => other.id === turn.parentId)
  while (current !== undefined && !seen.has(current.id)) {
    path.unshift(current)
    seen.add(current.id)
    const parent: string | null = current.parentId
    current = parent === null ? undefined : session.turns.find(other => other.id === parent)
  }
  return path
    .filter(item => item.text !== '')
    .map(item => ({ id: item.id, author: session.personaOf(item).name, text: item.text }))
}

function toolCallView(call: ChatToolCall, trace: InspectorTrace | undefined): ToolCallView {
  const ms = trace?.toolCall(call.id).latencyMs ?? between(call.startedAt, call.endedAt)
  let latency = formatDuration(ms)
  if (ms === null && trace !== undefined) {
    const running = ['proposed', 'awaitingApproval', 'running'].includes(call.state)
    latency = running ? 'Running' : 'Not known'
  }
  return { id: call.id, name: call.name, state: call.state, latency }
}

/** The fields of a turn view that come from its usage. */
type UsageFields = Pick<
  TurnView,
  'tokens' | 'cache' | 'inputTokens' | 'outputTokens' | 'cacheRead' | 'cacheWrite' | 'cacheHitRate'
>

function usageFields(usage: ChatTurn['usage']): UsageFields {
  if (usage === null) {
    return {
      tokens: NONE,
      cache: NONE,
      inputTokens: NONE,
      outputTokens: NONE,
      cacheRead: NONE,
      cacheWrite: NONE,
      cacheHitRate: NONE,
    }
  }
  const rate = cacheHitRate(usage)
  return {
    tokens: `${formatCount(usage.inputTokens)} in, ${formatCount(usage.outputTokens)} out`,
    cache: `${formatCount(usage.cacheReadTokens)} read (${formatPercent(rate)})`,
    inputTokens: formatCount(usage.inputTokens),
    outputTokens: formatCount(usage.outputTokens),
    cacheRead: formatCount(usage.cacheReadTokens),
    cacheWrite: formatCount(usage.cacheWriteTokens),
    cacheHitRate: formatPercent(rate),
  }
}

/** The time to first token of an agent turn. Other turns have none. */
function firstTokenOf(turn: ChatTurn, trace: InspectorTrace | undefined): string {
  if (turn.author !== 'agent') return NONE
  const ms = trace?.turn(turn.id).firstTokenMs ?? between(turn.startedAt, turn.firstTokenAt)
  return formatDuration(ms)
}

function startedOf(turn: ChatTurn, trace: InspectorTrace | undefined): string {
  const started = trace?.turn(turn.id).startedAt ?? turn.startedAt
  return started === null ? 'Not known' : formatClock(started)
}

export function turnView(
  session: ChatSession,
  turn: ChatTurn,
  index: number,
  trace: InspectorTrace | undefined,
): TurnView {
  const author = session.personaOf(turn).name
  return {
    id: turn.id,
    number: `#${index + 1}`,
    author,
    authorDetail: `${author} (${turn.author} ${turn.authorId})`,
    state: turn.state,
    ...usageFields(turn.usage),
    cost: turn.costUsd === null ? NONE : formatUsd(turn.costUsd),
    latency: latencyOf(turn, trace),
    started: startedOf(turn, trace),
    firstToken: firstTokenOf(turn, trace),
    prompt: promptOf(session, turn),
    output: turn.text,
    error: turn.error,
    toolCalls: turn.toolCalls.map(call => toolCallView(call, trace)),
  }
}

/** The totals of the session: tokens, cache and cost of all the turns, and the latency. */
export interface TotalsView {
  turns: string
  tokens: string
  cache: string
  cacheDetail: string
  cost: string
  latency: string
}

export function totalsView(session: ChatSession, trace: InspectorTrace | undefined): TotalsView {
  const totals = sumUsage(session.turns)
  const rate = formatPercent(cacheHitRate(totals))
  const latencies = session.turns
    .filter(turn => turn.author === 'agent')
    .map(turn => turnMs(turn, trace))
    .filter(ms => ms !== null)
  return {
    turns: String(session.turns.length),
    tokens: `${formatCount(totals.inputTokens)} in, ${formatCount(totals.outputTokens)} out`,
    cache: `${formatCount(totals.cacheReadTokens)} read (${rate})`,
    cacheDetail: `${formatCount(totals.cacheReadTokens)} read, ${formatCount(totals.cacheWriteTokens)} written (${rate})`,
    cost: formatUsd(totals.costUsd),
    latency:
      latencies.length === 0 ? 'Not known' : formatDuration(latencies.reduce((a, b) => a + b, 0)),
  }
}

/** One row of the machines tab. */
export interface MachineView {
  key: string
  machine: string
  id: string
  state: string
  detail: string
}

function sessionRows(session: ChatSession): MachineView[] {
  const holder = session.holder ?? 'none'
  return [
    {
      key: 'session',
      machine: 'session',
      id: session.id,
      state: session.state,
      detail: `mode ${session.mode}, holder ${holder}`,
    },
    {
      key: 'outbox',
      machine: 'outbox',
      id: session.id,
      state: session.outbox.state.value,
      detail: `${session.queued.length} queued`,
    },
    {
      key: 'composer',
      machine: 'composer',
      id: session.id,
      state: session.composer.state.value,
      detail: session.editOf === null ? NONE : `edits ${session.editOf}`,
    },
  ]
}

function turnRow(turn: ChatTurn): MachineView {
  const details = [
    turn.humanKind === null ? null : `human step ${turn.humanKind}`,
    turn.error,
  ].filter(detail => detail !== null)
  return {
    key: `turn:${turn.id}`,
    machine: 'turn',
    id: turn.id,
    state: turn.state,
    detail: details.length === 0 ? NONE : details.join(', '),
  }
}

function toolCallRow(call: ChatToolCall): MachineView {
  return {
    key: `tool-call:${call.id}`,
    machine: 'tool-call',
    id: call.id,
    state: call.state,
    detail: call.reason === null ? call.name : `${call.name}, ${call.reason}`,
  }
}

/** The rows of a turn: its machine, then its tool calls and its human steps. */
function turnRows(turn: ChatTurn): MachineView[] {
  return [
    turnRow(turn),
    ...turn.toolCalls.map(toolCallRow),
    ...turn.approvals.map(approval => ({
      key: `approval:${approval.id}`,
      machine: 'approval',
      id: approval.id,
      state: approval.state,
      detail: approval.kind,
    })),
  ]
}

export function machineViews(session: ChatSession): MachineView[] {
  return [...sessionRows(session), ...session.turns.flatMap(turnRows)]
}

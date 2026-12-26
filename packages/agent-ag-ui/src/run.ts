// The state of one AG-UI run and the answers to its interrupts (ADR 0156, ADR 0158).
import { EventType } from '@ag-ui/client'
import type {
  BaseEvent,
  Event as AgUiEvent,
  Interrupt,
  Message,
  ResumeEntry,
  TokenUsage as AgUiUsage,
  ToolCall as AgUiToolCall,
} from '@ag-ui/client'
import type { JsonObject, JsonValue, ProviderMessage } from '@foreman-ts/protocol'
import type { AgentEvent, AgentTurn, ApprovalAnswer, RunOptions } from '@foreman-ts/core'
import type { AgUiAgentConfig } from './index'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The arguments of a call, from the JSON text that the agent streamed. */
function parseArguments(text: string, name: string): JsonObject {
  if (text.trim() === '') return {}
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error(`The AG-UI agent gave arguments for ${name} that are not JSON.`)
  }
  if (!isRecord(value))
    throw new Error(`The AG-UI agent gave arguments for ${name} that are not an object.`)
  return value as JsonObject
}

function usageOf(usage: readonly AgUiUsage[] | undefined) {
  if (!usage || usage.length === 0) return null
  const sum = (
    field: 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'cacheWriteInputTokens',
  ) => usage.reduce((total, entry) => total + (entry[field] ?? 0), 0)
  return {
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    cacheReadTokens: sum('cachedInputTokens'),
    cacheWriteTokens: sum('cacheWriteInputTokens'),
  }
}

const contentText = (content: unknown): JsonValue =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .flatMap(part => (isRecord(part) && typeof part.text === 'string' ? [part.text] : []))
          .join('')
      : ''

const runError = (message: string) => new Error(message || 'The AG-UI run failed.')

interface OpenCall {
  id: string
  name: string
  args: string
}

/** The Foreman tool results as AG-UI tool messages. */
export function toolMessages(
  results: readonly ProviderMessage['content'][number][],
  prefix: string,
): Message[] {
  const messages: Message[] = []
  for (const part of results)
    if (part.type === 'tool-result')
      messages.push({
        id: `${prefix}-${part.id}`,
        role: 'tool',
        toolCallId: part.id,
        content: part.result,
        ...(part.isError ? { error: part.result } : {}),
      })
  return messages
}

/** The state of one run, and the handling of its events. */
export class RunState {
  readonly assistant = { text: '', calls: [] as AgUiToolCall[] }
  interrupts: readonly Interrupt[] = []
  /** True after `RUN_FINISHED`. A stream that ends before it was cut. */
  finished = false
  readonly #open = new Map<string, OpenCall>()
  #chunkCall: string | null = null
  readonly #turn: AgentTurn

  constructor(turn: AgentTurn) {
    this.#turn = turn
  }

  #openCall(id: string, name: string) {
    if (!this.#open.has(id)) this.#open.set(id, { id, name, args: '' })
  }

  #endCall(id: string): AgentEvent[] {
    const call = this.#open.get(id)
    if (!call) return []
    this.#open.delete(id)
    const args = parseArguments(call.args, call.name)
    const local = this.#turn.isLocalTool(call.name)
    if (local)
      this.assistant.calls.push({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.args || '{}' },
      })
    // A remote call waits: an interrupt can ask for its approval before it runs.
    return this.#turn.toolCall(call.id, call.name, args, { local, defer: !local })
  }

  closeChunk(): AgentEvent[] {
    if (this.#chunkCall === null) return []
    const id = this.#chunkCall
    this.#chunkCall = null
    return this.#endCall(id)
  }

  *#chunk(data: Extract<AgUiEvent, { type: typeof EventType.TOOL_CALL_CHUNK }>) {
    const id: string | null = data.toolCallId ?? this.#chunkCall
    if (id === null) return
    if (id !== this.#chunkCall) yield* this.closeChunk()
    if (data.toolCallName) this.#openCall(id, data.toolCallName)
    this.#chunkCall = id
    const call = this.#open.get(id)
    if (call && data.delta) call.args += data.delta
  }

  *#finished(data: Extract<AgUiEvent, { type: typeof EventType.RUN_FINISHED }>) {
    this.finished = true
    const usage = usageOf(data.usage)
    if (usage) yield* this.#turn.usage(usage)
    if (data.outcome?.type === 'interrupt') this.interrupts = data.outcome.interrupts
  }

  *#text(delta: string | undefined) {
    if (!delta) return
    this.assistant.text += delta
    yield* this.#turn.text(delta)
  }

  *handle(event: BaseEvent): Generator<AgentEvent, void> {
    if (event.type !== EventType.TOOL_CALL_CHUNK) yield* this.closeChunk()
    const data = event as AgUiEvent
    switch (data.type) {
      case EventType.TEXT_MESSAGE_CONTENT:
      case EventType.TEXT_MESSAGE_CHUNK:
        yield* this.#text(data.delta)
        break
      case EventType.RUN_ERROR:
        throw runError(data.message)
      case EventType.RUN_FINISHED:
        yield* this.#finished(data)
        break
      default:
        yield* this.#handleCall(data)
    }
  }

  #addArguments(id: string, delta: string) {
    const call = this.#open.get(id)
    if (call) call.args += delta
  }

  *#handleCall(data: AgUiEvent): Generator<AgentEvent, void> {
    switch (data.type) {
      case EventType.TOOL_CALL_START:
        this.#openCall(data.toolCallId, data.toolCallName)
        break
      case EventType.TOOL_CALL_ARGS:
        this.#addArguments(data.toolCallId, data.delta)
        break
      case EventType.TOOL_CALL_END:
        yield* this.#endCall(data.toolCallId)
        break
      case EventType.TOOL_CALL_CHUNK:
        yield* this.#chunk(data)
        break
      case EventType.TOOL_CALL_RESULT:
        yield* this.#turn.toolResult(data.toolCallId, {
          ok: true,
          value: contentText(data.content),
        })
        break
    }
  }
}

export interface InterruptContext {
  turn: AgentTurn
  config: AgUiAgentConfig
  options: RunOptions
  /** The answer of each approval, by the tool call, for the resume of an interrupt. */
  answers: ReadonlyMap<string, ApprovalAnswer>
}

/** The resume entry of the approval of a tool call. */
async function* approvalEntry(
  context: InterruptContext,
  interrupt: Interrupt,
  id: string,
): AsyncGenerator<AgentEvent, ResumeEntry> {
  const approved = yield* context.turn.approveCall(id)
  const given = context.answers.get(id)
  const reason = given && !given.approved ? given.reason : undefined
  return {
    interruptId: interrupt.id,
    status: 'resolved',
    payload: approved ? { approved: true } : { approved: false, ...(reason ? { reason } : {}) },
  }
}

/** The resume entry of a form step of the turn (ADR 0158). */
async function* formEntry(
  turn: AgentTurn,
  interrupt: Interrupt,
): AsyncGenerator<AgentEvent, ResumeEntry> {
  const filled = yield* turn.askForm(
    interrupt.id,
    interrupt.message ?? interrupt.reason,
    (interrupt.responseSchema ?? { type: 'object', properties: {} }) as JsonObject,
  )
  return filled.submitted
    ? { interruptId: interrupt.id, status: 'resolved', payload: filled.values }
    : { interruptId: interrupt.id, status: 'cancelled' }
}

/** Answers one interrupt; null when it has no answer (the turn then ends). */
async function* answerOne(
  context: InterruptContext,
  interrupt: Interrupt,
): AsyncGenerator<AgentEvent, ResumeEntry | null> {
  const { turn, config, options } = context
  const id = interrupt.toolCallId
  if (id !== undefined && turn.hasCall(id)) return yield* approvalEntry(context, interrupt, id)
  if (config.interrupt)
    return { interruptId: interrupt.id, ...(await config.interrupt(interrupt, turn.signal)) }
  // A form step of the turn (ADR 0158); without a form function, the turn ends.
  if (!options.form) return null
  return yield* formEntry(turn, interrupt)
}

/** Answers each interrupt; null when one has no answer (the turn then ends). */
export async function* answerAll(
  context: InterruptContext,
  interrupts: readonly Interrupt[],
): AsyncGenerator<AgentEvent, ResumeEntry[] | null> {
  const entries: ResumeEntry[] = []
  for (const interrupt of interrupts) {
    const entry = yield* answerOne(context, interrupt)
    if (entry === null) return null
    entries.push(entry)
  }
  return entries
}

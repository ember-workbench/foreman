// Remote agents over AG-UI (ADR 0004, ADR 0042). `AgUiAgent` is a Foreman `Agent` on an AG-UI
// agent: by default an `HttpAgent` of @ag-ui/client that posts the run input and reads the SSE
// events. The tools of the remote agent run there; the Foreman tools (AG-UI frontend tools)
// run here with the approval policy, and a new run sends their results.
import { EventType, HttpAgent } from '@ag-ui/client'
import type {
  AbstractAgent,
  BaseEvent,
  Event as AgUiEvent,
  HttpAgentFetchFn,
  Interrupt,
  Message,
  ResumeEntry,
  RunAgentInput,
  TokenUsage as AgUiUsage,
  Tool as AgUiTool,
  ToolCall as AgUiToolCall,
} from '@ag-ui/client'
import type { JsonObject, JsonValue, ProviderMessage } from '@foreman-ts/protocol'
import { runAgentTurn } from '@foreman-ts/core'
import type {
  Agent,
  AgentEvent,
  AgentTurn,
  ApprovalAnswer,
  ModelPrice,
  RunOptions,
  Tool,
  TurnInput,
  TurnResult,
} from '@foreman-ts/core'

export interface AgUiAgentConfig {
  name: string
  /** The AG-UI agent. Without it, the adapter makes an `HttpAgent` on `url`. */
  agent?: AbstractAgent
  /** The URL of the AG-UI endpoint. */
  url?: string
  headers?: Record<string, string>
  /** The fetch of the `HttpAgent`. The default is the global fetch. */
  fetch?: HttpAgentFetchFn
  /** The AG-UI thread id. The default is the id of the turn. */
  threadId?: string
  /** The Foreman tools. The remote agent can call them, and they run here. */
  tools?: readonly Tool[]
  /** The most runs in one turn: one run, and one more after each set of Foreman tool results. */
  maxRuns?: number
  /** The price of the model, for the cost of the usage that the agent reports. */
  price?: ModelPrice
  /** The `forwardedProps` of each run. */
  forwardedProps?: JsonObject
  /**
   * Answers an interrupt that is not the approval of a tool call (ADR 0156). Without it, such
   * an interrupt is a form step of the turn (the `form` function of the run, ADR 0158); with no
   * `form` function either, it ends the turn.
   */
  interrupt?: (
    interrupt: Interrupt,
    signal: AbortSignal,
  ) => Promise<Omit<ResumeEntry, 'interruptId'>>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const textOf = (message: ProviderMessage) =>
  message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('')

/** The Foreman history as AG-UI messages. Image parts are not sent. */
export function toAgUiMessages(history: readonly ProviderMessage[], turnId: string): Message[] {
  const messages: Message[] = []
  for (const [index, message] of history.entries()) {
    const id = `${turnId}-h${index + 1}`
    const text = textOf(message)
    const calls: AgUiToolCall[] = message.content.flatMap(part =>
      part.type === 'tool-call'
        ? [
            {
              id: part.id,
              type: 'function' as const,
              function: { name: part.name, arguments: JSON.stringify(part.arguments) },
            },
          ]
        : [],
    )
    if (message.role === 'assistant') {
      messages.push({
        id,
        role: 'assistant',
        content: text,
        ...(calls.length ? { toolCalls: calls } : {}),
      })
      continue
    }
    if (text !== '') messages.push({ id, role: 'user', content: text })
    for (const part of message.content)
      if (part.type === 'tool-result')
        messages.push({
          id: `${id}-${part.id}`,
          role: 'tool',
          toolCallId: part.id,
          content: part.result,
          ...(part.isError ? { error: part.result } : {}),
        })
  }
  return messages
}

/** Reads the events of an observable as an async iterable. */
async function* eventsOf(
  source: ReturnType<AbstractAgent['run']>,
  signal: AbortSignal,
): AsyncGenerator<BaseEvent> {
  const queue: BaseEvent[] = []
  // The callbacks change this state, so it is an object (the narrowing of `let` does not see them).
  const state: { ended: boolean; failure: { error: unknown } | null } = {
    ended: false,
    failure: null,
  }
  let wake: (() => void) | null = null
  const notify = () => {
    wake?.()
    wake = null
  }
  const subscription = source.subscribe({
    next: event => {
      queue.push(event)
      notify()
    },
    error: (error: unknown) => {
      state.failure = { error }
      notify()
    },
    complete: () => {
      state.ended = true
      notify()
    },
  })
  const onAbort = () => notify()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      const next = queue.shift()
      if (next) {
        yield next
        continue
      }
      if (state.failure) throw state.failure.error
      if (state.ended || signal.aborted) return
      await new Promise<void>(resolve => (wake = resolve))
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    subscription.unsubscribe()
  }
}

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
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  for (const entry of usage) {
    inputTokens += entry.inputTokens ?? 0
    outputTokens += entry.outputTokens ?? 0
    cacheReadTokens += entry.cachedInputTokens ?? 0
    cacheWriteTokens += entry.cacheWriteInputTokens ?? 0
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
}

const contentText = (content: unknown): JsonValue =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .flatMap(part => (isRecord(part) && typeof part.text === 'string' ? [part.text] : []))
          .join('')
      : ''

interface OpenCall {
  id: string
  name: string
  args: string
}

/** The Foreman tool results as AG-UI tool messages. */
function toolMessages(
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
class RunState {
  readonly assistant = { text: '', calls: [] as AgUiToolCall[] }
  interrupts: readonly Interrupt[] = []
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
      case EventType.TOOL_CALL_START:
        this.#openCall(data.toolCallId, data.toolCallName)
        break
      case EventType.TOOL_CALL_ARGS: {
        const call = this.#open.get(data.toolCallId)
        if (call) call.args += data.delta
        break
      }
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
      case EventType.RUN_ERROR:
        throw new Error(data.message || 'The AG-UI run failed.')
      case EventType.RUN_FINISHED:
        yield* this.#finished(data)
        break
    }
  }
}

interface InterruptContext {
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
async function* answerAll(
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

/** A Foreman agent on a remote AG-UI agent. */
export class AgUiAgent implements Agent {
  readonly name: string
  readonly config: AgUiAgentConfig
  #agent: AbstractAgent

  constructor(config: AgUiAgentConfig) {
    this.name = config.name
    this.config = config
    if (config.agent) this.#agent = config.agent
    else {
      if (!config.url) throw new Error('AgUiAgent: give an agent or a url')
      this.#agent = new HttpAgent({
        url: config.url,
        ...(config.headers ? { headers: config.headers } : {}),
        ...(config.fetch ? { fetch: config.fetch } : {}),
      })
    }
  }

  run(input: TurnInput, options: RunOptions = {}): AsyncGenerator<AgentEvent, TurnResult> {
    const config = this.config
    const answers = new Map<string, ApprovalAnswer>()
    const approve = options.approve
    const runOptions: RunOptions = approve
      ? {
          ...options,
          approve: async (request, signal) => {
            const answer = await approve(request, signal)
            answers.set(request.toolCall, answer)
            return answer
          },
        }
      : options
    return runAgentTurn(
      input,
      runOptions,
      { tools: config.tools ?? [], ...(config.price ? { price: config.price } : {}) },
      turn => this.#turns(input, turn, { turn, config, options, answers }),
    )
  }

  async *#turns(
    input: TurnInput,
    turn: AgentTurn,
    context: InterruptContext,
  ): AsyncGenerator<AgentEvent, void> {
    const config = this.config
    const remote = this.#agent
    const messages = toAgUiMessages(input.history, input.turnId)
    const tools: AgUiTool[] = turn.definitions.map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }))
    const maxRuns = config.maxRuns ?? 8
    turn.signal.addEventListener('abort', () => remote.abortRun(), { once: true })
    /** The answers to the interrupts of the run before, for the next run. */
    let resume: ResumeEntry[] = []
    for (let run = 1; ; run++) {
      if (run > maxRuns) throw new Error(`The AG-UI agent made more than ${maxRuns} runs.`)
      const runInput: RunAgentInput = {
        threadId: config.threadId ?? input.turnId,
        runId: `${input.turnId}-r${run}`,
        messages: [...messages],
        tools,
        context: [],
        state: {},
        forwardedProps: config.forwardedProps ?? {},
        ...(resume.length > 0 ? { resume } : {}),
      }
      // A new controller for each run: `abortRun` of an HttpAgent aborts it.
      if (remote instanceof HttpAgent) remote.abortController = new AbortController()
      const state = new RunState(turn)
      for await (const event of eventsOf(remote.run(runInput), turn.signal))
        yield* state.handle(event)
      yield* state.closeChunk()
      if (turn.signal.aborted) return
      const entries = state.interrupts.length > 0 ? yield* answerAll(context, state.interrupts) : []
      if (entries === null) return
      resume = entries
      const { assistant } = state
      if (assistant.calls.length === 0 && entries.length === 0) return
      const results = yield* turn.runTools()
      if (assistant.text !== '' || assistant.calls.length > 0)
        messages.push({
          id: `${input.turnId}-a${run}`,
          role: 'assistant',
          content: assistant.text,
          ...(assistant.calls.length > 0 ? { toolCalls: assistant.calls } : {}),
        })
      messages.push(...toolMessages(results, `${input.turnId}-a${run}`))
    }
  }
}

// Remote agents over AG-UI (ADR 0004, ADR 0042). `AgUiAgent` is a Foreman `Agent` on an AG-UI
// agent: by default an `HttpAgent` of @ag-ui/client that posts the run input and reads the SSE
// events. The tools of the remote agent run there; the Foreman tools (AG-UI frontend tools)
// run here with the approval policy, and a new run sends their results.
import { HttpAgent } from '@ag-ui/client'
import type {
  AbstractAgent,
  BaseEvent,
  HttpAgentFetchFn,
  Interrupt,
  Message,
  ResumeEntry,
  RunAgentInput,
  Tool as AgUiTool,
  ToolCall as AgUiToolCall,
} from '@ag-ui/client'
import type { JsonObject, ProviderMessage } from '@foreman-ts/protocol'
import { runAgentTurn } from '@foreman-ts/core'
import { RunState, answerAll, toolMessages } from './run'
import type { InterruptContext } from './run'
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
    // The results come first: they must follow the message of their calls.
    messages.push(...toolMessages(message.content, id))
    if (text !== '') messages.push({ id, role: 'user', content: text })
  }
  return messages
}

/** The events of an observable that wait for the reader, and how the observable ended. */
interface EventQueue {
  events: BaseEvent[]
  ended: boolean
  failure: { error: unknown } | null
  wake: (() => void) | null
}

/** Puts the events of an observable into a queue. `notify` wakes the reader. */
function subscribe(source: ReturnType<AbstractAgent['run']>) {
  const queue: EventQueue = { events: [], ended: false, failure: null, wake: null }
  const notify = () => {
    queue.wake?.()
    queue.wake = null
  }
  const subscription = source.subscribe({
    next: event => {
      queue.events.push(event)
      notify()
    },
    error: (error: unknown) => {
      queue.failure = { error }
      notify()
    },
    complete: () => {
      queue.ended = true
      notify()
    },
  })
  return { queue, notify, subscription }
}

/** Reads the events of an observable as an async iterable. */
async function* eventsOf(
  source: ReturnType<AbstractAgent['run']>,
  signal: AbortSignal,
): AsyncGenerator<BaseEvent> {
  const { queue, notify, subscription } = subscribe(source)
  const onAbort = () => notify()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      const next = queue.events.shift()
      if (next) {
        yield next
        continue
      }
      if (queue.failure) throw queue.failure.error
      if (queue.ended || signal.aborted) return
      await new Promise<void>(resolve => (queue.wake = resolve))
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    subscription.unsubscribe()
  }
}

interface RunParts {
  messages: Message[]
  tools: AgUiTool[]
  resume: ResumeEntry[]
}

/** The input of the run number `run`. */
function runInputOf(
  input: TurnInput,
  run: number,
  parts: RunParts,
  config: AgUiAgentConfig,
): RunAgentInput {
  return {
    threadId: config.threadId ?? input.turnId,
    runId: `${input.turnId}-r${run}`,
    messages: [...parts.messages],
    tools: parts.tools,
    context: [],
    state: {},
    forwardedProps: config.forwardedProps ?? {},
    ...(parts.resume.length > 0 ? { resume: parts.resume } : {}),
  }
}

/** Starts a run. `abort` stops this run only, also when another turn uses the same agent. */
function startRun(remote: AbstractAgent, input: RunAgentInput, signal: AbortSignal) {
  if (!(remote instanceof HttpAgent))
    return { events: eventsOf(remote.run(input), signal), abort: () => remote.abortRun() }
  // `abortRun` of an HttpAgent aborts the controller of the last run.
  const controller = new AbortController()
  remote.abortController = controller
  return {
    events: eventsOf(remote.run(input), signal),
    abort: () => {
      if (remote.abortController === controller) remote.abortRun()
      else controller.abort()
    },
  }
}

/** The message of the assistant of a run; none when it said and called nothing. */
function assistantMessages(
  id: string,
  assistant: { text: string; calls: AgUiToolCall[] },
): Message[] {
  if (assistant.text === '' && assistant.calls.length === 0) return []
  return [
    {
      id,
      role: 'assistant',
      content: assistant.text,
      ...(assistant.calls.length > 0 ? { toolCalls: assistant.calls } : {}),
    },
  ]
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

  async *#oneRun(
    runInput: RunAgentInput,
    turn: AgentTurn,
    context: InterruptContext,
  ): AsyncGenerator<AgentEvent, { state: RunState; entries: ResumeEntry[] } | null> {
    const { events, abort } = startRun(this.#agent, runInput, turn.signal)
    const state = new RunState(turn)
    turn.signal.addEventListener('abort', abort, { once: true })
    try {
      for await (const event of events) yield* state.handle(event)
    } finally {
      turn.signal.removeEventListener('abort', abort)
    }
    if (turn.signal.aborted) return null
    if (!state.finished) throw new Error('The AG-UI run stopped before its end.')
    yield* state.closeChunk()
    const entries = state.interrupts.length > 0 ? yield* answerAll(context, state.interrupts) : []
    return entries === null ? null : { state, entries }
  }

  async *#turns(
    input: TurnInput,
    turn: AgentTurn,
    context: InterruptContext,
  ): AsyncGenerator<AgentEvent, void> {
    const config = this.config
    const messages = toAgUiMessages(input.history, input.turnId)
    const tools: AgUiTool[] = turn.definitions.map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }))
    const maxRuns = config.maxRuns ?? 8
    /** The answers to the interrupts of the run before, for the next run. */
    let resume: ResumeEntry[] = []
    for (let run = 1; ; run++) {
      if (run > maxRuns) throw new Error(`The AG-UI agent made more than ${maxRuns} runs.`)
      const runInput = runInputOf(input, run, { messages, tools, resume }, config)
      const done = yield* this.#oneRun(runInput, turn, context)
      if (done === null) return
      resume = done.entries
      const { assistant } = done.state
      if (assistant.calls.length === 0 && resume.length === 0) return
      const results = yield* turn.runTools()
      const id = `${input.turnId}-a${run}`
      messages.push(...assistantMessages(id, assistant), ...toolMessages(results, id))
    }
  }
}

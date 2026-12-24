// The turn runner: the agent loop over a Provider (ADR 0004). It drives the turn machine and one
// tool-call machine for each call (ADR 0003), and gives each machine event that it sends, so
// that the server can send the same events over Dovetail. One step is one request to the
// model. A turn has steps until the model stops calling tools, a budget stops it, or it fails.
import type {
  ContentPart,
  FinishReason,
  JsonObject,
  JsonValue,
  ProviderChunk,
  ProviderMessage,
  ProviderRequest,
  ToolCallEventName,
  TurnEventName,
  TurnState,
  Usage,
} from '@foreman-ts/protocol'
import { TURN_STATES } from '@foreman-ts/protocol'
import { ToolCallMachine, TurnMachine } from '@foreman-ts/machines'
import type { Budget, ModelPrice, TokenUsage } from './budget'
import { costOf } from './budget'
import { HOSTED_MODEL_PRICES, MODEL_PRICES, priceOf } from './prices'
import type { ContextRule, SkillEntry } from './context'
import { buildRequest } from './context'
import type { Provider } from './provider'
import { isAbortError } from './provider'
import type { Summary, SummaryOptions } from './summary'
import { compactHistory } from './summary'
import type { Tool, ToolCallRequest, ToolOutcome } from './tools'
import { ToolRouter } from './tools'
import type { TraceSpan, TurnTracer } from './trace'
import { GEN_AI, GEN_AI_OPERATIONS } from './trace'
import type { TrimOptions } from './trim'

/** A person decides an `ask` call. */
export interface ApprovalRequest {
  turnId: string
  toolCall: string
  name: string
  arguments: JsonObject
  /** The index of the argument rule that asked, or null for the policy of the tool. */
  rule: number | null
}

/** The answer of a person. A denial can have a short reason (a name, as `not-now`). */
export type ApprovalAnswer = { approved: true } | { approved: false; reason?: string }

export type Approver = (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalAnswer>

/** A form that a person fills (ADR 0158): the human step of the kind `form`. */
export interface FormRequest {
  turnId: string
  /** The id of the form in the turn, as the id of an interrupt or an elicitation. */
  id: string
  /** The question for the person. */
  prompt: string
  /** The names of the fields: the properties of the schema. */
  fields: string[]
  /** The JSON Schema of the values. */
  schema: JsonObject
}

/** The answer of a person: the values, or no values when the person did not submit. */
export type FormAnswer = { submitted: true; values: JsonObject } | { submitted: false }

export type FormFiller = (request: FormRequest, signal: AbortSignal) => Promise<FormAnswer>

/** A message of the turn with its id. */
export interface TurnMessage {
  id: string
  message: ProviderMessage
}

/** How a turn ended. */
export interface TurnResult {
  state: TurnState
  finishReason: FinishReason | null
  error: string | null
  /** The new messages of the turn, in order: the answers of the model and the tool results. */
  messages: TurnMessage[]
  usage: Usage
  costUsd: number
  steps: number
  /** The summary that the request used, or null. */
  summary: Summary | null
}

/** A machine event that the runner sent. The server adds the envelope and sends it. */
export type MachineUpdate =
  | { type: 'machine'; machine: 'turn'; id: string; event: TurnEventName; args: JsonValue[] }
  | {
      type: 'machine'
      machine: 'tool-call'
      id: string
      event: ToolCallEventName
      args: JsonValue[]
    }

/** What an agent gives while it runs a turn. The last event is `done`. */
export type AgentEvent =
  | MachineUpdate
  | { type: 'text-delta'; message: string; text: string }
  | { type: 'tool-call'; toolCall: string; name: string; arguments: JsonObject }
  | { type: 'approval'; request: ApprovalRequest }
  | { type: 'form'; request: FormRequest }
  | { type: 'tool-result'; toolCall: string; outcome: ToolOutcome }
  | { type: 'message'; id: string; message: ProviderMessage }
  | { type: 'usage'; usage: TokenUsage; costUsd: number }
  | { type: 'summary'; summary: Summary }
  | { type: 'retry'; attempt: number; waitMs: number; message: string }
  | { type: 'done'; result: TurnResult }

export interface TurnInput {
  /** The id of the turn. The ids of its messages start with it. */
  turnId: string
  /** The full history of the thread, with the new user message last. */
  history: readonly ProviderMessage[]
  /** The summary of the first messages of the history, from an earlier turn. */
  summary?: Summary | null
}

export interface RunOptions {
  /** Stops the turn: the turn and its open tool calls go to `cancelled`. */
  signal?: AbortSignal
  /** Decides each `ask` call. Without it, an `ask` call is denied. */
  approve?: Approver
  /** Fills each form of the turn. Without it, a form gets no values. */
  form?: FormFiller
  /** The turn machine to drive. The default is a new one. */
  turn?: TurnMachine
  /** Gets a span for each request to the model and for each tool run (ADR 0065). */
  tracer?: TurnTracer
}

export interface RetryOptions {
  maxRetries: number
  /** The first wait of the backoff. The wait doubles for each new attempt. */
  baseDelayMs: number
  maxDelayMs: number
}

export interface LoopAgentConfig {
  name: string
  provider: Provider
  model: string
  instructions?: string
  rules?: readonly ContextRule[]
  /** The skill index: the model sees the name and the description of each skill. */
  skills?: readonly SkillEntry[]
  tools?: ToolRouter | readonly Tool[]
  /** Trim long tool outputs. Only used when `tools` is a list. */
  trim?: TrimOptions
  maxTokens?: number
  temperature?: number
  /** The budgets to check before each step and to add the usage to: session, user, and more. */
  budgets?: readonly Budget[]
  /**
   * The price of the model, for the cost of each step. Without it, the runner uses the entry
   * of the model in `MODEL_PRICES` (ADR 0066). Null turns the cost off.
   */
  price?: ModelPrice | null
  /** Rolling summaries of the old turns. */
  summary?: SummaryOptions
  /** Backoff when the provider is rate limited. The default is 2 retries from 1 s to 30 s. */
  retry?: RetryOptions
  /** Waits for a time. Tests replace it. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** Runs turns. The built-in agent is `LoopAgent`. Adapters of other agents implement it too. */
export interface Agent {
  readonly name: string
  run(input: TurnInput, options?: RunOptions): AsyncIterable<AgentEvent>
  /**
   * True when the agent keeps state for one conversation between turns (ADR 0195), as an
   * `AcpAgent` with `keepSession`. A host then uses one agent for each session, and calls
   * `close()` when the session ends.
   */
  readonly perSession?: boolean
  /** Frees what the agent holds (a process, a connection). The host calls it at the end. */
  close?(): void | Promise<void>
}

const DEFAULT_RETRY: RetryOptions = { maxRetries: 2, baseDelayMs: 1000, maxDelayMs: 30_000 }

/** The longest wait of a timer, about 24 days. A longer one ends at once. */
const MAX_TIMER_MS = 2 ** 31 - 1

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError())
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Waits for the promise, or rejects when the signal aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** A reason for the `deny` event: a name of 1 to 256 characters. */
const reasonName = (reason: string | undefined) => reason?.trim().slice(0, 256) || 'user'

const DENIED = {
  policy: 'The policy denies this call.',
  noApprover: 'This call needs an approval, and nobody can approve it.',
  user: (reason: string) => `The user denied this call (${reason}).`,
}

/** One call of the step and what happened to it. */
interface CallState {
  request: ToolCallRequest
  machine: ToolCallMachine
  outcome: ToolOutcome | null
}

/** One step: what the model gave. */
interface StepOutput {
  /** The thinking blocks. A signature ends a block. */
  thinking: { text: string; signature: string | null }[]
  text: string
  calls: ToolCallRequest[]
  finish: FinishReason | null
  error: string | null
}

/** What one attempt of a request has seen. */
interface AttemptState {
  /** The id of the message that the attempt streams. */
  messageId: string
  /** True after the first output. A retry is then not safe. */
  output: boolean
  retryAfter: number | undefined
  used: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }
}

/** Adds the usage of a chunk to the totals of an attempt. */
function addUsed(used: AttemptState['used'], usage: TokenUsage, cost: number): void {
  used.input += usage.inputTokens
  used.output += usage.outputTokens
  used.cacheRead += usage.cacheReadTokens ?? 0
  used.cacheWrite += usage.cacheWriteTokens ?? 0
  used.cost += cost
}

/** Adds a piece of text or a signature to the open thinking block, or opens a new block. */
function addThinking(step: StepOutput, part: { text: string } | { signature: string }): void {
  const open = step.thinking.at(-1)
  if (open && open.signature === null) {
    if ('text' in part) open.text += part.text
    else open.signature = part.signature
  } else {
    step.thinking.push(
      'text' in part ? { text: part.text, signature: null } : { text: '', ...part },
    )
  }
}

/** Applies a chunk that gives no event of its own to the step. */
function recordChunk(chunk: ProviderChunk, step: StepOutput, state: AttemptState): void {
  switch (chunk.type) {
    case 'thinking-delta':
      state.output = true
      addThinking(step, { text: chunk.text })
      break
    case 'thinking-signature':
      state.output = true
      addThinking(step, { signature: chunk.signature })
      break
    case 'finish':
      step.finish = chunk.reason
      break
    case 'error':
      step.error = chunk.message
      state.retryAfter = chunk.retryAfterMs
      break
  }
}

export class TurnRunner {
  readonly turn: TurnMachine
  /** The tool-call machine of each call, by the id of the call. */
  readonly toolCalls = new Map<string, ToolCallMachine>()
  readonly config: LoopAgentConfig
  readonly input: TurnInput
  #options: RunOptions
  #router: ToolRouter
  #calls: CallState[] = []
  #controller = new AbortController()
  #timedOut = false
  #messageCount = 0
  #result: TurnResult

  constructor(config: LoopAgentConfig, input: TurnInput, options: RunOptions = {}) {
    this.config = config
    this.input = input
    this.#options = options
    this.turn = options.turn ?? new TurnMachine()
    const tools = config.tools ?? []
    this.#router =
      tools instanceof ToolRouter
        ? tools
        : new ToolRouter(tools, config.trim ? { trim: config.trim } : {})
    this.#result = {
      state: 'pending',
      finishReason: null,
      error: null,
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsd: 0,
      steps: 0,
      summary: input.summary ?? null,
    }
  }

  get #signal(): AbortSignal {
    return this.#controller.signal
  }

  #turnEvent(event: TurnEventName, ...args: string[]): MachineUpdate {
    this.#check(this.turn, `turn ${this.input.turnId}`, event)
    this.turn.send(event, ...args)
    return { type: 'machine', machine: 'turn', id: this.input.turnId, event, args }
  }

  #callEvent(call: CallState, event: ToolCallEventName, ...args: string[]): MachineUpdate {
    const id = call.request.id
    this.#check(call.machine, `tool call ${id}`, event)
    call.machine.send(event, ...args)
    return { type: 'machine', machine: 'tool-call', id, event, args }
  }

  #check(machine: TurnMachine | ToolCallMachine, name: string, event: string): void {
    if (!machine.can[event])
      throw new Error(`TurnRunner: the ${name} cannot take ${event} in ${machine.state.value}`)
  }

  #nextMessageId(): string {
    this.#messageCount += 1
    return `${this.input.turnId}-m${this.#messageCount}`
  }

  #addMessage(message: ProviderMessage): AgentEvent {
    const id = this.#nextMessageId()
    this.#result.messages.push({ id, message })
    return { type: 'message', id, message }
  }

  #state(): TurnState {
    return TURN_STATES.find(state => state === this.turn.state.value) ?? 'pending'
  }

  #finishResult(): AgentEvent {
    this.#result.state = this.#state()
    return { type: 'done', result: this.#result }
  }

  /** Runs the turn. The last event is `done`, and the generator returns the result. */
  async *run(): AsyncGenerator<AgentEvent, TurnResult> {
    const outer = this.#options.signal
    const onAbort = () => this.#controller.abort(outer?.reason)
    if (outer?.aborted) onAbort()
    outer?.addEventListener('abort', onAbort, { once: true })
    const timeouts = (this.config.budgets ?? []).flatMap(budget =>
      budget.timeoutMs === null ? [] : [budget.timeoutMs],
    )
    const timer =
      timeouts.length > 0
        ? setTimeout(
            () => {
              this.#timedOut = true
              this.#controller.abort()
            },
            Math.min(MAX_TIMER_MS, ...timeouts),
          )
        : undefined
    try {
      yield* this.#loop()
    } catch (error) {
      yield* this.#stop(error)
    } finally {
      clearTimeout(timer)
      outer?.removeEventListener('abort', onAbort)
    }
    const done = this.#finishResult()
    yield done
    return this.#result
  }

  /** The history of the request: the messages that the summary does not cover. */
  async *#startHistory(): AsyncGenerator<AgentEvent, ProviderMessage[]> {
    const { config, input } = this
    if (!config.summary) return input.history.slice(input.summary?.covers ?? 0)
    const compacted = await compactHistory(
      input.history,
      input.summary ?? null,
      config.summary,
      this.#signal,
    )
    if (compacted.changed && compacted.summary) {
      this.#result.summary = compacted.summary
      yield { type: 'summary', summary: compacted.summary }
    }
    return compacted.recent
  }

  /** Counts a new step. Gives the budget limit that is reached, or undefined. */
  #beginStep(): string | undefined {
    const budgets = this.config.budgets ?? []
    const limit = budgets.map(budget => budget.check()).find(Boolean)
    if (limit) return limit
    for (const budget of budgets) budget.addStep()
    this.#result.steps += 1
    return undefined
  }

  /** The assistant message of a step, or null when the step gave no content. */
  #stepMessage(step: StepOutput): ProviderMessage | null {
    // The thinking goes first and unchanged: the API checks its signature in the next request.
    const content: ContentPart[] = step.thinking.flatMap(({ text, signature }) =>
      signature === null ? [] : [{ type: 'thinking' as const, text, signature }],
    )
    if (step.text) content.push({ type: 'text', text: step.text })
    for (const call of step.calls) content.push({ type: 'tool-call', ...call })
    return content.length > 0 ? { role: 'assistant', content } : null
  }

  async *#loop(): AsyncGenerator<AgentEvent> {
    const messages = [...(yield* this.#startHistory())]

    for (;;) {
      const limit = this.#beginStep()
      if (limit) {
        this.#result.error = `The budget is exceeded: ${limit}.`
        yield this.#turnEvent('fail', this.#result.error)
        return
      }

      const step: StepOutput = { thinking: [], text: '', calls: [], finish: null, error: null }
      yield* this.#step(messages, step)
      this.#result.finishReason = step.finish
      if (this.#signal.aborted) throw abortError()

      if (step.error !== null) {
        this.#result.error = step.error
        this.#result.finishReason = 'error'
        yield this.#turnEvent('fail', step.error)
        return
      }
      if (this.turn.can.stream) yield this.#turnEvent('stream')

      const assistant = this.#stepMessage(step)
      if (assistant) {
        messages.push(assistant)
        yield this.#addMessage(assistant)
      }

      if (step.calls.length === 0) {
        yield this.#turnEvent('finish')
        return
      }
      const results = yield* this.#runTools(step.calls)
      const message: ProviderMessage = { role: 'user', content: results }
      messages.push(message)
      yield this.#addMessage(message)
    }
  }

  /** The request to the model for the messages of the turn. */
  #stepRequest(messages: ProviderMessage[]): ProviderRequest {
    const { config } = this
    return buildRequest({
      model: config.model,
      ...(config.instructions === undefined ? {} : { instructions: config.instructions }),
      ...(config.rules ? { rules: config.rules } : {}),
      ...(config.skills ? { skills: config.skills } : {}),
      tools: this.#router.definitions(),
      summary: this.#result.summary?.text ?? null,
      history: messages,
      ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
      ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
    })
  }

  /** One request to the model, with retries on a rate limit before the first output. */
  async *#step(messages: ProviderMessage[], step: StepOutput): AsyncGenerator<AgentEvent> {
    const retry = this.config.retry ?? DEFAULT_RETRY
    const request = this.#stepRequest(messages)
    const messageId = `${this.input.turnId}-m${this.#messageCount + 1}`

    for (let attempt = 1; ; attempt++) {
      step.error = null
      const state: AttemptState = {
        messageId,
        output: false,
        retryAfter: undefined,
        used: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      }
      yield* this.#attempt(request, step, state)
      if (step.error === null || state.output || state.retryAfter === undefined) return
      if (attempt > retry.maxRetries) return
      const backoff = retry.baseDelayMs * 2 ** (attempt - 1)
      const waitMs = Math.min(retry.maxDelayMs, Math.max(state.retryAfter, backoff))
      yield { type: 'retry', attempt, waitMs, message: step.error }
      await (this.config.sleep ?? defaultSleep)(waitMs, this.#signal)
    }
  }

  /** One attempt of a request: streams the chunks inside the span of the request. */
  async *#attempt(
    request: ProviderRequest,
    step: StepOutput,
    state: AttemptState,
  ): AsyncGenerator<AgentEvent> {
    const span = this.#chatSpan()
    try {
      for await (const chunk of this.config.provider.stream(request, { signal: this.#signal })) {
        yield* this.#chunk(chunk, step, state)
      }
      if (step.error !== null) span?.fail(step.error)
    } catch (error) {
      span?.fail(error instanceof Error ? error.message : String(error))
      throw error
    } finally {
      const { used } = state
      span?.setAttributes({
        [GEN_AI.usageInputTokens]: used.input,
        [GEN_AI.usageOutputTokens]: used.output,
        [GEN_AI.usageCacheReadTokens]: used.cacheRead,
        [GEN_AI.usageCacheCreationTokens]: used.cacheWrite,
        [GEN_AI.costUsd]: used.cost,
        ...(step.finish === null ? {} : { [GEN_AI.responseFinishReasons]: [step.finish] }),
      })
      span?.end()
    }
  }

  /** Applies one chunk of the provider stream to the step. */
  *#chunk(chunk: ProviderChunk, step: StepOutput, state: AttemptState): Generator<AgentEvent> {
    switch (chunk.type) {
      case 'text-delta':
        if (this.turn.can.stream) yield this.#turnEvent('stream')
        state.output = true
        step.text += chunk.text
        yield { type: 'text-delta', message: state.messageId, text: chunk.text }
        break
      case 'tool-call': {
        if (this.turn.can.stream) yield this.#turnEvent('stream')
        state.output = true
        const call = { id: chunk.id, name: chunk.name, arguments: chunk.arguments }
        step.calls.push(call)
        yield {
          type: 'tool-call',
          toolCall: call.id,
          name: call.name,
          arguments: call.arguments,
        }
        break
      }
      case 'usage': {
        const { type: _type, ...usage } = chunk
        const event = this.#addUsage(usage)
        addUsed(state.used, usage, event.costUsd)
        yield event
        break
      }
      default:
        recordChunk(chunk, step, state)
    }
  }

  /** The span of one request to the model, or null with no tracer. */
  #chatSpan(): TraceSpan | null {
    const { config } = this
    const tracer = this.#options.tracer
    if (tracer === undefined) return null
    return tracer.startSpan(`${GEN_AI_OPERATIONS.chat} ${config.model}`, {
      kind: 'client',
      attributes: {
        [GEN_AI.operationName]: GEN_AI_OPERATIONS.chat,
        [GEN_AI.providerName]: config.provider.name,
        [GEN_AI.requestModel]: config.model,
        ...(config.maxTokens === undefined ? {} : { [GEN_AI.requestMaxTokens]: config.maxTokens }),
        ...(config.temperature === undefined
          ? {}
          : { [GEN_AI.requestTemperature]: config.temperature }),
        [GEN_AI.agentName]: config.name,
      },
    })
  }

  /** Runs one tool call of the router inside its span. */
  async #runTool(call: CallState): Promise<ToolOutcome> {
    const { request } = call
    const span =
      this.#options.tracer?.startSpan(`${GEN_AI_OPERATIONS.executeTool} ${request.name}`, {
        kind: 'internal',
        attributes: {
          [GEN_AI.operationName]: GEN_AI_OPERATIONS.executeTool,
          [GEN_AI.toolName]: request.name,
          [GEN_AI.toolCallId]: request.id,
          [GEN_AI.toolType]: 'function',
        },
      }) ?? null
    try {
      const outcome = await this.#router.run(request, {
        toolCallId: request.id,
        turnId: this.input.turnId,
        signal: this.#signal,
      })
      if (!outcome.ok) span?.fail(outcome.error)
      return outcome
    } catch (error) {
      span?.fail(error instanceof Error ? error.message : String(error))
      throw error
    } finally {
      span?.end()
    }
  }

  #addUsage(usage: TokenUsage): AgentEvent & { type: 'usage' } {
    const { model, provider } = this.config
    const price =
      this.config.price === undefined
        ? priceOf(
            model,
            Object.hasOwn(HOSTED_MODEL_PRICES, provider.name)
              ? HOSTED_MODEL_PRICES[provider.name]
              : MODEL_PRICES,
          )
        : this.config.price
    const costUsd = price ? costOf(price, usage) : 0
    for (const budget of this.config.budgets ?? []) budget.addUsage(usage, costUsd)
    const total = this.#result.usage
    this.#result.usage = {
      inputTokens: total.inputTokens + usage.inputTokens,
      outputTokens: total.outputTokens + usage.outputTokens,
      cacheReadTokens: total.cacheReadTokens + (usage.cacheReadTokens ?? 0),
      cacheWriteTokens: total.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
    }
    this.#result.costUsd += costUsd
    return { type: 'usage', usage, costUsd }
  }

  /** Decides, runs and ends each call of a step. Gives the tool results for the model. */
  async *#runTools(requests: ToolCallRequest[]): AsyncGenerator<AgentEvent, ContentPart[]> {
    const calls: CallState[] = requests.map(request => {
      const call: CallState = { request, machine: new ToolCallMachine(), outcome: null }
      this.toolCalls.set(request.id, call.machine)
      this.#calls.push(call)
      return call
    })
    for (const call of calls) yield this.#turnEvent('requestTool', call.request.id)

    for (const call of calls) yield* this.#decide(call)

    const running = calls.filter(call => call.outcome === null)
    const outcomes = await untilAborted(
      Promise.all(running.map(call => this.#runTool(call))),
      this.#signal,
    )
    for (const [index, call] of running.entries()) call.outcome = outcomes[index]

    const parts: ContentPart[] = []
    for (const call of calls) parts.push(yield* this.#endCall(call))
    return parts
  }

  /** Ends one call of a step. Gives its tool result for the model. */
  *#endCall(call: CallState): Generator<AgentEvent, ContentPart> {
    const outcome = call.outcome
    if (!outcome) throw new Error(`TurnRunner: the call ${call.request.id} has no outcome`)
    if (call.machine.can.succeed)
      yield outcome.ok
        ? this.#callEvent(call, 'succeed')
        : this.#callEvent(call, 'fail', outcome.error)
    yield this.#turnEvent('receiveToolResult', call.request.id)
    yield { type: 'tool-result', toolCall: call.request.id, outcome }
    return outcome.ok
      ? { type: 'tool-result', id: call.request.id, result: outcome.text }
      : { type: 'tool-result', id: call.request.id, result: outcome.error, isError: true }
  }

  /** Applies the approval policy: `run`, `deny`, or a person decides. */
  async *#decide(call: CallState): AsyncGenerator<AgentEvent> {
    const { request } = call
    const invalid = this.#router.check(request)
    if (invalid !== null) {
      call.outcome = { ok: false, error: invalid }
      yield this.#callEvent(call, 'run')
      return
    }
    const decision = this.#router.approval(request.name, request.arguments)
    const deny = (reason: string, message: string): AgentEvent => {
      call.outcome = { ok: false, error: message }
      return this.#callEvent(call, 'deny', reason)
    }
    if (decision.policy === 'auto') {
      yield this.#callEvent(call, 'run')
      return
    }
    if (decision.policy === 'deny') {
      yield deny('policy', DENIED.policy)
      return
    }
    const approve = this.#options.approve
    if (!approve) {
      yield deny('no-approver', DENIED.noApprover)
      return
    }
    const approval: ApprovalRequest = {
      turnId: this.input.turnId,
      toolCall: request.id,
      name: request.name,
      arguments: request.arguments,
      rule: decision.rule ?? null,
    }
    yield this.#callEvent(call, 'requestApproval')
    yield this.#turnEvent('requestHuman', 'approval')
    yield { type: 'approval', request: approval }
    const answer = await untilAborted(approve(approval, this.#signal), this.#signal)
    yield this.#turnEvent('answerHuman')
    if (answer.approved) {
      yield this.#callEvent(call, 'approve')
      return
    }
    const reason = reasonName(answer.reason)
    yield deny(reason, DENIED.user(reason))
  }

  /** The error message of a turn that did not end by a cancel. */
  #stopMessage(aborted: boolean, error: unknown): string {
    if (this.#timedOut) return 'The turn timed out.'
    if (aborted) return 'The turn was stopped.'
    return error instanceof Error ? error.message : String(error)
  }

  /** Ends the turn after an abort, a timeout or an error. */
  async *#stop(error: unknown): AsyncGenerator<AgentEvent> {
    const aborted = this.#signal.aborted && isAbortError(error)
    const cancelled = this.#signal.aborted && !this.#timedOut
    for (const call of this.#calls)
      if (call.machine.can.cancel) yield this.#callEvent(call, 'cancel')
    if (cancelled) {
      this.#result.finishReason = 'cancelled'
      if (this.turn.can.cancel) yield this.#turnEvent('cancel')
      return
    }
    const message = this.#stopMessage(aborted, error)
    this.#result.error = message
    this.#result.finishReason = 'error'
    if (this.turn.can.fail) yield this.#turnEvent('fail', message)
  }
}

/** Runs one turn of the loop agent. The last event is `done`. */
export function runTurn(
  config: LoopAgentConfig,
  input: TurnInput,
  options: RunOptions = {},
): AsyncGenerator<AgentEvent, TurnResult> {
  return new TurnRunner(config, input, options).run()
}

/** The built-in agent: a loop over a Provider. */
export class LoopAgent implements Agent {
  readonly name: string
  readonly config: LoopAgentConfig

  constructor(config: LoopAgentConfig) {
    this.name = config.name
    this.config = config
  }

  run(input: TurnInput, options: RunOptions = {}): AsyncGenerator<AgentEvent, TurnResult> {
    return runTurn(this.config, input, options)
  }
}

// AgentTurn: the turn state of an agent adapter (ADR 0041). An adapter of a remote agent, an
// agent SDK or a CLI agent does not have the loop of `LoopAgent`, but it must give the same
// events: it drives the turn machine and one tool-call machine for each call (ADR 0003), it
// gives each message of the turn with its id, and the last event is `done` (ADR 0015).
// `runAgentTurn` runs the body of the adapter and adds `done`. It ends the turn when the body
// returns (`finish`), throws (`fail`) or the signal aborts (`cancel`).
import type {
  ContentPart,
  FinishReason,
  JsonObject,
  JsonValue,
  ProviderTool,
  ToolCallEventName,
  TurnEventName,
} from '@foreman-ts/protocol'
import { TURN_STATES } from '@foreman-ts/protocol'
import { ToolCallMachine, TurnMachine } from '@foreman-ts/machines'
import type { ModelPrice, TokenUsage } from './budget'
import { costOf } from './budget'
import type {
  AgentEvent,
  ApprovalRequest,
  FormAnswer,
  FormRequest,
  MachineUpdate,
  RunOptions,
  TurnInput,
  TurnResult,
} from './runner'
import type { Tool, ToolCallRequest, ToolOutcome } from './tools'
import { ToolRouter } from './tools'

export interface AgentTurnConfig {
  /** The Foreman tools that the adapter runs here, with their approval policy. */
  tools?: ToolRouter | readonly Tool[]
  /** The price of the model, for the cost of the usage. */
  price?: ModelPrice
}

/** The result of a call that the remote agent ran. */
export type RemoteOutcome = { ok: true; value: JsonValue } | { ok: false; error: string }

/** The body of an adapter: it gives the events of one turn. */
export type AgentTurnBody = (turn: AgentTurn) => AsyncIterable<AgentEvent>

const DENIED = {
  policy: 'The policy denies this call.',
  noApprover: 'This call needs an approval, and nobody can approve it.',
  user: (reason: string) => `The user denied this call (${reason}).`,
}

const reasonName = (reason: string | undefined) => reason?.trim().slice(0, 256) || 'user'
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const textOf = (value: JsonValue) => (typeof value === 'string' ? value : JSON.stringify(value))

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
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

interface CallState {
  request: ToolCallRequest
  machine: ToolCallMachine
  local: boolean
  outcome: ToolOutcome | null
}

/** The turn state of one run of an adapter. The methods give the events to yield. */
export class AgentTurn {
  readonly input: TurnInput
  readonly turn: TurnMachine
  /** The tool-call machine of each call, by the id of the call. */
  readonly toolCalls = new Map<string, ToolCallMachine>()
  #options: RunOptions
  #router: ToolRouter
  #price: ModelPrice | undefined
  #controller = new AbortController()
  #calls = new Map<string, CallState>()
  #queued: CallState[] = []
  #content: ContentPart[] = []
  #results: ContentPart[] = []
  #messageCount = 0
  #ended = false
  #result: TurnResult

  constructor(input: TurnInput, options: RunOptions = {}, config: AgentTurnConfig = {}) {
    this.input = input
    this.#options = options
    this.turn = options.turn ?? new TurnMachine()
    const tools = config.tools ?? []
    this.#router = tools instanceof ToolRouter ? tools : new ToolRouter(tools)
    this.#price = config.price
    this.#result = {
      state: 'pending',
      finishReason: null,
      error: null,
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsd: 0,
      steps: 1,
      summary: input.summary ?? null,
    }
    const outer = options.signal
    if (outer?.aborted) this.#controller.abort(outer.reason)
    else
      outer?.addEventListener('abort', () => this.#controller.abort(outer.reason), { once: true })
  }

  /** Aborts when the caller stops the turn. Give it to each request of the adapter. */
  get signal(): AbortSignal {
    return this.#controller.signal
  }

  /** True after `finish`, `fail` or `cancel`. */
  get ended(): boolean {
    return this.#ended
  }

  /** The definitions of the Foreman tools, to send to the remote agent. */
  get definitions(): ProviderTool[] {
    return this.#router.definitions()
  }

  /** True when the adapter runs this tool here (a Foreman tool), not the remote agent. */
  isLocalTool(name: string): boolean {
    return this.#router.get(name) !== undefined
  }

  /** The id of the message that the next text goes into. */
  get messageId(): string {
    this.#flushResults()
    return `${this.input.turnId}-m${this.#messageCount + 1}`
  }

  /** Moves the turn to `streaming` with no text, for an agent that works before it writes. */
  start(): AgentEvent[] {
    return this.#ended ? [] : this.#stream()
  }

  /** A piece of the text of the agent. */
  text(text: string): AgentEvent[] {
    if (text === '' || this.#ended) return []
    const events = this.#stream()
    const message = this.messageId
    const last = this.#content.at(-1)
    if (last?.type === 'text') last.text += text
    else this.#content.push({ type: 'text', text })
    events.push({ type: 'text-delta', message, text })
    return events
  }

  /** A thinking block of the agent, with its signature. It goes first in the next message. */
  thinking(text: string, signature: string): AgentEvent[] {
    if (this.#ended) return []
    const events = this.#stream()
    this.#flushResults()
    this.#content.push({ type: 'thinking', text, signature })
    return events
  }

  /**
   * A tool call of the agent. With `local: true`, the adapter runs it here with `runTools`.
   * Without it, the remote agent runs it and the adapter gives the result with `toolResult`.
   * With `defer: true`, the remote call waits: `approveCall` asks a person, and `startCall` or
   * `toolResult` runs it.
   */
  toolCall(
    id: string,
    name: string,
    args: JsonObject,
    options: { local?: boolean; defer?: boolean } = {},
  ): AgentEvent[] {
    if (this.#calls.has(id) || this.#ended) return []
    const events = this.#stream()
    this.#flushResults()
    const request: ToolCallRequest = { id, name, arguments: args }
    const call: CallState = {
      request,
      machine: new ToolCallMachine(),
      local: options.local === true,
      outcome: null,
    }
    this.#calls.set(id, call)
    this.toolCalls.set(id, call.machine)
    this.#content.push({ type: 'tool-call', ...request })
    events.push({ type: 'tool-call', toolCall: id, name, arguments: args })
    if (call.local) {
      this.#queued.push(call)
      return events
    }
    events.push(this.#turnEvent('requestTool', id))
    if (!options.defer) events.push(this.#callEvent(call, 'run'))
    return events
  }

  /** True when the turn has a call with this id. */
  hasCall(id: string): boolean {
    return this.#calls.has(id)
  }

  /** Runs a deferred remote call. */
  startCall(id: string): AgentEvent[] {
    const call = this.#calls.get(id)
    if (!call || this.#ended || !call.machine.can.run) return []
    return [this.#callEvent(call, 'run')]
  }

  /**
   * Asks a person to approve a deferred remote call, with the `approve` function of the run.
   * Gives true when the person approves. A denied call ends with an error result.
   */
  async *approveCall(id: string): AsyncGenerator<AgentEvent, boolean> {
    const call = this.#calls.get(id)
    if (!call || this.#ended || !call.machine.can.requestApproval) return false
    yield* this.#ask(call)
    if (call.outcome === null) return true
    yield* this.#endCall(call, call.outcome)
    return false
  }

  /**
   * Asks a person to fill a form, with the `form` function of the run (ADR 0158). The turn goes
   * to `awaitingHuman` (kind `form`) and back. Without a `form` function, the form gets no
   * values and the turn does not change.
   */
  async *askForm(
    id: string,
    prompt: string,
    schema: JsonObject,
  ): AsyncGenerator<AgentEvent, FormAnswer> {
    const form = this.#options.form
    if (!form || this.#ended) return { submitted: false }
    const properties = schema.properties
    const fields =
      typeof properties === 'object' && properties !== null && !Array.isArray(properties)
        ? Object.keys(properties)
        : []
    const request: FormRequest = { turnId: this.input.turnId, id, prompt, fields, schema }
    yield* this.#stream()
    yield this.#turnEvent('requestHuman', 'form')
    yield { type: 'form', request }
    const answer = await untilAborted(form(request, this.signal), this.signal)
    yield this.#turnEvent('answerHuman')
    return answer
  }

  /** The result of a call that the remote agent ran. */
  toolResult(id: string, outcome: RemoteOutcome): AgentEvent[] {
    const call = this.#calls.get(id)
    if (!call || call.local || call.outcome !== null || this.#ended) return []
    const full: ToolOutcome = outcome.ok
      ? {
          ok: true,
          value: outcome.value,
          text: textOf(outcome.value),
          trimmed: false,
          handle: null,
        }
      : outcome
    return [...this.startCall(id), ...this.#endCall(call, full)]
  }

  /** Decides and runs the local calls (ADR 0016), and gives their results for the model. */
  async *runTools(): AsyncGenerator<AgentEvent, ContentPart[]> {
    const calls = this.#queued
    this.#queued = []
    if (calls.length === 0) return []
    for (const call of calls) yield this.#turnEvent('requestTool', call.request.id)
    for (const call of calls) yield* this.#decide(call)
    const running = calls.filter(call => call.outcome === null)
    const outcomes = await untilAborted(
      Promise.all(
        running.map(call =>
          this.#router.run(call.request, {
            toolCallId: call.request.id,
            turnId: this.input.turnId,
            signal: this.signal,
          }),
        ),
      ),
      this.signal,
    )
    for (const [index, call] of running.entries()) call.outcome = outcomes[index]
    const parts: ContentPart[] = []
    for (const call of calls) {
      const outcome = call.outcome
      if (!outcome) throw new Error(`AgentTurn: the call ${call.request.id} has no outcome`)
      yield* this.#endCall(call, outcome)
      parts.push(this.#resultPart(call.request.id, outcome))
    }
    return parts
  }

  /**
   * Token counts that the agent reported. `costUsd` is the cost that the agent reported; without
   * it, the cost comes from the price of the config, or it is 0.
   */
  usage(usage: TokenUsage, costUsd?: number): AgentEvent[] {
    costUsd ??= this.#price ? costOf(this.#price, usage) : 0
    const total = this.#result.usage
    this.#result.usage = {
      inputTokens: total.inputTokens + usage.inputTokens,
      outputTokens: total.outputTokens + usage.outputTokens,
      cacheReadTokens: total.cacheReadTokens + (usage.cacheReadTokens ?? 0),
      cacheWriteTokens: total.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
    }
    this.#result.costUsd += costUsd
    return [{ type: 'usage', usage, costUsd }]
  }

  /** Ends the turn with success. */
  finish(): AgentEvent[] {
    if (this.#ended) return []
    const events = this.#stream()
    events.push(...this.#flush())
    events.push(...this.#cancelCalls())
    if (this.turn.state.value === 'awaitingTool') events.push(...this.#receivePending())
    events.push(this.#turnEvent('finish'))
    this.#end('stop', null)
    return events
  }

  /** Ends the turn with an error. */
  fail(message: string): AgentEvent[] {
    if (this.#ended) return []
    const events = [...this.#flush(), ...this.#cancelCalls()]
    if (this.turn.can.fail) events.push(this.#turnEvent('fail', message))
    this.#end('error', message)
    return events
  }

  /** Ends the turn because the caller stopped it. */
  cancel(): AgentEvent[] {
    if (this.#ended) return []
    const events = [...this.#flush(), ...this.#cancelCalls()]
    if (this.turn.can.cancel) events.push(this.#turnEvent('cancel'))
    this.#end('cancelled', null)
    return events
  }

  /** The `done` event with the result of the turn. */
  done(): { type: 'done'; result: TurnResult } {
    this.#result.state = TURN_STATES.find(state => state === this.turn.state.value) ?? 'pending'
    return { type: 'done', result: this.#result }
  }

  #end(reason: FinishReason, error: string | null) {
    this.#ended = true
    this.#result.finishReason = reason
    this.#result.error = error
  }

  /** The `receiveToolResult` events of the calls that the turn still waits for. */
  #receivePending(): AgentEvent[] {
    return [...this.#calls.values()]
      .filter(call => this.turn.pendingTools.includes(call.request.id))
      .map(call => this.#turnEvent('receiveToolResult', call.request.id))
  }

  #cancelCalls(): AgentEvent[] {
    const events: AgentEvent[] = []
    for (const call of this.#calls.values())
      if (call.machine.can.cancel) events.push(this.#callEvent(call, 'cancel'))
    return events
  }

  #stream(): AgentEvent[] {
    return this.turn.can.stream ? [this.#turnEvent('stream')] : []
  }

  #endCall(call: CallState, outcome: ToolOutcome): AgentEvent[] {
    call.outcome = outcome
    const events: AgentEvent[] = []
    if (call.machine.can.succeed)
      events.push(
        outcome.ok
          ? this.#callEvent(call, 'succeed')
          : this.#callEvent(call, 'fail', outcome.error),
      )
    this.#flushContent()
    events.push(this.#turnEvent('receiveToolResult', call.request.id))
    events.push({ type: 'tool-result', toolCall: call.request.id, outcome })
    this.#results.push(this.#resultPart(call.request.id, outcome))
    return events
  }

  #resultPart(id: string, outcome: ToolOutcome): ContentPart {
    return outcome.ok
      ? { type: 'tool-result', id, result: outcome.text }
      : { type: 'tool-result', id, result: outcome.error, isError: true }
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
    yield* this.#ask(call)
  }

  /** A person decides the call: `requestApproval`, then `approve` or `deny`. */
  async *#ask(call: CallState): AsyncGenerator<AgentEvent> {
    const { request } = call
    const decision = this.#router.approval(request.name, request.arguments)
    const deny = (reason: string, message: string): AgentEvent => {
      call.outcome = { ok: false, error: message }
      return this.#callEvent(call, 'deny', reason)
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
    const answer = await untilAborted(approve(approval, this.signal), this.signal)
    yield this.#turnEvent('answerHuman')
    if (answer.approved) {
      yield this.#callEvent(call, 'approve')
      return
    }
    const reason = reasonName(answer.reason)
    yield deny(reason, DENIED.user(reason))
  }

  #turnEvent(event: TurnEventName, ...args: string[]): MachineUpdate {
    if (!this.turn.can[event])
      throw new Error(
        `AgentTurn: the turn ${this.input.turnId} cannot take ${event} in ${this.turn.state.value}`,
      )
    this.turn.send(event, ...args)
    return { type: 'machine', machine: 'turn', id: this.input.turnId, event, args }
  }

  #callEvent(call: CallState, event: ToolCallEventName, ...args: string[]): MachineUpdate {
    const id = call.request.id
    if (!call.machine.can[event])
      throw new Error(
        `AgentTurn: the tool call ${id} cannot take ${event} in ${call.machine.state.value}`,
      )
    call.machine.send(event, ...args)
    return { type: 'machine', machine: 'tool-call', id, event, args }
  }

  #addMessage(message: { role: 'user' | 'assistant'; content: ContentPart[] }): AgentEvent {
    this.#messageCount += 1
    const id = `${this.input.turnId}-m${this.#messageCount}`
    this.#result.messages.push({ id, message })
    return { type: 'message', id, message }
  }

  #pending: AgentEvent[] = []

  /** Keeps the assistant message; `#flush` gives its event. */
  #flushContent() {
    if (this.#content.length === 0) return
    this.#pending.push(this.#addMessage({ role: 'assistant', content: this.#content }))
    this.#content = []
  }

  /** Keeps the message of the tool results; new output after it is a new step. */
  #flushResults() {
    if (this.#results.length === 0) return
    this.#pending.push(this.#addMessage({ role: 'user', content: this.#results }))
    this.#results = []
    this.#result.steps += 1
  }

  /** Keeps the open messages, and gives the message events that wait. */
  #flush(): AgentEvent[] {
    this.#flushContent()
    if (this.#results.length > 0) {
      this.#pending.push(this.#addMessage({ role: 'user', content: this.#results }))
      this.#results = []
    }
    return this.#takePending()
  }

  #takePending(): AgentEvent[] {
    const pending = this.#pending
    this.#pending = []
    return pending
  }

  /** The message events that wait. `runAgentTurn` gives them after each event of the body. */
  takeMessages(): AgentEvent[] {
    return this.#takePending()
  }
}

const ABORTED = Symbol('aborted')

/**
 * Runs the body of an adapter as one turn. The last event is `done`. When the body returns,
 * the turn finishes. When it throws, the turn fails with the message of the error. When the
 * signal aborts, the turn is cancelled at once, also when the body waits.
 */
export async function* runAgentTurn(
  input: TurnInput,
  options: RunOptions,
  config: AgentTurnConfig,
  body: AgentTurnBody,
): AsyncGenerator<AgentEvent, TurnResult> {
  const turn = new AgentTurn(input, options, config)
  const signal = turn.signal
  if (signal.aborted) {
    yield* turn.cancel()
    const done = turn.done()
    yield done
    return done.result
  }
  const aborted = new Promise<typeof ABORTED>(resolve =>
    signal.addEventListener('abort', () => resolve(ABORTED), { once: true }),
  )
  const iterator = body(turn)[Symbol.asyncIterator]()
  let open = true
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted])
      if (next === ABORTED) {
        open = false
        void iterator.return?.().catch(() => undefined)
        break
      }
      yield* turn.takeMessages()
      if (next.done) {
        open = false
        break
      }
      yield next.value
      yield* turn.takeMessages()
    }
    if (signal.aborted) yield* turn.cancel()
    else yield* turn.finish()
  } catch (error) {
    open = false
    if (signal.aborted) yield* turn.cancel()
    else yield* turn.fail(messageOf(error))
  } finally {
    // The caller stopped reading: the body closes its connection or its process.
    if (open) await iterator.return?.()
  }
  const done = turn.done()
  yield done
  return done.result
}

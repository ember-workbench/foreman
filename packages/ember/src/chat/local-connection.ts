// The browser-only connection of decision 4 (ADR 0075, ADR 0143, ADR 0183). It runs core
// `Agent`s in the page, and gives the chat the same session events and resources that the Node
// server sends over Dovetail: multi-agent turns, branches (edit and regenerate), every message
// part, approvals and form steps. It keeps no state on a server, so a new page starts a new
// session.
import { storedMessage } from '@foreman-ts/core'
import type { Agent, AgentEvent, ApprovalAnswer, FormAnswer } from '@foreman-ts/core'
import type { ChatAttachment, ChatCommand, ChatConnection, ChatSink } from './connection.ts'
import type { JsonValue, MessagePart, ProviderMessage, TurnMode } from '@foreman-ts/protocol'

export interface LocalConnectionOptions {
  /** The id of the session. */
  session: string
  /** The id of the agent that answers when a command names no agent. */
  agent: string
  /** The id of the user. */
  user: string
  /**
   * Gives the agent `agentId` for a new answer. `text` is the last user text of the path. The
   * connection calls it once for each agent turn.
   */
  agentFor: (text: string, agentId: string) => Agent
  /** The time of the resources and the events. Default: the system clock. */
  clock?: () => Date
}

/** The agent turns of one message, one after the other. */
interface Run {
  abort: AbortController
  done: Promise<void>
}

/** A turn of the page: its parent and its provider messages, for the history of a path. */
interface LocalTurn {
  parent: string | null
  messages: ProviderMessage[]
}

type CommandOf<T extends ChatCommand['type']> = Extract<ChatCommand, { type: T }>

type TurnEnd = 'done' | 'error' | 'cancelled'

/** The state of one run of an agent turn. */
interface AgentRun {
  agent: string
  turn: string
  usage: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
  }
  costUsd: number
  end: TurnEnd | null
  callId: (id: string) => string
}

/** The arguments of `#ask`. */
interface AskStep<T> {
  id: string
  signal: AbortSignal
  attributes: { kind: string; prompt: string; options: string[] }
  to: { turn: string; toolCall: string | null }
  answerOf: (answer: JsonValue) => T
}

/** The attributes of a tool call resource that a tool outcome gives. */
function outcomeAttributes(outcome: Extract<AgentEvent, { type: 'tool-result' }>['outcome']) {
  return outcome.ok
    ? {
        result: outcome.trimmed ? outcome.text : outcome.value,
        trimmed: outcome.trimmed,
        outputHandle: outcome.handle,
      }
    : { result: null, error: outcome.error }
}

/** The end of a turn that each machine event of the turn gives. */
const TURN_END_OF: Partial<Record<string, TurnEnd>> = {
  finish: 'done',
  fail: 'error',
  cancel: 'cancelled',
}

const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const textOf = (message: ProviderMessage) =>
  message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('')

/** The text of the last user message, or '' when there is none. */
function lastUserText(history: readonly ProviderMessage[]): string {
  const last = [...history].reverse().find(message => message.role === 'user')
  return last ? textOf(last) : ''
}

/** The same rule as the Node server: these answers approve, each other answer denies. */
const approves = (answer: JsonValue) =>
  answer === true || answer === 'approve' || answer === 'approved'

/** A denial carries the answer as its reason (a name, as `not-now`), or `denied`. */
function approvalOf(answer: JsonValue): ApprovalAnswer {
  if (approves(answer)) return { approved: true }
  return { approved: false, reason: typeof answer === 'string' ? answer : 'denied' }
}

/** A JSON object is the values of a form. Each other answer means that the person did not submit. */
function formOf(answer: JsonValue): FormAnswer {
  return typeof answer === 'object' && answer !== null && !Array.isArray(answer)
    ? { submitted: true, values: answer }
    : { submitted: false }
}

const fileParts = (attachments: readonly ChatAttachment[]): MessagePart[] =>
  attachments.map(({ name, mediaType, url }) => ({ type: 'file', name, mediaType, url }))

/** A `ChatConnection` that runs the agents in the page. */
export class LocalConnection implements ChatConnection {
  readonly #options: LocalConnectionOptions
  readonly #sinks = new Set<ChatSink>()
  /** The open human steps: approvals and forms, by the id of the approval resource. */
  readonly #answers = new Map<string, (answer: JsonValue) => void>()
  readonly #turns = new Map<string, LocalTurn>()
  #seq = 0
  #ids = 0
  #mode: TurnMode = 'strict'
  #lastAnswer = ''
  #run: Run | null = null

  constructor(options: LocalConnectionOptions) {
    this.#options = options
  }

  connect(sink: ChatSink): () => void {
    this.#sinks.add(sink)
    sink.online(true)
    return () => this.#sinks.delete(sink)
  }

  async send(command: ChatCommand): Promise<void> {
    switch (command.type) {
      case 'message':
      case 'edit':
        this.#userMessage(command)
        return
      case 'regenerate':
        this.#idle()
        this.#submit(command.parent, [command.agent])
        return
      case 'mode':
        this.#changeMode(command.mode)
        return
      case 'stop':
        this.#run?.abort.abort()
        return
      case 'answer':
        this.#answer(command)
        return
      default:
        throw new Error(`The demo cannot do “${command.type}”. The Node server can.`)
    }
  }

  /** Makes the user turn of a message or of an edit, and gives the turn to the agents. */
  #userMessage(command: CommandOf<'message' | 'edit'>): void {
    this.#idle()
    const files = command.type === 'message' ? fileParts(command.attachments) : []
    const user = this.#userTurn(command.parent, command.text, files)
    this.#submit(user, command.agents, command.mode)
  }

  #changeMode(mode: TurnMode): void {
    if (this.#run !== null) throw new Error('The mode can change only when the session is idle.')
    this.#setMode(mode)
  }

  /** Closes a human step, and gives its answer to the run that waits. */
  #answer(command: CommandOf<'answer'>): void {
    const resolve = this.#answers.get(command.approval)
    if (resolve === undefined) throw new Error('This step has no open question.')
    this.#answers.delete(command.approval)
    this.#resource({
      type: 'approval',
      id: command.approval,
      attributes: { state: 'answered', answer: command.answer },
    })
    resolve(command.answer)
  }

  /** Resolves when the agent turns of the current message end. */
  settled(): Promise<void> {
    return this.#run?.done ?? Promise.resolve()
  }

  /** The text of the last answer of an agent. */
  get lastAnswer(): string {
    return this.#lastAnswer
  }

  #idle(): void {
    if (this.#run !== null) throw new Error('The agent holds the turn. Wait or stop it.')
  }

  #id(kind: string): string {
    this.#ids += 1
    return `${kind}-${this.#ids}`
  }

  #now(): string {
    return (this.#options.clock?.() ?? new Date()).toISOString()
  }

  #event(event: Record<string, unknown>): void {
    const full = {
      v: 1,
      session: this.#options.session,
      seq: this.#seq++,
      at: this.#now(),
      ...event,
    }
    for (const sink of this.#sinks) sink.event(full)
  }

  #resource(resource: Record<string, unknown>): void {
    for (const sink of this.#sinks) sink.resource(resource)
  }

  #session(event: string, args: JsonValue[] = []): void {
    this.#event({ type: 'machine', machine: 'session', id: this.#options.session, event, args })
  }

  #setMode(mode: TurnMode): void {
    this.#mode = mode
    this.#session('setMode', [mode])
  }

  #turn(id: string, attributes: Record<string, unknown>): void {
    const parent = this.#turns.get(id)?.parent ?? null
    this.#resource({
      type: 'turn',
      id,
      attributes: { humanKind: null, createdAt: this.#now(), ...attributes },
      relationships: {
        session: { data: { type: 'session', id: this.#options.session } },
        parent: { data: parent === null ? null : { type: 'turn', id: parent } },
      },
    })
  }

  #message(id: string, turn: string, role: string, parts: MessagePart[]): void {
    this.#resource({
      type: 'message',
      id,
      attributes: { role, parts, createdAt: this.#now() },
      relationships: { turn: { data: { type: 'turn', id: turn } } },
    })
  }

  /** The provider messages of the path that ends at `turn`, the oldest first. */
  #history(turn: string | null): ProviderMessage[] {
    let history: ProviderMessage[] = []
    for (let at = turn; at !== null;) {
      const local = this.#turns.get(at)
      if (local === undefined) break
      history = [...local.messages, ...history]
      at = local.parent
    }
    return history
  }

  #userTurn(parent: string | null, text: string, files: MessagePart[]): string {
    const id = this.#id('turn')
    this.#turns.set(id, { parent, messages: [{ role: 'user', content: [{ type: 'text', text }] }] })
    this.#turn(id, {
      state: 'done',
      author: 'user',
      authorId: this.#options.user,
      usage: ZERO_USAGE,
      costUsd: 0,
    })
    this.#message(`${id}-m`, id, 'user', [{ type: 'text', text }, ...files])
    return id
  }

  /** Gives the turn to the agents, in order. Each agent turn has the turn before it as parent. */
  #submit(parent: string | null, agents: readonly string[], mode?: TurnMode): void {
    const queue = agents.length > 0 ? [...agents] : [this.#options.agent]
    if (mode !== undefined && mode !== this.#mode) this.#setMode(mode)
    this.#session('submit', [queue])
    const abort = new AbortController()
    const run: Run = { abort, done: Promise.resolve() }
    this.#run = run
    run.done = this.#runAll(parent, queue, abort.signal).finally(() => {
      this.#run = null
    })
  }

  async #runAll(parent: string | null, queue: string[], signal: AbortSignal): Promise<void> {
    let previous = parent
    for (const agent of queue) {
      const turn = this.#id('turn')
      this.#turns.set(turn, { parent: previous, messages: [] })
      const end = await this.#runAgent(agent, turn, signal)
      if (end === 'cancelled') {
        this.#session('stop')
        return
      }
      this.#session('agentDone')
      this.#event({
        type: 'notification',
        kind: end === 'done' ? 'run-done' : 'error',
        title: end === 'done' ? 'The answer is done.' : 'The turn failed.',
        turn,
      })
      previous = turn
    }
  }

  async #runAgent(agent: string, turn: string, signal: AbortSignal): Promise<TurnEnd> {
    const history = this.#history(this.#turns.get(turn)?.parent ?? null)
    const run: AgentRun = {
      agent,
      turn,
      usage: { ...ZERO_USAGE },
      costUsd: 0,
      end: null,
      callId: id => `${turn}-${id}`,
    }
    this.#turn(turn, {
      state: 'pending',
      author: 'agent',
      authorId: agent,
      usage: ZERO_USAGE,
      costUsd: 0,
    })
    try {
      const events = this.#options
        .agentFor(lastUserText(history), agent)
        .run({ turnId: turn, history }, { signal, ...this.#humanSteps(turn, run.callId) })
      for await (const event of events) this.#follow(event, run)
    } catch (error) {
      if (run.end === null) run.end = this.#broken(turn, error, signal.aborted)
    }
    return run.end ?? 'error'
  }

  /** Ends a turn whose agent threw an error: a stop, or a failure with the message. */
  #broken(turn: string, error: unknown, stopped: boolean): TurnEnd {
    this.#event({
      type: 'machine',
      machine: 'turn',
      id: turn,
      event: stopped ? 'cancel' : 'fail',
      args: stopped ? [] : [messageOf(error)],
    })
    return stopped ? 'cancelled' : 'error'
  }

  /** The two callbacks that ask a person: the approval of a tool call and a form. */
  #humanSteps(turn: string, callId: (id: string) => string) {
    return {
      approve: (request: { name: string; toolCall: string }, stepSignal: AbortSignal) =>
        this.#ask({
          id: `approval-${callId(request.toolCall)}`,
          signal: stepSignal,
          attributes: { kind: 'approval', prompt: `Run ${request.name}?`, options: [] },
          to: { turn, toolCall: callId(request.toolCall) },
          answerOf: approvalOf,
        }),
      form: (request: { id: string; prompt: string; fields: string[] }, stepSignal: AbortSignal) =>
        this.#ask({
          id: `form-${callId(request.id)}`,
          signal: stepSignal,
          attributes: { kind: 'form', prompt: request.prompt, options: request.fields },
          to: { turn, toolCall: null },
          answerOf: formOf,
        }),
    }
  }

  /** Follows one event of the agent: the end of the turn, the usage, or a thing to show. */
  #follow(event: AgentEvent, run: AgentRun): void {
    if (event.type === 'machine' && event.machine === 'turn') {
      const { event: name } = event
      if (typeof name === 'string' && Object.hasOwn(TURN_END_OF, name)) {
        run.end = TURN_END_OF[name] ?? run.end
      }
    }
    if (event.type === 'usage') this.#addUsage(event, run)
    else this.#apply(event, run.turn, run.callId)
  }

  /** Adds the usage of one model call to the turn. */
  #addUsage(event: Extract<AgentEvent, { type: 'usage' }>, run: AgentRun): void {
    const { usage } = run
    usage.inputTokens += event.usage.inputTokens
    usage.outputTokens += event.usage.outputTokens
    usage.cacheReadTokens += event.usage.cacheReadTokens ?? 0
    usage.cacheWriteTokens += event.usage.cacheWriteTokens ?? 0
    run.costUsd += event.costUsd
    this.#turn(run.turn, {
      author: 'agent',
      authorId: run.agent,
      usage: { ...usage },
      costUsd: run.costUsd,
    })
  }

  /** Makes the approval resource of a human step, and waits for the answer of the person. */
  #ask<T>(step: AskStep<T>): Promise<T> {
    const { id, signal, attributes, to, answerOf } = step
    return new Promise<T>(resolve => {
      this.#answers.set(id, answer => resolve(answerOf(answer)))
      // The run stops waiting at once on an abort (AgentTurn), so only the entry must go.
      signal.addEventListener('abort', () => this.#answers.delete(id), { once: true })
      this.#resource({
        type: 'approval',
        id,
        attributes: { ...attributes, state: 'pending' },
        relationships: {
          turn: { data: { type: 'turn', id: to.turn } },
          toolCall: { data: to.toolCall === null ? null : { type: 'tool-call', id: to.toolCall } },
        },
      })
    })
  }

  #apply(event: AgentEvent, turn: string, callId: (id: string) => string): void {
    switch (event.type) {
      case 'machine':
        this.#applyMachine(event, turn, callId)
        return
      case 'tool-call':
        this.#toolCall(callId(event.toolCall), turn, {
          name: event.name,
          arguments: event.arguments,
        })
        return
      case 'tool-result':
        this.#toolCall(callId(event.toolCall), turn, outcomeAttributes(event.outcome))
        return
      case 'text-delta':
        this.#event({ type: 'token.delta', turn, message: event.message, text: event.text })
        return
      case 'message': {
        this.#turns.get(turn)?.messages.push(event.message)
        if (event.message.role === 'assistant') this.#lastAnswer = textOf(event.message)
        const { role, parts } = storedMessage(event.message, callId)
        this.#message(event.id, turn, role, parts)
        return
      }
      default:
        return
    }
  }

  #toolCall(id: string, turn: string, attributes: Record<string, unknown>): void {
    this.#resource({
      type: 'tool-call',
      id,
      attributes,
      relationships: { turn: { data: { type: 'turn', id: turn } } },
    })
  }

  /** Gives a machine event of the agent to the session. Tool call ids get the turn prefix. */
  #applyMachine(
    event: Extract<AgentEvent, { type: 'machine' }>,
    turn: string,
    callId: (id: string) => string,
  ): void {
    if (event.machine !== 'turn') {
      this.#event({
        type: 'machine',
        machine: 'tool-call',
        id: callId(event.id),
        event: event.event,
        args: event.args,
      })
      return
    }
    const toolArgs = event.event === 'requestTool' || event.event === 'receiveToolResult'
    const args = toolArgs ? event.args.map(arg => callId(String(arg))) : event.args
    this.#event({ type: 'machine', machine: 'turn', id: turn, event: event.event, args })
  }
}

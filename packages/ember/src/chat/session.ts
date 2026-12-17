// The client copy of one session (ADR 0031). It keeps the machines of the session, of each
// turn and of each tool call (ADR 0003), and the data of the turns, messages, tool calls and
// approvals. The server is the authority: the session applies the events and the resources
// that the connection gives, and sends the commands of the user to the connection.
import { tracked } from '@glimmer/tracking'
import { registerDestructor } from '@ember/destroyable'
import {
  SessionMachine,
  ToolCallMachine,
  TurnMachine,
  applyMachineEvent,
} from '@foreman-ts/machines'
import { parseEvent } from '@foreman-ts/protocol'
import type {
  HumanKind,
  JsonObject,
  JsonValue,
  MessagePart,
  MachineEvent,
  NotificationEvent,
  NotificationKind,
  ParseError,
  PresenceMember,
  SessionEvent,
  SessionSkills,
  SessionState,
  ToolCallState,
  TurnMode,
  TurnState,
  Usage,
} from '@foreman-ts/protocol'
import type { ChatAttachment, ChatCommand, ChatConnection, ChatSink } from './connection.ts'
import { ApprovalMachine, ComposerMachine, OutboxMachine, OutboxStates } from './machines.ts'
import type { QueuedMessage } from './machines.ts'
import { agentsFor } from './modes.ts'
import { branchOf, visiblePath } from './tree.ts'
import type { Branch } from './tree.ts'

/**
 * How an agent looks in the thread: a name, an avatar and an accent color. A livery persona
 * (`@foreman-ts/livery`) has these fields too, so it fits here with no change.
 */
export interface ChatPersona {
  name: string
  /** The URL of the avatar image. */
  avatar?: string
  /** A CSS color for the accent of the turns of the agent. */
  accent?: string
}

/** An agent that can answer in the session. */
export interface ChatAgent {
  id: string
  name: string
  /** A short text about the agent, for the agent picker. */
  description?: string
  persona?: ChatPersona
}

/** A skill of the session (decision 17). */
export interface ChatSkill {
  id: string
  name: string
  description: string
  /** An admin pinned the skill. The user cannot turn it off. */
  pinned: boolean
  enabled: boolean
  /** A rule trigger turned the skill on for the current message. */
  triggered?: boolean
}

/** The user of this client. */
export interface ChatUser {
  id: string
  name: string
}

/** A notification of the session (ADR 0010): a run is done, an approval waits, an error. */
export interface ChatNotice {
  kind: NotificationKind
  title: string
  turn?: string
  toolCall?: string
}

/** A tool that runs in this client. It gets the arguments and gives the result. */
export type ClientTool = (args: JsonObject) => JsonValue | Promise<JsonValue>

export interface ChatSessionOptions {
  /** The id of the session. */
  id: string
  user: ChatUser
  connection: ChatConnection
  /** The agents that can answer. */
  agents?: ChatAgent[]
  /** The agents that answer the next message, in order. The default is the first agent. */
  selected?: string[]
  skills?: ChatSkill[]
  /** The tools that run in this client, by name. */
  tools?: Record<string, ClientTool>
}

/** Puts a machine in the state that a resource gives, when it is in another state. */
function restore(
  machine: { state: { value: string }; restore(snapshot: { configuration: string[] }): unknown },
  state: string,
): void {
  if (machine.state.value !== state) machine.restore({ configuration: [state] })
}

/**
 * Sets context fields of a machine with no event. A plain write does not make the state dirty,
 * so Ember would not render it (ADR 0030). `restore` with the same configuration and the new
 * context does, and it runs no action.
 */
function setContext(
  machine: {
    snapshot(): { configuration: string[]; context?: Record<string, unknown> }
    restore(snapshot: { configuration: string[]; context?: Record<string, unknown> }): unknown
  },
  fields: Record<string, unknown>,
): void {
  const snapshot = machine.snapshot()
  machine.restore({ ...snapshot, context: { ...snapshot.context, ...fields } })
}

/** The machine events that end a turn and a tool call (ADR 0144). */
const TURN_ENDS: ReadonlySet<string> = new Set(['finish', 'fail', 'cancel'])
const CALL_ENDS: ReadonlySet<string> = new Set(['succeed', 'fail', 'deny', 'cancel'])

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The id of a to-one relationship of a resource, or null. */
function related(resource: Record<string, unknown>, name: string): string | null {
  const relationships = resource['relationships']
  if (!isObject(relationships)) return null
  const relationship = relationships[name]
  if (!isObject(relationship) || !isObject(relationship['data'])) return null
  const id = relationship['data']['id']
  return typeof id === 'string' ? id : null
}

/** One message of a turn. */
export class ChatMessage {
  readonly id: string
  readonly role: 'user' | 'assistant' | 'system' | 'tool'
  @tracked parts: readonly MessagePart[] = []

  constructor(id: string, role: ChatMessage['role']) {
    this.id = id
    this.role = role
  }

  /** Adds streamed text to the last text part, or adds a text part. */
  appendText(text: string): void {
    const last = this.parts.at(-1)
    this.parts =
      last?.type === 'text'
        ? [...this.parts.slice(0, -1), { type: 'text', text: last.text + text }]
        : [...this.parts, { type: 'text', text }]
  }

  /** The text of all the text parts. */
  get text(): string {
    return this.parts.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('')
  }
}

/** One tool call, with its machine. */
export class ChatToolCall {
  readonly machine = new ToolCallMachine().start()
  @tracked name = ''
  @tracked arguments: JsonObject = {}
  @tracked result: JsonValue = null
  /** True when the server cut the output. `outputHandle` fetches all of it. */
  @tracked trimmed = false
  @tracked outputHandle: string | null = null
  /** The `at` time of the `run` or `approve` event (or the first event), or null. */
  @tracked startedAt: string | null = null
  /** The `at` time of the event that ended the call, or null. */
  @tracked endedAt: string | null = null

  readonly id: string
  turnId: string | null

  constructor(id: string, turnId: string | null) {
    this.id = id
    this.turnId = turnId
  }

  get state(): ToolCallState {
    return this.machine.state.value as ToolCallState
  }

  /** Why the call failed or was denied, or null. */
  get reason(): string | null {
    void this.machine.state
    return this.machine.reason
  }
}

/** One human-in-the-loop step: an approval, a form or a choice. */
export class ChatApproval {
  readonly machine = new ApprovalMachine().start()
  @tracked kind: HumanKind = 'approval'
  @tracked prompt = ''
  /** The choices of a `choice` step, or the fields of a `form` step. */
  @tracked options: readonly string[] = []
  @tracked turnId: string | null = null
  @tracked toolCallId: string | null = null

  readonly id: string

  constructor(id: string) {
    this.id = id
  }

  get state(): string {
    return this.machine.state.value
  }

  /** The message of the last failure to send the answer, or null. */
  get error(): string | null {
    void this.machine.state
    return this.machine.error
  }
}

/** One turn, with its machine, its messages, its tool calls and its human steps. */
export class ChatTurn {
  readonly machine = new TurnMachine().start()
  @tracked parentId: string | null = null
  @tracked author: 'user' | 'agent' = 'agent'
  @tracked authorId = ''
  @tracked messages: readonly ChatMessage[] = []
  @tracked toolCalls: readonly ChatToolCall[] = []
  @tracked approvals: readonly ChatApproval[] = []
  @tracked usage: Usage | null = null
  @tracked costUsd: number | null = null
  /**
   * The time that the turn left `pending`: `turn.startedAt` of the resource, else the `at` time
   * of the first event of the turn. Null before it starts.
   */
  @tracked startedAt: string | null = null
  /** The time of the final state: `turn.endedAt`, else the `at` time of the event. */
  @tracked endedAt: string | null = null
  /** The `at` time of the first `token.delta` of the turn, or null. */
  @tracked firstTokenAt: string | null = null

  readonly id: string

  constructor(id: string) {
    this.id = id
  }

  get state(): TurnState {
    return this.machine.state.value as TurnState
  }

  /** The kind of the human step, in the `awaitingHuman` state. */
  get humanKind(): HumanKind | null {
    void this.machine.state
    return this.machine.humanKind
  }

  /** The message of the failure, in the `error` state. */
  get error(): string | null {
    void this.machine.state
    return this.machine.error
  }

  /** The message with this id. A new one when the turn does not have it. */
  message(id: string, role: ChatMessage['role']): ChatMessage {
    let message = this.messages.find(candidate => candidate.id === id)
    if (message === undefined) {
      message = new ChatMessage(id, role)
      this.messages = [...this.messages, message]
    }
    return message
  }

  /** The text of all the messages. */
  get text(): string {
    return this.messages.map(message => message.text).join('\n\n')
  }

  stop(): void {
    this.machine.stop()
    for (const call of this.toolCalls) call.machine.stop()
    for (const approval of this.approvals) approval.machine.stop()
  }
}

/** The client copy of one session. */
export class ChatSession {
  readonly id: string
  readonly user: ChatUser
  readonly machine = new SessionMachine().start()
  readonly outbox = new OutboxMachine().start()
  readonly composer = new ComposerMachine().start()

  @tracked turns: readonly ChatTurn[] = []
  /** The chosen branch at each parent (null is the root). */
  @tracked chosen: ReadonlyMap<string | null, string> = new Map()
  /** The people and the agents in the session (Dovetail presence). */
  @tracked members: readonly PresenceMember[] = []
  @tracked agents: readonly ChatAgent[]
  @tracked selected: readonly string[]
  @tracked skills: readonly ChatSkill[]
  /** The events that `parseEvent` refused. */
  @tracked refused: readonly ParseError[] = []
  /** The last error of the stream, or null. */
  @tracked streamError: { code: string; message: string } | null = null
  /** The text in the composer. */
  @tracked draft = ''
  /** The message of the last command that the server refused, or null. */
  @tracked commandError: string | null = null
  /** The skill names that the session turns on and off for itself (`session.skills`). */
  @tracked sessionSkills: SessionSkills = { enabled: [], disabled: [] }
  /** The token totals of the session (`session.usage`), or null before the server gives them. */
  @tracked usage: Usage | null = null
  /** The cost of the session in US dollars (`session.costUsd`), or null. */
  @tracked costUsd: number | null = null

  readonly #connection: ChatConnection
  readonly #tools: Record<string, ClientTool>
  readonly #toolCalls = new Map<string, ChatToolCall>()
  readonly #approvals = new Map<string, ChatApproval>()
  readonly #listeners = new Set<(notice: ChatNotice) => void>()
  #disconnect: (() => void) | null = null
  #queued = 0

  constructor(options: ChatSessionOptions) {
    this.id = options.id
    this.user = options.user
    this.#connection = options.connection
    this.#tools = options.tools ?? {}
    this.agents = options.agents ?? []
    this.selected = options.selected ?? this.agents.slice(0, 1).map(agent => agent.id)
    this.skills = options.skills ?? []
  }

  /** A started session that stops when `owner` (a component or a service) is destroyed. */
  static for(owner: object, options: ChatSessionOptions): ChatSession {
    const session = new ChatSession(options).start()
    registerDestructor(owner, () => session.stop())
    return session
  }

  /** Connects to the session. */
  start(): this {
    if (this.#disconnect !== null) return this
    const sink: ChatSink = {
      event: raw => this.receive(raw),
      resource: raw => this.upsert(raw),
      online: open => this.#online(open),
    }
    this.#disconnect = this.#connection.connect(sink)
    return this
  }

  /** Disconnects, and stops each machine. */
  stop(): void {
    this.#disconnect?.()
    this.#disconnect = null
    this.machine.stop()
    this.outbox.stop()
    this.composer.stop()
    for (const turn of this.turns) turn.stop()
  }

  // ---- the state that the components read ----

  get state(): SessionState {
    return this.machine.state.value as SessionState
  }

  get mode(): TurnMode {
    void this.machine.state
    return this.machine.mode
  }

  /** The id of the user or agent that holds the turn, or null. */
  get holder(): string | null {
    void this.machine.state
    return this.machine.holder
  }

  /** The agent that gets the turn in the `handoff` state, or null. */
  get handoffTo(): string | null {
    void this.machine.state
    return this.machine.handoffTo
  }

  /** The agents that answer the current message, in order. The first one holds the turn. */
  get queue(): readonly string[] {
    void this.machine.state
    return this.machine.queue
  }

  /** The messages in the offline queue. */
  get queued(): readonly QueuedMessage[] {
    void this.outbox.state
    return this.outbox.queue
  }

  /** True while the connection is closed. */
  get isOffline(): boolean {
    return this.outbox.matches(OutboxStates.Offline)
  }

  /** The id of the user turn that the composer edits, or null. */
  get editOf(): string | null {
    void this.composer.state
    return this.composer.editOf
  }

  /** True while an agent holds the turn. The composer locks, and stop is possible. */
  get agentsHoldTurn(): boolean {
    return this.state === 'agentTurn' || this.state === 'handoff'
  }

  /** The turns of the visible path, from the first one. */
  get path(): ChatTurn[] {
    const ids = visiblePath(this.#nodes, this.chosen)
    return ids.flatMap(id => this.turns.filter(turn => turn.id === id))
  }

  /** The last turn of the visible path, or null. */
  get lastTurn(): ChatTurn | null {
    return this.path.at(-1) ?? null
  }

  /** The branches at the place of a turn: the turns with the same parent. */
  branchOf(turn: ChatTurn): Branch | null {
    return branchOf(this.#nodes, turn.id)
  }

  /** The name of the author of a turn: the agent, the member, or the user. */
  personaOf(turn: ChatTurn): ChatPersona {
    if (turn.author === 'agent') return this.agentPersona(turn.authorId)
    if (turn.authorId === this.user.id) return { name: this.user.name }
    const member = this.members.find(candidate => candidate.id === turn.authorId)
    return { name: member?.name ?? turn.authorId }
  }

  /** The persona of an agent. With no persona, the name of the agent. */
  agentPersona(id: string): ChatPersona {
    const agent = this.agents.find(candidate => candidate.id === id)
    return agent?.persona ?? { name: agent?.name ?? id }
  }

  /** The name of a member or an agent. */
  nameOf(id: string): string {
    if (id === this.user.id) return this.user.name
    const member = this.members.find(candidate => candidate.id === id)
    if (member?.name !== undefined) return member.name
    return this.agentPersona(id).name
  }

  toolCall(id: string): ChatToolCall | undefined {
    return this.#toolCalls.get(id)
  }

  approval(id: string): ChatApproval | undefined {
    return this.#approvals.get(id)
  }

  get #nodes() {
    return this.turns.map(turn => ({ id: turn.id, parent: turn.parentId }))
  }

  // ---- the feed ----

  /**
   * Checks a session event with `parseEvent` and applies it. An event that is not valid, or
   * that is for another session, goes in `refused`.
   */
  receive(raw: unknown): void {
    const result = parseEvent(raw, { from: 'server' })
    if (!result.ok) {
      this.refused = [...this.refused, result.error]
      return
    }
    if (result.event.session !== this.id) {
      const message = `is for the session ${result.event.session}, not ${this.id}`
      this.refused = [...this.refused, { code: 'invalid-event', path: 'session', message }]
      return
    }
    this.#apply(result.event)
  }

  #apply(event: SessionEvent): void {
    switch (event.type) {
      case 'token.delta': {
        const turn = this.#turn(event.turn)
        turn.startedAt ??= event.at
        turn.firstTokenAt ??= event.at
        turn.message(event.message, 'assistant').appendText(event.text)
        return
      }
      case 'machine':
        this.#applyMachine(event)
        return
      case 'tool.call': {
        const call = this.#toolCall(event.toolCall, event.turn)
        call.name = event.name
        call.arguments = event.arguments
        void this.#runTool(call)
        return
      }
      case 'presence':
        this.members = event.members
        return
      case 'notification':
        this.#notify(event)
        return
      case 'error':
        this.streamError = { code: event.code, message: event.message }
        return
      case 'tool.result':
        return
    }
  }

  /** Applies an event of a machine to the machine of the session, of a turn or of a tool call. */
  #applyMachine(event: MachineEvent): void {
    if (event.machine === 'session') {
      applyMachineEvent(this.machine, event)
    } else if (event.machine === 'turn') {
      const turn = this.#turn(event.id)
      turn.startedAt ??= event.at
      if (TURN_ENDS.has(event.event)) turn.endedAt ??= event.at
      applyMachineEvent(turn.machine, event)
    } else {
      this.#applyCallEvent(event)
    }
  }

  #applyCallEvent(event: MachineEvent): void {
    const call = this.#toolCall(event.id, null)
    if (event.event === 'run' || event.event === 'approve') call.startedAt = event.at
    else call.startedAt ??= event.at
    if (CALL_ENDS.has(event.event)) call.endedAt ??= event.at
    applyMachineEvent(call.machine, event)
  }

  #notify(event: NotificationEvent): void {
    const notice: ChatNotice = { kind: event.kind, title: event.title }
    if (event.turn !== undefined) notice.turn = event.turn
    if (event.toolCall !== undefined) notice.toolCall = event.toolCall
    for (const listener of this.#listeners) listener(notice)
  }

  /** Puts a resource of the store feed in the session. Other types do not change it. */
  upsert(raw: unknown): void {
    if (!isObject(raw) || typeof raw['id'] !== 'string' || !isObject(raw['attributes'])) return
    const id = raw['id']
    const a = raw['attributes']
    switch (raw['type']) {
      case 'session':
        if (id === this.id) this.#upsertSession(a)
        return
      case 'turn':
        this.#upsertTurn(id, a, related(raw, 'parent'))
        return
      case 'message':
        this.#upsertMessage(id, a, related(raw, 'turn'))
        return
      case 'tool-call':
        this.#upsertToolCall(id, a, related(raw, 'turn'))
        return
      case 'approval':
        this.#upsertApproval(id, a, related(raw, 'turn'), related(raw, 'toolCall'))
        return
    }
  }

  #upsertSession(a: Record<string, unknown>): void {
    if (typeof a['mode'] === 'string' && a['mode'] !== this.machine.mode) {
      setContext(this.machine, { mode: a['mode'] })
    }
    if (typeof a['state'] === 'string') restore(this.machine, a['state'])
    if (isObject(a['skills'])) this.#applySkills(a['skills'])
    if (isObject(a['usage'])) this.usage = a['usage'] as unknown as Usage
    if (typeof a['costUsd'] === 'number') this.costUsd = a['costUsd']
  }

  #upsertTurn(id: string, a: Record<string, unknown>, parent: string | null): void {
    const turn = this.#turn(id)
    if (a['author'] === 'user' || a['author'] === 'agent') turn.author = a['author']
    if (typeof a['authorId'] === 'string') turn.authorId = a['authorId']
    if (isObject(a['usage'])) turn.usage = a['usage'] as unknown as Usage
    if (typeof a['costUsd'] === 'number') turn.costUsd = a['costUsd']
    this.#upsertTimes(turn, a)
    this.#placeTurn(turn, parent)
    if (typeof a['state'] === 'string') restore(turn.machine, a['state'])
  }

  #upsertTimes(turn: ChatTurn, a: Record<string, unknown>): void {
    if (typeof a['startedAt'] === 'string') turn.startedAt = a['startedAt']
    if (typeof a['endedAt'] === 'string') turn.endedAt = a['endedAt']
  }

  #upsertMessage(id: string, a: Record<string, unknown>, turnId: string | null): void {
    if (turnId === null || !Array.isArray(a['parts'])) return
    const role = a['role'] === 'user' ? 'user' : 'assistant'
    this.#turn(turnId).message(id, role).parts = a['parts'] as MessagePart[]
  }

  #upsertToolCall(id: string, a: Record<string, unknown>, turnId: string | null): void {
    const call = this.#toolCall(id, turnId)
    if (typeof a['name'] === 'string') call.name = a['name']
    if (isObject(a['arguments'])) call.arguments = a['arguments'] as JsonObject
    if ('result' in a) call.result = a['result'] as JsonValue
    call.trimmed = a['trimmed'] === true
    call.outputHandle = typeof a['outputHandle'] === 'string' ? a['outputHandle'] : null
    if (typeof a['state'] === 'string') restore(call.machine, a['state'])
    if (typeof a['error'] === 'string' && a['error'] !== call.machine.reason) {
      setContext(call.machine, { reason: a['error'] })
    }
  }

  #upsertApproval(
    id: string,
    a: Record<string, unknown>,
    turnId: string | null,
    toolCallId: string | null,
  ): void {
    const approval = this.#approval(id, turnId)
    if (a['kind'] === 'approval' || a['kind'] === 'form' || a['kind'] === 'choice') {
      approval.kind = a['kind']
    }
    if (typeof a['prompt'] === 'string') approval.prompt = a['prompt']
    if (Array.isArray(a['options'])) {
      approval.options = a['options'].filter(option => typeof option === 'string')
    }
    approval.toolCallId = toolCallId
    if (a['state'] === 'answered' && approval.machine.can.confirm) approval.machine.confirm()
  }

  /**
   * Puts the resources of a JSON:API document in the session: the history that a request of
   * the store (`store.request`) or of `fetch` gave. The turns come before their messages.
   */
  load(document: { data?: unknown; included?: unknown[] }): void {
    const { data, included = [] } = document
    const resources = [...(Array.isArray(data) ? data : [data]), ...included]
    const rank = (raw: unknown) => (isObject(raw) && raw['type'] === 'turn' ? 0 : 1)
    for (const raw of [...resources].sort((a, b) => rank(a) - rank(b))) this.upsert(raw)
  }

  /** Reads `session.skills`, and turns each skill of the lists on or off. A pinned skill stays on. */
  #applySkills(value: Record<string, unknown>): void {
    const names = (list: unknown) =>
      Array.isArray(list) ? list.filter(name => typeof name === 'string') : []
    const lists = { enabled: names(value['enabled']), disabled: names(value['disabled']) }
    this.sessionSkills = lists
    this.skills = this.skills.map(skill => {
      if (skill.pinned) return skill
      if (lists.enabled.includes(skill.name)) return { ...skill, enabled: true }
      if (lists.disabled.includes(skill.name)) return { ...skill, enabled: false }
      return skill
    })
  }

  /** Calls `listener` for each notification. Returns a function that stops it. */
  onNotice(listener: (notice: ChatNotice) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #turn(id: string): ChatTurn {
    let turn = this.turns.find(candidate => candidate.id === id)
    if (turn === undefined) {
      turn = new ChatTurn(id)
      // A turn that the session sees first in an event goes after the last turn.
      turn.parentId = this.lastTurn?.id ?? null
      this.turns = [...this.turns, turn]
    }
    return turn
  }

  /** Sets the parent of a turn. A new turn becomes the chosen branch at its parent. */
  #placeTurn(turn: ChatTurn, parent: string | null): void {
    if (turn.parentId === parent && this.chosen.get(parent) === turn.id) return
    const isNew = turn.parentId !== parent || !this.chosen.has(parent)
    turn.parentId = parent
    if (isNew) this.chosen = new Map(this.chosen).set(parent, turn.id)
  }

  #toolCall(id: string, turnId: string | null): ChatToolCall {
    let call = this.#toolCalls.get(id)
    if (call === undefined) {
      call = new ChatToolCall(id, turnId)
      this.#toolCalls.set(id, call)
    }
    if (turnId !== null && call.turnId !== turnId) call.turnId = turnId
    const turn = call.turnId === null ? null : this.#turn(call.turnId)
    if (turn !== null && !turn.toolCalls.includes(call)) turn.toolCalls = [...turn.toolCalls, call]
    return call
  }

  #approval(id: string, turnId: string | null): ChatApproval {
    let approval = this.#approvals.get(id)
    if (approval === undefined) {
      approval = new ChatApproval(id)
      this.#approvals.set(id, approval)
    }
    approval.turnId = turnId ?? approval.turnId
    const turn = approval.turnId === null ? null : this.#turn(approval.turnId)
    if (turn !== null && !turn.approvals.includes(approval)) {
      turn.approvals = [...turn.approvals, approval]
    }
    return approval
  }

  async #runTool(call: ChatToolCall): Promise<void> {
    const tool = this.#tools[call.name]
    if (tool === undefined) return
    let command: ChatCommand
    try {
      command = {
        type: 'tool-result',
        toolCall: call.id,
        ok: true,
        result: await tool(call.arguments),
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      command = { type: 'tool-result', toolCall: call.id, ok: false, error: { message } }
    }
    await this.#command(command)
  }

  #online(open: boolean): void {
    if (open && this.outbox.can.connect) {
      this.outbox.connect()
      const queued = this.outbox.queue
      this.outbox.drain()
      for (const message of queued) void this.#sendMessage(message.text, [...message.attachments])
    } else if (!open && this.outbox.can.disconnect) {
      this.outbox.disconnect()
    }
  }

  // ---- the commands of the user ----

  /** Sends a command. A refusal goes in `commandError`, so the chat shows it. */
  async #command(command: ChatCommand): Promise<void> {
    try {
      await this.#connection.send(command)
      this.commandError = null
    } catch (error) {
      this.commandError = error instanceof Error ? error.message : String(error)
    }
  }

  /** True when the user can send a message now. */
  get canSend(): boolean {
    return !this.agentsHoldTurn && this.state !== 'closed' && this.state !== 'paused'
  }

  /**
   * Sends a message: a new message, or the new version of the turn that the composer edits.
   * Offline, a new message waits in the queue with its attachments.
   */
  async send(text: string, attachments: ChatAttachment[] = []): Promise<void> {
    const editOf = this.composer.editOf
    if (editOf !== null) {
      const turn = this.turns.find(candidate => candidate.id === editOf)
      this.composer.done()
      if (turn === undefined) return
      await this.#command({
        type: 'edit',
        turn: turn.id,
        text,
        parent: turn.parentId,
        agents: agentsFor(this.mode, this.selected),
        mode: this.mode,
      })
      return
    }
    if (this.isOffline) {
      this.#queued += 1
      this.outbox.enqueue({ id: `queued-${this.#queued}`, text, attachments })
      return
    }
    await this.#sendMessage(text, attachments)
  }

  #sendMessage(text: string, attachments: ChatAttachment[]): Promise<void> {
    return this.#command({
      type: 'message',
      text,
      parent: this.lastTurn?.id ?? null,
      agents: agentsFor(this.mode, this.selected),
      mode: this.mode,
      attachments,
    })
  }

  /**
   * Stops the agents that hold the turn. The command names the agent turn that runs: the turn
   * of the holder that has not ended. A multi-agent turn has more turns that wait, so the last
   * turn is not always the one that runs.
   */
  stopAgents(): Promise<void> {
    const ended = ['done', 'error', 'cancelled']
    const open = this.turns.filter(turn => turn.author === 'agent' && !ended.includes(turn.state))
    const running =
      open.find(turn => turn.authorId === this.holder && turn.state !== 'pending') ??
      open.find(turn => turn.authorId === this.holder) ??
      open[0]
    return this.#command(
      running === undefined ? { type: 'stop' } : { type: 'stop', turn: running.id },
    )
  }

  /** Asks the agent of an agent turn for a new answer: a new branch. */
  regenerate(turn: ChatTurn): Promise<void> {
    return this.#command({
      type: 'regenerate',
      turn: turn.id,
      parent: turn.parentId,
      agent: turn.authorId,
    })
  }

  /** Puts the composer in the edit mode for a user turn, with the text of the turn. */
  edit(turn: ChatTurn): void {
    this.composer.edit(turn.id)
    this.draft = turn.text
  }

  /** Stops the edit mode, and clears the draft. */
  cancelEdit(): void {
    if (this.composer.can.done) this.composer.done()
    this.draft = ''
  }

  /** Shows the branch with this turn. */
  selectBranch(turn: ChatTurn): void {
    this.chosen = new Map(this.chosen).set(turn.parentId, turn.id)
  }

  /** Sends the answer of a human step. */
  async answer(approval: ChatApproval, answer: JsonValue): Promise<void> {
    approval.machine.submit()
    try {
      await this.#connection.send({ type: 'answer', approval: approval.id, answer })
      if (approval.machine.can.confirm) approval.machine.confirm()
    } catch (error) {
      approval.machine.fail(error instanceof Error ? error.message : String(error))
    }
  }

  /** Asks the server for a new turn mode. The mode changes when the machine event comes. */
  setMode(mode: TurnMode): Promise<void> {
    return this.#command({ type: 'mode', mode })
  }

  /** Selects the agents that answer the next message, in order. */
  selectAgents(ids: readonly string[]): void {
    this.selected = [...ids]
  }

  /** Turns a skill on or off. The change shows at once, and rolls back when the server refuses it. */
  async toggleSkill(id: string, enabled: boolean): Promise<void> {
    const skill = this.skills.find(candidate => candidate.id === id)
    if (skill === undefined || skill.pinned) return
    const before = { skills: this.skills, sessionSkills: this.sessionSkills }
    const without = (list: string[]) => list.filter(name => name !== skill.name)
    const { enabled: on, disabled: off } = this.sessionSkills
    this.sessionSkills = enabled
      ? { enabled: [...without(on), skill.name], disabled: without(off) }
      : { enabled: without(on), disabled: [...without(off), skill.name] }
    this.skills = this.skills.map(candidate =>
      candidate.id === id ? { ...candidate, enabled } : candidate,
    )
    await this.#command({ type: 'skill', skill: id, enabled, skills: this.sessionSkills })
    // A refused change rolls back.
    if (this.commandError !== null) {
      this.skills = before.skills
      this.sessionSkills = before.sessionSkills
    }
  }
}

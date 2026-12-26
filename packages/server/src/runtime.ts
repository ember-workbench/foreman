// The session runtime: the machines of each session, turn and tool call (ADR 0003), the run of
// an agent turn, the tool router and the approvals. The server is the authority: each machine
// event changes the machine here, then goes to the clients over the Dovetail bridge.
//
// The run of the model is a seam (ADR 0027): `runTurn` gets a `TurnRun` and streams text and
// calls tools through it. `@foreman-ts/core` fills the seam with its turn runner; tests fill it
// with FakeProvider.
import { SessionMachine, ToolCallMachine, TurnMachine, restoreMachine } from '@foreman-ts/machines'
import type { MachineSnapshot } from '@switchyard-ts/core'
import { recallTool, rememberTool, withMemory } from '@foreman-ts/memory'
import type { MemoryStore } from '@foreman-ts/memory'
import { SESSION_STATES, TOOL_CALL_STATES, TURN_STATES } from '@foreman-ts/protocol'
import type {
  HumanKind,
  JsonObject,
  JsonValue,
  MessagePart,
  SessionEventName,
  SessionState,
  ToolCallEventName,
  ToolCallState,
  TurnEventName,
  TurnState,
  Usage,
} from '@foreman-ts/protocol'
import { ResourceError } from '@foreman-ts/registry'
import type { AnyRecord, RecordOf, Registry, Resources } from '@foreman-ts/registry'
import {
  GEN_AI,
  GEN_AI_OPERATIONS,
  MODEL_PRICES,
  checkToolArguments,
  costOf,
  modelHistory,
  priceOf,
  storedMessage,
} from '@foreman-ts/core'
import type {
  Agent,
  AgentEvent,
  FormAnswer,
  FormRequest,
  PriceTable,
  Tool,
  TokenUsage,
  TurnTracer,
} from '@foreman-ts/core'
import { SpanKind, SpanStatusCode } from '@opentelemetry/api'
import type { Link, Span, SpanContext, Tracer } from '@opentelemetry/api'
import type { ClientToolResult, DovetailBridge } from './bridge'
import type { AgentFactory } from './core'
import type { CostTracker } from './costs'
import { defaultTracer, otelAttributes, turnTracer } from './telemetry'
import { callConfiguredWebhook } from './webhook'
import type { WebhookSettings } from './webhook'
import type { Vault } from './vault'
import { MemorySnapshotStore } from './snapshots'
import type { SnapshotStore } from './snapshots'

/** The machine, the id and the event of a machine event. */
type MachineTarget =
  | { machine: 'session'; id: string; event: SessionEventName }
  | { machine: 'turn'; id: string; event: TurnEventName }
  | { machine: 'tool-call'; id: string; event: ToolCallEventName }

/** A tool call of the model. */
export interface ToolCallRequest {
  name: string
  arguments: JsonObject
}

/** The result of a tool call, for the model. */
export type ToolOutcome =
  | { toolCall: string; ok: true; result: JsonValue }
  | { toolCall: string; ok: false; error: string; denied?: boolean }

/** What the run of an agent turn can read and do. */
export interface TurnRun {
  session: RecordOf<'session'>
  turn: RecordOf<'turn'>
  /** The agent of the turn, from the registry. */
  agent: RecordOf<'agent'>
  /** The messages of the earlier turns of the session, the oldest first. */
  history: RecordOf<'message'>[]
  /** The tools of the agent (all the tools of the registry when the agent names none). */
  tools: RecordOf<'tool'>[]
  /** Aborts when a client stops the turn. */
  signal: AbortSignal
  /** Streams text into the assistant message of the turn. */
  text(delta: string): Promise<void>
  /** Adds a thinking part, with its signature, to the assistant message of the turn. */
  thinking(text: string, signature?: string | null): Promise<void>
  /** Runs a tool with its approval policy, where the tool runs (ADR 0008). */
  callTool(call: ToolCallRequest): Promise<ToolOutcome>
  /**
   * Adds the token counts and the cost of one model request to the turn. Without a cost, the
   * server takes the price of the model of the agent from its price table (ADR 0066).
   */
  addUsage(usage: Partial<Usage>, costUsd?: number): Promise<void>
}

/** Runs one agent turn. It resolves when the agent is done, and throws when the turn fails. */
export type RunTurn = (run: TurnRun) => Promise<void>

/** The context of a tool that runs in the server process. */
export interface ServerToolContext {
  session: string
  turn: string
  toolCall: string
  signal: AbortSignal
}

/** A tool handler in the server process. */
export type ServerTool = (
  args: JsonObject,
  context: ServerToolContext,
) => JsonValue | Promise<JsonValue>

export interface RuntimeOptions {
  registry: Registry
  bridge: DovetailBridge
  /** Gives the core Agent of an agent resource. It comes before `runTurn`. */
  agents?: AgentFactory
  runTurn?: RunTurn
  tools?: Record<string, ServerTool>
  vault?: Vault
  webhooks?: WebhookSettings
  /** The wait for a client tool result. Default 60000 ms. */
  clientToolTimeoutMs?: number
  /** The OpenTelemetry tracer of the spans (ADR 0065). Default: the global tracer. */
  tracer?: Tracer
  /** Gets the usage and the cost of each model request (ADR 0066). */
  costs?: CostTracker
  /** The prices of the `runTurn` seam when a run gives no cost. Default: `MODEL_PRICES`. */
  prices?: PriceTable
  /** Where the snapshots of the machines stay, for a restart (ADR 0124). Default: memory. */
  snapshots?: SnapshotStore
  /** The memory of the core Agents (ADR 0072, ADR 0125). Without it, agents have no memory. */
  memory?: MemoryStore
  onError?(error: unknown): void
}

/** What the run of a turn knows besides the resources. */
interface RunContext {
  sessionId: string
  turn: RecordOf<'turn'>
  agent: RecordOf<'agent'>
  machine: TurnMachine
  signal: AbortSignal
  /** The principal that started the turn, or null. */
  user: string | null
  span: Span
  tracer: TurnTracer
}

/** What a run of an agent turn needs at its start. */
interface TurnStart {
  sessionId: string
  turn: RecordOf<'turn'>
  agent: RecordOf<'agent'>
  user: string | null
  link: SpanContext | undefined
}

/** The ids of a tool call. */
interface ToolRef {
  sessionId: string
  turnId: string
  toolCallId: string
}

/** The text and the thinking of the assistant message that a run streams. */
interface StreamState {
  assistant: RecordOf<'message'> | null
  text: string
  thinking: MessagePart[]
}

/** The text so far of each message that the run streams, or null when the message is complete. */
type StreamedTexts = Map<string, string | null>

/** Sends an event to the machine of a tool call. */
type CallEvent = (event: ToolCallEventName, args?: JsonValue[]) => Promise<void>

/** One tool call that the runtime checks, approves and runs. */
interface CallStep {
  id: string
  tool: RecordOf<'tool'> | null
  call: ToolCallRequest
  callEvent: CallEvent
}

interface Live {
  session: SessionMachine
  turns: Map<string, { machine: TurnMachine; abort: AbortController; done: Promise<void> }>
  /** True after a stop: the next agents of a multi-agent turn do not run. */
  stopped?: boolean
}

/** More of an agent turn: the agents of a multi-agent turn, and the span of the request. */
export interface AgentTurnOptions {
  /** The agents of the turn, in order. The first one is the author of the turn. */
  agents?: readonly string[]
  /** The span of the `POST /foreman/turns` request. The `invoke_agent` span links to it. */
  link?: SpanContext
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * The same promise, for a wait that a stop can reject when nobody awaits it: the runtime still
 * sends an event, or the core left the wait. That is not an unhandled error.
 */
function handled<T>(wait: Promise<T>): Promise<T> {
  wait.catch(() => undefined)
  return wait
}

export class SessionRuntime {
  readonly #options: RuntimeOptions
  readonly #resources: Resources
  readonly #live = new Map<string, Live>()
  /** The agents with `perSession`, by session and agent id (ADR 0195). */
  readonly #sessionAgents = new Map<string, Map<string, Agent>>()
  readonly #loading = new Map<string, Promise<Live>>()
  readonly #snapshots: SnapshotStore
  readonly #approvals = new Map<string, (approved: boolean, reason?: string) => void>()
  readonly #forms = new Map<string, (answer: FormAnswer) => void>()

  constructor(options: RuntimeOptions) {
    this.#options = options
    this.#resources = options.registry.resources
    this.#snapshots = options.snapshots ?? new MemorySnapshotStore()
    // The process that runs the turn resumes the tool call at the `tool.resume` event.
    options.bridge.onEvent(event => {
      if (event.type !== 'tool.resume') return
      const resolve = this.#approvals.get(event.approval)
      if (resolve === undefined) return
      this.#approvals.delete(event.approval)
      resolve(event.approved, event.reason)
    })
  }

  /**
   * The machine of a session. After a restart, the machine comes back from its snapshot
   * (ADR 0124). A session with no snapshot starts idle.
   */
  #liveOf(sessionId: string): Promise<Live> {
    const live = this.#live.get(sessionId)
    if (live !== undefined) return Promise.resolve(live)
    let loading = this.#loading.get(sessionId)
    if (loading === undefined) {
      loading = this.#snapshot('session', sessionId)
        .then(snapshot => {
          const session =
            snapshot === null ? new SessionMachine() : restoreMachine('session', snapshot)
          const restored: Live = { session, turns: new Map() }
          this.#live.set(sessionId, restored)
          return restored
        })
        // Also after a failure, so the next request loads the machine again.
        .finally(() => this.#loading.delete(sessionId))
      this.#loading.set(sessionId, loading)
    }
    return loading
  }

  /** The snapshot of a machine, or null. */
  #snapshot(machine: MachineTarget['machine'], id: string): Promise<MachineSnapshot | null> {
    return this.#snapshots.get(`${machine}:${id}`)
  }

  /** The session machine of a session, for a check of its state. */
  async machineOf(sessionId: string): Promise<SessionMachine> {
    return (await this.#liveOf(sessionId)).session
  }

  /** Starts the machine of a new session in its mode. */
  async opened(session: RecordOf<'session'>): Promise<void> {
    const live = await this.#liveOf(session.id)
    if (session.attributes.mode !== live.session.mode)
      await this.#sessionEvent(session.id, 'setMode', [session.attributes.mode])
  }

  /** Changes the mode of a session. Only an idle session can change its mode. */
  async changeMode(sessionId: string, mode: RecordOf<'session'>['attributes']['mode']) {
    const machine = (await this.#liveOf(sessionId)).session
    if (machine.mode === mode) return
    if (!machine.can.setMode)
      throw new ResourceError(
        'invalid',
        'The mode can change only when the session is idle.',
        '/data/attributes/mode',
      )
    await this.#sessionEvent(sessionId, 'setMode', [mode])
  }

  /** Stops the runs of a session and forgets its machines. */
  async closed(sessionId: string): Promise<void> {
    const live = this.#live.get(sessionId)
    if (live === undefined) return
    for (const turn of live.turns.values()) turn.abort.abort()
    await Promise.allSettled([...live.turns.values()].map(turn => turn.done))
    this.#live.delete(sessionId)
    await this.closeAgents(sessionId)
    await this.#snapshots.delete(`session:${sessionId}`)
    this.#options.costs?.forgetSession(sessionId)
  }

  /** True while an agent holds the turn of the session: a new turn gets `session-busy`. */
  async isBusy(sessionId: string): Promise<boolean> {
    const state = (await this.#liveOf(sessionId)).session.state.value
    return state === 'agentTurn' || state === 'handoff'
  }

  /**
   * Refuses an agent turn with `budget-exceeded` (429) when the budget of the session is
   * spent. The protocol has no reset time for a budget, so the answer has no `Retry-After`
   * (ADR 0121).
   */
  async checkBudget(sessionId: string): Promise<void> {
    const budget = await this.#budgetOf(sessionId)
    if (budget === null) return
    const { used, maxInputTokens, maxOutputTokens, maxCostUsd, maxSteps } = budget.attributes
    const spent = (max: number | null, value: number) => max !== null && value >= max
    if (
      spent(maxInputTokens, used.inputTokens) ||
      spent(maxOutputTokens, used.outputTokens) ||
      spent(maxCostUsd, used.costUsd) ||
      spent(maxSteps, used.steps)
    )
      throw new ResourceError('budget-exceeded', 'The budget of the session is spent.')
  }

  async #budgetOf(sessionId: string): Promise<RecordOf<'budget'> | null> {
    const session = await this.#resources.get('session', sessionId)
    const id = session?.relationships?.budget?.data?.id
    return id === undefined ? null : this.#resources.get('budget', id)
  }

  /**
   * Stops one turn (`POST /foreman/turns/{id}/stop`): the run aborts, its running tool calls
   * go to `cancelled`, and the session goes to `idle`. A turn that has ended does not change.
   */
  async stopTurn(turnId: string): Promise<RecordOf<'turn'>> {
    const turn = await this.#resources.find('turn', turnId)
    let running = false
    for (const live of this.#live.values()) {
      const entry = live.turns.get(turnId)
      if (entry === undefined) continue
      running = true
      live.stopped = true
      entry.abort.abort()
      await entry.done
    }
    const sessionId = turn.relationships?.session?.data?.id
    if (!running && sessionId !== undefined && turn.attributes.endedAt === null)
      await this.#stopOrphan(sessionId, turn)
    return this.#resources.find('turn', turnId)
  }

  /** Stops the agent turns of a session (the `stop` event). */
  async stop(sessionId: string): Promise<void> {
    const live = await this.#liveOf(sessionId)
    live.stopped = true
    for (const turn of live.turns.values()) turn.abort.abort()
    await Promise.allSettled([...live.turns.values()].map(turn => turn.done))
  }

  /**
   * Starts an agent turn: the session machine gives the turn to the agent, then the run goes
   * on in the background. The promise of the run is in `settled(turnId)`.
   */
  async startAgentTurn(
    turn: RecordOf<'turn'>,
    sessionId: string,
    user: string | null = null,
    options: AgentTurnOptions = {},
  ): Promise<void> {
    const live = await this.#liveOf(sessionId)
    const agent = await this.#options.registry.get('agent', turn.attributes.authorId)
    if (agent === null)
      throw new ResourceError(
        'invalid',
        `No agent has the id ${turn.attributes.authorId}.`,
        '/data/attributes/authorId',
      )
    if (!live.session.can.submit)
      throw new ResourceError('conflict', 'The session is not ready for an agent turn.')
    live.stopped = false
    await this.#sessionEvent(sessionId, 'submit', [[...(options.agents ?? [agent.id])]])
    this.#runTurn(live, { sessionId, turn, agent, user, link: options.link })
  }

  /**
   * Runs one agent turn in the background. When the turn ends and the session machine gives
   * the turn to the next agent of the queue, the run of the next turn starts. The next turn has
   * this turn as its parent (ADR 0101).
   */
  #runTurn(live: Live, start: TurnStart): void {
    const machine = new TurnMachine()
    const abort = new AbortController()
    const entry = { machine, abort, done: Promise.resolve() }
    live.turns.set(start.turn.id, entry)
    entry.done = this.#traced(start, machine, abort.signal)
      .finally(() => live.turns.delete(start.turn.id))
      .then(() => this.#nextAgent(live, start))
      .catch((error: unknown) => this.#runBroke(live, start, error))
  }

  /**
   * The end of a run failed, for example because the store is down. No caller waits for this
   * error, so `onError` gets it. The session goes idle, or it stays busy with no run.
   */
  async #runBroke(live: Live, start: TurnStart, error: unknown): Promise<void> {
    this.#options.onError?.(error)
    if (live.turns.size > 0 || !live.session.can.stopAgents) return
    try {
      await this.#sessionEvent(start.sessionId, 'stop', [])
    } catch (failure) {
      this.#options.onError?.(failure)
    }
  }

  /** Starts the turn of the next agent of the queue. The turn of `start` is its parent. */
  async #nextAgent(live: Live, start: TurnStart): Promise<void> {
    const { sessionId, turn: previous } = start
    const holder = live.session.holder
    if (live.stopped === true || live.session.state.value !== 'agentTurn' || holder === null) return
    const agent = await this.#options.registry.get('agent', holder)
    if (agent === null) {
      await this.#sessionEvent(sessionId, 'stop', [])
      return
    }
    const turn = await this.#resources.insert('turn', {
      attributes: { author: 'agent', authorId: agent.id, mode: previous.attributes.mode ?? null },
      relationships: {
        session: { data: { type: 'session', id: sessionId } },
        parent: { data: { type: 'turn', id: previous.id } },
      },
    })
    this.#publish(turn, sessionId)
    this.#runTurn(live, { ...start, turn, agent })
    await this.settled(turn.id)
  }

  /** The promise of the run of a turn, or a resolved promise when no run goes on. */
  settled(turnId: string): Promise<void> {
    for (const live of this.#live.values()) {
      const entry = live.turns.get(turnId)
      if (entry !== undefined) return entry.done
    }
    return Promise.resolve()
  }

  /** Answers an approval: true approves the tool call, false denies it. */
  async answer(approval: RecordOf<'approval'>, answer: JsonValue): Promise<RecordOf<'approval'>> {
    if (approval.attributes.state !== 'pending')
      throw new ResourceError('invalid', 'The approval has an answer.', '/data/attributes/answer')
    if (approval.attributes.kind === 'form') return this.#answerForm(approval, answer)
    const approved = isApproval(answer)
    const reason = approved ? undefined : 'The user denied the tool call.'
    const answered = await this.#resources.patch('approval', approval.id, {
      answer,
      state: 'answered',
    })
    const target = await this.#approvalTarget(approval)
    if (target === null) {
      this.#approvals.get(approval.id)?.(approved, reason)
      this.#approvals.delete(approval.id)
      return answered
    }
    const { sessionId, turn, toolCall } = target
    this.#publish(answered, sessionId)
    const runs = this.#approvals.has(approval.id)
    this.#options.bridge.emit(sessionId, {
      type: 'tool.resume',
      toolCall,
      turn: turn.id,
      approval: approval.id,
      approved,
      ...(reason === undefined ? {} : { reason }),
    })
    if (!runs) await this.#resumeOrphan(sessionId, turn, { toolCallId: toolCall, approved, reason })
    return answered
  }

  /** The session, the turn and the tool call of an approval, or null when one is missing. */
  async #approvalTarget(
    approval: RecordOf<'approval'>,
  ): Promise<{ sessionId: string; turn: RecordOf<'turn'>; toolCall: string } | null> {
    const turnId = approval.relationships?.turn?.data?.id
    const toolCall = approval.relationships?.toolCall?.data?.id
    const turn = turnId === undefined ? null : await this.#resources.get('turn', turnId)
    const sessionId = turn?.relationships?.session?.data?.id
    if (sessionId === undefined || turn === null || toolCall === undefined) return null
    return { sessionId, turn, toolCall }
  }

  /**
   * Resumes a tool call that no run of this process waits for, as after a restart (ADR 0124).
   * The machines come back from their snapshots. The call runs (or is denied), then the turn
   * ends with an error, because no run of the model goes on, and the session goes idle.
   */
  async #resumeOrphan(
    sessionId: string,
    turn: RecordOf<'turn'>,
    resume: { toolCallId: string; approved: boolean; reason: string | undefined },
  ): Promise<void> {
    const { toolCallId, approved, reason } = resume
    const restored = await this.#restoreOrphan(turn.id, toolCallId)
    if (restored === null) return
    const { turnMachine, callMachine, call } = restored
    // The turn stopped before the answer came: its calls are cancelled.
    if (!callMachine.can.approve && !callMachine.can.deny) return
    const turnEvent = this.#turnSender(sessionId, turn.id, turnMachine)
    const callEvent: CallEvent = (event, args = []) =>
      this.#machineEvent(
        sessionId,
        { machine: 'tool-call', id: toolCallId, event },
        callMachine,
        args,
      )
    await turnEvent('answerHuman')
    const tool = await this.#toolOfCall(call)
    const ref = { sessionId, turnId: turn.id, toolCallId }
    const saved =
      approved && tool !== null && callMachine.can.approve
        ? await this.#resumeCall(ref, { tool, call }, callEvent)
        : await this.#denyCall(callMachine, callEvent, reason)
    this.#publish(await this.#resources.patch('tool-call', toolCallId, saved), sessionId)
    await turnEvent('receiveToolResult', [toolCallId])
    await turnEvent('fail', [RESTARTED])
    await this.#freeSession(sessionId)
  }

  /** Sends events to the restored machine of a turn. It leaves out an event that does not fit. */
  #turnSender(sessionId: string, id: string, machine: TurnMachine) {
    return async (event: TurnEventName, args: JsonValue[] = []): Promise<void> => {
      if (!machine.can[event]) return
      await this.#machineEvent(sessionId, { machine: 'turn', id, event }, machine, args)
    }
  }

  async #toolOfCall(call: RecordOf<'tool-call'>): Promise<RecordOf<'tool'> | null> {
    const id = call.relationships?.tool?.data?.id
    return id === undefined ? null : this.#resources.get('tool', id)
  }

  /** The machines of a turn and of a tool call from their snapshots, or null when one is missing. */
  async #restoreOrphan(turnId: string, toolCallId: string) {
    const turnSnapshot = await this.#snapshot('turn', turnId)
    const callSnapshot = await this.#snapshot('tool-call', toolCallId)
    const call = await this.#resources.get('tool-call', toolCallId)
    if (turnSnapshot === null || callSnapshot === null || call === null) return null
    return {
      turnMachine: restoreMachine('turn', turnSnapshot),
      callMachine: restoreMachine('tool-call', callSnapshot),
      call,
    }
  }

  /** Denies a tool call of an orphan, and gives the attributes to keep. */
  async #denyCall(
    callMachine: ToolCallMachine,
    callEvent: CallEvent,
    reason: string | undefined,
  ): Promise<Partial<RecordOf<'tool-call'>['attributes']>> {
    const why = reason ?? 'The tool of the call does not exist.'
    if (callMachine.can.deny) await callEvent('deny', [why])
    return { result: null, error: why }
  }

  /** Runs an approved tool call of an orphan, and gives the attributes to keep. */
  async #resumeCall(
    ref: ToolRef,
    target: { tool: RecordOf<'tool'>; call: RecordOf<'tool-call'> },
    callEvent: CallEvent,
  ): Promise<Partial<RecordOf<'tool-call'>['attributes']>> {
    const { tool, call } = target
    await callEvent('approve')
    const { name, arguments: args } = call.attributes
    const result = await this.#execute(
      ref,
      tool,
      { name, arguments: args },
      new AbortController().signal,
    )
    if (result.ok) {
      await callEvent('succeed')
      return { result: result.result, error: null }
    }
    await callEvent('fail', [result.error.message])
    return { result: null, error: result.error.message }
  }

  /** Cancels a turn that no run of this process runs, and its open tool calls (ADR 0124). */
  async #stopOrphan(sessionId: string, turn: RecordOf<'turn'>): Promise<void> {
    for (const call of await this.#resources.list('tool-call', { turn: turn.id })) {
      await this.#cancelOrphan(sessionId, { machine: 'tool-call', id: call.id, event: 'cancel' })
    }
    await this.#cancelOrphan(sessionId, { machine: 'turn', id: turn.id, event: 'cancel' })
    await this.#freeSession(sessionId)
  }

  /** Cancels a machine of an orphan from its snapshot, when it has one. */
  async #cancelOrphan(
    sessionId: string,
    target: Exclude<MachineTarget, { machine: 'session' }>,
  ): Promise<void> {
    const snapshot = await this.#snapshot(target.machine, target.id)
    if (snapshot === null) return
    const machine = restoreMachine(target.machine, snapshot)
    if (machine.can.cancel) await this.#machineEvent(sessionId, target, machine, [])
  }

  /** Runs a turn in its `invoke_agent` span (ADR 0065). */
  async #traced(start: TurnStart, machine: TurnMachine, signal: AbortSignal): Promise<void> {
    const { sessionId, turn, agent, user } = start
    const tracer = this.#options.tracer ?? defaultTracer()
    const span = startRunSpan(tracer, start)
    const context: RunContext = {
      sessionId,
      turn,
      agent,
      machine,
      signal,
      user,
      span,
      tracer: turnTracer(tracer, span, { [GEN_AI.conversationId]: sessionId }),
    }
    try {
      await this.#run(context)
    } finally {
      await this.#endRunSpan(context)
    }
  }

  /** Writes the usage and the end state of the turn into its span, and ends the span. */
  async #endRunSpan(context: RunContext): Promise<void> {
    const { turn, machine, span } = context
    const record = await this.#resources.get('turn', turn.id)
    if (record !== null) {
      const { usage, costUsd } = record.attributes
      span.setAttributes({
        [GEN_AI.usageInputTokens]: usage.inputTokens,
        [GEN_AI.usageOutputTokens]: usage.outputTokens,
        [GEN_AI.usageCacheReadTokens]: usage.cacheReadTokens,
        [GEN_AI.usageCacheCreationTokens]: usage.cacheWriteTokens,
        [GEN_AI.costUsd]: costUsd,
      })
    }
    span.setAttribute(GEN_AI.turnState, machine.state.value)
    if (machine.state.value === 'error')
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: machine.error ?? 'The turn failed.',
      })
    span.end()
  }

  /** Adds the usage of one model request to the turn, to the clients and to the cost tracker. */
  async #addUsage(context: RunContext, usage: TokenUsage, costUsd: number): Promise<void> {
    const { sessionId, turn, agent, user } = context
    await this.#addTurnUsage(sessionId, turn.id, usage, costUsd)
    await this.#addSessionUsage(sessionId, usage, costUsd)
    const budget = await this.#budgetOf(sessionId)
    if (budget !== null) {
      const used = budget.attributes.used
      await this.#resources.patch('budget', budget.id, {
        used: {
          ...addUsage(used, usage),
          costUsd: used.costUsd + costUsd,
          steps: used.steps + 1,
        },
      })
    }
    this.#options.costs?.add({
      session: sessionId,
      turn: turn.id,
      agent: agent.id,
      user,
      model: agent.attributes.model,
      usage,
      costUsd,
    })
  }

  async #addTurnUsage(
    sessionId: string,
    turnId: string,
    usage: TokenUsage,
    costUsd: number,
  ): Promise<void> {
    const current = await this.#resources.find('turn', turnId)
    const changed = await this.#resources.patch('turn', turnId, {
      usage: addUsage(current.attributes.usage, usage),
      costUsd: current.attributes.costUsd + costUsd,
    })
    this.#publish(changed, sessionId)
  }

  async #addSessionUsage(sessionId: string, usage: TokenUsage, costUsd: number): Promise<void> {
    const session = await this.#resources.get('session', sessionId)
    if (session === null) return
    const updated = await this.#resources.patch('session', sessionId, {
      usage: addUsage(session.attributes.usage, usage),
      costUsd: (session.attributes.costUsd ?? 0) + costUsd,
    })
    this.#publish(updated, sessionId)
  }

  /** Sends a turn event of the run to the machine of the turn. */
  #turnEvent(context: RunContext, event: TurnEventName, args: JsonValue[] = []): Promise<void> {
    const target: MachineTarget = { machine: 'turn', id: context.turn.id, event }
    return this.#machineEvent(context.sessionId, target, context.machine, args)
  }

  async #run(context: RunContext): Promise<void> {
    const agents = this.#options.agents
    if (agents !== undefined) return this.#runAgent(agents, context)
    const stream: StreamState = { assistant: null, text: '', thinking: [] }
    try {
      await this.#runModel(context, stream)
      await this.#finishMessage(context.sessionId, stream)
      await this.#turnEvent(context, 'finish')
      await this.#endRun(context, 'done')
    } catch (error) {
      await this.#finishMessage(context.sessionId, stream)
      await this.#abortRun(context, error)
    }
  }

  /** Streams the turn through the `runTurn` seam. */
  async #runModel(context: RunContext, stream: StreamState): Promise<void> {
    const { sessionId, turn, agent, signal } = context
    await this.#turnEvent(context, 'stream')
    const runTurn = this.#options.runTurn
    if (runTurn === undefined) throw new Error('The server has no turn runner.')
    const run: TurnRun = {
      session: await this.#resources.find('session', sessionId),
      turn,
      agent,
      history: await this.#history(sessionId, turn.id),
      tools: await this.#toolsOf(agent),
      signal,
      text: delta => this.#streamText(context, stream, delta),
      thinking: (thought, signature = null) =>
        this.#streamThinking(context, stream, thought, signature),
      callTool: call => this.#callTool(context, call),
      addUsage: (partial, costUsd) => this.#addPartialUsage(context, partial, costUsd),
    }
    await runTurn(run)
    if (signal.aborted) throw new Cancelled()
  }

  async #assistantMessage(sessionId: string, turnId: string, stream: StreamState) {
    if (stream.assistant === null) {
      stream.assistant = await this.#resources.insert('message', {
        attributes: { role: 'assistant', parts: [] },
        relationships: { turn: { data: { type: 'turn', id: turnId } } },
      })
      this.#publish(stream.assistant, sessionId)
    }
    return stream.assistant
  }

  async #streamText(context: RunContext, stream: StreamState, delta: string): Promise<void> {
    if (context.signal.aborted) return
    const { sessionId, turn } = context
    const message = await this.#assistantMessage(sessionId, turn.id, stream)
    stream.text += delta
    this.#options.bridge.emit(sessionId, {
      type: 'token.delta',
      turn: turn.id,
      message: message.id,
      text: delta,
    })
  }

  async #streamThinking(
    context: RunContext,
    stream: StreamState,
    thought: string,
    signature: string | null,
  ): Promise<void> {
    if (context.signal.aborted) return
    await this.#assistantMessage(context.sessionId, context.turn.id, stream)
    stream.thinking.push({ type: 'thinking', text: thought, signature })
  }

  async #addPartialUsage(
    context: RunContext,
    partial: Partial<Usage>,
    costUsd: number | undefined,
  ): Promise<void> {
    const usage = fullUsage(partial)
    const price = priceOf(
      context.agent.attributes.model ?? '',
      this.#options.prices ?? MODEL_PRICES,
    )
    await this.#addUsage(context, usage, costUsd ?? (price ? costOf(price, usage) : 0))
  }

  /** The turn ended: the session goes on, and the clients get a notification. */
  async #endRun(context: RunContext, result: 'done' | 'error'): Promise<void> {
    const { sessionId, turn, agent } = context
    const name = agent.attributes.name
    await this.#sessionEvent(sessionId, 'agentDone', [])
    this.#options.bridge.emit(sessionId, {
      type: 'notification',
      kind: result === 'done' ? 'run-done' : 'error',
      title: result === 'done' ? `${name} is done.` : `The turn of ${name} failed.`,
      turn: turn.id,
    })
  }

  /** The run of the model threw: the turn is cancelled when it stopped, else it fails. */
  async #abortRun(context: RunContext, error: unknown): Promise<void> {
    const { sessionId, signal, machine } = context
    if (signal.aborted || error instanceof Cancelled) {
      if (machine.can.cancel) await this.#turnEvent(context, 'cancel')
      return this.#freeSession(sessionId)
    }
    // The turn ended, and a step after its end failed.
    if (!machine.can.fail) throw error
    this.#options.onError?.(error)
    await this.#turnEvent(context, 'fail', [message(error)])
    await this.#endRun(context, 'error')
  }

  /**
   * The core Agent of an agent resource. An agent with `perSession` stays for the next turns of
   * the session, and `closed` or `closeAgents` closes it (ADR 0195). The tools of the first turn
   * stay with it.
   */
  async #agentOf(
    agents: AgentFactory,
    record: RecordOf<'agent'>,
    sessionId: string,
    context: Parameters<AgentFactory>[1],
  ): Promise<Agent> {
    // shortcut: a kept agent does not see a change of its resource; the session must end first.
    const kept = this.#sessionAgents.get(sessionId)?.get(record.id)
    if (kept !== undefined) return kept
    const made = await agents(record, context)
    if (made.perSession === true) {
      const own = this.#sessionAgents.get(sessionId) ?? new Map<string, Agent>()
      own.set(record.id, made)
      this.#sessionAgents.set(sessionId, own)
    }
    return made
  }

  /** Closes the kept agents of a session, or of every session. Errors go to `onError`. */
  async closeAgents(sessionId?: string): Promise<void> {
    const ids = sessionId === undefined ? [...this.#sessionAgents.keys()] : [sessionId]
    const agents = ids.flatMap(id => [...(this.#sessionAgents.get(id)?.values() ?? [])])
    for (const id of ids) this.#sessionAgents.delete(id)
    await Promise.all(
      agents.map(async agent => {
        try {
          await agent.close?.()
        } catch (error) {
          this.#options.onError?.(error)
        }
      }),
    )
  }

  /** Runs an agent turn on the core Agent of the agent (ADR 0027). */
  async #runAgent(agents: AgentFactory, context: RunContext): Promise<void> {
    const { sessionId, machine } = context
    try {
      await this.#streamAgent(agents, context)
    } catch (error) {
      await this.#failAgent(context, error)
    }
    if (machine.state.value === 'cancelled') return this.#freeSession(sessionId)
    if (machine.state.value !== 'done' && machine.can.fail)
      await this.#turnEvent(context, 'fail', ['The agent stopped.'])
    await this.#endRun(context, machine.state.value === 'done' ? 'done' : 'error')
  }

  /** The run of the core Agent threw: the turn is cancelled when it stopped, else it fails. */
  async #failAgent(context: RunContext, error: unknown): Promise<void> {
    const { signal, machine } = context
    if (!signal.aborted) this.#options.onError?.(error)
    if (signal.aborted && machine.can.cancel) await this.#turnEvent(context, 'cancel')
    else if (machine.can.fail) await this.#turnEvent(context, 'fail', [message(error)])
  }

  /** Runs the core Agent, and keeps each of its events. */
  async #streamAgent(agents: AgentFactory, context: RunContext): Promise<void> {
    const { sessionId, turn, agent: record, machine, signal } = context
    const callId = (coreId: string) => callIdOf(turn.id, coreId)
    const texts: StreamedTexts = new Map()
    const session = await this.#resources.find('session', sessionId)
    const tools = await this.#coreTools(context)
    // Memory is on when the host gives a store, unless the agent has `config.memory: false`.
    const store = record.attributes.config['memory'] === false ? undefined : this.#options.memory
    const scope = { session: sessionId, ...(context.user === null ? {} : { user: context.user }) }
    if (store !== undefined)
      tools.push(...memoryTools(tools, store, scope, error => this.#options.onError?.(error)))
    const made = await this.#agentOf(agents, record, sessionId, {
      tools,
      session,
      registry: this.#options.registry,
    })
    const agent = store === undefined ? made : withMemory(made, { store, scope })
    const history = await this.#modelHistory(sessionId, turn.id)
    const events = agent.run(
      { turnId: turn.id, history },
      {
        signal,
        turn: machine,
        tracer: context.tracer,
        form: (request, formSignal) => handled(this.#waitForForm(sessionId, request, formSignal)),
        approve: (request, approvalSignal) => {
          const ref = { sessionId, turnId: turn.id, toolCallId: callId(request.toolCall) }
          return handled(this.#approveForCore(ref, request.name, approvalSignal))
        },
      },
    )
    try {
      for await (const event of events) await this.#agentEvent(context, event, callId, texts)
    } finally {
      await this.#keepTexts(context, texts)
    }
  }

  /** The answer of a person, as the core takes it. */
  async #approveForCore(ref: ToolRef, name: string, signal: AbortSignal) {
    const { approved } = await this.#waitForApproval(ref, name, signal)
    return approved ? { approved } : { approved, reason: 'denied' }
  }

  /** Keeps the text so far of each message that a stop or an error cut. */
  async #keepTexts({ sessionId, turn }: RunContext, texts: StreamedTexts): Promise<void> {
    for (const [id, text] of texts) {
      if (text === null || text === '') continue
      const parts = [{ type: 'text' as const, text }]
      await this.#putMessage(sessionId, { turnId: turn.id, id, role: 'assistant', parts })
    }
  }

  /** The tools of the agent, as the core Agent runs them. */
  async #coreTools(context: RunContext): Promise<Tool[]> {
    const { sessionId, turn } = context
    return (await this.#toolsOf(context.agent)).map((tool): Tool => ({
      name: tool.attributes.name,
      description: tool.attributes.description,
      inputSchema: tool.attributes.inputSchema,
      approval: tool.attributes.approval,
      run: async (args, runContext) => {
        const ref = {
          sessionId,
          turnId: turn.id,
          toolCallId: callIdOf(turn.id, runContext.toolCallId),
        }
        const call = { name: tool.attributes.name, arguments: args }
        const result = await this.#execute(ref, tool, call, runContext.signal)
        if (!result.ok) throw new Error(result.error.message)
        return result.result
      },
    }))
  }

  /** Keeps one event of a core Agent in the store, and sends it to the clients. */
  async #agentEvent(
    context: RunContext,
    event: AgentEvent,
    callId: (coreId: string) => string,
    texts: StreamedTexts,
  ): Promise<void> {
    const { sessionId, turn } = context
    switch (event.type) {
      case 'machine':
        return this.#mirrorEvent(context, event, callId)
      case 'tool-call':
        return this.#recordToolCall(context, event, callId)
      case 'tool-result':
        return this.#recordToolResult(sessionId, event, callId)
      case 'text-delta':
        return this.#recordText(context, event, texts)
      case 'message': {
        const { role, parts } = storedMessage(event.message, callId)
        await this.#putMessage(sessionId, { turnId: turn.id, id: event.id, role, parts })
        texts.set(event.id, null)
        return
      }
      case 'usage':
        return this.#addUsage(context, event.usage, event.costUsd)
      default:
        // `approval` (the approve hook handles it), `summary`, `retry` and `done` need no
        // change of the store.
        return
    }
  }

  async #mirrorEvent(
    context: RunContext,
    event: Extract<AgentEvent, { type: 'machine' }>,
    callId: (coreId: string) => string,
  ): Promise<void> {
    const { sessionId, turn, machine } = context
    if (event.machine !== 'turn') {
      const target: MachineTarget = {
        machine: 'tool-call',
        id: callId(event.id),
        event: event.event,
      }
      return this.#mirror(sessionId, target, null, event.args)
    }
    const toolArgs = event.event === 'requestTool' || event.event === 'receiveToolResult'
    const args = toolArgs ? event.args.map(arg => callId(String(arg))) : event.args
    await this.#mirror(
      sessionId,
      { machine: 'turn', id: turn.id, event: event.event },
      machine,
      args,
    )
  }

  async #recordToolCall(
    context: RunContext,
    event: Extract<AgentEvent, { type: 'tool-call' }>,
    callId: (coreId: string) => string,
  ): Promise<void> {
    const tool = await this.#options.registry.findByName('tool', event.name)
    const record = await this.#resources.insert('tool-call', {
      id: callId(event.toolCall),
      attributes: { name: event.name, arguments: event.arguments },
      relationships: {
        turn: { data: { type: 'turn', id: context.turn.id } },
        tool: { data: tool === null ? null : { type: 'tool', id: tool.id } },
      },
    })
    this.#publish(record, context.sessionId)
  }

  async #recordToolResult(
    sessionId: string,
    event: Extract<AgentEvent, { type: 'tool-result' }>,
    callId: (coreId: string) => string,
  ): Promise<void> {
    const outcome = event.outcome
    const record = await this.#resources.patch(
      'tool-call',
      callId(event.toolCall),
      outcome.ok
        ? {
            result: outcome.trimmed ? outcome.text : outcome.value,
            error: null,
            trimmed: outcome.trimmed,
            outputHandle: outcome.handle,
          }
        : { result: null, error: outcome.error },
    )
    this.#publish(record, sessionId)
  }

  async #recordText(
    context: RunContext,
    event: Extract<AgentEvent, { type: 'text-delta' }>,
    texts: StreamedTexts,
  ): Promise<void> {
    const { sessionId, turn } = context
    const before = texts.get(event.message)
    if (before === undefined)
      await this.#putMessage(sessionId, {
        turnId: turn.id,
        id: event.message,
        role: 'assistant',
        parts: [],
      })
    texts.set(event.message, (before ?? '') + event.text)
    this.#options.bridge.emit(sessionId, {
      type: 'token.delta',
      turn: turn.id,
      message: event.message,
      text: event.text,
    })
  }

  /** Adds or changes a message of a turn, with the id that the core gave. */
  async #putMessage(
    sessionId: string,
    input: {
      turnId: string
      id: string
      role: 'user' | 'assistant' | 'tool'
      parts: RecordOf<'message'>['attributes']['parts']
    },
  ): Promise<void> {
    const { turnId, id, role, parts } = input
    const record =
      (await this.#resources.get('message', id)) === null
        ? await this.#resources.insert('message', {
            id,
            attributes: { role, parts },
            relationships: { turn: { data: { type: 'turn', id: turnId } } },
          })
        : await this.#resources.patch('message', id, { role, parts })
    this.#publish(record, sessionId)
  }

  async #finishMessage(sessionId: string, stream: StreamState) {
    const { assistant, thinking, text } = stream
    if (assistant === null) return
    const changed = await this.#resources.patch('message', assistant.id, {
      parts: [...thinking, ...(text === '' ? [] : [{ type: 'text' as const, text }])],
    })
    this.#publish(changed, sessionId)
  }

  /**
   * The messages of the turns before `turnId`, the oldest first. A store can list its records
   * in any order, and two records can have the same millisecond. So a tie keeps a turn after its
   * parent, and a message in the order of its core id (`<turn>-m<n>`).
   */
  async #history(sessionId: string, turnId: string): Promise<RecordOf<'message'>[]> {
    const all = await this.#resources.list('turn', { session: sessionId })
    const parents = new Map(all.map(turn => [turn.id, turn.relationships?.parent?.data?.id]))
    const depth = (id: string | undefined): number => {
      let count = 0
      for (let at = parents.get(id ?? ''); at !== undefined && count < all.length; count++)
        at = parents.get(at)
      return count
    }
    const turns = all.filter(turn => turn.id !== turnId)
    turns.sort(
      (a, b) =>
        a.attributes.createdAt.localeCompare(b.attributes.createdAt) || depth(a.id) - depth(b.id),
    )
    const history: RecordOf<'message'>[] = []
    for (const turn of turns) {
      const sequence = (message: RecordOf<'message'>) =>
        Number(/-m(\d+)$/.exec(message.id.slice(turn.id.length))?.[1] ?? 0)
      const messages = await this.#resources.list('message', { turn: turn.id })
      messages.sort(
        (a, b) =>
          a.attributes.createdAt.localeCompare(b.attributes.createdAt) || sequence(a) - sequence(b),
      )
      history.push(...messages)
    }
    return history
  }

  /**
   * The history of the session for a model (ADR 0113): the messages of the earlier turns, with
   * the tool calls from the store, so a turn after a restart sees them too.
   */
  async #modelHistory(sessionId: string, turnId: string) {
    const messages = await this.#history(sessionId, turnId)
    const calls = new Map<string, RecordOf<'tool-call'>>()
    for (const id of new Set(messages.map(message => message.relationships?.turn?.data?.id)))
      if (id !== undefined)
        for (const call of await this.#resources.list('tool-call', { turn: id }))
          calls.set(call.id, call)
    return modelHistory(
      messages.map(message => message.attributes),
      id => calls.get(id)?.attributes,
    )
  }

  async #toolsOf(agent: RecordOf<'agent'>): Promise<RecordOf<'tool'>[]> {
    const tools = await this.#options.registry.list('tool')
    const named = agent.relationships?.tools?.data.map(ref => ref.id)
    return named === undefined || named.length === 0
      ? tools
      : tools.filter(tool => named.includes(tool.id))
  }

  async #callTool(context: RunContext, call: ToolCallRequest): Promise<ToolOutcome> {
    const { sessionId, machine: turnMachine } = context
    const turnId = context.turn.id
    const tool = await this.#options.registry.findByName('tool', call.name)
    const inserted = await this.#resources.insert('tool-call', {
      attributes: { name: call.name, arguments: call.arguments },
      relationships: {
        turn: { data: { type: 'turn', id: turnId } },
        tool: { data: tool === null ? null : { type: 'tool', id: tool.id } },
      },
    })
    this.#publish(inserted, sessionId)
    const id = inserted.id
    const machine = new ToolCallMachine()
    const callEvent: CallEvent = (event, args = []) =>
      this.#machineEvent(sessionId, { machine: 'tool-call', id, event }, machine, args)

    await this.#turnEvent(context, 'requestTool', [id])
    let outcome: ToolOutcome
    try {
      outcome = await this.#decideCall(context, { id, tool, call, callEvent })
    } catch (error) {
      if (machine.can.cancel) await callEvent('cancel')
      throw error
    }
    const saved = await this.#resources.patch(
      'tool-call',
      id,
      outcome.ok ? { result: outcome.result, error: null } : { result: null, error: outcome.error },
    )
    this.#publish(saved, sessionId)
    if (turnMachine.can.receiveToolResult) await this.#turnEvent(context, 'receiveToolResult', [id])
    return outcome
  }

  /** Checks, approves and runs a tool call, and gives its outcome. */
  async #decideCall(context: RunContext, step: CallStep): Promise<ToolOutcome> {
    const { id, tool, call, callEvent } = step
    if (tool === null) {
      const error = `No tool has the name ${call.name}.`
      await callEvent('deny', [error])
      return { toolCall: id, ok: false, error, denied: true }
    }
    // The check comes before the approval, so nobody approves a call that cannot run.
    const invalid = checkToolArguments(call.name, tool.attributes.inputSchema, call.arguments)
    if (invalid !== null) {
      await callEvent('run')
      await callEvent('fail', [invalid])
      return { toolCall: id, ok: false, error: invalid }
    }
    const refusal = await this.#approve(context, id, tool, callEvent)
    if (refusal !== null) {
      await callEvent('deny', [refusal])
      return { toolCall: id, ok: false, error: refusal, denied: true }
    }
    const result = await this.#executeTraced(context, id, tool, call)
    if (result.ok) {
      await callEvent('succeed')
      return { toolCall: id, ok: true, result: result.result }
    }
    await callEvent('fail', [result.error.message])
    return { toolCall: id, ok: false, error: result.error.message }
  }

  /** Applies the approval policy of a tool. It gives the reason of a refusal, or null. */
  async #approve(
    context: RunContext,
    toolCallId: string,
    tool: RecordOf<'tool'>,
    callEvent: CallEvent,
  ): Promise<string | null> {
    const policy = tool.attributes.approval
    const denied = 'The approval policy of the tool denies it.'
    if (policy === 'auto') {
      await callEvent('run')
      return null
    }
    if (policy !== 'ask') return denied
    await callEvent('requestApproval')
    const ref = { sessionId: context.sessionId, turnId: context.turn.id, toolCallId }
    const answer = await this.#askApproval(ref, tool, context)
    if (!answer.approved) return answer.reason ?? denied
    await callEvent('approve')
    return null
  }

  /** Runs a tool in its `execute_tool` span. */
  async #executeTraced(
    context: RunContext,
    id: string,
    tool: RecordOf<'tool'>,
    call: ToolCallRequest,
  ): Promise<ClientToolResult> {
    const span = context.tracer.startSpan(`${GEN_AI_OPERATIONS.executeTool} ${call.name}`, {
      kind: 'internal',
      attributes: {
        [GEN_AI.operationName]: GEN_AI_OPERATIONS.executeTool,
        [GEN_AI.toolName]: call.name,
        [GEN_AI.toolCallId]: id,
        [GEN_AI.toolType]: 'function',
        'foreman.tool.execution': tool.attributes.execution,
      },
    })
    const ref = { sessionId: context.sessionId, turnId: context.turn.id, toolCallId: id }
    const result = await this.#execute(ref, tool, call, context.signal)
    if (!result.ok) span.fail(result.error.message)
    span.end()
    return result
  }

  async #askApproval(
    ref: ToolRef,
    tool: RecordOf<'tool'>,
    context: RunContext,
  ): Promise<{ approved: boolean; reason?: string }> {
    const kind: HumanKind = 'approval'
    const answer = handled(this.#waitForApproval(ref, tool.attributes.name, context.signal))
    await this.#turnEvent(context, 'requestHuman', [kind])
    const result = await answer
    await this.#turnEvent(context, 'answerHuman')
    return result
  }

  /**
   * Makes the approval resource of a tool call, tells the clients, and waits for the answer of
   * a person (a PATCH of the approval). An abort of the turn rejects.
   */
  async #waitForApproval(
    ref: ToolRef,
    toolName: string,
    signal: AbortSignal,
  ): Promise<{ approved: boolean; reason?: string }> {
    const { sessionId, turnId, toolCallId } = ref
    const approval = await this.#resources.insert('approval', {
      attributes: {
        kind: 'approval',
        prompt: `Run the tool ${toolName}?`,
        options: ['approve', 'deny'],
      },
      relationships: {
        turn: { data: { type: 'turn', id: turnId } },
        toolCall: { data: { type: 'tool-call', id: toolCallId } },
      },
    })
    this.#publish(approval, sessionId)
    const answer = new Promise<{ approved: boolean; reason?: string }>((resolve, reject) => {
      const abort = () => {
        this.#approvals.delete(approval.id)
        reject(new Cancelled())
      }
      if (signal.aborted) return abort()
      signal.addEventListener('abort', abort, { once: true })
      this.#approvals.set(approval.id, (approved, reason) => {
        signal.removeEventListener('abort', abort)
        resolve(reason === undefined ? { approved } : { approved, reason })
      })
    })
    this.#options.bridge.emit(sessionId, {
      type: 'notification',
      kind: 'approval-needed',
      title: `Approve the tool ${toolName}?`,
      turn: turnId,
      toolCall: toolCallId,
    })
    return answer
  }

  /**
   * Makes the `approval` of the kind `form` of a form request (ADR 0158, ADR 0109), with the
   * field names as `options`, and waits for the answer of a person. An abort of the turn
   * rejects.
   */
  async #waitForForm(
    sessionId: string,
    request: FormRequest,
    signal: AbortSignal,
  ): Promise<FormAnswer> {
    const approval = await this.#resources.insert('approval', {
      attributes: { kind: 'form', prompt: request.prompt, options: request.fields },
      relationships: { turn: { data: { type: 'turn', id: request.turnId } } },
    })
    this.#publish(approval, sessionId)
    return new Promise<FormAnswer>((resolve, reject) => {
      const abort = () => {
        this.#forms.delete(approval.id)
        reject(new Cancelled())
      }
      if (signal.aborted) return abort()
      signal.addEventListener('abort', abort, { once: true })
      this.#forms.set(approval.id, answer => {
        signal.removeEventListener('abort', abort)
        resolve(answer)
      })
    })
  }

  /**
   * Answers a form: a JSON object is the values; any other answer means the person did not
   * submit. shortcut: only the process that runs the turn resumes it (a form has no
   * `tool.resume` event); add a session event when forms must work across processes.
   */
  async #answerForm(
    approval: RecordOf<'approval'>,
    answer: JsonValue,
  ): Promise<RecordOf<'approval'>> {
    const answered = await this.#resources.patch('approval', approval.id, {
      answer,
      state: 'answered',
    })
    const turnId = approval.relationships?.turn?.data?.id
    const turn = turnId === undefined ? null : await this.#resources.get('turn', turnId)
    const sessionId = turn?.relationships?.session?.data?.id
    if (sessionId !== undefined) this.#publish(answered, sessionId)
    const submitted = typeof answer === 'object' && answer !== null && !Array.isArray(answer)
    const resolve = this.#forms.get(approval.id)
    this.#forms.delete(approval.id)
    if (resolve !== undefined)
      resolve(submitted ? { submitted: true, values: answer } : { submitted: false })
    else if (sessionId !== undefined && turn !== null) await this.#endOrphan(sessionId, turn)
    return answered
  }

  /**
   * Ends a turn that no run of this process runs, as after a restart: the form answer cannot go
   * back to the agent. The turn fails and the session goes idle (ADR 0109, as ADR 0124).
   */
  async #endOrphan(sessionId: string, turn: RecordOf<'turn'>): Promise<void> {
    const snapshot = await this.#snapshot('turn', turn.id)
    if (snapshot === null) return
    const turnEvent = this.#turnSender(sessionId, turn.id, restoreMachine('turn', snapshot))
    await turnEvent('answerHuman')
    await turnEvent('fail', [RESTARTED])
    await this.#freeSession(sessionId)
  }

  /** Runs a tool where it runs: the server, a webhook, or a client (ADR 0008). */
  async #execute(
    ref: ToolRef,
    tool: RecordOf<'tool'>,
    call: ToolCallRequest,
    signal: AbortSignal,
  ): Promise<ClientToolResult> {
    const { sessionId, turnId, toolCallId } = ref
    const fail = (text: string): ClientToolResult => ({ ok: false, error: { message: text } })
    try {
      switch (tool.attributes.execution) {
        case 'server': {
          const handler = this.#options.tools?.[tool.attributes.name]
          if (handler === undefined) return fail(`The server has no handler for ${call.name}.`)
          const context = { session: sessionId, turn: turnId, toolCall: toolCallId, signal }
          return { ok: true, result: await handler(call.arguments, context) }
        }
        case 'webhook':
          return { ok: true, result: await this.#webhook(ref, tool, call) }
        case 'client':
        case 'bridge':
          return await this.#options.bridge.requestClientTool(
            sessionId,
            { toolCall: toolCallId, turn: turnId, name: call.name, arguments: call.arguments },
            { timeoutMs: this.#options.clientToolTimeoutMs ?? 60_000, signal },
          )
      }
    } catch (error) {
      return fail(message(error))
    }
  }

  async #webhook(ref: ToolRef, tool: RecordOf<'tool'>, call: ToolCallRequest): Promise<JsonValue> {
    const url = tool.attributes.webhookUrl
    if (url === null) throw new Error(`The tool ${call.name} has no webhookUrl.`)
    const answer = await callConfiguredWebhook(this.#options.webhooks, this.#options.vault, url, {
      session: ref.sessionId,
      turn: ref.turnId,
      toolCall: ref.toolCallId,
      name: call.name,
      arguments: call.arguments,
    })
    if (
      typeof answer === 'object' &&
      answer !== null &&
      !Array.isArray(answer) &&
      'result' in answer
    )
      return answer['result'] ?? null
    return answer
  }

  async #sessionEvent(
    sessionId: string,
    event: SessionEventName,
    args: JsonValue[],
  ): Promise<void> {
    const machine = (await this.#liveOf(sessionId)).session
    await this.#machineEvent(sessionId, { machine: 'session', id: sessionId, event }, machine, args)
  }

  /** Makes a session idle when an agent still holds its turn. */
  async #freeSession(sessionId: string): Promise<void> {
    const session = await this.machineOf(sessionId)
    if (session.can.stopAgents) await this.#sessionEvent(sessionId, 'stop', [])
  }

  /** Sends an event to a machine, keeps the new state, and sends the event to the clients. */
  async #machineEvent(
    sessionId: string,
    target: MachineTarget,
    machine: SessionMachine | TurnMachine | ToolCallMachine,
    args: JsonValue[],
  ): Promise<void> {
    machine.send(target.event, ...args)
    await this.#mirror(sessionId, target, machine, args)
  }

  /**
   * Keeps the state of a machine in its resource and sends the event to the clients. The
   * machine has the event already: the runtime or the core sent it.
   */
  async #mirror(
    sessionId: string,
    target: MachineTarget,
    machine: SessionMachine | TurnMachine | ToolCallMachine | null,
    args: JsonValue[],
  ): Promise<void> {
    const { id } = target
    const state = machine === null ? TOOL_CALL_STATE_AFTER[target.event] : machine.state.value
    if (state === undefined) throw new Error(`runtime: no state after ${target.event}`)
    const record = await this.#keepState(target, machine, state)
    if (record !== null) this.#publish(record, sessionId)
    if (machine !== null) await this.#snapshots.put(`${target.machine}:${id}`, machine.snapshot())
    this.#options.bridge.emit(sessionId, { type: 'machine', ...target, args })
  }

  /** Keeps the state of a machine in its resource, or gives null for a session that is gone. */
  async #keepState(
    { machine: name, id }: MachineTarget,
    machine: SessionMachine | TurnMachine | ToolCallMachine | null,
    state: string,
  ): Promise<AnyRecord | null> {
    if (name === 'session') {
      if ((await this.#resources.get('session', id)) === null) return null
      return this.#resources.patch('session', id, {
        state: sessionStateOf(state),
        ...(machine instanceof SessionMachine ? { mode: machine.mode } : {}),
      })
    }
    if (name === 'turn')
      return this.#resources.patch('turn', id, {
        state: turnStateOf(state),
        humanKind: machine instanceof TurnMachine ? machine.humanKind : null,
      })
    return this.#resources.patch('tool-call', id, { state: toolCallStateOf(state) })
  }

  /**
   * Sends a record that the HTTP API made or changed to the room of its session, on the same
   * path as the records of the runtime. A browser client then sees the user turns and messages.
   */
  publish(record: AnyRecord, sessionId: string): void {
    this.#publish(record, sessionId)
  }

  /** Sends a changed record of a session to the room of the session. */
  #publish(record: AnyRecord, sessionId: string): void {
    this.#options.bridge.publishRecord(sessionId, record)
  }
}

/**
 * The memory tools `recall` and `remember` that no tool of `tools` names (ADR 0107). A registry
 * tool with the same name wins, because two tools with one name stop the turn; `report` gets
 * an error for each memory tool that it hides.
 */
function memoryTools(
  tools: readonly Tool[],
  store: MemoryStore,
  scope: { session: string; user?: string },
  report: (error: Error) => void,
): Tool[] {
  return [recallTool({ store, scope }), rememberTool({ store, scope })].filter(tool => {
    const free = tools.every(other => other.name !== tool.name)
    if (!free)
      report(new Error(`The registry tool ${tool.name} hides the memory tool ${tool.name}.`))
    return free
  })
}

/** A provider can give the same tool-call id in two turns, so the resource id has the turn. */
const callIdOf = (turnId: string, coreId: string): string => `${turnId}-${coreId}`

/** True when the answer of a person approves the tool call. */
const isApproval = (answer: JsonValue): boolean =>
  answer === true || answer === 'approve' || answer === 'approved'

/** Starts the `invoke_agent` span of a turn. The request span is a link, not the parent. */
function startRunSpan(tracer: Tracer, start: TurnStart): Span {
  const { sessionId, turn, agent, link } = start
  const model = agent.attributes.model
  // The run outlives the request, so the request span is a link, not the parent.
  const links: Link[] = link === undefined ? [] : [{ context: link }]
  return tracer.startSpan(`${GEN_AI_OPERATIONS.invokeAgent} ${agent.attributes.name}`, {
    kind: SpanKind.INTERNAL,
    links,
    attributes: otelAttributes({
      [GEN_AI.operationName]: GEN_AI_OPERATIONS.invokeAgent,
      [GEN_AI.agentName]: agent.attributes.name,
      [GEN_AI.agentId]: agent.id,
      [GEN_AI.conversationId]: sessionId,
      [GEN_AI.turnId]: turn.id,
      ...(model === null ? {} : { [GEN_AI.requestModel]: model }),
    }),
  })
}

/** The usage with 0 for each count that it does not have. */
const fullUsage = (usage: Partial<Usage>): Usage => ({
  inputTokens: usage.inputTokens ?? 0,
  outputTokens: usage.outputTokens ?? 0,
  cacheReadTokens: usage.cacheReadTokens ?? 0,
  cacheWriteTokens: usage.cacheWriteTokens ?? 0,
})

/** The sum of a total and the usage of one model request. */
function addUsage(total: Usage | undefined, usage: TokenUsage): Usage {
  const before = fullUsage(total ?? {})
  return {
    inputTokens: before.inputTokens + usage.inputTokens,
    outputTokens: before.outputTokens + usage.outputTokens,
    cacheReadTokens: before.cacheReadTokens + (usage.cacheReadTokens ?? 0),
    cacheWriteTokens: before.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
  }
}

/** The state of a tool call after each event, for the machine events of the core. */
const TOOL_CALL_STATE_AFTER: Partial<Record<string, ToolCallState>> = {
  requestApproval: 'awaitingApproval',
  approve: 'running',
  deny: 'denied',
  run: 'running',
  succeed: 'succeeded',
  fail: 'failed',
  cancel: 'cancelled',
}

/** The error of a turn whose run stopped at a restart of the server. */
const RESTARTED = 'The server restarted during the turn. Start a new turn to go on.'

/** The run of a turn stopped. */
class Cancelled extends Error {
  constructor() {
    super('The turn stopped.')
  }
}

function sessionStateOf(state: string): SessionState {
  const found = SESSION_STATES.find(candidate => candidate === state)
  if (found === undefined) throw new Error(`runtime: unknown session state ${state}`)
  return found
}

function turnStateOf(state: string): TurnState {
  const found = TURN_STATES.find(candidate => candidate === state)
  if (found === undefined) throw new Error(`runtime: unknown turn state ${state}`)
  return found
}

function toolCallStateOf(state: string): ToolCallState {
  const found = TOOL_CALL_STATES.find(candidate => candidate === state)
  if (found === undefined) throw new Error(`runtime: unknown tool-call state ${state}`)
  return found
}

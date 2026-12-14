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
      loading = this.#snapshot('session', sessionId).then(snapshot => {
        const session =
          snapshot === null ? new SessionMachine() : restoreMachine('session', snapshot)
        const restored: Live = { session, turns: new Map() }
        this.#live.set(sessionId, restored)
        this.#loading.delete(sessionId)
        return restored
      })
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
    this.#runTurn(live, sessionId, turn, agent, user, options.link)
  }

  /**
   * Runs one agent turn in the background. When the turn ends and the session machine gives
   * the turn to the next agent of the queue, the run of the next turn starts. The next turn has
   * this turn as its parent (ADR 0101).
   */
  #runTurn(
    live: Live,
    sessionId: string,
    turn: RecordOf<'turn'>,
    agent: RecordOf<'agent'>,
    user: string | null,
    link: SpanContext | undefined,
  ): void {
    const machine = new TurnMachine()
    const abort = new AbortController()
    const entry = { machine, abort, done: Promise.resolve() }
    live.turns.set(turn.id, entry)
    entry.done = this.#traced(sessionId, turn, agent, machine, abort.signal, user, link)
      .finally(() => live.turns.delete(turn.id))
      .then(() => this.#nextAgent(live, sessionId, turn, user, link))
  }

  async #nextAgent(
    live: Live,
    sessionId: string,
    previous: RecordOf<'turn'>,
    user: string | null,
    link: SpanContext | undefined,
  ): Promise<void> {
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
    this.#runTurn(live, sessionId, turn, agent, user, link)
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
    const approved = answer === true || answer === 'approve' || answer === 'approved'
    const reason = approved ? undefined : 'The user denied the tool call.'
    const answered = await this.#resources.patch('approval', approval.id, {
      answer,
      state: 'answered',
    })
    const turnId = approval.relationships?.turn?.data?.id
    const toolCall = approval.relationships?.toolCall?.data?.id
    const turn = turnId === undefined ? null : await this.#resources.get('turn', turnId)
    const sessionId = turn?.relationships?.session?.data?.id
    if (sessionId === undefined || turn === null || toolCall === undefined) {
      this.#approvals.get(approval.id)?.(approved, reason)
      this.#approvals.delete(approval.id)
      return answered
    }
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
    if (!runs) await this.#resumeOrphan(sessionId, turn, toolCall, approved, reason)
    return answered
  }

  /**
   * Resumes a tool call that no run of this process waits for, as after a restart (ADR 0124).
   * The machines come back from their snapshots. The call runs (or is denied), then the turn
   * ends with an error, because no run of the model goes on, and the session goes idle.
   */
  async #resumeOrphan(
    sessionId: string,
    turn: RecordOf<'turn'>,
    toolCallId: string,
    approved: boolean,
    reason: string | undefined,
  ): Promise<void> {
    const turnSnapshot = await this.#snapshot('turn', turn.id)
    const callSnapshot = await this.#snapshot('tool-call', toolCallId)
    const call = await this.#resources.get('tool-call', toolCallId)
    if (turnSnapshot === null || callSnapshot === null || call === null) return
    const turnMachine = restoreMachine('turn', turnSnapshot)
    const callMachine = restoreMachine('tool-call', callSnapshot)
    const turnEvent = (event: TurnEventName, args: JsonValue[] = []) =>
      this.#machineEvent(sessionId, { machine: 'turn', id: turn.id, event }, turnMachine, args)
    const callEvent = (event: ToolCallEventName, args: JsonValue[] = []) =>
      this.#machineEvent(
        sessionId,
        { machine: 'tool-call', id: toolCallId, event },
        callMachine,
        args,
      )
    if (turnMachine.can.answerHuman) await turnEvent('answerHuman')
    const toolId = call.relationships?.tool?.data?.id
    const tool = toolId === undefined ? null : await this.#resources.get('tool', toolId)
    let saved: Partial<RecordOf<'tool-call'>['attributes']>
    if (approved && tool !== null && callMachine.can.approve) {
      await callEvent('approve')
      const { name, arguments: args } = call.attributes
      const result = await this.#execute(
        sessionId,
        turn.id,
        toolCallId,
        tool,
        { name, arguments: args },
        new AbortController().signal,
      )
      if (result.ok) await callEvent('succeed')
      else await callEvent('fail', [result.error.message])
      saved = result.ok
        ? { result: result.result, error: null }
        : { result: null, error: result.error.message }
    } else {
      const why = reason ?? 'The tool of the call does not exist.'
      if (callMachine.can.deny) await callEvent('deny', [why])
      saved = { result: null, error: why }
    }
    this.#publish(await this.#resources.patch('tool-call', toolCallId, saved), sessionId)
    if (turnMachine.can.receiveToolResult) await turnEvent('receiveToolResult', [toolCallId])
    if (turnMachine.can.fail) await turnEvent('fail', [RESTARTED])
    const session = await this.machineOf(sessionId)
    if (session.can.stopAgents) await this.#sessionEvent(sessionId, 'stop', [])
  }

  /** Cancels a turn that no run of this process runs, and its open tool calls (ADR 0124). */
  async #stopOrphan(sessionId: string, turn: RecordOf<'turn'>): Promise<void> {
    for (const call of await this.#resources.list('tool-call', { turn: turn.id })) {
      const snapshot = await this.#snapshot('tool-call', call.id)
      if (snapshot === null) continue
      const machine = restoreMachine('tool-call', snapshot)
      if (machine.can.cancel)
        await this.#machineEvent(
          sessionId,
          { machine: 'tool-call', id: call.id, event: 'cancel' },
          machine,
          [],
        )
    }
    const snapshot = await this.#snapshot('turn', turn.id)
    if (snapshot !== null) {
      const machine = restoreMachine('turn', snapshot)
      if (machine.can.cancel)
        await this.#machineEvent(
          sessionId,
          { machine: 'turn', id: turn.id, event: 'cancel' },
          machine,
          [],
        )
    }
    const session = await this.machineOf(sessionId)
    if (session.can.stopAgents) await this.#sessionEvent(sessionId, 'stop', [])
  }

  /** Runs a turn in its `invoke_agent` span (ADR 0065). */
  async #traced(
    sessionId: string,
    turn: RecordOf<'turn'>,
    agent: RecordOf<'agent'>,
    machine: TurnMachine,
    signal: AbortSignal,
    user: string | null,
    link: SpanContext | undefined,
  ): Promise<void> {
    const tracer = this.#options.tracer ?? defaultTracer()
    const model = agent.attributes.model
    // The run outlives the request, so the request span is a link, not the parent.
    const links: Link[] = link === undefined ? [] : [{ context: link }]
    const span = tracer.startSpan(`${GEN_AI_OPERATIONS.invokeAgent} ${agent.attributes.name}`, {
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
  }

  /** Adds the usage of one model request to the turn, to the clients and to the cost tracker. */
  async #addUsage(context: RunContext, usage: TokenUsage, costUsd: number): Promise<void> {
    const { sessionId, turn, agent, user } = context
    const current = await this.#resources.find('turn', turn.id)
    const before = current.attributes.usage
    const changed = await this.#resources.patch('turn', turn.id, {
      usage: {
        inputTokens: before.inputTokens + usage.inputTokens,
        outputTokens: before.outputTokens + usage.outputTokens,
        cacheReadTokens: before.cacheReadTokens + (usage.cacheReadTokens ?? 0),
        cacheWriteTokens: before.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
      },
      costUsd: current.attributes.costUsd + costUsd,
    })
    this.#publish(changed, sessionId)
    const session = await this.#resources.get('session', sessionId)
    if (session !== null) {
      const total = session.attributes.usage
      const updated = await this.#resources.patch('session', sessionId, {
        usage: addUsage(total, usage),
        costUsd: (session.attributes.costUsd ?? 0) + costUsd,
      })
      this.#publish(updated, sessionId)
    }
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

  async #run(context: RunContext): Promise<void> {
    const { sessionId, turn, agent, machine, signal } = context
    const turnEvent = (event: TurnEventName, args: JsonValue[] = []) =>
      this.#machineEvent(sessionId, { machine: 'turn', id: turn.id, event }, machine, args)
    const agents = this.#options.agents
    if (agents !== undefined) return this.#runAgent(agents, context)
    let assistant: RecordOf<'message'> | null = null
    let text = ''
    const thinking: MessagePart[] = []
    const assistantMessage = async (): Promise<RecordOf<'message'>> => {
      if (assistant === null) {
        assistant = await this.#resources.insert('message', {
          attributes: { role: 'assistant', parts: [] },
          relationships: { turn: { data: { type: 'turn', id: turn.id } } },
        })
        this.#publish(assistant, sessionId)
      }
      return assistant
    }
    try {
      await turnEvent('stream')
      const runTurn = this.#options.runTurn
      if (runTurn === undefined) throw new Error('The server has no turn runner.')
      const session = await this.#resources.find('session', sessionId)
      const run: TurnRun = {
        session,
        turn,
        agent,
        history: await this.#history(sessionId, turn.id),
        tools: await this.#toolsOf(agent),
        signal,
        text: async delta => {
          if (signal.aborted) return
          const message = await assistantMessage()
          text += delta
          this.#options.bridge.emit(sessionId, {
            type: 'token.delta',
            turn: turn.id,
            message: message.id,
            text: delta,
          })
        },
        thinking: async (thought, signature = null) => {
          if (signal.aborted) return
          await assistantMessage()
          thinking.push({ type: 'thinking', text: thought, signature })
        },
        callTool: call => this.#callTool(context, call),
        addUsage: async (partial, costUsd) => {
          const usage: TokenUsage = {
            inputTokens: partial.inputTokens ?? 0,
            outputTokens: partial.outputTokens ?? 0,
            cacheReadTokens: partial.cacheReadTokens ?? 0,
            cacheWriteTokens: partial.cacheWriteTokens ?? 0,
          }
          const price = priceOf(agent.attributes.model ?? '', this.#options.prices ?? MODEL_PRICES)
          await this.#addUsage(context, usage, costUsd ?? (price ? costOf(price, usage) : 0))
        },
      }
      await runTurn(run)
      if (signal.aborted) throw new Cancelled()
      await this.#finishMessage(sessionId, assistant, thinking, text)
      await turnEvent('finish')
      await this.#sessionEvent(sessionId, 'agentDone', [])
      this.#options.bridge.emit(sessionId, {
        type: 'notification',
        kind: 'run-done',
        title: `${agent.attributes.name} is done.`,
        turn: turn.id,
      })
    } catch (error) {
      await this.#finishMessage(sessionId, assistant, thinking, text)
      if (signal.aborted || error instanceof Cancelled) {
        await turnEvent('cancel')
        if ((await this.#liveOf(sessionId)).session.can.stopAgents)
          await this.#sessionEvent(sessionId, 'stop', [])
        return
      }
      this.#options.onError?.(error)
      await turnEvent('fail', [message(error)])
      await this.#sessionEvent(sessionId, 'agentDone', [])
      this.#options.bridge.emit(sessionId, {
        type: 'notification',
        kind: 'error',
        title: `The turn of ${agent.attributes.name} failed.`,
        turn: turn.id,
      })
    }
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
    const { sessionId, turn, agent: record, machine, signal } = context
    // A provider can give the same tool-call id in two turns, so the resource id has the turn.
    const callId = (coreId: string) => `${turn.id}-${coreId}`
    const turnTarget = (event: TurnEventName): MachineTarget => ({
      machine: 'turn',
      id: turn.id,
      event,
    })
    const texts = new Map<string, string>()
    try {
      const session = await this.#resources.find('session', sessionId)
      const tools = (await this.#toolsOf(record)).map((tool): Tool => ({
        name: tool.attributes.name,
        description: tool.attributes.description,
        inputSchema: tool.attributes.inputSchema,
        approval: tool.attributes.approval,
        run: async (args, context) => {
          const result = await this.#execute(
            sessionId,
            turn.id,
            callId(context.toolCallId),
            tool,
            { name: tool.attributes.name, arguments: args },
            context.signal,
          )
          if (!result.ok) throw new Error(result.error.message)
          return result.result
        },
      }))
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
          form: (request, formSignal) => this.#waitForForm(sessionId, request, formSignal),
          approve: async (request, approvalSignal) => {
            const answer = await this.#waitForApproval(
              sessionId,
              turn.id,
              callId(request.toolCall),
              request.name,
              approvalSignal,
            )
            return answer.approved ? { approved: true } : { approved: false, reason: 'denied' }
          },
        },
      )
      for await (const event of events) await this.#agentEvent(context, event, callId, texts)
    } catch (error) {
      if (!signal.aborted) this.#options.onError?.(error)
      if (signal.aborted && machine.can.cancel)
        await this.#machineEvent(sessionId, turnTarget('cancel'), machine, [])
      else if (machine.can.fail)
        await this.#machineEvent(sessionId, turnTarget('fail'), machine, [message(error)])
    }
    const name = record.attributes.name
    const state = machine.state.value
    if (state === 'cancelled') {
      if ((await this.#liveOf(sessionId)).session.can.stopAgents)
        await this.#sessionEvent(sessionId, 'stop', [])
      return
    }
    if (state !== 'done' && machine.can.fail)
      await this.#machineEvent(sessionId, turnTarget('fail'), machine, ['The agent stopped.'])
    await this.#sessionEvent(sessionId, 'agentDone', [])
    this.#options.bridge.emit(sessionId, {
      type: 'notification',
      kind: machine.state.value === 'done' ? 'run-done' : 'error',
      title: machine.state.value === 'done' ? `${name} is done.` : `The turn of ${name} failed.`,
      turn: turn.id,
    })
  }

  /** Keeps one event of a core Agent in the store, and sends it to the clients. */
  async #agentEvent(
    context: RunContext,
    event: AgentEvent,
    callId: (coreId: string) => string,
    texts: Map<string, string>,
  ): Promise<void> {
    const { sessionId, turn, machine } = context
    switch (event.type) {
      case 'machine': {
        if (event.machine === 'turn') {
          const toolArgs = event.event === 'requestTool' || event.event === 'receiveToolResult'
          const args = toolArgs ? event.args.map(arg => callId(String(arg))) : event.args
          await this.#mirror(
            sessionId,
            { machine: 'turn', id: turn.id, event: event.event },
            machine,
            args,
          )
        } else
          await this.#mirror(
            sessionId,
            { machine: 'tool-call', id: callId(event.id), event: event.event },
            null,
            event.args,
          )
        return
      }
      case 'tool-call': {
        const tool = await this.#options.registry.findByName('tool', event.name)
        const record = await this.#resources.insert('tool-call', {
          id: callId(event.toolCall),
          attributes: { name: event.name, arguments: event.arguments },
          relationships: {
            turn: { data: { type: 'turn', id: turn.id } },
            tool: { data: tool === null ? null : { type: 'tool', id: tool.id } },
          },
        })
        this.#publish(record, sessionId)
        return
      }
      case 'tool-result': {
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
        return
      }
      case 'text-delta': {
        const before = texts.get(event.message)
        if (before === undefined)
          await this.#putMessage(sessionId, turn.id, event.message, 'assistant', [])
        texts.set(event.message, (before ?? '') + event.text)
        this.#options.bridge.emit(sessionId, {
          type: 'token.delta',
          turn: turn.id,
          message: event.message,
          text: event.text,
        })
        return
      }
      case 'message': {
        const { role, parts } = storedMessage(event.message, callId)
        await this.#putMessage(sessionId, turn.id, event.id, role, parts)
        return
      }
      case 'usage':
        await this.#addUsage(context, event.usage, event.costUsd)
        return
      default:
        // `approval` (the approve hook handles it), `summary`, `retry` and `done` need no
        // change of the store.
        return
    }
  }

  /** Adds or changes a message of a turn, with the id that the core gave. */
  async #putMessage(
    sessionId: string,
    turnId: string,
    id: string,
    role: 'user' | 'assistant' | 'tool',
    parts: RecordOf<'message'>['attributes']['parts'],
  ): Promise<void> {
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

  async #finishMessage(
    sessionId: string,
    assistant: RecordOf<'message'> | null,
    thinking: readonly MessagePart[],
    text: string,
  ) {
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
    const { sessionId, machine: turnMachine, signal } = context
    const turnId = context.turn.id
    const tool = await this.#options.registry.findByName('tool', call.name)
    let record = await this.#resources.insert('tool-call', {
      attributes: { name: call.name, arguments: call.arguments },
      relationships: {
        turn: { data: { type: 'turn', id: turnId } },
        tool: { data: tool === null ? null : { type: 'tool', id: tool.id } },
      },
    })
    this.#publish(record, sessionId)
    const id = record.id
    const machine = new ToolCallMachine()
    const callEvent = (event: ToolCallEventName, args: JsonValue[] = []) =>
      this.#machineEvent(sessionId, { machine: 'tool-call', id, event }, machine, args)
    const turnEvent = (event: TurnEventName, args: JsonValue[] = []) =>
      this.#machineEvent(sessionId, { machine: 'turn', id: turnId, event }, turnMachine, args)
    const save = async (attributes: Partial<RecordOf<'tool-call'>['attributes']>) => {
      record = await this.#resources.patch('tool-call', id, attributes)
      this.#publish(record, sessionId)
    }

    await turnEvent('requestTool', [id])
    let outcome: ToolOutcome
    try {
      if (tool === null) {
        await callEvent('deny', [`No tool has the name ${call.name}.`])
        outcome = {
          toolCall: id,
          ok: false,
          error: `No tool has the name ${call.name}.`,
          denied: true,
        }
      } else {
        // The check comes before the approval, so nobody approves a call that cannot run.
        const invalid = checkToolArguments(call.name, tool.attributes.inputSchema, call.arguments)
        if (invalid !== null) {
          await callEvent('run')
          await callEvent('fail', [invalid])
          outcome = { toolCall: id, ok: false, error: invalid }
        } else {
          const policy = tool.attributes.approval
          let approved = policy === 'auto'
          let reason = 'The approval policy of the tool denies it.'
          if (policy === 'ask') {
            await callEvent('requestApproval')
            const answer = await this.#askApproval(sessionId, turnId, id, tool, turnMachine, signal)
            approved = answer.approved
            reason = answer.reason ?? reason
            if (approved) await callEvent('approve')
          } else if (approved) await callEvent('run')
          if (!approved) {
            await callEvent('deny', [reason])
            outcome = { toolCall: id, ok: false, error: reason, denied: true }
          } else {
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
            const result = await this.#execute(sessionId, turnId, id, tool, call, signal)
            if (!result.ok) span.fail(result.error.message)
            span.end()
            if (result.ok) {
              await callEvent('succeed')
              outcome = { toolCall: id, ok: true, result: result.result }
            } else {
              await callEvent('fail', [result.error.message])
              outcome = { toolCall: id, ok: false, error: result.error.message }
            }
          }
        }
      }
    } catch (error) {
      if (machine.can.cancel) await callEvent('cancel')
      throw error
    }
    await save(
      outcome.ok ? { result: outcome.result, error: null } : { result: null, error: outcome.error },
    )
    if (turnMachine.can.receiveToolResult) await turnEvent('receiveToolResult', [id])
    return outcome
  }

  async #askApproval(
    sessionId: string,
    turnId: string,
    toolCallId: string,
    tool: RecordOf<'tool'>,
    turnMachine: TurnMachine,
    signal: AbortSignal,
  ): Promise<{ approved: boolean; reason?: string }> {
    const kind: HumanKind = 'approval'
    const answer = this.#waitForApproval(
      sessionId,
      turnId,
      toolCallId,
      tool.attributes.name,
      signal,
    )
    await this.#machineEvent(
      sessionId,
      { machine: 'turn', id: turnId, event: 'requestHuman' },
      turnMachine,
      [kind],
    )
    const result = await answer
    await this.#machineEvent(
      sessionId,
      { machine: 'turn', id: turnId, event: 'answerHuman' },
      turnMachine,
      [],
    )
    return result
  }

  /**
   * Makes the approval resource of a tool call, tells the clients, and waits for the answer of
   * a person (a PATCH of the approval). An abort of the turn rejects.
   */
  async #waitForApproval(
    sessionId: string,
    turnId: string,
    toolCallId: string,
    toolName: string,
    signal: AbortSignal,
  ): Promise<{ approved: boolean; reason?: string }> {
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
    const machine = restoreMachine('turn', snapshot)
    const target = (event: TurnEventName): MachineTarget => ({
      machine: 'turn',
      id: turn.id,
      event,
    })
    if (machine.can.answerHuman)
      await this.#machineEvent(sessionId, target('answerHuman'), machine, [])
    if (machine.can.fail) await this.#machineEvent(sessionId, target('fail'), machine, [RESTARTED])
    const session = await this.machineOf(sessionId)
    if (session.can.stopAgents) await this.#sessionEvent(sessionId, 'stop', [])
  }

  /** Runs a tool where it runs: the server, a webhook, or a client (ADR 0008). */
  async #execute(
    sessionId: string,
    turnId: string,
    toolCallId: string,
    tool: RecordOf<'tool'>,
    call: ToolCallRequest,
    signal: AbortSignal,
  ): Promise<ClientToolResult> {
    const fail = (text: string): ClientToolResult => ({ ok: false, error: { message: text } })
    try {
      switch (tool.attributes.execution) {
        case 'server': {
          const handler = this.#options.tools?.[tool.attributes.name]
          if (handler === undefined) return fail(`The server has no handler for ${call.name}.`)
          const result = await handler(call.arguments, {
            session: sessionId,
            turn: turnId,
            toolCall: toolCallId,
            signal,
          })
          return { ok: true, result }
        }
        case 'webhook':
          return {
            ok: true,
            result: await this.#webhook(sessionId, turnId, toolCallId, tool, call),
          }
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

  async #webhook(
    sessionId: string,
    turnId: string,
    toolCallId: string,
    tool: RecordOf<'tool'>,
    call: ToolCallRequest,
  ): Promise<JsonValue> {
    const url = tool.attributes.webhookUrl
    if (url === null) throw new Error(`The tool ${call.name} has no webhookUrl.`)
    const answer = await callConfiguredWebhook(this.#options.webhooks, this.#options.vault, url, {
      session: sessionId,
      turn: turnId,
      toolCall: toolCallId,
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
    if (target.machine === 'session') {
      const record = await this.#resources.get('session', id)
      if (record !== null) {
        const changed = await this.#resources.patch('session', id, {
          state: sessionStateOf(state),
          ...(machine instanceof SessionMachine ? { mode: machine.mode } : {}),
        })
        this.#publish(changed, sessionId)
      }
    } else if (target.machine === 'turn') {
      const record = await this.#resources.patch('turn', id, {
        state: turnStateOf(state),
        humanKind: machine instanceof TurnMachine ? machine.humanKind : null,
      })
      this.#publish(record, sessionId)
    } else {
      const record = await this.#resources.patch('tool-call', id, { state: toolCallStateOf(state) })
      this.#publish(record, sessionId)
    }
    if (machine !== null) await this.#snapshots.put(`${target.machine}:${id}`, machine.snapshot())
    this.#options.bridge.emit(sessionId, { type: 'machine', ...target, args })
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

/** The sum of a total and the usage of one model request. */
function addUsage(total: Usage | undefined, usage: TokenUsage): Usage {
  return {
    inputTokens: (total?.inputTokens ?? 0) + usage.inputTokens,
    outputTokens: (total?.outputTokens ?? 0) + usage.outputTokens,
    cacheReadTokens: (total?.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0),
    cacheWriteTokens: (total?.cacheWriteTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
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

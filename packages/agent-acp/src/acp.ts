// A Foreman agent on a CLI agent over ACP (ADR 0045): Claude Code (through an ACP adapter),
// Codex, Gemini CLI and other agents that speak the Agent Client Protocol over stdio. Each turn
// starts the process, makes a session, sends one prompt and reads the session updates. A
// permission request of the agent goes to the `approve` function of the run. Node only.
import { PROTOCOL_VERSION, client, methods, ndJsonStream } from '@agentclientprotocol/sdk'
import type {
  McpServer,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
  ToolCallContent,
} from '@agentclientprotocol/sdk'
import { runAgentTurn } from '@foreman-ts/core'
import type {
  Agent,
  AgentEvent,
  AgentTurn,
  RunOptions,
  TurnInput,
  TurnResult,
} from '@foreman-ts/core'
import { toJsonObject } from './json'
import type { AgentProcess, CommandConfig } from './process'
import { startProcess, webStreams } from './process'
import { lastUserText, promptOf } from './prompt'
import { AsyncQueue } from './queue'

export interface AcpAgentConfig extends CommandConfig {
  name: string
  /** The MCP servers to give to the session of the agent. */
  mcpServers?: McpServer[]
  /** The time to wait for the agent to stop after `session/cancel`. The default is 2000 ms. */
  cancelGraceMs?: number
  /**
   * Keep the process and the session open between turns (ADR 0153). The default is false: each
   * turn starts a new process. With true, make one `AcpAgent` for each Foreman session, and call
   * `close()` when that session ends, so two sessions never share one agent session.
   */
  keepSession?: boolean
}

type Item =
  | { kind: 'update'; update: SessionUpdate }
  | {
      kind: 'permission'
      request: RequestPermissionRequest
      answer: (response: RequestPermissionResponse) => void
    }
  | { kind: 'stop'; response: PromptResponse }
  | { kind: 'error'; error: unknown }

/** The text of the content of a tool call. */
function contentText(content: readonly ToolCallContent[] | null | undefined): string {
  return (content ?? [])
    .map(item => (item.type === 'content' && item.content.type === 'text' ? item.content.text : ''))
    .join('')
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The open process and session of an agent (ADR 0153). */
interface Live {
  child: AgentProcess
  written(): Promise<void>
  connection: ReturnType<ReturnType<typeof client>['connect']>
  sessionId: string
  state: LiveState
}

interface LiveState {
  /** The queue of the turn that runs, or null between turns. */
  queue: AsyncQueue<Item> | null
  closed: boolean
}

/** Stops the process of a session. */
function closeLive(live: Live, graceMs = 0) {
  if (live.state.closed) return
  live.state.closed = true
  live.child.child.stdin.end()
  const timer = setTimeout(() => live.child.kill(), graceMs)
  void live.child.exited.then(() => clearTimeout(timer))
}

function exitError(child: AgentProcess, code: number | null): Error {
  const tail = child.stderrTail()
  return new Error(`The agent process stopped with the code ${code}${tail ? `: ${tail}` : ''}`)
}

/** Sends `initialize` and `session/new`, and gives the id of the session. */
async function newSession(live: Live, config: AcpAgentConfig): Promise<string> {
  const { agent } = live.connection
  try {
    await agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'foreman', version: '0.0.0' },
    })
    const session = await agent.request(methods.agent.session.new, {
      cwd: config.cwd ?? process.cwd(),
      mcpServers: config.mcpServers ?? [],
    })
    return session.sessionId
  } catch (error) {
    if (!live.child.child.stdout.readableEnded) throw error
    // The process stopped. Its exit code and stderr tell more than the closed connection.
    closeLive(live, config.cancelGraceMs ?? 2000)
    throw exitError(live.child, await live.child.exited)
  }
}

/** Starts the process, then the session. */
async function openLive(config: AcpAgentConfig, signal: AbortSignal): Promise<Live> {
  const { process: child, started } = startProcess(config)
  const state: LiveState = { queue: null, closed: false }
  const app = client({ name: 'foreman' })
    .onNotification(methods.client.session.update, ({ params }) => {
      state.queue?.push({ kind: 'update', update: params.update })
    })
    .onRequest(
      methods.client.session.requestPermission,
      ({ params }) =>
        new Promise<RequestPermissionResponse>(answer => {
          if (state.queue) state.queue.push({ kind: 'permission', request: params, answer })
          else answer({ outcome: { outcome: 'cancelled' } })
        }),
    )
  const streams = webStreams(child.child)
  const live: Live = {
    child,
    written: streams.written,
    connection: app.connect(ndJsonStream(streams.input, streams.output)),
    sessionId: '',
    state,
  }
  void child.exited.then(code => {
    state.closed = true
    state.queue?.push({ kind: 'error', error: exitError(child, code) })
  })
  const onAbort = () => closeLive(live)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    await started
    live.sessionId = await newSession(live, config)
    signal.throwIfAborted()
  } catch (error) {
    closeLive(live)
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  return live
}

/**
 * A Foreman agent on a CLI agent over ACP. By default each turn starts the process and stops it
 * after the turn. With `keepSession`, the process and its session stay open between turns;
 * `close()`, a stopped turn or an error stops them. One agent has one session and runs one turn
 * at a time.
 */
export class AcpAgent implements Agent {
  readonly name: string
  readonly config: AcpAgentConfig
  /** The process of each turn that runs, and the kept one. */
  #open = new Set<Live>()
  /** The session that the next turn takes. A turn that runs has its session for itself. */
  #kept: Live | null = null

  constructor(config: AcpAgentConfig) {
    this.name = config.name
    this.config = config
  }

  /** With `keepSession`, a host keeps one agent for each Foreman session (ADR 0195). */
  get perSession(): boolean {
    return this.config.keepSession === true
  }

  /** Stops each process and its session. The next turn starts a new one. */
  close(): void {
    this.#kept = null
    for (const live of this.#open) closeLive(live, this.config.cancelGraceMs ?? 2000)
  }

  /** The kept session, if it is open. No other turn can take it after this. */
  #take(): Live | null {
    const live = this.#kept
    this.#kept = null
    return live && !live.state.closed ? live : null
  }

  async #start(signal: AbortSignal): Promise<Live> {
    const live = await openLive(this.config, signal)
    this.#open.add(live)
    void live.child.exited.then(() => this.#open.delete(live))
    return live
  }

  /** Keeps the session of a turn that ended, or stops it. */
  #release(live: Live, ok: boolean): void {
    // An error can leave the session in a bad state: the next turn starts a new one.
    if (ok && this.config.keepSession && !this.#kept) this.#kept = live
    else closeLive(live)
  }

  run(input: TurnInput, options: RunOptions = {}): AsyncGenerator<AgentEvent, TurnResult> {
    const config = this.config
    const take = () => this.#take()
    const start = (signal: AbortSignal) => this.#start(signal)
    const release = (live: Live, ok: boolean) => this.#release(live, ok)
    return runAgentTurn(input, options, {}, async function* (turn: AgentTurn) {
      const open = take()
      const live = open ?? (await start(turn.signal))
      const queue = new AsyncQueue<Item>()
      live.state.queue = queue
      const stop = () => {
        // Close stdin after the cancel and the answers are written, then kill after the grace time.
        void live.connection.agent
          .notify(methods.agent.session.cancel, { sessionId: live.sessionId })
          .catch(() => undefined)
          .then(live.written)
          .finally(() => closeLive(live, config.cancelGraceMs ?? 2000))
      }
      turn.signal.addEventListener('abort', stop, { once: true })
      let ok = false
      try {
        // A new session gets the earlier messages as a transcript; an open one has them.
        sendPrompt(live, queue, open ? lastUserText(input.history) : promptOf(input.history))
        ok = yield* readItems(turn, queue)
      } finally {
        turn.signal.removeEventListener('abort', stop)
        live.state.queue = null
        cancelPermissions(queue)
        if (!turn.signal.aborted) release(live, ok)
      }
    })
  }
}

/** Sends the prompt. The answer, or the error, goes into the queue of the turn. */
function sendPrompt(live: Live, queue: AsyncQueue<Item>, text: string): void {
  live.connection.agent
    .request(methods.agent.session.prompt, {
      sessionId: live.sessionId,
      prompt: [{ type: 'text', text }],
    })
    .then(
      response => queue.push({ kind: 'stop', response }),
      (error: unknown) => queue.push({ kind: 'error', error }),
    )
}

/** Reads the items of the queue until the agent stops. It gives true when the turn is done. */
async function* readItems(
  turn: AgentTurn,
  queue: AsyncQueue<Item>,
): AsyncGenerator<AgentEvent, true> {
  for (;;) {
    const item = await queue.next()
    if (item.kind === 'stop') {
      if (item.response.stopReason === 'refusal') throw new Error('The agent refused the prompt.')
      return true
    }
    if (item.kind === 'error') throw new Error(errorText(item.error))
    if (item.kind === 'permission') yield* answerPermission(turn, item.request, item.answer)
    else yield* applyUpdate(turn, item.update)
  }
}

/** The option of a permission request that matches the answer of the person. */
function permissionOutcome(
  request: RequestPermissionRequest,
  approved: boolean,
): RequestPermissionResponse {
  const kinds = approved ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always']
  const option = request.options.find(o => kinds.includes(o.kind))
  return {
    outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' },
  }
}

/** Answers the permission requests that the turn did not read before it ended. */
function cancelPermissions(queue: AsyncQueue<Item>): void {
  for (const item of queue.drain())
    if (item.kind === 'permission') item.answer({ outcome: { outcome: 'cancelled' } })
}

/** Asks the run for a permission request of the agent, then answers the agent. */
async function* answerPermission(
  turn: AgentTurn,
  request: RequestPermissionRequest,
  answer: (response: RequestPermissionResponse) => void,
): AsyncGenerator<AgentEvent, void> {
  const call = request.toolCall
  const name = call.name ?? call.title ?? 'tool'
  if (!turn.hasCall(call.toolCallId))
    yield* turn.toolCall(call.toolCallId, name, toJsonObject(call.rawInput), { defer: true })
  let response: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } }
  try {
    response = permissionOutcome(request, yield* turn.approveCall(call.toolCallId))
  } finally {
    // The agent also gets an answer when the turn stops: ACP asks for it after a cancel.
    answer(response)
  }
}

/** Gives a session update of the agent to the turn. */
function* applyUpdate(
  turn: AgentTurn,
  update: SessionUpdate,
): Generator<AgentEvent, void, undefined> {
  if (update.sessionUpdate === 'agent_message_chunk') {
    if (update.content.type === 'text') yield* turn.text(update.content.text)
  } else if (update.sessionUpdate === 'tool_call') {
    yield* turn.toolCall(
      update.toolCallId,
      update.name ?? update.title,
      toJsonObject(update.rawInput),
      {
        defer: true,
      },
    )
    yield* applyStatus(turn, update)
  } else if (update.sessionUpdate === 'tool_call_update') {
    yield* applyStatus(turn, update)
  }
}

/** Starts a tool call that runs, or gives the result of a tool call that ended. */
function* applyStatus(
  turn: AgentTurn,
  update: Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>,
): Generator<AgentEvent, void, undefined> {
  if (update.status === 'in_progress') yield* turn.startCall(update.toolCallId)
  if (update.status === 'completed' || update.status === 'failed')
    yield* resultOf(turn, { ...update, status: update.status })
}

/** The result of a tool call that the agent ran. */
function resultOf(
  turn: AgentTurn,
  call: {
    toolCallId: string
    status: 'completed' | 'failed'
    content?: readonly ToolCallContent[] | null
    rawOutput?: unknown
  },
): AgentEvent[] {
  const { rawOutput } = call
  const text =
    contentText(call.content) ||
    (typeof rawOutput === 'string'
      ? rawOutput
      : rawOutput === undefined
        ? ''
        : JSON.stringify(rawOutput))
  return turn.toolResult(
    call.toolCallId,
    call.status === 'completed'
      ? { ok: true, value: text }
      : { ok: false, error: text || 'The tool failed.' },
  )
}

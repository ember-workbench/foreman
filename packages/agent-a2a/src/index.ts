// Remote agents over A2A (ADR 0004, ADR 0043). `A2AAgent` is a Foreman `Agent` on an A2A agent.
// It reads the agent card, sends the last user message with `SendStreamingMessage`, and reads
// the stream: the artifacts and the direct messages are the answer, and a failed task fails the
// turn. A2A keeps the conversation of a context id on the remote side.
import { Role, TaskState } from '@a2a-js/sdk'
import type {
  Message,
  Part,
  SendMessageRequest,
  StreamResponse,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk'
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  RestTransportFactory,
} from '@a2a-js/sdk/client'
import type { Client } from '@a2a-js/sdk/client'
import type { ProviderMessage } from '@foreman-ts/protocol'
import { runAgentTurn } from '@foreman-ts/core'
import type {
  Agent,
  AgentEvent,
  AgentTurn,
  RunOptions,
  TurnInput,
  TurnResult,
} from '@foreman-ts/core'

/** The part of the A2A client that the adapter uses. */
export type A2AClient = Pick<Client, 'sendMessageStream' | 'cancelTask'>

export interface A2AAgentConfig {
  name: string
  /** An A2A client. Without it, the adapter reads the agent card at `url` and makes one. */
  client?: A2AClient
  /** The base URL of the agent. The card is at `<url>/.well-known/agent-card.json`. */
  url?: string
  /** Another path of the agent card. */
  cardPath?: string
  /** The fetch of the card and the transports. The default is the global fetch. */
  fetch?: typeof fetch
  /** The A2A context id: the remote agent keeps the conversation of it. The default is the turn id. */
  contextId?: string | ((input: TurnInput) => string)
}

const textOfMessage = (message: ProviderMessage) =>
  message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('')

/** The text of A2A parts. A data part is JSON text. A file part is not text. */
function partsText(parts: readonly Part[] | undefined): string {
  return (parts ?? [])
    .map(part => {
      const content = part.content
      if (content?.$case === 'text') return content.value
      if (content?.$case === 'data') return JSON.stringify(content.value)
      return ''
    })
    .join('')
}

const FAILED = new Set<TaskState>([TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_REJECTED])
const WAITING = new Set<TaskState>([
  TaskState.TASK_STATE_INPUT_REQUIRED,
  TaskState.TASK_STATE_AUTH_REQUIRED,
])
const ANSWERED = new Set<TaskState>([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_INPUT_REQUIRED,
  TaskState.TASK_STATE_AUTH_REQUIRED,
])

/** A Foreman agent on a remote A2A agent. */
export class A2AAgent implements Agent {
  readonly name: string
  readonly config: A2AAgentConfig
  #client: Promise<A2AClient> | null
  /** The task that waits for input (input-required or auth-required), by its context id. */
  #waiting = new Map<string, string>()

  constructor(config: A2AAgentConfig) {
    this.name = config.name
    this.config = config
    if (!config.client && !config.url) throw new Error('A2AAgent: give a client or a url')
    this.#client = config.client ? Promise.resolve(config.client) : null
  }

  /** The client. The first call reads the agent card. */
  client(): Promise<A2AClient> {
    if (this.#client) return this.#client
    const fetchImpl = this.config.fetch
    const options = fetchImpl ? { fetchImpl } : {}
    const factory = new ClientFactory(
      ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
        transports: [new JsonRpcTransportFactory(options), new RestTransportFactory(options)],
        cardResolver: new DefaultAgentCardResolver(options),
      }),
    )
    const url = this.config.url ?? ''
    const made = factory.createFromUrl(url, this.config.cardPath)
    this.#client = made
    made.catch(() => {
      if (this.#client === made) this.#client = null
    })
    return made
  }

  run(input: TurnInput, options: RunOptions = {}): AsyncGenerator<AgentEvent, TurnResult> {
    const config = this.config
    const contextId =
      typeof config.contextId === 'function'
        ? config.contextId(input)
        : (config.contextId ?? input.turnId)
    const lastUser = input.history.filter(message => message.role === 'user').at(-1)
    const text = lastUser ? textOfMessage(lastUser) : ''
    const getClient = () => this.client()
    const waiting = this.#waiting
    // The next message of the context continues a task that waits for input (ADR 0152).
    const openTask = waiting.get(contextId) ?? ''
    waiting.delete(contextId)
    const track = (id: string, status: Task['status']) => {
      if (status && WAITING.has(status.state)) waiting.set(contextId, id)
      else if (status) waiting.delete(contextId)
    }
    return runAgentTurn(input, options, {}, async function* (turn: AgentTurn) {
      const client = await getClient()
      const request = userRequest({ turnId: input.turnId, contextId, openTask, text })
      const state: StreamState = { turn, taskId: openTask || null, answered: false, track }
      const signal = turn.signal
      const onAbort = () => cancelOpenTask(client, state.taskId)
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        const stream: AsyncIterable<StreamResponse> = client.sendMessageStream(request, { signal })
        for await (const response of stream) {
          if (response.payload) yield* payloadEvents(state, response.payload)
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    })
  }
}

/** The request that sends one user text to the remote agent. */
function userRequest(fields: {
  turnId: string
  contextId: string
  openTask: string
  text: string
}): SendMessageRequest {
  const { turnId, contextId, openTask, text } = fields
  const message: Message = {
    messageId: `${turnId}-u`,
    contextId,
    taskId: openTask,
    role: Role.ROLE_USER,
    parts: [
      { content: { $case: 'text', value: text }, metadata: undefined, filename: '', mediaType: '' },
    ],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  }
  return { tenant: '', message, configuration: undefined, metadata: undefined }
}

/** The state of one stream: the turn, the task id, and whether text of an answer came. */
interface StreamState {
  turn: AgentTurn
  taskId: string | null
  answered: boolean
  track: (id: string, status: Task['status']) => void
}

type StreamPayload = NonNullable<StreamResponse['payload']>

function cancelOpenTask(client: A2AClient, taskId: string | null): void {
  if (taskId === null) return
  void client.cancelTask({ tenant: '', id: taskId, metadata: undefined }).catch(() => undefined)
}

/** The text events of a piece of text. A piece with text marks the turn as answered. */
function pieceEvents(state: StreamState, piece: string): AgentEvent[] {
  if (piece) state.answered = true
  return state.turn.text(piece)
}

function* payloadEvents(state: StreamState, payload: StreamPayload): Generator<AgentEvent> {
  switch (payload.$case) {
    case 'message':
      yield* pieceEvents(state, partsText(payload.value.parts))
      break
    case 'task':
      yield* taskEvents(state, payload.value)
      break
    case 'artifactUpdate':
      yield* artifactEvents(state, payload.value)
      break
    case 'statusUpdate':
      yield* updateEvents(state, payload.value)
      break
  }
}

function artifactEvents(state: StreamState, update: TaskArtifactUpdateEvent): AgentEvent[] {
  state.taskId = update.taskId || state.taskId
  return pieceEvents(state, partsText(update.artifact?.parts))
}

function updateEvents(state: StreamState, update: TaskStatusUpdateEvent): AgentEvent[] {
  state.taskId = update.taskId || state.taskId
  if (state.taskId !== null) state.track(state.taskId, update.status)
  return statusEvents(state.turn, update.status, state.answered)
}

function* taskEvents(state: StreamState, task: Task): Generator<AgentEvent> {
  state.taskId = task.id
  yield* pieceEvents(state, partsText(task.artifacts.flatMap(artifact => artifact.parts)))
  state.track(task.id, task.status)
  yield* statusEvents(state.turn, task.status, state.answered)
}

/** Throws for a task that failed or that the remote agent cancelled. */
function checkState(state: TaskState, text: string): void {
  if (FAILED.has(state)) throw new Error(text || 'The A2A task failed.')
  if (state === TaskState.TASK_STATE_CANCELED)
    throw new Error(text || 'The A2A agent cancelled the task.')
}

/** The events of a task status: a failure throws; the message of an answer is text. */
function statusEvents(turn: AgentTurn, status: Task['status'], answered: boolean): AgentEvent[] {
  if (!status) return []
  const text = partsText(status.message?.parts)
  checkState(status.state, text)
  if (ANSWERED.has(status.state) && !answered) return turn.text(text)
  return []
}

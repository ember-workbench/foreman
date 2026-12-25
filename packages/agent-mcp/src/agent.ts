// A remote agent over MCP (ADR 0151): `McpAgent` is a Foreman `Agent` that calls the agent tool
// of an MCP server, for example a Foreman agent that `agentMcpServer` serves. The prompt and
// the earlier text messages go as the arguments of the tool. The progress notifications give
// the text while the remote turn runs. An elicitation of the server for a tool call is a
// Foreman approval; another elicitation (a form) goes to the `elicit` function of the config.
import type { ElicitResult } from '@modelcontextprotocol/sdk/types.js'
import type { JsonObject, ProviderMessage } from '@foreman-ts/protocol'
import { runAgentTurn } from '@foreman-ts/core'
import type {
  Agent,
  AgentEvent,
  AgentTurn,
  RunOptions,
  TurnInput,
  TurnResult,
} from '@foreman-ts/core'
import type { McpClient, McpClientOptions, McpElicitHandler, McpElicitation } from './client'
import { AsyncQueue } from './queue'

/** The `_meta` key of an approval elicitation: the tool call that the person approves. */
export const TOOL_CALL_META = 'foreman/tool-call'

export interface McpAgentConfig {
  name: string
  /** The name of the agent tool of the server. */
  tool: string
  /** Connects to the server, with the client options of the agent (its elicit handler). */
  connect(options: McpClientOptions): Promise<McpClient>
  /**
   * Answers a form elicitation of the server. Without it, a form elicitation is a form step of
   * the turn (the `form` function of the run, ADR 0158), or the agent declines it.
   */
  elicit?: McpElicitHandler
}

type Item =
  | { kind: 'text'; text: string }
  | { kind: 'elicit'; request: McpElicitation; answer: (result: ElicitResult) => void }
  | { kind: 'end'; ok: boolean; text: string }
  | { kind: 'error'; error: unknown }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const textOf = (message: ProviderMessage) =>
  message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('')

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The arguments of the agent tool: the last user text, and the earlier text messages. */
export function agentToolArguments(history: readonly ProviderMessage[]): JsonObject {
  const messages = history
    .map(message => ({ role: message.role, text: textOf(message) }))
    .filter(message => message.text !== '')
  const last = messages.map(message => message.role).lastIndexOf('user')
  return {
    prompt: last === -1 ? '' : messages[last].text,
    history: messages.slice(0, Math.max(last, 0)),
  }
}

/** The values of a form, in the types that an elicitation answer takes. */
function contentOf(values: JsonObject): ElicitResult['content'] {
  const content: NonNullable<ElicitResult['content']> = {}
  for (const [key, value] of Object.entries(values)) {
    const entry = elicitValueOf(value)
    if (entry !== undefined) content[key] = entry
  }
  return content
}

/** A value in a type that an elicitation answer takes, or undefined for another value. */
function elicitValueOf(value: unknown): string | number | boolean | string[] | undefined {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return value
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value
  return undefined
}

/** The tool call of an approval elicitation, or null for another elicitation. */
function toolCallOf(
  request: McpElicitation,
): { id: string; name: string; arguments: JsonObject } | null {
  const call: unknown = request._meta?.[TOOL_CALL_META]
  if (!isRecord(call) || typeof call.id !== 'string' || typeof call.name !== 'string') return null
  return {
    id: call.id,
    name: call.name,
    arguments: isRecord(call.arguments) ? (call.arguments as JsonObject) : {},
  }
}

/** What one turn of the agent keeps while it reads the items of its queue. */
interface TurnContext {
  config: McpAgentConfig
  input: TurnInput
  options: RunOptions
  turn: AgentTurn
  /** True when a progress notification gave text. */
  streamed: boolean
  /** The number of forms that the turn asked for. */
  forms: number
}

/** The errors of the SDK for a connection that is closed. */
const CLOSED = /: (?:Not connected|MCP error -32000: Connection closed)$/

/** A remote call that runs. */
interface RemoteCall {
  queue: AsyncQueue<Item>
  /** The answers of the elicitations of the call. */
  answers: ((result: ElicitResult) => void)[]
  /** True when no one reads the queue: the turn ended before the remote call. */
  left: boolean
}

/** Gives the events of a turn, and calls `end` when the turn ends or its reader stops. */
async function* withEnd(
  turn: AsyncGenerator<AgentEvent, TurnResult>,
  end: () => void,
): AsyncGenerator<AgentEvent, TurnResult> {
  try {
    return yield* turn
  } finally {
    end()
  }
}

/** Calls the agent tool. The progress and the end go to the queue. */
async function startRemoteCall(
  client: McpClient,
  context: TurnContext,
  queue: AsyncQueue<Item>,
): Promise<void> {
  const args = agentToolArguments(context.input.history)
  const { ok, text } = await client.callTool(context.config.tool, args, {
    signal: context.turn.signal,
    onProgress: piece => queue.push({ kind: 'text', text: piece }),
  })
  queue.push({ kind: 'end', ok, text })
}

/** Answers a form elicitation: the `elicit` function, a form step of the turn, or a decline. */
async function* answerForm(
  context: TurnContext,
  request: McpElicitation,
): AsyncGenerator<AgentEvent, ElicitResult> {
  const { config, input, options, turn } = context
  if (config.elicit) return await config.elicit(request, turn.signal)
  if (request.mode === 'url' || !options.form) return { action: 'decline' }
  context.forms += 1
  const filled = yield* turn.askForm(
    `${input.turnId}-form-${context.forms}`,
    request.message,
    request.requestedSchema as JsonObject,
  )
  return filled.submitted
    ? { action: 'accept', content: contentOf(filled.values) }
    : { action: 'decline' }
}

/** Asks the person to approve the tool call of an approval elicitation. */
async function* answerApproval(
  turn: AgentTurn,
  call: NonNullable<ReturnType<typeof toolCallOf>>,
): AsyncGenerator<AgentEvent, ElicitResult> {
  if (!turn.hasCall(call.id))
    yield* turn.toolCall(call.id, call.name, call.arguments, { defer: true })
  const approved = yield* turn.approveCall(call.id)
  // The remote agent runs the call and keeps its result.
  if (approved)
    yield* turn.toolResult(call.id, {
      ok: true,
      value: 'The person approved the call. The remote agent runs it.',
    })
  return { action: approved ? 'accept' : 'decline' }
}

/** The end of the remote turn: a failure throws; an answer that was not streamed is text. */
function endEvents({ streamed, turn }: TurnContext, end: { ok: boolean; text: string }) {
  if (!end.ok) throw new Error(end.text || 'The remote agent failed.')
  return streamed ? [] : turn.text(end.text)
}

/** Reads one item of the queue. It gives true when the remote turn ended. */
async function* handleItem(context: TurnContext, item: Item): AsyncGenerator<AgentEvent, boolean> {
  switch (item.kind) {
    case 'error':
      throw new Error(errorText(item.error))
    case 'end':
      yield* endEvents(context, item)
      return true
    case 'text':
      context.streamed = true
      yield* context.turn.text(item.text)
      return false
    case 'elicit': {
      const call = toolCallOf(item.request)
      item.answer(
        call ? yield* answerApproval(context.turn, call) : yield* answerForm(context, item.request),
      )
      return false
    }
  }
}

/** A Foreman agent on the agent tool of an MCP server. */
export class McpAgent implements Agent {
  readonly name: string
  readonly config: McpAgentConfig
  #client: Promise<McpClient> | null = null
  /** Each remote call that runs. */
  readonly #active = new Set<RemoteCall>()

  constructor(config: McpAgentConfig) {
    this.name = config.name
    this.config = config
  }

  /** The client. The first call connects. */
  client(): Promise<McpClient> {
    if (this.#client) return this.#client
    const made = this.config.connect({ elicit: request => this.#elicit(request) })
    this.#client = made
    made.catch(() => {
      if (this.#client === made) this.#client = null
    })
    return made
  }

  /** Drops a connection that is closed, so the next turn connects again. */
  #dropClosed(client: Promise<McpClient>, error: unknown): void {
    if (this.#client !== client || !CLOSED.test(errorText(error))) return
    this.#client = null
    client.then(open => open.close()).catch(() => undefined)
  }

  /** Closes the connection. The next turn connects again. */
  async close(): Promise<void> {
    const client = this.#client
    this.#client = null
    if (client) await (await client).close()
  }

  #elicit(request: McpElicitation): Promise<ElicitResult> {
    const [call, ...others] = this.#active
    // An elicitation does not name its turn. With two turns, the wrong person could approve it.
    if (!call || call.left || others.length > 0) return Promise.resolve({ action: 'decline' })
    return new Promise(answer => {
      call.answers.push(answer)
      call.queue.push({ kind: 'elicit', request, answer })
    })
  }

  run(input: TurnInput, options: RunOptions = {}): AsyncGenerator<AgentEvent, TurnResult> {
    const config = this.config
    const getClient = () => this.client()
    const dropClosed = this.#dropClosed.bind(this)
    const active = this.#active
    const queue = new AsyncQueue<Item>()
    const call: RemoteCall = { queue, answers: [], left: false }
    const events = runAgentTurn(input, options, {}, async function* (turn: AgentTurn) {
      const connection = getClient()
      const client = await connection
      active.add(call)
      const context: TurnContext = { config, input, options, turn, streamed: false, forms: 0 }
      startRemoteCall(client, context, queue)
        .catch((error: unknown) => {
          dropClosed(connection, error)
          queue.push({ kind: 'error', error })
        })
        .finally(() => active.delete(call))
      while (!(yield* handleItem(context, await queue.next())));
    })
    return withEnd(events, () => {
      call.left = true
      // The remote call waits for each answer, with no time limit.
      for (const answer of call.answers) answer({ action: 'cancel' })
    })
  }
}

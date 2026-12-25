// A Foreman agent on a LangGraph graph, through the LangGraph SDK (ADR 0044). The adapter
// starts a run of an assistant with the `messages-tuple` stream mode and reads the messages:
// the AI message chunks give the text, the tool call chunks and the usage; the tool messages
// give the results of the tools that the graph ran. Without a thread, the run is stateless and
// gets the full history. With a thread, the graph keeps the history and gets the new message.
import type { Client } from '@langchain/langgraph-sdk'
import type { ContentPart, JsonObject, ProviderMessage } from '@foreman-ts/protocol'
import { runAgentTurn } from '@foreman-ts/core'
import type {
  Agent,
  AgentEvent,
  AgentTurn,
  RunOptions,
  Tool,
  TurnInput,
  TurnResult,
} from '@foreman-ts/core'
import { isRecord, lastUserText, parseArguments, resultText, textOf, toolNames } from './shared'

/** The part of the LangGraph client that the adapter uses. */
export type LangGraphClient = Pick<Client, 'runs'>

export interface LangGraphAgentConfig {
  name: string
  /** The LangGraph client. Without it, the adapter makes one on `apiUrl`. */
  client?: LangGraphClient
  apiUrl?: string
  apiKey?: string | null
  /** The fetch of the client. The default is the global fetch. */
  fetch?: typeof fetch
  /** The assistant (graph) to run. */
  assistantId: string
  /** The thread of the run. Without it, each run is stateless. */
  threadId?: string | ((input: TurnInput) => string)
  /**
   * The Foreman tools (ADR 0155). They go to the graph as `input.tools` (OpenAI function
   * definitions). When the graph ends a run at a call of one of them, the call runs here with
   * the approval policy, and a new run gets the result.
   */
  tools?: readonly Tool[]
  /** The most runs in one turn: one run, and one more after each set of Foreman tool results. */
  maxRuns?: number
}

/** A LangChain message in the dictionary form of the LangGraph API. */
export type LangGraphMessage =
  | { type: 'human'; content: string }
  | {
      type: 'ai'
      content: string
      tool_calls?: { id: string; name: string; args: JsonObject }[]
    }
  | { type: 'tool'; content: string; tool_call_id: string; name: string; status?: 'error' }

/** The Foreman history as LangGraph messages. */
export function toLangGraphMessages(history: readonly ProviderMessage[]): LangGraphMessage[] {
  const names = toolNames(history)
  return history.flatMap(message => {
    if (message.role === 'assistant') return [aiMessage(message)]
    const text = textOf(message)
    const results = toolMessages(message.content, names)
    return text === '' ? results : [...results, { type: 'human' as const, content: text }]
  })
}

function aiMessage(message: ProviderMessage): LangGraphMessage {
  const calls = message.content.flatMap(part =>
    part.type === 'tool-call' ? [{ id: part.id, name: part.name, args: part.arguments }] : [],
  )
  return { type: 'ai', content: textOf(message), ...(calls.length ? { tool_calls: calls } : {}) }
}

/** The tool messages of the tool results in `parts`. `names` has the tool of each call. */
function toolMessages(
  parts: readonly ContentPart[],
  names: ReadonlyMap<string, string>,
): LangGraphMessage[] {
  return parts.flatMap(part =>
    part.type === 'tool-result'
      ? [
          {
            type: 'tool' as const,
            content: part.result,
            tool_call_id: part.id,
            name: names.get(part.id) ?? 'unknown',
            ...(part.isError ? { status: 'error' as const } : {}),
          },
        ]
      : [],
  )
}

async function makeClient(config: LangGraphAgentConfig): Promise<LangGraphClient> {
  const sdk = await import('@langchain/langgraph-sdk')
  return new sdk.Client({
    ...(config.apiUrl === undefined ? {} : { apiUrl: config.apiUrl }),
    ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
    ...(config.fetch ? { callerOptions: { fetch: config.fetch } } : {}),
  })
}

interface OpenCall {
  id: string
  name: string
  args: string
}

/** A Foreman agent on a LangGraph assistant. */
export class LangGraphAgent implements Agent {
  readonly name: string
  readonly config: LangGraphAgentConfig
  #client: LangGraphClient | null

  constructor(config: LangGraphAgentConfig) {
    this.name = config.name
    this.config = config
    this.#client = config.client ?? null
  }

  async #getClient(): Promise<LangGraphClient> {
    this.#client ??= await makeClient(this.config)
    return this.#client
  }

  run(input: TurnInput, options: RunOptions = {}): AsyncGenerator<AgentEvent, TurnResult> {
    const config = this.config
    const threadId =
      typeof config.threadId === 'function' ? config.threadId(input) : (config.threadId ?? null)
    const messages: LangGraphMessage[] =
      threadId === null
        ? toLangGraphMessages(input.history)
        : [{ type: 'human', content: lastUserText(input.history) }]
    const getClient = () => this.#getClient()
    const tools = { tools: config.tools ?? [] }
    return runAgentTurn(input, options, tools, async function* (turn: AgentTurn) {
      const client = await getClient()
      const definitions = definitionsOf(turn)
      const maxRuns = config.maxRuns ?? 8
      let next = messages
      for (let run = 1; ; run++) {
        if (run > maxRuns) throw new Error(`The LangGraph agent made more than ${maxRuns} runs.`)
        const local: LocalCall[] = []
        let text = ''
        const hooks: RunHooks = { text: piece => (text += piece), local: call => local.push(call) }
        const payload = payloadOf(next, definitions, turn.signal)
        const stream =
          threadId === null
            ? client.runs.stream(null, config.assistantId, payload)
            : client.runs.stream(threadId, config.assistantId, payload)
        yield* runEvents(stream, turn, hooks)
        if (local.length === 0 || turn.signal.aborted) return
        const results = yield* turn.runTools()
        const answers = toolMessages(results, new Map(local.map(call => [call.id, call.name])))
        // A thread keeps the AI message of the run; a stateless run needs it again.
        next =
          threadId === null
            ? [...next, { type: 'ai', content: text, tool_calls: local }, ...answers]
            : answers
      }
    })
  }
}

/** The Foreman tools of the turn, as OpenAI function definitions. */
const definitionsOf = (turn: AgentTurn): JsonObject[] =>
  turn.definitions.map(tool => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }))

/** The payload of one run. */
const payloadOf = (messages: LangGraphMessage[], tools: JsonObject[], signal: AbortSignal) => ({
  input: tools.length > 0 ? { messages, tools } : { messages },
  streamMode: ['messages-tuple' as const],
  signal,
  // The server stops the run when the stream closes, so a stop ends the remote work.
  onDisconnect: 'cancel' as const,
})

interface LocalCall {
  id: string
  name: string
  args: JsonObject
}

interface RunHooks {
  text(piece: string): void
  /** A call of a Foreman tool: the graph ended its run, and the adapter runs the call. */
  local(call: LocalCall): void
}

/** The events of the open tool calls. A call of a Foreman tool also goes to the hooks. */
function flushCalls(open: Map<string, OpenCall>, turn: AgentTurn, hooks: RunHooks): AgentEvent[] {
  const events: AgentEvent[] = []
  for (const call of open.values()) {
    const args = parseArguments(call.args, call.name)
    const local = turn.isLocalTool(call.name)
    if (local && !turn.hasCall(call.id)) hooks.local({ id: call.id, name: call.name, args })
    events.push(...turn.toolCall(call.id, call.name, args, { local }))
  }
  open.clear()
  return events
}

/** Fail the run for an `error` part of the stream. */
function failRun(data: unknown): never {
  throw new Error(
    isRecord(data) && typeof data.message === 'string' ? data.message : 'The LangGraph run failed.',
  )
}

/** Add the tool call chunks of an AI message to the open calls. */
function addChunks(
  open: Map<string, OpenCall>,
  message: Record<string, unknown>,
  chunks: unknown[],
) {
  for (const chunk of chunks) {
    if (!isRecord(chunk)) continue
    const key = `${String(message.id)}:${String(chunk.index ?? chunk.id)}`
    const call = open.get(key) ?? { id: '', name: '', args: '' }
    if (typeof chunk.id === 'string') call.id = chunk.id
    if (typeof chunk.name === 'string') call.name = chunk.name
    if (typeof chunk.args === 'string') call.args += chunk.args
    open.set(key, call)
  }
}

/** Add the whole tool calls of an AI message that has no chunks to the open calls. */
function addWholeCalls(open: Map<string, OpenCall>, message: Record<string, unknown>) {
  if (!Array.isArray(message.tool_calls)) return
  for (const call of message.tool_calls)
    if (isRecord(call) && typeof call.id === 'string' && typeof call.name === 'string')
      open.set(`${String(message.id)}:${call.id}`, {
        id: call.id,
        name: call.name,
        args: JSON.stringify(call.args ?? {}),
      })
}

/** The usage events of the metadata of an AI message. */
function usageEvents(turn: AgentTurn, usage: unknown): AgentEvent[] {
  if (!isRecord(usage)) return []
  const details = isRecord(usage.input_token_details) ? usage.input_token_details : {}
  const count = (value: unknown) => (typeof value === 'number' ? value : 0)
  return turn.usage({
    inputTokens: count(usage.input_tokens),
    outputTokens: count(usage.output_tokens),
    cacheReadTokens: count(details.cache_read),
    cacheWriteTokens: count(details.cache_creation),
  })
}

/** The events of an AI message: its text, its tool calls (kept open) and its usage. */
function* aiMessageEvents(
  message: Record<string, unknown>,
  open: Map<string, OpenCall>,
  turn: AgentTurn,
  hooks: RunHooks,
): Generator<AgentEvent> {
  const piece = resultText(message.content)
  hooks.text(piece)
  yield* turn.text(piece)
  const chunks = Array.isArray(message.tool_call_chunks) ? message.tool_call_chunks : []
  addChunks(open, message, chunks)
  if (chunks.length === 0) addWholeCalls(open, message)
  yield* usageEvents(turn, message.usage_metadata)
}

/** The events of one message of the stream. A tool message closes the open calls. */
function* messageEvents(
  message: Record<string, unknown>,
  open: Map<string, OpenCall>,
  turn: AgentTurn,
  hooks: RunHooks,
): Generator<AgentEvent> {
  if (message.type === 'tool') {
    yield* flushCalls(open, turn, hooks)
    const text = resultText(message.content)
    yield* turn.toolResult(
      String(message.tool_call_id),
      message.status === 'error' ? { ok: false, error: text } : { ok: true, value: text },
    )
    return
  }
  if (message.type === 'AIMessageChunk' || message.type === 'ai')
    yield* aiMessageEvents(message, open, turn, hooks)
}

/** The events of the stream of one run of the graph. */
async function* runEvents(
  stream: AsyncIterable<{ event: string; data: unknown }>,
  turn: AgentTurn,
  hooks: RunHooks,
): AsyncGenerator<AgentEvent> {
  /** The open tool calls of each AI message, by the index of the call. */
  const open = new Map<string, OpenCall>()
  for await (const part of stream) {
    if (part.event === 'error') failRun(part.data)
    if (part.event !== 'messages') continue
    const data: unknown = part.data
    const message = Array.isArray(data) ? data[0] : null
    if (isRecord(message)) yield* messageEvents(message, open, turn, hooks)
  }
  yield* flushCalls(open, turn, hooks)
}

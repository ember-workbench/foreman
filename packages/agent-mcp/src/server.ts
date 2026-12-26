// The MCP server (ADR 0047): a Foreman agent as one tool of an MCP server, so that an MCP host
// (Claude Desktop, an IDE, another agent) can ask it. The tool takes a prompt and an optional
// history, runs one turn, and gives the answer as text and as structured content. The text of
// the turn goes out as progress notifications when the client asks for progress. A cancel of
// the client stops the turn. The package does not depend on @foreman-ts/core, so the agent has
// a structural type that each core `Agent` fits.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult, ServerNotification } from '@modelcontextprotocol/sdk/types.js'
import type { JsonObject, ProviderMessage } from '@foreman-ts/protocol'
import { TOOL_CALL_META } from './agent'
import { NO_TIMEOUT } from './client'

/** The input of one turn: the input of a core `Agent`. */
export interface ServedInput {
  turnId: string
  history: ProviderMessage[]
}

/** An event of a turn. A core `AgentEvent` fits it; the server reads `text-delta` and `done`. */
export interface ServedEvent {
  type: string
  message?: unknown
  text?: unknown
  result?: unknown
}

/** A call that the agent asks a person to approve. A core `ApprovalRequest` fits it. */
export interface ServedApproval {
  toolCall: string
  name: string
  arguments: JsonObject
}

export type ServedAnswer = { approved: true } | { approved: false; reason?: string }

/** An agent that the server can serve. A core `Agent` fits it. */
export interface ServableAgent {
  readonly name: string
  run(
    input: ServedInput,
    options?: {
      signal?: AbortSignal
      approve?: (request: ServedApproval, signal: AbortSignal) => Promise<ServedAnswer>
    },
  ): AsyncIterable<ServedEvent>
}

export interface AgentMcpServerOptions {
  /** The name of the tool. The default is the name of the agent (letters, digits, `_`, `-`). */
  toolName?: string
  /** The description of the tool. */
  description?: string
  /** The name and the version of the server in the handshake. */
  serverInfo?: { name: string; version: string }
}

const INPUT_SCHEMA = {
  type: 'object' as const,
  properties: {
    prompt: { type: 'string', description: 'The message to the agent.' },
    history: {
      type: 'array',
      description: 'The earlier messages of the conversation, oldest first.',
      items: {
        type: 'object',
        properties: {
          role: { type: 'string', enum: ['user', 'assistant'] },
          text: { type: 'string' },
        },
        required: ['role', 'text'],
      },
    },
  },
  required: ['prompt'],
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A tool name from the name of the agent: only letters, digits, `_` and `-`, at most 64. */
function toolNameOf(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 64)
  return clean === '' ? 'agent' : clean
}

const message = (role: 'user' | 'assistant', text: string): ProviderMessage => ({
  role,
  content: [{ type: 'text', text }],
})

/** The message of a history item, or null when the item has a wrong form. */
function historyMessageOf(item: unknown): ProviderMessage | null {
  if (!isRecord(item) || typeof item.text !== 'string') return null
  if (item.role !== 'user' && item.role !== 'assistant') return null
  return message(item.role, item.text)
}

/** The history of a call: the earlier messages, then the prompt. */
function historyOf(args: Record<string, unknown>): ProviderMessage[] | string {
  if (typeof args.prompt !== 'string' || args.prompt === '') return 'The call needs a prompt.'
  const earlier = args.history ?? []
  if (!Array.isArray(earlier)) return 'The history must be a list.'
  const history: ProviderMessage[] = []
  for (const item of earlier) {
    const parsed = historyMessageOf(item)
    if (parsed === null)
      return 'Each message of the history needs a role (user or assistant) and a text.'
    history.push(parsed)
  }
  history.push(message('user', args.prompt))
  return history
}

/** The text of an assistant message of a turn result, or null for another item. */
function assistantTextOf(item: unknown): string | null {
  const value = isRecord(item) ? item.message : null
  if (!isRecord(value) || value.role !== 'assistant' || !Array.isArray(value.content)) return null
  return value.content
    .flatMap(part =>
      isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
    )
    .join('')
}

/** The text of the last assistant message of a turn result. */
function answerOf(result: Record<string, unknown>): string {
  const messages: unknown[] = Array.isArray(result.messages) ? result.messages : []
  for (let index = messages.length - 1; index >= 0; index--) {
    const text = assistantTextOf(messages[index])
    if (text !== null) return text
  }
  return ''
}

const errorResult = (text: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text }],
})

/** What a served turn needs: the agent, its input and options, and the progress channel. */
interface ServedTurn {
  agent: ServableAgent
  input: ServedInput
  options: Parameters<ServableAgent['run']>[1]
  progressToken: string | number | undefined
  notify: (notification: ServerNotification) => Promise<void>
}

/** Sends the text as a progress notification, when the client asked for progress. */
async function sendProgress(turn: ServedTurn, progress: number, text: string): Promise<void> {
  if (turn.progressToken === undefined) return
  await turn.notify({
    method: 'notifications/progress',
    params: { progressToken: turn.progressToken, progress, message: text },
  })
}

/** What a served turn gave so far. */
interface ServedState {
  progress: number
  streamed: string
  result: Record<string, unknown> | null
}

async function readServedEvent(
  turn: ServedTurn,
  state: ServedState,
  event: ServedEvent,
): Promise<void> {
  if (event.type === 'text-delta' && typeof event.text === 'string') {
    state.streamed += event.text
    state.progress += 1
    await sendProgress(turn, state.progress, event.text)
  }
  if (event.type === 'done' && isRecord(event.result)) state.result = event.result
}

/** Runs one turn. It sends the text as progress, and gives the result and the text, or an error. */
async function runServedTurn(
  turn: ServedTurn,
): Promise<{ result: Record<string, unknown>; streamed: string } | { error: string }> {
  const state: ServedState = { progress: 0, streamed: '', result: null }
  try {
    for await (const event of turn.agent.run(turn.input, turn.options))
      await readServedEvent(turn, state, event)
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  const { result, streamed } = state
  return result === null ? { error: 'The agent ended with no result.' } : { result, streamed }
}

/** The tool result of a turn result: the answer, or an error for a turn that did not end done. */
function resultOf(result: Record<string, unknown>, streamed: string): CallToolResult {
  const state = typeof result.state === 'string' ? result.state : 'error'
  if (state !== 'done') {
    const reason = typeof result.error === 'string' ? result.error : null
    return errorResult(
      reason ?? (state === 'cancelled' ? 'The turn was cancelled.' : `The turn ended in ${state}.`),
    )
  }
  const text = answerOf(result) || streamed
  return { content: [{ type: 'text', text }], structuredContent: { state, text } }
}

/** An MCP server with one tool that runs a turn of the agent. Connect it to a transport. */
export function agentMcpServer(agent: ServableAgent, options: AgentMcpServerOptions = {}): Server {
  const toolName = options.toolName ?? toolNameOf(agent.name)
  const server = new Server(options.serverInfo ?? { name: agent.name, version: '1.0.0' }, {
    capabilities: { tools: {} },
  })
  let turns = 0
  /** Asks the client to approve a call, with an elicitation (ADR 0151). */
  const approve = async (request: ServedApproval, signal: AbortSignal): Promise<ServedAnswer> => {
    const answer = await server.elicitInput(
      {
        mode: 'form',
        message: `The agent ${agent.name} asks to run the tool ${request.name}. Approve the call?`,
        requestedSchema: { type: 'object', properties: {} },
        _meta: {
          [TOOL_CALL_META]: {
            id: request.toolCall,
            name: request.name,
            arguments: request.arguments,
          },
        },
      },
      { signal, timeout: NO_TIMEOUT },
    )
    return answer.action === 'accept'
      ? { approved: true }
      : { approved: false, reason: answer.action }
  }
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        name: toolName,
        description: options.description ?? `Asks the agent ${agent.name}.`,
        inputSchema: INPUT_SCHEMA,
      },
    ],
  }))
  server.setRequestHandler(
    CallToolRequestSchema,
    async (request, extra): Promise<CallToolResult> => {
      if (request.params.name !== toolName)
        return errorResult(`No tool has the name ${request.params.name}.`)
      const history = historyOf(request.params.arguments ?? {})
      if (typeof history === 'string') return errorResult(history)
      turns += 1
      // Without the elicitation capability of the client, nobody can approve a call.
      const canAsk = server.getClientCapabilities()?.elicitation !== undefined
      const turn = await runServedTurn({
        agent,
        input: { turnId: `mcp-${turns}`, history },
        options: canAsk ? { signal: extra.signal, approve } : { signal: extra.signal },
        progressToken: request.params._meta?.progressToken,
        notify: extra.sendNotification,
      })
      return 'error' in turn ? errorResult(turn.error) : resultOf(turn.result, turn.streamed)
    },
  )
  return server
}

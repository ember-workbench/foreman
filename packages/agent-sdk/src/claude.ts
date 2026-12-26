// A Foreman agent on the Claude Agent SDK (ADR 0044). The SDK runs Claude Code: it has its own
// tools and its own permission rules (`options.permissionMode`, `options.canUseTool`). The
// adapter gives the turn the text, each tool call and its result, the usage and the cost.
// Subagent messages (with a `parent_tool_use_id`) are not part of the turn.
import type {
  McpSdkServerConfigWithInstance,
  Options,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk'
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
import { ToolBridge } from './bridge'
import { isRecord, promptOf, resultText, toJsonObject } from './shared'

/** The name of the SDK MCP server of the Foreman tools. Claude sees `mcp__foreman__<tool>`. */
export const FOREMAN_MCP_SERVER = 'foreman'
const PREFIX = `mcp__${FOREMAN_MCP_SERVER}__`

/** The `query` function of @anthropic-ai/claude-agent-sdk. */
export type ClaudeQuery = (params: {
  prompt: string
  options?: Options
}) => AsyncIterable<SDKMessage>

export interface ClaudeAgentConfig {
  name: string
  /** The `query` function. The default loads it from @anthropic-ai/claude-agent-sdk. */
  query?: ClaudeQuery
  /** The options of each query: model, system prompt, tools, permissions, working folder. */
  options?: Options
  /**
   * The Foreman tools. Claude gets them from an in-process SDK MCP server, and they run here
   * with the approval policy (ADR 0154). Needs @modelcontextprotocol/sdk.
   */
  tools?: readonly Tool[]
}

/**
 * The SDK MCP server of the Foreman tools of the turn. A call runs through the bridge, with
 * the id of the `tool_use` block of the same tool that came first.
 */
async function foremanServer(
  bridge: ToolBridge,
  pending: Map<string, string[]>,
): Promise<McpSdkServerConfigWithInstance> {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
  const { CallToolRequestSchema, ListToolsRequestSchema } =
    await import('@modelcontextprotocol/sdk/types.js')
  const instance = new McpServer(
    { name: FOREMAN_MCP_SERVER, version: '1.0.0' },
    { capabilities: { tools: {} } },
  )
  const definitions = bridge.turn.definitions
  instance.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: definitions.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { ...tool.inputSchema, type: 'object' as const },
    })),
  }))
  instance.server.setRequestHandler(CallToolRequestSchema, async request => {
    const name = request.params.name
    const args = request.params.arguments ?? {}
    // shortcut: the id comes from the order of the tool_use blocks; a new id when none came.
    const id = pending.get(name)?.shift()
    const outcome = await bridge.call(name, toJsonObject(args), id)
    return { content: [{ type: 'text' as const, text: outcome.text }], isError: !outcome.ok }
  })
  return { type: 'sdk', name: FOREMAN_MCP_SERVER, instance }
}

async function loadQuery(): Promise<ClaudeQuery> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk')
  return sdk.query
}

/** The token counts of a result. The input has the cache reads and the cache writes in it. */
function usageOf(usage: unknown) {
  if (!isRecord(usage)) return null
  const count = (key: string) => (typeof usage[key] === 'number' ? usage[key] : 0)
  const read = count('cache_read_input_tokens')
  const write = count('cache_creation_input_tokens')
  return {
    inputTokens: count('input_tokens') + read + write,
    outputTokens: count('output_tokens'),
    cacheReadTokens: read,
    cacheWriteTokens: write,
  }
}

/** The state that the handling of the messages of one turn shares. */
interface MessageState {
  turn: AgentTurn
  pending: Map<string, string[]>
  /** The ids of the messages that came as stream events. */
  streamed: Set<string>
  current: string | null
}

type MessageOf<T extends SDKMessage['type']> = Extract<SDKMessage, { type: T }>

/** The text of a stream event. A message that streamed is not given again as a whole. */
function* streamEvents(state: MessageState, message: MessageOf<'stream_event'>) {
  const event = message.event
  if (event.type === 'message_start') state.current = event.message.id
  if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
    if (state.current !== null) state.streamed.add(state.current)
    yield* state.turn.text(event.delta.text)
  }
}

/** The events of one block of an assistant message. */
function* blockEvents(
  state: MessageState,
  block: MessageOf<'assistant'>['message']['content'][number],
  streamed: boolean,
): Generator<AgentEvent> {
  if (block.type === 'text' && !streamed) yield* state.turn.text(block.text)
  if (block.type === 'tool_use') yield* toolUseEvents(state, block)
}

/** The events of a `tool_use` block. A Foreman tool runs in the bridge: only its id is kept. */
function toolUseEvents(
  { turn, pending }: MessageState,
  block: { id: string; name: string; input: unknown },
): AgentEvent[] {
  const local = block.name.startsWith(PREFIX) ? block.name.slice(PREFIX.length) : null
  if (local !== null && turn.isLocalTool(local)) {
    pending.set(local, [...(pending.get(local) ?? []), block.id])
    return []
  }
  return turn.toolCall(block.id, block.name, isRecord(block.input) ? toJsonObject(block.input) : {})
}

function* assistantEvents(state: MessageState, message: MessageOf<'assistant'>) {
  const streamed = state.streamed.has(message.message.id)
  for (const block of message.message.content) yield* blockEvents(state, block, streamed)
}

function* userEvents(turn: AgentTurn, message: MessageOf<'user'>) {
  const content = message.message.content
  if (typeof content === 'string') return
  for (const block of content) {
    if (block.type !== 'tool_result') continue
    const text = resultText(block.content)
    yield* turn.toolResult(
      block.tool_use_id,
      block.is_error ? { ok: false, error: text } : { ok: true, value: text },
    )
  }
}

function* resultEvents(turn: AgentTurn, message: MessageOf<'result'>) {
  const usage = usageOf(message.usage)
  if (usage) yield* turn.usage(usage, message.total_cost_usd)
  if (message.subtype !== 'success' || message.is_error) {
    const errors = 'errors' in message ? message.errors : []
    throw new Error(
      errors.length > 0 ? errors.join(' ') : `The Claude agent stopped: ${message.subtype}.`,
    )
  }
}

/** The events of one SDK message. A subagent message is not part of the turn. */
function* handleMessage(state: MessageState, message: SDKMessage): Generator<AgentEvent> {
  if ('parent_tool_use_id' in message && message.parent_tool_use_id) return
  switch (message.type) {
    case 'stream_event':
      yield* streamEvents(state, message)
      break
    case 'assistant':
      yield* assistantEvents(state, message)
      break
    case 'user':
      yield* userEvents(state.turn, message)
      break
    case 'result':
      yield* resultEvents(state.turn, message)
      break
  }
}

/** A Foreman agent on the Claude Agent SDK. */
export class ClaudeAgent implements Agent {
  readonly name: string
  readonly config: ClaudeAgentConfig

  constructor(config: ClaudeAgentConfig) {
    this.name = config.name
    this.config = config
  }

  run(input: TurnInput, options: RunOptions = {}): AsyncGenerator<AgentEvent, TurnResult> {
    const config = this.config
    const tools = { tools: config.tools ?? [] }
    return runAgentTurn(input, options, tools, async function* (turn: AgentTurn) {
      const query = config.query ?? (await loadQuery())
      const abortController = new AbortController()
      const onAbort = () => abortController.abort()
      turn.signal.addEventListener('abort', onAbort, { once: true })
      const bridge = new ToolBridge(turn)
      /** The ids of the `tool_use` blocks of each Foreman tool that did not run yet. */
      const pending = new Map<string, string[]>()
      const queryOptions: Options = {
        ...config.options,
        abortController,
        includePartialMessages: true,
      }
      const names = turn.definitions.map(tool => `${PREFIX}${tool.name}`)
      if (names.length > 0) {
        queryOptions.mcpServers = {
          ...config.options?.mcpServers,
          [FOREMAN_MCP_SERVER]: await foremanServer(bridge, pending),
        }
        // Foreman decides each call with its own approval policy, so Claude does not ask.
        queryOptions.allowedTools = [...(config.options?.allowedTools ?? []), ...names]
      }
      const state: MessageState = { turn, pending, streamed: new Set(), current: null }
      const handle = (message: SDKMessage) => handleMessage(state, message)
      try {
        const messages = query({ prompt: promptOf(input.history), options: queryOptions })
        yield* bridge.merge(messages, handle)
      } finally {
        turn.signal.removeEventListener('abort', onAbort)
      }
    })
  }
}

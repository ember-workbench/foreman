// A Foreman agent on a Vercel AI SDK agent (ADR 0044), for example a `ToolLoopAgent`. The agent
// has its own model and tools, and runs its own tool loop. The adapter sends the history as
// model messages and reads the full stream: text, each tool call and its result, the usage of
// each step, and the errors.
import { dynamicTool, jsonSchema } from 'ai'
import type {
  AssistantModelMessage,
  ModelMessage,
  TextStreamPart,
  ToolModelMessage,
  ToolSet,
  UserModelMessage,
} from 'ai'
import type { ContentPart, ProviderMessage } from '@foreman-ts/protocol'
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
import { isRecord, toJson, toJsonObject, toolNames } from './shared'

/** The part of an AI SDK agent that the adapter uses: `stream` with messages. */
export interface AiSdkStreamingAgent {
  stream(options: {
    messages: ModelMessage[]
    abortSignal?: AbortSignal
  }): PromiseLike<{ fullStream: AsyncIterable<TextStreamPart<ToolSet>> }>
}

export interface AiSdkAgentConfig {
  name: string
  /**
   * The AI SDK agent, as a `ToolLoopAgent`. A function gets the Foreman tools as an AI SDK
   * tool set for each turn, and makes the agent with them.
   */
  agent: AiSdkStreamingAgent | ((tools: ToolSet) => AiSdkStreamingAgent)
  /** The Foreman tools. They run here, with the approval policy (ADR 0154). */
  tools?: readonly Tool[]
}

/** The Foreman tools of the turn as AI SDK tools that run through the bridge. */
function toolSetOf(bridge: ToolBridge): ToolSet {
  const tools: ToolSet = {}
  for (const definition of bridge.turn.definitions)
    tools[definition.name] = dynamicTool({
      description: definition.description,
      inputSchema: jsonSchema(definition.inputSchema),
      execute: (input, { toolCallId }) =>
        bridge.execute(definition.name, isRecord(input) ? toJsonObject(input) : {}, toolCallId),
    })
  return tools
}

/** The assistant message of one Foreman message, when it has a text or a call. */
function assistantModelMessages(message: ProviderMessage): AssistantModelMessage[] {
  const content: Exclude<AssistantModelMessage['content'], string> = []
  for (const part of message.content) {
    if (part.type === 'text') content.push({ type: 'text', text: part.text })
    if (part.type === 'tool-call')
      content.push({
        type: 'tool-call',
        toolCallId: part.id,
        toolName: part.name,
        input: part.arguments,
      })
  }
  return content.length > 0 ? [{ role: 'assistant', content }] : []
}

const resultPart = (
  part: Extract<ContentPart, { type: 'tool-result' }>,
  names: Map<string, string>,
): ToolModelMessage['content'][number] => ({
  type: 'tool-result',
  toolCallId: part.id,
  toolName: names.get(part.id) ?? 'unknown',
  output: { type: part.isError ? 'error-text' : 'text', value: part.result },
})

/** The tool message and the user message of one Foreman message, when they have content. */
function userModelMessages(message: ProviderMessage, names: Map<string, string>): ModelMessage[] {
  const results: ToolModelMessage['content'] = []
  const content: Exclude<UserModelMessage['content'], string> = []
  for (const part of message.content) {
    if (part.type === 'tool-result') results.push(resultPart(part, names))
    if (part.type === 'text') content.push({ type: 'text', text: part.text })
    if (part.type === 'image')
      content.push({ type: 'file', data: part.data, mediaType: part.mediaType })
  }
  return [
    ...(results.length > 0 ? [{ role: 'tool' as const, content: results }] : []),
    ...(content.length > 0 ? [{ role: 'user' as const, content }] : []),
  ]
}

/** The Foreman history as AI SDK model messages. Image parts are files. */
export function toModelMessages(history: readonly ProviderMessage[]): ModelMessage[] {
  const names = toolNames(history)
  return history.flatMap(message =>
    message.role === 'assistant'
      ? assistantModelMessages(message)
      : userModelMessages(message, names),
  )
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** A Foreman agent on an AI SDK agent. */
export class AiSdkAgent implements Agent {
  readonly name: string
  readonly config: AiSdkAgentConfig

  constructor(config: AiSdkAgentConfig) {
    if ((config.tools?.length ?? 0) > 0 && typeof config.agent !== 'function')
      throw new Error('AiSdkAgent: give `agent` as a function of the tools to use Foreman tools')
    this.name = config.name
    this.config = config
  }

  run(input: TurnInput, options: RunOptions = {}): AsyncGenerator<AgentEvent, TurnResult> {
    const config = this.config
    const tools = { tools: config.tools ?? [] }
    return runAgentTurn(input, options, tools, async function* (turn: AgentTurn) {
      const bridge = new ToolBridge(turn)
      const agent =
        typeof config.agent === 'function' ? config.agent(toolSetOf(bridge)) : config.agent
      const result = await agent.stream({
        messages: toModelMessages(input.history),
        abortSignal: turn.signal,
      })
      yield* bridge.merge(result.fullStream, part => partEvents(turn, part))
    })
  }
}

/** The events of a tool call of the stream. A Foreman tool runs in the bridge. */
function toolCallEvents(
  turn: AgentTurn,
  part: Extract<TextStreamPart<ToolSet>, { type: 'tool-call' }>,
): AgentEvent[] {
  // A Foreman tool runs in the bridge; its stream events are not remote calls.
  if (turn.isLocalTool(part.toolName)) return []
  return turn.toolCall(
    part.toolCallId,
    part.toolName,
    isRecord(part.input) ? toJsonObject(part.input) : {},
  )
}

/** The usage events of the end of one step. */
function stepUsageEvents(
  turn: AgentTurn,
  usage: Extract<TextStreamPart<ToolSet>, { type: 'finish-step' }>['usage'],
): AgentEvent[] {
  return turn.usage({
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    cacheReadTokens: usage.inputTokenDetails?.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.inputTokenDetails?.cacheWriteTokens ?? 0,
  })
}

/** The events of a part of a tool call, and none for the parts that the turn does not use. */
function toolPartEvents(turn: AgentTurn, part: TextStreamPart<ToolSet>): AgentEvent[] {
  switch (part.type) {
    case 'tool-call':
      return toolCallEvents(turn, part)
    case 'tool-result':
      // A tool that streams its results gives the last one with no `preliminary`.
      if (part.preliminary) return []
      return turn.toolResult(part.toolCallId, { ok: true, value: toJson(part.output) })
    case 'tool-error':
      return turn.toolResult(part.toolCallId, { ok: false, error: errorText(part.error) })
    case 'tool-output-denied':
      return turn.toolResult(part.toolCallId, { ok: false, error: 'The call was denied.' })
    default:
      return []
  }
}

/** The events of one part of the full stream. A call of a Foreman tool runs in the bridge. */
function partEvents(turn: AgentTurn, part: TextStreamPart<ToolSet>): AgentEvent[] {
  switch (part.type) {
    case 'text-delta':
      return turn.text(part.text)
    case 'finish-step':
      return stepUsageEvents(turn, part.usage)
    case 'error':
      throw new Error(errorText(part.error))
    default:
      return toolPartEvents(turn, part)
  }
}

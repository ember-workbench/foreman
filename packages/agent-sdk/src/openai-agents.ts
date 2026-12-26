// A Foreman agent on the OpenAI Agents SDK (ADR 0044). The SDK agent has its own model, tools
// and handoffs. The adapter runs it with `stream: true` and reads the run events: the text
// deltas of the model, each tool call and its output, and the usage of each model response.
import type { Agent as SdkAgent, AgentInputItem, Runner } from '@openai/agents'
import type { JsonObject, ProviderMessage } from '@foreman-ts/protocol'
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
import type { ToolBridge as Bridge } from './bridge'
import { ToolBridge } from './bridge'
import {
  isRecord,
  parseArguments,
  resultText,
  textOf,
  toJson,
  toJsonObject,
  toolNames,
} from './shared'

/** The part of a `Runner` that the adapter uses. */
export type OpenAIAgentsRunner = Pick<Runner, 'run'>

export interface OpenAIAgentsAgentConfig {
  name: string
  /** The agent of the OpenAI Agents SDK. */
  agent: SdkAgent
  /** The runner. The default is a new `Runner` of @openai/agents. */
  runner?: OpenAIAgentsRunner
  /** The Foreman tools. The SDK agent gets them, and they run here (ADR 0154). */
  tools?: readonly Tool[]
}

/**
 * A JSON Schema in the non-strict form of the SDK. The tool router of the turn checks the
 * arguments against the full schema of the tool.
 */
function parametersOf(schema: JsonObject) {
  const properties = isRecord(schema.properties) ? schema.properties : {}
  return {
    ...schema,
    type: 'object' as const,
    properties: Object.fromEntries(
      Object.entries(properties).filter((entry): entry is [string, JsonObject] =>
        isRecord(entry[1]),
      ),
    ),
    required: Array.isArray(schema.required)
      ? schema.required.filter(item => typeof item === 'string')
      : [],
    additionalProperties: true as const,
  }
}

/** The SDK agent with the Foreman tools of the turn, which run through the bridge. */
async function withTools(agent: SdkAgent, bridge: Bridge): Promise<SdkAgent> {
  const definitions = bridge.turn.definitions
  if (definitions.length === 0) return agent
  const sdk = await import('@openai/agents')
  const tools = definitions.map(definition =>
    sdk.tool({
      name: definition.name,
      description: definition.description,
      parameters: parametersOf(definition.inputSchema),
      strict: false,
      execute: (input, _context, details) =>
        bridge.execute(
          definition.name,
          isRecord(input) ? toJsonObject(input) : {},
          details?.toolCall?.callId,
        ),
    }),
  )
  return agent.clone({ tools: [...agent.tools, ...tools] })
}

/** The input items of one assistant message: its text, then its tool calls. */
function assistantItems(message: ProviderMessage): AgentInputItem[] {
  const text = textOf(message)
  const items: AgentInputItem[] = []
  if (text !== '')
    items.push({ role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] })
  for (const part of message.content)
    if (part.type === 'tool-call')
      items.push({
        type: 'function_call',
        callId: part.id,
        name: part.name,
        arguments: JSON.stringify(part.arguments),
        status: 'completed',
      })
  return items
}

/** The input items of one user message: the tool results, then the text. */
function userItems(message: ProviderMessage, names: Map<string, string>): AgentInputItem[] {
  const text = textOf(message)
  const items: AgentInputItem[] = []
  for (const part of message.content)
    if (part.type === 'tool-result')
      items.push({
        type: 'function_call_result',
        callId: part.id,
        name: names.get(part.id) ?? 'unknown',
        status: part.isError ? 'incomplete' : 'completed',
        output: part.result,
      })
  if (text !== '') items.push({ role: 'user', content: text })
  return items
}

/** The Foreman history as input items of the OpenAI Agents SDK. */
export function toAgentInputItems(history: readonly ProviderMessage[]): AgentInputItem[] {
  const names = toolNames(history)
  return history.flatMap(message =>
    message.role === 'assistant' ? assistantItems(message) : userItems(message, names),
  )
}

async function defaultRunner(): Promise<OpenAIAgentsRunner> {
  const sdk = await import('@openai/agents')
  return new sdk.Runner()
}

/** A Foreman agent on an agent of the OpenAI Agents SDK. */
export class OpenAIAgentsAgent implements Agent {
  readonly name: string
  readonly config: OpenAIAgentsAgentConfig

  constructor(config: OpenAIAgentsAgentConfig) {
    this.name = config.name
    this.config = config
  }

  run(input: TurnInput, options: RunOptions = {}): AsyncGenerator<AgentEvent, TurnResult> {
    const config = this.config
    const tools = { tools: config.tools ?? [] }
    return runAgentTurn(input, options, tools, async function* (turn: AgentTurn) {
      const runner = config.runner ?? (await defaultRunner())
      const bridge = new ToolBridge(turn)
      const agent = await withTools(config.agent, bridge)
      const result = await runner.run(agent, toAgentInputItems(input.history), {
        stream: true,
        signal: turn.signal,
      })
      yield* bridge.merge(result, event => eventsOf(turn, event))
      await result.completed
      if (result.error)
        throw result.error instanceof Error ? result.error : new Error(String(result.error))
    })
  }
}

type RunEvent =
  Awaited<ReturnType<OpenAIAgentsRunner['run']>> extends AsyncIterable<infer E> ? E : never

type RawModelEvent = Extract<RunEvent, { type: 'raw_model_stream_event' }>['data']

/** The usage event of the end of a model response. */
function responseUsageEvents(
  turn: AgentTurn,
  usage: Extract<RawModelEvent, { type: 'response_done' }>['response']['usage'],
): AgentEvent[] {
  const details = Array.isArray(usage.inputTokensDetails)
    ? usage.inputTokensDetails[0]
    : usage.inputTokensDetails
  return turn.usage({
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: typeof details?.cached_tokens === 'number' ? details.cached_tokens : 0,
  })
}

/** The events of a raw model event: the text and the usage. */
function* modelEvents(turn: AgentTurn, data: RawModelEvent): Generator<AgentEvent> {
  if (data.type === 'output_text_delta') yield* turn.text(data.delta)
  if (data.type === 'response_done') yield* responseUsageEvents(turn, data.response.usage)
}

/** The text of the output of a tool. */
function outputText(output: unknown): ReturnType<typeof toJson> {
  if (typeof output === 'string') return output
  return isRecord(output) ? toJson(output) : resultText(output)
}

type RunItemEvent = Extract<RunEvent, { type: 'run_item_stream_event' }>

/** The events of a call that is not a Foreman tool. */
function calledEvents(turn: AgentTurn, { name, item }: RunItemEvent): AgentEvent[] {
  if (name !== 'tool_called' || item.type !== 'tool_call_item') return []
  const raw = item.rawItem
  if (raw.type !== 'function_call' || turn.isLocalTool(raw.name)) return []
  return turn.toolCall(raw.callId, raw.name, parseArguments(raw.arguments, raw.name))
}

/** The events of the output of a call. */
function outputEvents(turn: AgentTurn, { name, item }: RunItemEvent): AgentEvent[] {
  if (name !== 'tool_output' || item.type !== 'tool_call_output_item') return []
  const raw = item.rawItem
  if (raw.type !== 'function_call_result') return []
  return turn.toolResult(raw.callId, { ok: true, value: outputText(item.output) })
}

/** The events of a run item: a call that is not a Foreman tool, and the output of a call. */
const itemEvents = (turn: AgentTurn, event: RunItemEvent): AgentEvent[] => [
  ...calledEvents(turn, event),
  ...outputEvents(turn, event),
]

/** The events of one run event. A call of a Foreman tool runs in the bridge. */
function* eventsOf(turn: AgentTurn, event: RunEvent): Generator<AgentEvent> {
  if (event.type === 'raw_model_stream_event') yield* modelEvents(turn, event.data)
  if (event.type === 'run_item_stream_event') yield* itemEvents(turn, event)
}

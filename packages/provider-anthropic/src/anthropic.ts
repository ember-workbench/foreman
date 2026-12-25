// The Anthropic provider (ADR 0004, ADR 0018). It sends a request to the Messages API with
// `stream: true`, and maps the server-sent events to the provider stream contract. The cache
// breakpoints of the request become `cache_control` marks.
import type {
  ContentPart,
  FinishReason,
  JsonObject,
  JsonValue,
  ProviderChunk,
  ProviderRequest,
} from '@foreman-ts/protocol'
import type { FetchLike, Provider, StreamOptions } from '@foreman-ts/core'
import { readSse, streamHttp } from '@foreman-ts/core'

export interface AnthropicProviderOptions {
  apiKey: string
  /** The default is `https://api.anthropic.com`. */
  baseURL?: string
  /** The `anthropic-version` header. The default is `2023-06-01`. */
  version?: string
  /** The max tokens when the request has none. Anthropic needs a value. The default is 4096. */
  maxTokens?: number
  /** The time to live of each cache breakpoint. The default of the API is 5 minutes. */
  cacheTtl?: '5m' | '1h'
  /**
   * Extended thinking. `{ budgetTokens }` sends `{ type: 'enabled', budget_tokens }` (the budget
   * must be at least 1024 and below the max tokens). `'adaptive'` sends `{ type: 'adaptive' }`,
   * for the models that refuse a budget. With thinking, the request has no `temperature`.
   */
  thinking?: AnthropicThinking
  /** More headers, for example `anthropic-beta`. */
  headers?: Record<string, string>
  fetch?: FetchLike
}

export type AnthropicThinking = { budgetTokens: number } | 'adaptive'

interface CacheControl {
  type: 'ephemeral'
  ttl?: '5m' | '1h'
}

type AnthropicBlock =
  | { type: 'text'; text: string; cache_control?: CacheControl }
  | { type: 'thinking'; thinking: string; signature: string; cache_control?: CacheControl }
  | {
      type: 'image'
      source: { type: 'base64'; media_type: string; data: string }
      cache_control?: CacheControl
    }
  | { type: 'tool_use'; id: string; name: string; input: JsonObject; cache_control?: CacheControl }
  | {
      type: 'tool_result'
      tool_use_id: string
      content: string
      is_error?: boolean
      cache_control?: CacheControl
    }

/** The body of a Messages API request. */
export interface AnthropicBody {
  model: string
  max_tokens: number
  stream: true
  temperature?: number
  thinking?: { type: 'enabled'; budget_tokens: number } | { type: 'adaptive' }
  system?: { type: 'text'; text: string; cache_control?: CacheControl }[]
  tools?: { name: string; description: string; input_schema: JsonObject }[]
  messages: { role: 'user' | 'assistant'; content: AnthropicBlock[] }[]
}

/** A text block, or null for an empty text: the API refuses it. */
const textBlock = (text: string): AnthropicBlock | null => (text ? { type: 'text', text } : null)

const resultBlock = (part: Extract<ContentPart, { type: 'tool-result' }>): AnthropicBlock => ({
  type: 'tool_result',
  tool_use_id: part.id,
  content: part.result,
  ...(part.isError ? { is_error: true } : {}),
})

function block(part: ContentPart): AnthropicBlock | null {
  switch (part.type) {
    case 'text':
      return textBlock(part.text)
    case 'image':
      return {
        type: 'image',
        source: { type: 'base64', media_type: part.mediaType, data: part.data },
      }
    case 'tool-call':
      return { type: 'tool_use', id: part.id, name: part.name, input: part.arguments }
    case 'tool-result':
      return resultBlock(part)
    case 'thinking':
      return { type: 'thinking', thinking: part.text, signature: part.signature }
  }
}

type BodyOptions = { maxTokens?: number; cacheTtl?: '5m' | '1h'; thinking?: AnthropicThinking }

function toMessages(request: ProviderRequest, cache: CacheControl): AnthropicBody['messages'] {
  const messages = request.messages.map(message => {
    const content = message.content.flatMap(part => block(part) ?? [])
    // The API refuses a cache breakpoint on a thinking block.
    const last = content.filter(item => item.type !== 'thinking').at(-1)
    if (message.cache && last) last.cache_control = cache
    return { role: message.role, content }
  })
  // The API refuses a message with no content.
  return messages.filter(message => message.content.length > 0)
}

function toThinking(
  thinking: AnthropicThinking,
  maxTokens: number,
): NonNullable<AnthropicBody['thinking']> {
  if (thinking === 'adaptive') return { type: 'adaptive' }
  if (thinking.budgetTokens >= maxTokens)
    throw new Error(
      `The thinking budget (${thinking.budgetTokens}) must be below the max tokens (${maxTokens}).`,
    )
  return { type: 'enabled', budget_tokens: thinking.budgetTokens }
}

function addThinking(
  body: AnthropicBody,
  request: ProviderRequest,
  thinking: AnthropicThinking | undefined,
): void {
  if (thinking) body.thinking = toThinking(thinking, body.max_tokens)
  // The API refuses a temperature together with thinking.
  else if (request.temperature !== undefined) body.temperature = request.temperature
}

function cacheControl(ttl: BodyOptions['cacheTtl']): CacheControl {
  return ttl ? { type: 'ephemeral', ttl } : { type: 'ephemeral' }
}

function addPrompt(body: AnthropicBody, request: ProviderRequest, cache: CacheControl): void {
  if (request.system?.length)
    body.system = request.system.map(item => ({
      type: 'text',
      text: item.text,
      ...(item.cache ? { cache_control: cache } : {}),
    }))
  if (request.tools?.length)
    body.tools = request.tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    }))
}

/** Maps a request of the contract to the body of a Messages API request. */
export function toAnthropicBody(
  request: ProviderRequest,
  options: BodyOptions = {},
): AnthropicBody {
  const cache = cacheControl(options.cacheTtl)
  const body: AnthropicBody = {
    model: request.model,
    max_tokens: request.maxTokens ?? options.maxTokens ?? 4096,
    stream: true,
    messages: toMessages(request, cache),
  }
  addThinking(body, request, options.thinking)
  addPrompt(body, request, cache)
  return body
}

const STOP_REASONS: Record<string, FinishReason> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  pause_turn: 'stop',
  refusal: 'stop',
  tool_use: 'tool-use',
  max_tokens: 'max-tokens',
  model_context_window_exceeded: 'max-tokens',
}

/**
 * The stop reasons that come after a whole block. With another reason, or with none, the answer
 * can be cut (`max_tokens`, `refusal`).
 */
const WHOLE = new Set(['tool_use', 'end_turn', 'pause_turn'])

/** The error types of the stream that the runner can try again. */
const RETRYABLE = new Set(['overloaded_error', 'rate_limit_error', 'api_error'])

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const num = (value: unknown) => (typeof value === 'number' ? value : undefined)
const str = (value: unknown) => (typeof value === 'string' ? value : '')

interface ToolBlock {
  id: string
  name: string
  json: string
}

interface StreamState {
  tools: Map<number, ToolBlock>
  usage: { input: number; output: number; read: number; write: number }
  stopReason: string | null
  /**
   * The last tool call, when it has no input. Only the stop reason tells if the tool takes no
   * input or if the answer stopped before the input.
   */
  held: Extract<ProviderChunk, { type: 'tool-call' }> | null
}

/** Gives the held call. */
function* releaseHeld(state: StreamState): Generator<ProviderChunk> {
  if (state.held) yield state.held
  state.held = null
}

function readUsage(state: StreamState, value: unknown): void {
  if (!isObject(value)) return
  const usage = state.usage
  usage.input = num(value.input_tokens) ?? usage.input
  usage.output = num(value.output_tokens) ?? usage.output
  usage.read = num(value.cache_read_input_tokens) ?? usage.read
  usage.write = num(value.cache_creation_input_tokens) ?? usage.write
}

function startBlock(state: StreamState, data: Record<string, unknown>): void {
  const content = data.content_block
  if (isObject(content) && content.type === 'tool_use')
    state.tools.set(Number(data.index), {
      id: str(content.id),
      name: str(content.name),
      json: '',
    })
}

function addToolJson(state: StreamState, data: Record<string, unknown>, delta: Delta): void {
  const tool = state.tools.get(Number(data.index))
  if (tool) tool.json += str(delta.partial_json)
}

type Delta = Record<string, unknown>

function* readDelta(state: StreamState, data: Record<string, unknown>): Generator<ProviderChunk> {
  const delta = data.delta
  if (!isObject(delta)) return
  switch (delta.type) {
    case 'text_delta':
      if (str(delta.text)) yield { type: 'text-delta', text: str(delta.text) }
      return
    case 'thinking_delta':
      if (str(delta.thinking)) yield { type: 'thinking-delta', text: str(delta.thinking) }
      return
    case 'signature_delta':
      yield { type: 'thinking-signature', signature: str(delta.signature) }
      return
    case 'input_json_delta':
      addToolJson(state, data, delta)
      return
  }
}

function* stopBlock(state: StreamState, data: Record<string, unknown>): Generator<ProviderChunk> {
  const tool = state.tools.get(Number(data.index))
  if (!tool) return
  const input: JsonValue = tool.json.trim() ? JSON.parse(tool.json) : {}
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw new Error(`The input of the tool ${tool.name} is not an object.`)
  state.held = { type: 'tool-call', id: tool.id, name: tool.name, arguments: input }
  if (tool.json.trim()) yield* releaseHeld(state)
}

function readMessageDelta(state: StreamState, data: Record<string, unknown>): void {
  if (isObject(data.delta) && typeof data.delta.stop_reason === 'string')
    state.stopReason = data.delta.stop_reason
  readUsage(state, data.usage)
}

function* endMessage(state: StreamState): Generator<ProviderChunk> {
  const { usage, stopReason } = state
  if (WHOLE.has(stopReason ?? '')) yield* releaseHeld(state)
  yield {
    type: 'usage',
    inputTokens: usage.input + usage.read + usage.write,
    outputTokens: usage.output,
    cacheReadTokens: usage.read,
    cacheWriteTokens: usage.write,
  }
  if (state.held) {
    const message = `The answer stopped before the input of the tool ${state.held.name}.`
    yield { type: 'error', message }
    yield { type: 'finish', reason: 'error' }
    return
  }
  yield { type: 'finish', reason: (stopReason && STOP_REASONS[stopReason]) || 'stop' }
}

function* failMessage(data: Record<string, unknown>): Generator<ProviderChunk> {
  const error = isObject(data.error) ? data.error : {}
  const kind = str(error.type)
  const message = `${kind || 'error'}: ${str(error.message)}`
  yield RETRYABLE.has(kind)
    ? { type: 'error', message, retryAfterMs: 0 }
    : { type: 'error', message }
  yield { type: 'finish', reason: 'error' }
}

/** Handles an event of a message that goes on. */
function* readPart(state: StreamState, data: Record<string, unknown>): Generator<ProviderChunk> {
  // Another block comes after the held call, so its block is whole.
  if (str(data.type).startsWith('content_block_')) yield* releaseHeld(state)
  switch (data.type) {
    case 'message_start':
      if (isObject(data.message)) readUsage(state, data.message.usage)
      return
    case 'content_block_start':
      startBlock(state, data)
      return
    case 'content_block_delta':
      yield* readDelta(state, data)
      return
    case 'content_block_stop':
      yield* stopBlock(state, data)
      return
    case 'message_delta':
      readMessageDelta(state, data)
      return
  }
}

/** Handles one event. It returns true when the message has ended. */
function* readEvent(
  state: StreamState,
  data: Record<string, unknown>,
): Generator<ProviderChunk, boolean> {
  switch (data.type) {
    case 'message_stop':
      yield* endMessage(state)
      return true
    case 'error':
      yield* failMessage(data)
      return true
    default:
      yield* readPart(state, data)
      return false
  }
}

/** Maps the server-sent events of the Messages API to chunks. */
export async function* parseAnthropicStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<ProviderChunk> {
  const state: StreamState = {
    tools: new Map(),
    usage: { input: 0, output: 0, read: 0, write: 0 },
    stopReason: null,
    held: null,
  }
  for await (const event of readSse(body)) {
    const data: unknown = JSON.parse(event.data)
    if (isObject(data) && (yield* readEvent(state, data))) return
  }
  yield {
    type: 'error',
    message: 'The stream stopped before the end of the message.',
    retryAfterMs: 0,
  }
  yield { type: 'finish', reason: 'error' }
}

export class AnthropicProvider implements Provider {
  readonly name = 'anthropic'
  readonly #options: AnthropicProviderOptions

  constructor(options: AnthropicProviderOptions) {
    this.#options = options
  }

  stream(request: ProviderRequest, options: StreamOptions = {}): AsyncGenerator<ProviderChunk> {
    const settings = this.#options
    const base = (settings.baseURL ?? 'https://api.anthropic.com').replace(/\/+$/, '')
    const body = toAnthropicBody(request, bodyOptions(settings))
    return streamHttp(
      settings.fetch ?? globalThis.fetch,
      `${base}/v1/messages`,
      requestInit(settings, body, options.signal),
      response => (response.body ? parseAnthropicStream(response.body) : noBody()),
    )
  }
}

function bodyOptions(settings: AnthropicProviderOptions): BodyOptions {
  return {
    ...(settings.maxTokens === undefined ? {} : { maxTokens: settings.maxTokens }),
    ...(settings.cacheTtl ? { cacheTtl: settings.cacheTtl } : {}),
    ...(settings.thinking ? { thinking: settings.thinking } : {}),
  }
}

function requestInit(
  settings: AnthropicProviderOptions,
  body: AnthropicBody,
  signal: AbortSignal | undefined,
): RequestInit {
  return {
    method: 'POST',
    headers: {
      ...settings.headers,
      'x-api-key': settings.apiKey,
      'anthropic-version': settings.version ?? '2023-06-01',
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  }
}

async function* noBody(): AsyncGenerator<ProviderChunk> {
  yield { type: 'error', message: 'The answer has no body.' }
  yield { type: 'finish', reason: 'error' }
}

// The OpenAI provider (ADR 0004, ADR 0019). It streams the chat completions API of OpenAI and
// of each OpenAI-compatible endpoint: OpenRouter, Ollama, vLLM, llama.cpp, Groq, Together and
// Fireworks. It repairs the tool calls of open models (repair.ts).
import type {
  ContentPart,
  FinishReason,
  JsonObject,
  JsonValue,
  ProviderChunk,
  ProviderMessage,
  ProviderRequest,
} from '@foreman-ts/protocol'
import type {
  EmbeddingProvider,
  EmbeddingRequest,
  FetchLike,
  Provider,
  StreamOptions,
} from '@foreman-ts/core'
import { HttpError, checkEmbeddings, readSse, streamHttp } from '@foreman-ts/core'
import { TextToolCallScanner, repairArguments } from './repair'
import type { TextToolCall } from './repair'

/** The base URL of each known OpenAI-compatible endpoint. */
export const OPENAI_COMPATIBLE_BASE_URLS = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  ollama: 'http://localhost:11434/v1',
  vllm: 'http://localhost:8000/v1',
  llamacpp: 'http://localhost:8080/v1',
  groq: 'https://api.groq.com/openai/v1',
  together: 'https://api.together.xyz/v1',
  fireworks: 'https://api.fireworks.ai/inference/v1',
} as const

export interface OpenAIBodyOptions {
  /** `max_tokens` (the default, for most servers) or `max_completion_tokens` (new OpenAI models). */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens'
  /** Ask for the usage at the end of the stream. The default is true. */
  streamUsage?: boolean
  /** More fields of the body, for example the provider routing of OpenRouter. */
  extraBody?: JsonObject
}

export interface OpenAIProviderOptions extends OpenAIBodyOptions {
  /** The name of the provider. The default is `openai`. */
  name?: string
  /** No key sends no authorization header (a local server). */
  apiKey?: string
  /** The default is the OpenAI API. See OPENAI_COMPATIBLE_BASE_URLS. */
  baseURL?: string
  /** More headers, for example `HTTP-Referer` and `X-Title` for OpenRouter. */
  headers?: Record<string, string>
  /** Repair the tool calls of open models. The default is true. */
  repairToolCalls?: boolean
  /** Makes the id of a tool call that has none. The default is a random id. */
  newToolCallId?: () => string
  fetch?: FetchLike
}

type OpenAIContent =
  { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

export type OpenAIMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | OpenAIContent[] }
  | {
      role: 'assistant'
      content: string | null
      tool_calls?: {
        id: string
        type: 'function'
        function: { name: string; arguments: string }
      }[]
    }
  | { role: 'tool'; tool_call_id: string; content: string }

/** The body of a chat completions request. */
export interface OpenAIBody {
  model: string
  stream: true
  messages: OpenAIMessage[]
  [field: string]: unknown
}

function userContent(parts: ContentPart[]): string | OpenAIContent[] {
  if (parts.every(part => part.type === 'text'))
    return parts.map(part => (part.type === 'text' ? part.text : '')).join('\n\n')
  return parts.flatMap((part): OpenAIContent[] => {
    if (part.type === 'text') return [{ type: 'text', text: part.text }]
    if (part.type === 'image')
      return [
        { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.data}` } },
      ]
    return []
  })
}

function assistantMessages(message: ProviderMessage): OpenAIMessage[] {
  const text = message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('')
  const calls = message.content.flatMap(part =>
    part.type === 'tool-call'
      ? [
          {
            id: part.id,
            type: 'function' as const,
            function: { name: part.name, arguments: JSON.stringify(part.arguments) },
          },
        ]
      : [],
  )
  // The API refuses an assistant message with no text and no call.
  if (text === '' && calls.length === 0) return []
  return [
    { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) },
  ]
}

function toMessages(message: ProviderMessage): OpenAIMessage[] {
  if (message.role === 'assistant') return assistantMessages(message)
  // A tool message must come just after the assistant message with the calls.
  const out: OpenAIMessage[] = []
  for (const part of message.content)
    if (part.type === 'tool-result')
      out.push({
        role: 'tool',
        tool_call_id: part.id,
        content: part.isError ? `Error: ${part.result}` : part.result,
      })
  const rest = message.content.filter(part => part.type === 'text' || part.type === 'image')
  if (rest.length > 0) out.push({ role: 'user', content: userContent(rest) })
  return out
}

/** Adds the settings of the request and the provider to the body. */
function addSettings(body: OpenAIBody, request: ProviderRequest, options: OpenAIBodyOptions): void {
  if (options.streamUsage !== false) body.stream_options = { include_usage: true }
  if (request.maxTokens !== undefined)
    body[options.maxTokensField ?? 'max_tokens'] = request.maxTokens
  if (request.temperature !== undefined) body.temperature = request.temperature
}

/** Maps a request of the contract to the body of a chat completions request. */
export function toOpenAIBody(
  request: ProviderRequest,
  options: OpenAIBodyOptions = {},
): OpenAIBody {
  const messages: OpenAIMessage[] = []
  if (request.system?.length)
    messages.push({ role: 'system', content: request.system.map(block => block.text).join('\n\n') })
  for (const message of request.messages) messages.push(...toMessages(message))
  const body: OpenAIBody = { model: request.model, stream: true, messages }
  addSettings(body, request, options)
  if (request.tools?.length)
    body.tools = request.tools.map(tool => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    }))
  return { ...body, ...options.extraBody }
}

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const num = (value: JsonValue | undefined) => (typeof value === 'number' ? value : 0)
const str = (value: JsonValue | undefined) => (typeof value === 'string' ? value : '')

interface PartialCall {
  id: string
  name: string
  /** The text of the arguments, or an object from a server that does not send text. */
  args: string | JsonObject
}

export interface ParseOptions {
  /** The names of the tools of the request, to repair calls in the text. Null: no repair. */
  repairTools: ReadonlySet<string> | null
  newToolCallId: () => string
}

const FINISH: Record<string, FinishReason> = {
  stop: 'stop',
  length: 'max-tokens',
  tool_calls: 'tool-use',
  function_call: 'tool-use',
  content_filter: 'stop',
}

/** The finish reasons of a whole answer (`eos` is from Together). */
const WHOLE = new Set(['stop', 'tool_calls', 'function_call', 'eos'])

/** With another finish reason, or with none, the answer can be cut (`length`, `content_filter`). */
const canBeCut = ({ finish }: StreamState) => finish === null || !WHOLE.has(finish)

const randomId = () => `call_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`

interface StreamState {
  calls: Map<string, PartialCall>
  scanner: TextToolCallScanner | null
  finish: string | null
  usage: JsonObject | null
}

const streamError = (message: string, retryAfterMs?: number): ProviderChunk[] => [
  retryAfterMs === undefined
    ? { type: 'error', message }
    : { type: 'error', message, retryAfterMs },
  { type: 'finish', reason: 'error' },
]

/** The data of an event, or null when it is not a JSON object. */
function parseEvent(text: string): JsonObject | null {
  const data: JsonValue = JSON.parse(text)
  return isObject(data) ? data : null
}

/** The message of the error of an event, or null when the event has no error. */
function errorMessage(data: JsonObject): string | null {
  if (typeof data.error === 'string') return data.error || null
  if (!isObject(data.error)) return null
  return str(data.error.message) || JSON.stringify(data.error)
}

/** The usage of an event. The usage of Groq is in `x_groq`. */
function eventUsage(data: JsonObject, usage: JsonObject | null): JsonObject | null {
  let found = usage
  if (isObject(data.usage)) found = data.usage
  if (isObject(data.x_groq) && isObject(data.x_groq.usage)) found = data.x_groq.usage
  return found
}

/** The name of a call with a new piece. A piece that is the same as the name is not added. */
const joinName = (name: string, piece: string): string =>
  piece && piece !== name ? name + piece : name

/** Adds the piece of one tool call to the partial calls. */
function addToolCall(calls: Map<string, PartialCall>, item: JsonObject, position: number): void {
  const key = typeof item.index === 'number' ? `${item.index}` : `${position}`
  const call = calls.get(key) ?? { id: '', name: '', args: '' }
  calls.set(key, call)
  if (str(item.id)) call.id = str(item.id)
  const fn = isObject(item.function) ? item.function : {}
  call.name = joinName(call.name, str(fn.name))
  if (isObject(fn.arguments)) call.args = fn.arguments
  else if (typeof call.args === 'string') call.args += str(fn.arguments)
}

/** Adds the pieces of the tool calls of one delta to the partial calls. */
function addToolCalls(calls: Map<string, PartialCall>, items: JsonValue[]): void {
  for (const [position, item] of items.entries())
    if (isObject(item)) addToolCall(calls, item, position)
}

/** The text that can go out now. The scanner holds back text that can be a tool call. */
const visibleText = (text: string, scanner: TextToolCallScanner | null): string =>
  text && scanner ? scanner.push(text) : text

/** Reads one event that is not an error. Gives the text that can go out now. */
function readChoice(data: JsonObject, state: StreamState): string {
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined
  if (!isObject(choice)) return ''
  const delta = isObject(choice.delta) ? choice.delta : {}
  const out = visibleText(str(delta.content), state.scanner)
  if (Array.isArray(delta.tool_calls)) addToolCalls(state.calls, delta.tool_calls)
  if (typeof choice.finish_reason === 'string') state.finish = choice.finish_reason
  return out
}

/**
 * The arguments of a partial call, or undefined when they are not a JSON object. The end of the
 * answer can cut them (`cut`). A repair would close them, and empty arguments would be an empty
 * object: the tool would run with a part of its input.
 */
function callArguments(call: PartialCall, repair: boolean, cut: boolean): JsonObject | undefined {
  if (typeof call.args !== 'string') return call.args
  if (cut && call.args.trim() === '') return undefined
  return repair && !cut ? repairArguments(call.args) : strictArguments(call.args)
}

/** The tool calls of the stream, and the number of them. Gives an error chunk for a bad call. */
function* callChunks(
  state: StreamState,
  ended: { calls: TextToolCall[] },
  options: ParseOptions,
): Generator<ProviderChunk, number> {
  const cut = canBeCut(state)
  let count = 0
  for (const call of state.calls.values()) {
    const args = callArguments(call, Boolean(options.repairTools), cut)
    if (!args) {
      yield* streamError(`The arguments of the tool call ${call.name} are not JSON: ${call.args}`)
      return -1
    }
    count += 1
    yield {
      type: 'tool-call',
      id: call.id || options.newToolCallId(),
      name: call.name,
      arguments: args,
    }
  }
  // The scanner repaired the calls in the text, so a cut call looks like a whole one.
  const last = ended.calls.at(-1)
  if (cut && last) {
    yield* streamError(`The answer can be cut in the tool call ${last.name} of its text.`)
    return -1
  }
  for (const call of ended.calls) {
    count += 1
    yield { type: 'tool-call', id: options.newToolCallId(), ...call }
  }
  return count
}

function usageChunk(usage: JsonObject): ProviderChunk {
  return {
    type: 'usage',
    inputTokens: num(usage.prompt_tokens),
    outputTokens: num(usage.completion_tokens),
    cacheReadTokens: isObject(usage.prompt_tokens_details)
      ? num(usage.prompt_tokens_details.cached_tokens)
      : 0,
  }
}

/**
 * With no call, a `tool_calls` finish is a stop. With calls, the finish is `tool-use` (some
 * servers send `stop`).
 */
function finishReason(finish: string | null, count: number): FinishReason {
  if (count > 0) return 'tool-use'
  const reason = FINISH[finish ?? 'stop'] ?? 'stop'
  return reason === 'tool-use' ? 'stop' : reason
}

/** The chunks after the last event: the held text, the calls, the usage and the finish. */
function* endChunks(state: StreamState, options: ParseOptions): Generator<ProviderChunk> {
  const ended = state.scanner?.end() ?? { text: '', calls: [] }
  if (ended.text) yield { type: 'text-delta', text: ended.text }
  const count = yield* callChunks(state, ended, options)
  if (count < 0) return
  if (state.usage) yield usageChunk(state.usage)
  yield { type: 'finish', reason: finishReason(state.finish, count) }
}

/** Reads one event. It gives true when the event is an error, which ends the stream. */
function* readEvent(data: JsonObject, state: StreamState): Generator<ProviderChunk, boolean> {
  const failure = errorMessage(data)
  if (failure !== null) {
    yield* streamError(failure, 0)
    return true
  }
  state.usage = eventUsage(data, state.usage)
  const out = readChoice(data, state)
  if (out) yield { type: 'text-delta', text: out }
  return false
}

const newStreamState = ({ repairTools }: ParseOptions): StreamState => ({
  calls: new Map(),
  scanner: repairTools ? new TextToolCallScanner(repairTools) : null,
  finish: null,
  usage: null,
})

/** Maps the server-sent events of a chat completions stream to chunks. */
export async function* parseOpenAIStream(
  body: ReadableStream<Uint8Array>,
  options: ParseOptions,
): AsyncGenerator<ProviderChunk> {
  const state = newStreamState(options)
  let done = false

  for await (const event of readSse(body)) {
    if (event.data.trim() === '[DONE]') {
      done = true
      break
    }
    const data = parseEvent(event.data)
    if (data && (yield* readEvent(data, state))) return
  }

  if (!done && state.finish === null) {
    yield* streamError('The stream stopped before the end of the message.', 0)
    return
  }
  yield* endChunks(state, options)
}

function strictArguments(text: string): JsonObject | undefined {
  if (text.trim() === '') return {}
  try {
    const value: JsonValue = JSON.parse(text)
    return isObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** The vectors of an embeddings answer, in the order of the texts. */
function vectorsOf(data: JsonValue): (JsonValue | undefined)[] {
  const items = isObject(data) && Array.isArray(data.data) ? data.data.filter(isObject) : []
  return [...items].sort((a, b) => num(a.index) - num(b.index)).map(item => item.embedding)
}

export class OpenAIProvider implements Provider, EmbeddingProvider {
  readonly name: string
  readonly #options: OpenAIProviderOptions

  constructor(options: OpenAIProviderOptions = {}) {
    this.name = options.name ?? 'openai'
    this.#options = options
  }

  get #base(): string {
    return (this.#options.baseURL ?? OPENAI_COMPATIBLE_BASE_URLS.openai).replace(/\/+$/, '')
  }

  #headers(accept: string): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.#options.headers,
      'content-type': 'application/json',
      accept,
    }
    if (this.#options.apiKey) headers.authorization = `Bearer ${this.#options.apiKey}`
    return headers
  }

  #post(accept: string, body: object, signal: AbortSignal | undefined): RequestInit {
    return {
      method: 'POST',
      headers: this.#headers(accept),
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    }
  }

  /** The vectors of the texts, from `POST /embeddings`. Throws when the request fails. */
  async embed(request: EmbeddingRequest, options: StreamOptions = {}): Promise<number[][]> {
    const body = {
      model: request.model,
      input: request.input,
      encoding_format: 'float',
      ...(request.dimensions === undefined ? {} : { dimensions: request.dimensions }),
    }
    const response = await (this.#options.fetch ?? globalThis.fetch)(
      `${this.#base}/embeddings`,
      this.#post('application/json', body, options.signal),
    )
    if (!response.ok) throw await HttpError.from(response)
    return checkEmbeddings(vectorsOf(await response.json()), request.input.length)
  }

  stream(request: ProviderRequest, options: StreamOptions = {}): AsyncGenerator<ProviderChunk> {
    const settings = this.#options
    const parse = parseOptions(request, settings)
    return streamHttp(
      settings.fetch ?? globalThis.fetch,
      `${this.#base}/chat/completions`,
      this.#post('text/event-stream', toOpenAIBody(request, settings), options.signal),
      response => (response.body ? parseOpenAIStream(response.body, parse) : noBody()),
    )
  }
}

function parseOptions(request: ProviderRequest, settings: OpenAIProviderOptions): ParseOptions {
  const tools = request.tools ?? []
  const repair = settings.repairToolCalls !== false && tools.length > 0
  return {
    repairTools: repair ? new Set(tools.map(tool => tool.name)) : null,
    newToolCallId: settings.newToolCallId ?? randomId,
  }
}

async function* noBody(): AsyncGenerator<ProviderChunk> {
  yield { type: 'error', message: 'The answer has no body.' }
  yield { type: 'finish', reason: 'error' }
}

// The native Ollama provider (ADR 0004, ADR 0019). It streams `POST /api/chat` (NDJSON), and
// manages the local models: pull, list, and keep-alive (load and unload).
import type {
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
import { HttpError, checkEmbeddings, readNdjson, streamHttp } from '@foreman-ts/core'

/** How long Ollama keeps a model in memory: a duration (`'5m'`), seconds, 0 or -1 (always). */
export type KeepAlive = string | number

export interface OllamaBodyOptions {
  keepAlive?: KeepAlive
  /** More model options, for example `num_ctx`. */
  options?: JsonObject
}

export interface OllamaProviderOptions extends OllamaBodyOptions {
  /** The default is `http://localhost:11434`. */
  baseURL?: string
  headers?: Record<string, string>
  /** Makes the id of a tool call that has none. The default is a random id. */
  newToolCallId?: () => string
  fetch?: FetchLike
}

export type OllamaMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; images?: string[] }
  | {
      role: 'assistant'
      content: string
      tool_calls?: { function: { name: string; arguments: JsonObject } }[]
    }
  | { role: 'tool'; content: string; tool_name?: string }

/** The body of a chat request. */
export interface OllamaBody {
  model: string
  stream: true
  messages: OllamaMessage[]
  [field: string]: unknown
}

const textsOf = (message: ProviderMessage) =>
  message.content.flatMap(part => (part.type === 'text' ? [part.text] : []))

/** The assistant message. It keeps the name of each call for the result messages. */
function assistantMessage(message: ProviderMessage, toolNames: Map<string, string>): OllamaMessage {
  const calls = message.content.flatMap(part => {
    if (part.type !== 'tool-call') return []
    toolNames.set(part.id, part.name)
    return [{ function: { name: part.name, arguments: part.arguments } }]
  })
  return {
    role: 'assistant',
    content: textsOf(message).join(''),
    ...(calls.length ? { tool_calls: calls } : {}),
  }
}

function toolMessages(message: ProviderMessage, toolNames: Map<string, string>): OllamaMessage[] {
  return message.content.flatMap(part => {
    if (part.type !== 'tool-result') return []
    const name = toolNames.get(part.id)
    const content = part.isError ? `Error: ${part.result}` : part.result
    return [{ role: 'tool' as const, content, ...(name ? { tool_name: name } : {}) }]
  })
}

function toMessages(message: ProviderMessage, toolNames: Map<string, string>): OllamaMessage[] {
  if (message.role === 'assistant') return [assistantMessage(message, toolNames)]
  const out = toolMessages(message, toolNames)
  const text = textsOf(message)
  const images = message.content.flatMap(part => (part.type === 'image' ? [part.data] : []))
  if (text.length > 0 || images.length > 0)
    out.push({ role: 'user', content: text.join('\n\n'), ...(images.length ? { images } : {}) })
  return out
}

/** The options of the model: the settings of the provider, then the limits of the request. */
function modelOptions(request: ProviderRequest, settings: OllamaBodyOptions): JsonObject {
  const options: JsonObject = { ...settings.options }
  if (request.maxTokens !== undefined) options.num_predict = request.maxTokens
  if (request.temperature !== undefined) options.temperature = request.temperature
  return options
}

/** Maps a request of the contract to the body of `POST /api/chat`. */
export function toOllamaBody(request: ProviderRequest, settings: OllamaBodyOptions): OllamaBody {
  const messages: OllamaMessage[] = []
  if (request.system?.length)
    messages.push({ role: 'system', content: request.system.map(block => block.text).join('\n\n') })
  const toolNames = new Map<string, string>()
  for (const message of request.messages) messages.push(...toMessages(message, toolNames))
  const body: OllamaBody = { model: request.model, stream: true, messages }
  if (settings.keepAlive !== undefined) body.keep_alive = settings.keepAlive
  const options = modelOptions(request, settings)
  if (Object.keys(options).length > 0) body.options = options
  if (request.tools?.length)
    body.tools = request.tools.map(tool => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    }))
  return body
}

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const num = (value: JsonValue | undefined) => (typeof value === 'number' ? value : 0)
const str = (value: JsonValue | undefined) => (typeof value === 'string' ? value : '')

function parseObject(text: string): JsonObject | undefined {
  try {
    const parsed: JsonValue = JSON.parse(text)
    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const errorText = (error: JsonValue) => str(error) || JSON.stringify(error)

function argumentsOf(value: JsonValue | undefined): JsonObject | undefined {
  if (value === undefined || value === null || value === '') return {}
  if (isObject(value)) return value
  return typeof value === 'string' ? parseObject(value) : undefined
}

function toolCallChunk(item: JsonObject, newToolCallId: () => string): ProviderChunk {
  const fn = isObject(item.function) ? item.function : {}
  const args = argumentsOf(fn.arguments)
  if (!args)
    return {
      type: 'error',
      message: `The arguments of the tool call ${str(fn.name)} are not JSON.`,
    }
  return {
    type: 'tool-call',
    id: str(item.id) || newToolCallId(),
    name: str(fn.name),
    arguments: args,
  }
}

/** The chunks of the message of one line. The list ends with an error chunk at the first bad call. */
function messageChunks(message: JsonObject, newToolCallId: () => string): ProviderChunk[] {
  const chunks: ProviderChunk[] = []
  const text = str(message.content)
  if (text) chunks.push({ type: 'text-delta', text })
  const items = Array.isArray(message.tool_calls) ? message.tool_calls.filter(isObject) : []
  for (const item of items) {
    const chunk = toolCallChunk(item, newToolCallId)
    chunks.push(chunk)
    if (chunk.type === 'error') break
  }
  return chunks
}

function failure(message: string, retryAfterMs?: number): ProviderChunk[] {
  const error: ProviderChunk = { type: 'error', message }
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs
  return [error, { type: 'finish', reason: 'error' }]
}

function endChunks(line: JsonObject, calls: number): ProviderChunk[] {
  const usage: ProviderChunk = {
    type: 'usage',
    inputTokens: num(line.prompt_eval_count),
    outputTokens: num(line.eval_count),
  }
  const length = line.done_reason === 'length'
  const reason = calls > 0 ? 'tool-use' : length ? 'max-tokens' : 'stop'
  return [usage, { type: 'finish', reason }]
}

/** Maps the NDJSON lines of `POST /api/chat` to chunks. */
export async function* parseOllamaStream(
  body: ReadableStream<Uint8Array>,
  newToolCallId: () => string,
): AsyncGenerator<ProviderChunk> {
  let calls = 0
  for await (const line of readNdjson(body)) {
    if (!isObject(line)) continue
    if (line.error !== undefined) {
      yield* failure(errorText(line.error))
      return
    }
    const chunks = messageChunks(isObject(line.message) ? line.message : {}, newToolCallId)
    yield* chunks
    if (chunks.at(-1)?.type === 'error') {
      yield { type: 'finish', reason: 'error' }
      return
    }
    calls += chunks.filter(chunk => chunk.type === 'tool-call').length
    if (line.done === true) {
      yield* endChunks(line, calls)
      return
    }
  }
  yield* failure('The stream stopped before the end of the message.', 0)
}

/** One line of the progress of a pull. */
export interface PullProgress {
  status: string
  digest?: string
  total?: number
  completed?: number
}

/** A model on the Ollama server. */
export interface OllamaModel {
  name: string
  size: number
  digest: string
  modifiedAt: string
  family: string | null
  parameterSize: string | null
  quantization: string | null
}

function pullProgress(line: JsonObject): PullProgress {
  const progress: PullProgress = { status: str(line.status) }
  if (typeof line.digest === 'string') progress.digest = line.digest
  if (typeof line.total === 'number') progress.total = line.total
  if (typeof line.completed === 'number') progress.completed = line.completed
  return progress
}

const randomId = () => `call_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`
const nullable = (value: JsonValue | undefined) => (typeof value === 'string' ? value : null)

export class OllamaProvider implements Provider, EmbeddingProvider {
  readonly name = 'ollama'
  readonly #options: OllamaProviderOptions

  constructor(options: OllamaProviderOptions = {}) {
    this.#options = options
  }

  #url(path: string): string {
    return `${(this.#options.baseURL ?? 'http://localhost:11434').replace(/\/+$/, '')}${path}`
  }

  #init(method: string, body: unknown, signal?: AbortSignal): RequestInit {
    return {
      method,
      headers: { ...this.#options.headers, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    }
  }

  get #fetch(): FetchLike {
    return this.#options.fetch ?? globalThis.fetch
  }

  async #send(path: string, method: string, body: unknown, signal?: AbortSignal) {
    const response = await this.#fetch(this.#url(path), this.#init(method, body, signal))
    if (!response.ok) throw await HttpError.from(response)
    return response
  }

  stream(request: ProviderRequest, options: StreamOptions = {}): AsyncGenerator<ProviderChunk> {
    const body = toOllamaBody(request, this.#options)
    const newId = this.#options.newToolCallId ?? randomId
    return streamHttp(
      this.#fetch,
      this.#url('/api/chat'),
      this.#init('POST', body, options.signal),
      response => (response.body ? parseOllamaStream(response.body, newId) : noBody()),
    )
  }

  /** The vectors of the texts, from `POST /api/embed`. Throws when the request fails. */
  async embed(request: EmbeddingRequest, options: StreamOptions = {}): Promise<number[][]> {
    const keepAlive = this.#options.keepAlive
    const body = {
      model: request.model,
      input: request.input,
      ...(request.dimensions === undefined ? {} : { dimensions: request.dimensions }),
      ...(keepAlive === undefined ? {} : { keep_alive: keepAlive }),
    }
    const response = await this.#send('/api/embed', 'POST', body, options.signal)
    const data: JsonValue = await response.json()
    return checkEmbeddings(isObject(data) ? data.embeddings : undefined, request.input.length)
  }

  /** Pulls a model to the server and gives the progress. Throws when the pull fails. */
  async *pull(model: string, options: StreamOptions = {}): AsyncGenerator<PullProgress> {
    const response = await this.#send('/api/pull', 'POST', { model, stream: true }, options.signal)
    let last = ''
    for await (const line of response.body ? readNdjson(response.body) : []) {
      if (!isObject(line)) continue
      if (line.error !== undefined) throw new Error(errorText(line.error))
      const progress = pullProgress(line)
      last = progress.status
      yield progress
    }
    // The last line of a pull that worked is `success`.
    if (last !== 'success') throw new Error(`The pull of ${model} stopped before the end.`)
  }

  /** The models on the server. */
  async list(options: StreamOptions = {}): Promise<OllamaModel[]> {
    const response = await this.#send('/api/tags', 'GET', undefined, options.signal)
    const data: JsonValue = await response.json()
    const models = isObject(data) && Array.isArray(data.models) ? data.models : []
    return models.filter(isObject).map(model => {
      const details = isObject(model.details) ? model.details : {}
      return {
        name: str(model.name),
        size: num(model.size),
        digest: str(model.digest),
        modifiedAt: str(model.modified_at),
        family: nullable(details.family),
        parameterSize: nullable(details.parameter_size),
        quantization: nullable(details.quantization_level),
      }
    })
  }

  /** Loads the model and keeps it in memory for the duration (0 unloads it). */
  async keepAlive(model: string, duration: KeepAlive, options: StreamOptions = {}): Promise<void> {
    const response = await this.#send(
      '/api/generate',
      'POST',
      { model, keep_alive: duration, stream: false },
      options.signal,
    )
    await response.body?.cancel()
  }

  /** Removes the model from memory. */
  unload(model: string, options: StreamOptions = {}): Promise<void> {
    return this.keepAlive(model, 0, options)
  }
}

async function* noBody(): AsyncGenerator<ProviderChunk> {
  yield { type: 'error', message: 'The answer has no body.' }
  yield { type: 'finish', reason: 'error' }
}

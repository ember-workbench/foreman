// The WebLLM provider (ADR 0004, ADR 0046): open-weight models in the browser on WebGPU, with
// @mlc-ai/web-llm. WebLLM has an OpenAI-style chat completion API, so the provider maps the
// request to it and reads the chunks. The app gives the engine (or a loader of it), so the
// app chooses the model, the worker and the progress UI. A loader runs one time.
import type {
  ChatCompletionChunk,
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionRequestStreaming,
  ChatCompletionTool,
} from '@mlc-ai/web-llm'
import type {
  FinishReason,
  JsonObject,
  JsonValue,
  ProviderChunk,
  ProviderRequest,
} from '@foreman-ts/protocol'
import { isAbortError } from '@foreman-ts/core'
import type { Provider, StreamOptions } from '@foreman-ts/core'
import { TextToolCallScanner, repairArguments } from '@foreman-ts/provider-openai'

/** The part of a WebLLM engine (`MLCEngine`, `WebWorkerMLCEngine`) that the provider uses. */
export interface WebLLMEngine {
  chat: {
    completions: {
      create(request: ChatCompletionRequestStreaming): Promise<AsyncIterable<ChatCompletionChunk>>
    }
  }
  interruptGenerate(): void
}

export interface WebLLMProviderConfig {
  /** The engine, or a function that loads it (for example with `CreateMLCEngine`). */
  engine: WebLLMEngine | (() => Promise<WebLLMEngine>)
  name?: string
  /**
   * Repair the tool calls of open models (ADR 0019): almost-JSON arguments, and calls that the
   * model wrote in its text. The default is true when the request has tools.
   */
  repairToolCalls?: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isPlain = (value: unknown): value is string | boolean | null =>
  value === null || typeof value === 'string' || typeof value === 'boolean'

function toJson(value: unknown): JsonValue {
  if (isPlain(value)) return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map(toJson)
  if (isRecord(value)) return toJsonObject(value)
  return null
}

function toJsonObject(value: Record<string, unknown>): JsonObject {
  const out: JsonObject = {}
  for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = toJson(item)
  return out
}

/** A random tool-call id: `call_` and 24 hex characters (ADR 0015). */
function newToolCallId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return `call_${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}`
}

type Message = ProviderRequest['messages'][number]

function assistantMessage(message: Message): ChatCompletionMessageParam {
  const text = message.content.flatMap(p => (p.type === 'text' ? [p.text] : [])).join('')
  const calls: ChatCompletionMessageToolCall[] = message.content.flatMap(part =>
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
  return { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls } : {}) }
}

function userParts(message: Message): ChatCompletionContentPart[] {
  const parts: ChatCompletionContentPart[] = []
  for (const part of message.content) {
    if (part.type === 'text') parts.push({ type: 'text', text: part.text })
    if (part.type === 'image')
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${part.mediaType};base64,${part.data}` },
      })
  }
  return parts
}

function userMessages(message: Message): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = []
  for (const part of message.content)
    if (part.type === 'tool-result')
      out.push({
        role: 'tool',
        tool_call_id: part.id,
        content: part.isError ? `Error: ${part.result}` : part.result,
      })
  const parts = userParts(message)
  if (parts.length === 0) return out
  const onlyText = parts.every(part => part.type === 'text')
  const content = onlyText
    ? parts.map(part => (part.type === 'text' ? part.text : '')).join('')
    : parts
  out.push({ role: 'user', content })
  return out
}

function toMessages(request: ProviderRequest): ChatCompletionMessageParam[] {
  const messages: ChatCompletionMessageParam[] = []
  const system = (request.system ?? []).map(block => block.text).join('\n\n')
  if (system !== '') messages.push({ role: 'system', content: system })
  for (const message of request.messages)
    messages.push(
      ...(message.role === 'assistant' ? [assistantMessage(message)] : userMessages(message)),
    )
  return messages
}

/** The WebLLM request of a Foreman request. The system blocks become one system message. */
export function toWebLLMRequest(request: ProviderRequest): ChatCompletionRequestStreaming {
  const messages = toMessages(request)
  const tools = (request.tools ?? []).map(toolDefinition)
  return {
    model: request.model,
    stream: true,
    stream_options: { include_usage: true },
    messages,
    ...(tools.length ? { tools } : {}),
    ...modelSettings(request),
  }
}

function modelSettings(request: ProviderRequest) {
  return {
    ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
  }
}

const FINISH: Record<string, FinishReason> = {
  stop: 'stop',
  length: 'max-tokens',
  tool_calls: 'tool-use',
  abort: 'cancelled',
}

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

function strictArguments(text: string): JsonObject | undefined {
  let value: unknown
  try {
    value = text.trim() === '' ? {} : JSON.parse(text)
  } catch {
    return undefined
  }
  return isRecord(value) ? toJsonObject(value) : undefined
}

interface OpenCall {
  id: string
  name: string
  args: string
}

interface StreamState {
  calls: Map<number, OpenCall>
  scanner: TextToolCallScanner | null
  repair: boolean
  /** The finish reason of WebLLM. */
  finish: string | null
}

/** The finish reasons of a whole answer. */
const WHOLE = new Set(['stop', 'tool_calls'])

/** With another finish reason, or with none, the answer can be cut (`length`, `abort`). */
const canBeCut = ({ finish }: StreamState) => finish === null || !WHOLE.has(finish)

function newStreamState(request: ProviderRequest, repairToolCalls: boolean | undefined) {
  const repair = repairToolCalls !== false && (request.tools?.length ?? 0) > 0
  const scanner = repair ? new TextToolCallScanner(new Set(request.tools?.map(t => t.name))) : null
  const state: StreamState = { calls: new Map(), scanner, repair, finish: null }
  return state
}

type ToolCallDelta = NonNullable<
  ChatCompletionChunk['choices'][number]['delta']['tool_calls']
>[number]

function mergeCall(calls: Map<number, OpenCall>, call: ToolCallDelta): void {
  const open = calls.get(call.index) ?? { id: '', name: '', args: '' }
  if (call.id) open.id = call.id
  if (call.function?.name) open.name = call.function.name
  if (call.function?.arguments) open.args += call.function.arguments
  calls.set(call.index, open)
}

/** The text to show now. The scanner holds back text that can be a tool call. */
const visibleText = (content: string | null | undefined, { scanner }: StreamState) =>
  content && scanner ? scanner.push(content) : content

function* readChoice(
  choice: ChatCompletionChunk['choices'][number],
  state: StreamState,
): Generator<ProviderChunk> {
  const delta = choice.delta
  const text = visibleText(delta.content, state)
  if (text) yield { type: 'text-delta', text }
  for (const call of delta.tool_calls ?? []) mergeCall(state.calls, call)
  if (choice.finish_reason) state.finish = choice.finish_reason
}

function* readChunk(chunk: ChatCompletionChunk, state: StreamState): Generator<ProviderChunk> {
  if (chunk.usage)
    yield {
      type: 'usage',
      inputTokens: chunk.usage.prompt_tokens,
      outputTokens: chunk.usage.completion_tokens,
    }
  for (const choice of chunk.choices) yield* readChoice(choice, state)
}

async function* readStream(
  chunks: AsyncIterable<ChatCompletionChunk>,
  state: StreamState,
  signal: AbortSignal | undefined,
): AsyncGenerator<ProviderChunk> {
  for await (const chunk of chunks) {
    if (signal?.aborted) throw abortError()
    yield* readChunk(chunk, state)
    // Check before the next chunk: after interruptGenerate(), WebLLM can wait for a token.
    if (signal?.aborted) throw abortError()
  }
  if (signal?.aborted) throw abortError()
}

/**
 * The arguments of a call. The end of the answer can cut them (`cut`). A repair would close them,
 * and empty arguments would be an empty object: the tool would run with a part of its input.
 */
function callArguments(args: string, repair: boolean, cut: boolean): JsonObject | undefined {
  if (cut && args.trim() === '') return undefined
  return repair && !cut ? repairArguments(args) : strictArguments(args)
}

/** The tool-call chunk of an open call, or null when its arguments are not a JSON object. */
function callChunk(call: OpenCall, repair: boolean, cut: boolean): ProviderChunk | null {
  const args = callArguments(call.args, repair, cut)
  if (!args) return null
  return { type: 'tool-call', id: call.id || newToolCallId(), name: call.name, arguments: args }
}

const failure = (message: string): ProviderChunk[] => [
  { type: 'error', message },
  { type: 'finish', reason: 'error' },
]

/** The chunks of the open calls. It gives false when it ended the stream with an error. */
function* openCallChunks(state: StreamState): Generator<ProviderChunk, boolean> {
  for (const call of state.calls.values()) {
    const chunk = callChunk(call, state.repair, canBeCut(state))
    if (!chunk) {
      yield* failure(`The model gave arguments for ${call.name} that are not a JSON object.`)
      return false
    }
    yield chunk
  }
  return true
}

/**
 * The scanner repaired the calls in the text, so a cut call looks like a whole one. After an
 * `abort`, the person stopped the model, so a complete call does not run.
 */
const mustNotRun = (state: StreamState, textCalls: number) =>
  textCalls > 0 ? canBeCut(state) : state.calls.size > 0 && state.finish === 'abort'

function* finishChunks(state: StreamState): Generator<ProviderChunk> {
  const ended = state.scanner?.end() ?? { text: '', calls: [] }
  if (ended.text) yield { type: 'text-delta', text: ended.text }
  if (mustNotRun(state, ended.calls.length)) {
    yield* failure('The answer did not come to its end, so its tool calls do not run.')
    return
  }
  if (!(yield* openCallChunks(state))) return
  for (const call of ended.calls) yield { type: 'tool-call', id: newToolCallId(), ...call }
  const count = state.calls.size + ended.calls.length
  const reason = FINISH[state.finish ?? 'stop'] ?? 'stop'
  yield { type: 'finish', reason: count > 0 ? 'tool-use' : reason }
}

/** A Foreman provider on a WebLLM engine. */
export class WebLLMProvider implements Provider {
  readonly name: string
  #config: WebLLMProviderConfig
  #engine: Promise<WebLLMEngine> | null = null

  constructor(config: WebLLMProviderConfig) {
    this.name = config.name ?? 'webllm'
    this.#config = config
  }

  /** The engine. A loader runs on the first request only, or again after a load that failed. */
  engine(): Promise<WebLLMEngine> {
    if (this.#engine) return this.#engine
    const engine = this.#config.engine
    const loaded = Promise.resolve(typeof engine === 'function' ? engine() : engine)
    this.#engine = loaded
    loaded.catch(() => {
      if (this.#engine === loaded) this.#engine = null
    })
    return loaded
  }

  async *stream(
    request: ProviderRequest,
    options: StreamOptions = {},
  ): AsyncGenerator<ProviderChunk> {
    const signal = options.signal
    if (signal?.aborted) throw abortError()
    let engine: WebLLMEngine | null = null
    const onAbort = () => engine?.interruptGenerate()
    signal?.addEventListener('abort', onAbort, { once: true })
    const state = newStreamState(request, this.#config.repairToolCalls)
    try {
      engine = await this.engine()
      // An abort during the load has no engine to stop.
      if (signal?.aborted) throw abortError()
      const chunks = await engine.chat.completions.create(toWebLLMRequest(request))
      yield* readStream(chunks, state, signal)
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw abortError()
      yield* failure(error instanceof Error ? error.message : String(error))
      return
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
    yield* finishChunks(state)
  }
}

function toolDefinition(tool: NonNullable<ProviderRequest['tools']>[number]): ChatCompletionTool {
  const definition = {
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  }
  return { type: 'function', function: definition }
}

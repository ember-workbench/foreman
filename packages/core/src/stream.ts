// Readers for the HTTP streams of the providers: lines, server-sent events (SSE) and
// newline-delimited JSON (NDJSON). They use only web APIs, so they run in Node and in a
// browser.
import type { JsonValue, ProviderChunk } from '@foreman-ts/protocol'
import { isAbortError } from './provider'

const trimReturn = (line: string) => (line.endsWith('\r') ? line.slice(0, -1) : line)

/** Gives each line of a byte stream. CRLF and LF end a line. */
export async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  const reader = body.getReader()
  let buffer = ''
  let ended = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      let end = buffer.indexOf('\n')
      while (end >= 0) {
        yield trimReturn(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        end = buffer.indexOf('\n')
      }
      if (done) {
        ended = true
        break
      }
    }
    if (buffer.length > 0) yield trimReturn(buffer)
  } finally {
    // The consumer stopped early: close the connection, so the server stops its work.
    if (!ended) void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/** One server-sent event. The name is `message` when the event has no `event:` line. */
export interface SseEvent {
  event: string
  data: string
}

/** Splits a line of an event stream into its field and its value. A comment has no field. */
function splitField(line: string): [string, string] {
  if (line.startsWith(':')) return ['', '']
  const colon = line.indexOf(':')
  if (colon < 0) return [line, '']
  const value = line.slice(colon + 1)
  return [line.slice(0, colon), value.startsWith(' ') ? value.slice(1) : value]
}

/** Gives each server-sent event of a byte stream. An event ends with an empty line. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  let event = ''
  let data: string[] = []
  const take = (): SseEvent | null => {
    const result = data.length > 0 ? { event: event || 'message', data: data.join('\n') } : null
    event = ''
    data = []
    return result
  }
  for await (const line of readLines(body)) {
    if (line === '') {
      const result = take()
      if (result) yield result
      continue
    }
    const [field, value] = splitField(line)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  // An event that the stream cut before its empty line is not dispatched (the SSE standard).
}

/** Gives the JSON value of each line of a byte stream that is not empty. */
export async function* readNdjson(body: ReadableStream<Uint8Array>): AsyncGenerator<JsonValue> {
  for await (const line of readLines(body)) {
    if (line.trim() === '') continue
    const value: JsonValue = JSON.parse(line)
    yield value
  }
}

const isWait = (value: number) => Number.isFinite(value) && value >= 0

/** The wait that a rate-limit answer asks for, in milliseconds, or undefined. */
export function retryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const ms = Number(headers.get('retry-after-ms') ?? NaN)
  if (isWait(ms)) return ms
  const value = headers.get('retry-after')
  if (value === null) return undefined
  const seconds = Number(value)
  if (isWait(seconds)) return seconds * 1000
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

/** The message of a JSON error body, or an empty text when the body has none. */
function jsonMessage(value: unknown): string {
  if (!value || typeof value !== 'object') return ''
  if ('error' in value) {
    const error = value.error
    if (typeof error === 'string') return error
    if (error && typeof error === 'object' && 'message' in error) return String(error.message)
  }
  return 'message' in value ? String(value.message) : ''
}

function messageOf(text: string): string {
  try {
    return jsonMessage(JSON.parse(text))
  } catch {
    // The body is not JSON: use its text.
  }
  return text.trim().slice(0, 500)
}

/** An HTTP answer that is not a success. */
export class HttpError extends Error {
  override readonly name = 'HttpError'
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message)
  }

  /** True for a rate limit (429), an overload (529) and a server error (5xx). */
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500
  }

  static async from(response: Response): Promise<HttpError> {
    const text = await response.text().catch(() => '')
    const detail = messageOf(text) || response.statusText
    return new HttpError(
      response.status,
      detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`,
      retryAfterMs(response.headers),
    )
  }
}

/** The fetch function that a provider uses. Tests give a `RecordedFetch`. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

const messageOfError = (error: unknown) => (error instanceof Error ? error.message : String(error))

function errorChunks(message: string, retryAfterMs?: number): ProviderChunk[] {
  return [
    retryAfterMs === undefined
      ? { type: 'error', message }
      : { type: 'error', message, retryAfterMs },
    { type: 'finish', reason: 'error' },
  ]
}

const httpErrorChunks = (error: HttpError) =>
  errorChunks(error.message, error.retryable ? (error.retryAfterMs ?? 0) : undefined)

/**
 * Sends one HTTP request of a provider and gives the chunks of `parse`. An HTTP error, a
 * network failure and a parse failure become an `error` chunk and `finish` with the reason
 * `error`. An error that the runner can try again has `retryAfterMs`: the wait that the
 * server asked for, or 0. An abort throws.
 */
export async function* streamHttp(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  parse: (response: Response) => AsyncIterable<ProviderChunk>,
): AsyncGenerator<ProviderChunk> {
  let response: Response
  try {
    response = await fetchFn(url, init)
  } catch (error) {
    if (isAbortError(error)) throw error
    yield* errorChunks(messageOfError(error), 0)
    return
  }
  if (!response.ok) {
    yield* httpErrorChunks(await HttpError.from(response))
    return
  }
  try {
    yield* parse(response)
  } catch (error) {
    if (isAbortError(error)) throw error
    yield* errorChunks(messageOfError(error))
  }
}

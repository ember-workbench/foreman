// The replay provider (ADR 0067): a Provider that gives the chunks of a recording, so that a
// turn runs again with no network and no key. The demo and the evals use it.
import type { Provider, StreamOptions } from '@foreman-ts/core'
import type { JsonValue, ProviderChunk, ProviderRequest } from '@foreman-ts/protocol'
import type { RecordedExchange, Recording } from './recording'

export interface ReplayOptions {
  /**
   * How a request finds its exchange. `sequence` (the default) gives the exchanges in the
   * recorded order, whatever the request is. `request` gives the first unused exchange whose
   * request is equal to the request, as JSON data.
   */
  match?: 'sequence' | 'request'
  /** The name of the provider. Default: the provider of the first exchange, or `replay`. */
  name?: string
  /** A wait before each chunk, to play the answer at a pace (for the demo). Default 0. */
  chunkDelayMs?: number
  /** Waits for a time. Tests replace it. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** The JSON text of a value with the keys of each object in order, to compare two requests. */
export function stableJson(value: JsonValue | object | undefined): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  })
}

export class ReplayProvider implements Provider {
  readonly name: string
  /** Each request, in the order it came. */
  readonly requests: ProviderRequest[] = []
  readonly recording: Recording
  readonly #options: ReplayOptions
  readonly #unused: RecordedExchange[]

  constructor(recording: Recording, options: ReplayOptions = {}) {
    this.recording = recording
    this.#options = options
    this.#unused = [...recording.exchanges]
    this.name = options.name ?? recording.exchanges[0]?.provider ?? 'replay'
  }

  /** The number of exchanges that no request used yet. */
  get remaining(): number {
    return this.#unused.length
  }

  #take(request: ProviderRequest): RecordedExchange | undefined {
    if (this.#options.match !== 'request') return this.#unused.shift()
    const key = stableJson(request)
    const index = this.#unused.findIndex(exchange => stableJson(exchange.request) === key)
    return index === -1 ? undefined : this.#unused.splice(index, 1)[0]
  }

  async *stream(
    request: ProviderRequest,
    options: StreamOptions = {},
  ): AsyncGenerator<ProviderChunk> {
    const { signal } = options
    this.requests.push(request)
    if (signal?.aborted) throw abortError()
    const exchange = this.#take(request)
    if (exchange === undefined) {
      yield {
        type: 'error',
        message: `ReplayProvider: the recording "${this.recording.name}" has no exchange for request ${this.requests.length}.`,
      }
      yield { type: 'finish', reason: 'error' }
      return
    }
    yield* this.#play(exchange, signal)
  }

  async *#play(
    exchange: RecordedExchange,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<ProviderChunk> {
    const delay = this.#options.chunkDelayMs ?? 0
    const sleep = this.#options.sleep ?? defaultSleep
    for (const chunk of exchange.chunks) {
      if (delay > 0) await sleep(delay, signal)
      else await Promise.resolve()
      if (signal?.aborted) throw abortError()
      yield structuredClone(chunk)
    }
    if (exchange.aborted) throw abortError()
  }
}

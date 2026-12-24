import { describe, expect, it } from 'vitest'
import type { ProviderChunk } from '@foreman-ts/protocol'
import {
  HttpError,
  readLines,
  readNdjson,
  readSse,
  retryAfterMs,
  streamHttp,
} from '../src/index.ts'

/** A body that gives the text in pieces of `size` bytes, so a line can break in a piece. */
function body(text: string, size = 3): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  let offset = 0
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close()
      controller.enqueue(bytes.slice(offset, offset + size))
      offset += size
    },
  })
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = []
  for await (const item of items) all.push(item)
  return all
}

describe('readLines', () => {
  it('gives each line, with CRLF and LF, and a last line with no end', async () => {
    expect(await collect(readLines(body('a\r\nbé\nc', 1)))).toEqual(['a', 'bé', 'c'])
  })

  it('cancels the stream when the reader stops early or a line is not valid', async () => {
    const cancelled: string[] = []
    const open = (name: string) =>
      new ReadableStream<Uint8Array>({
        start: controller => controller.enqueue(new TextEncoder().encode('one\ntwo\n')),
        cancel: () => void cancelled.push(name),
      })
    for await (const line of readLines(open('break'))) {
      expect(line).toBe('one')
      break
    }
    await expect(collect(readNdjson(open('no JSON')))).rejects.toThrow(SyntaxError)
    expect(cancelled).toEqual(['break', 'no JSON'])
  })

  it('does not cancel a stream that ended, and gives the error of a stream that failed', async () => {
    let cancelled = false
    const ended = new ReadableStream<Uint8Array>({
      start: controller => {
        controller.enqueue(new TextEncoder().encode('one'))
        controller.close()
      },
      cancel: () => void (cancelled = true),
    })
    expect(await collect(readLines(ended))).toEqual(['one'])
    expect(cancelled).toBe(false)
    const failed = new ReadableStream<Uint8Array>({
      pull: controller => controller.error(new Error('The network is down')),
    })
    await expect(collect(readLines(failed))).rejects.toThrow('The network is down')
  })
})

describe('readSse', () => {
  it('gives each event with its name and its data lines joined', async () => {
    const text = ': a comment\n\nevent: ping\ndata: {}\n\ndata: one\ndata: two\n\n'
    expect(await collect(readSse(body(text)))).toEqual([
      { event: 'ping', data: '{}' },
      { event: 'message', data: 'one\ntwo' },
    ])
  })

  it('drops an event that the stream cuts before its empty line', async () => {
    expect(await collect(readSse(body('data: one\n\ndata: {"cut', 4)))).toEqual([
      { event: 'message', data: 'one' },
    ])
  })

  it('removes only the first space after the colon', async () => {
    expect(await collect(readSse(body('data:  two spaces\n\n')))).toEqual([
      { event: 'message', data: ' two spaces' },
    ])
  })
})

describe('readNdjson', () => {
  it('parses each line that is not empty', async () => {
    expect(await collect(readNdjson(body('{"a":1}\n\n{"b":[2]}\n')))).toEqual([
      { a: 1 },
      { b: [2] },
    ])
  })
})

describe('retryAfterMs', () => {
  it('reads retry-after-ms, then retry-after in seconds or as a date', () => {
    const now = Date.parse('2026-12-04T10:00:00Z')
    expect(retryAfterMs(new Headers({ 'retry-after-ms': '250' }), now)).toBe(250)
    expect(retryAfterMs(new Headers({ 'retry-after': '2' }), now)).toBe(2000)
    expect(retryAfterMs(new Headers({ 'retry-after': 'Fri, 04 Dec 2026 10:00:03 GMT' }), now)).toBe(
      3000,
    )
    expect(retryAfterMs(new Headers(), now)).toBeUndefined()
  })
})

describe('HttpError', () => {
  it('reads the message of a JSON error body and the wait of a rate limit', async () => {
    const response = new Response(JSON.stringify({ error: { message: 'Slow down' } }), {
      status: 429,
      headers: { 'retry-after': '1' },
    })
    const error = await HttpError.from(response)
    expect(error.status).toBe(429)
    expect(error.message).toBe('HTTP 429: Slow down')
    expect(error.retryAfterMs).toBe(1000)
    expect(error.retryable).toBe(true)
  })

  it('uses a plain error string or the text of the body', async () => {
    const plain = await HttpError.from(new Response('{"error":"model not found"}', { status: 404 }))
    expect(plain.message).toBe('HTTP 404: model not found')
    expect(plain.retryable).toBe(false)
    const text = await HttpError.from(new Response('Bad gateway', { status: 502 }))
    expect(text.message).toBe('HTTP 502: Bad gateway')
    expect(text.retryable).toBe(true)
  })
})

describe('streamHttp', () => {
  const parse = async function* (response: Response): AsyncGenerator<ProviderChunk> {
    yield { type: 'text-delta', text: await response.text() }
    yield { type: 'finish', reason: 'stop' }
  }

  it('gives the chunks of the parser for a success', async () => {
    const fetch = async () => new Response('hi')
    expect(await collect(streamHttp(fetch, 'https://x.test/', {}, parse))).toEqual([
      { type: 'text-delta', text: 'hi' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('gives an error chunk for an HTTP error, with the wait of a rate limit', async () => {
    const limited = async () =>
      new Response('{"error":{"message":"Too Many Requests"}}', {
        status: 429,
        headers: { 'retry-after': '3' },
      })
    expect(await collect(streamHttp(limited, 'https://x.test/', {}, parse))).toEqual([
      { type: 'error', message: 'HTTP 429: Too Many Requests', retryAfterMs: 3000 },
      { type: 'finish', reason: 'error' },
    ])
    const busy = async () => new Response('busy', { status: 503 })
    expect(await collect(streamHttp(busy, 'https://x.test/', {}, parse))).toEqual([
      { type: 'error', message: 'HTTP 503: busy', retryAfterMs: 0 },
      { type: 'finish', reason: 'error' },
    ])
    const denied = async () => new Response('{"error":{"message":"bad key"}}', { status: 401 })
    expect(await collect(streamHttp(denied, 'https://x.test/', {}, parse))).toEqual([
      { type: 'error', message: 'HTTP 401: bad key' },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('gives an error chunk that it can try again for a network failure', async () => {
    const down = () => Promise.reject(new TypeError('fetch failed'))
    expect(await collect(streamHttp(down, 'https://x.test/', {}, parse))).toEqual([
      { type: 'error', message: 'fetch failed', retryAfterMs: 0 },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('throws an abort, and gives an error chunk when the parser fails', async () => {
    const aborted = () => {
      const error = new Error('aborted')
      error.name = 'AbortError'
      return Promise.reject(error)
    }
    await expect(collect(streamHttp(aborted, 'https://x.test/', {}, parse))).rejects.toThrow(
      'aborted',
    )
    const broken = async function* (): AsyncGenerator<ProviderChunk> {
      yield { type: 'text-delta', text: 'a' }
      throw new SyntaxError('Unexpected token')
    }
    expect(
      await collect(streamHttp(async () => new Response('x'), 'https://x.test/', {}, broken)),
    ).toEqual([
      { type: 'text-delta', text: 'a' },
      { type: 'error', message: 'Unexpected token' },
      { type: 'finish', reason: 'error' },
    ])
  })
})

import { describe, expect, it } from 'vitest'
import { FakeProvider } from '@foreman-ts/test-support'
import type { ProviderChunk } from '@foreman-ts/protocol'
import {
  RECORDING_FORMAT,
  ReplayProvider,
  SessionRecorder,
  parseRecording,
  stringifyRecording,
} from '../src/index.ts'
import type { Recording } from '../src/index.ts'

const request = (text: string) => ({
  model: 'm',
  messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text }] }],
})

async function chunksOf(stream: AsyncIterable<ProviderChunk>): Promise<ProviderChunk[]> {
  const all: ProviderChunk[] = []
  for await (const chunk of stream) all.push(chunk)
  return all
}

const at = new Date('2026-12-04T10:00:00.000Z')

describe('SessionRecorder', () => {
  it('records each request and its chunks, and the session events', async () => {
    const fake = new FakeProvider([
      FakeProvider.text('Hi there', { usage: { inputTokens: 3, outputTokens: 2 } }),
    ])
    const recorder = new SessionRecorder({ name: 'greeting', clock: () => at })
    const provider = recorder.provider(fake)
    expect(provider.name).toBe('fake')
    const chunks = await chunksOf(provider.stream(request('Hello')))
    recorder.event({
      v: 1,
      session: 's1',
      seq: 0,
      at: at.toISOString(),
      type: 'token.delta',
      turn: 't1',
      message: 'm1',
      text: 'Hi',
    })
    expect(recorder.recording()).toEqual({
      format: RECORDING_FORMAT,
      version: 1,
      name: 'greeting',
      recordedAt: '2026-12-04T10:00:00.000Z',
      exchanges: [{ provider: 'fake', request: request('Hello'), chunks }],
      events: [
        {
          v: 1,
          session: 's1',
          seq: 0,
          at: '2026-12-04T10:00:00.000Z',
          type: 'token.delta',
          turn: 't1',
          message: 'm1',
          text: 'Hi',
        },
      ],
    })
  })

  it('keeps a copy of the request, so a later change does not change the recording', async () => {
    const recorder = new SessionRecorder({ name: 'copy', clock: () => at })
    const provider = recorder.provider(new FakeProvider([FakeProvider.text('ok')]))
    const sent = request('one')
    await chunksOf(provider.stream(sent))
    sent.messages.push({ role: 'user', content: [{ type: 'text', text: 'two' }] })
    expect(recorder.recording().exchanges[0]?.request.messages).toHaveLength(1)
  })

  it('marks an exchange that the signal stopped', async () => {
    const controller = new AbortController()
    const recorder = new SessionRecorder({ name: 'stop', clock: () => at })
    const provider = recorder.provider(
      new FakeProvider([
        () => {
          controller.abort()
          return FakeProvider.text('never')
        },
      ]),
    )
    await expect(
      chunksOf(provider.stream(request('x'), { signal: controller.signal })),
    ).rejects.toThrow('aborted')
    expect(recorder.recording().exchanges).toEqual([
      { provider: 'fake', request: request('x'), chunks: [], aborted: true },
    ])
  })
})

describe('the recording format', () => {
  const recording: Recording = {
    format: RECORDING_FORMAT,
    version: 1,
    name: 'r',
    recordedAt: at.toISOString(),
    exchanges: [{ provider: 'p', request: request('x'), chunks: FakeProvider.text('ok') }],
    events: [],
  }

  it('reads the JSON text that it writes', () => {
    const text = stringifyRecording(recording)
    expect(text.endsWith('\n')).toBe(true)
    expect(parseRecording(text)).toEqual(recording)
    expect(parseRecording(JSON.parse(text))).toEqual(recording)
  })

  it('reads the thinking chunks and a thinking part of a request', () => {
    const thinking: Recording = {
      ...recording,
      exchanges: [
        {
          provider: 'p',
          request: {
            model: 'm',
            messages: [
              {
                role: 'assistant',
                content: [{ type: 'thinking', text: 'Hmm.', signature: 'sig' }],
              },
            ],
          },
          chunks: [
            { type: 'thinking-delta', text: 'Hmm.' },
            { type: 'thinking-signature', signature: 'sig' },
            ...FakeProvider.text('ok'),
          ],
        },
      ],
    }
    expect(parseRecording(stringifyRecording(thinking))).toEqual(thinking)
  })

  it('refuses another format or version', () => {
    expect(() => parseRecording({ ...recording, format: 'other' })).toThrow(
      'format must be "foreman-recording"',
    )
    expect(() => parseRecording({ ...recording, version: 2 })).toThrow('version must be 1')
  })

  it('refuses a chunk that is not a provider chunk', () => {
    const bad = {
      ...recording,
      exchanges: [{ provider: 'p', request: request('x'), chunks: [{ type: 'shout' }] }],
    }
    expect(() => parseRecording(bad)).toThrow('exchanges[0].chunks[0].type')
  })

  it('reads each kind of chunk and of message part', () => {
    const full: Recording = {
      ...recording,
      exchanges: [
        {
          provider: 'p',
          request: {
            model: 'm',
            messages: [
              { role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'AA' }] },
              {
                role: 'assistant',
                content: [{ type: 'tool-call', id: 'c1', name: 'f', arguments: { a: [1] } }],
              },
              {
                role: 'user',
                content: [{ type: 'tool-result', id: 'c1', result: 'no', isError: true }],
              },
            ],
          },
          chunks: [
            { type: 'tool-call', id: 'c1', name: 'f', arguments: { a: null } },
            { type: 'usage', inputTokens: 1, outputTokens: 2, cacheReadTokens: 3 },
            { type: 'error', message: 'Slow down.', retryAfterMs: 5 },
            { type: 'finish', reason: 'error' },
          ],
        },
      ],
    }
    expect(parseRecording(stringifyRecording(full))).toStrictEqual(full)
  })

  it('refuses a finish chunk with an unknown reason, and an unknown message part', () => {
    const withExchange = (exchange: object) => ({
      ...recording,
      exchanges: [{ provider: 'p', request: request('x'), chunks: [], ...exchange }],
    })
    expect(() =>
      parseRecording(withExchange({ chunks: [{ type: 'finish', reason: 'bored' }] })),
    ).toThrow('exchanges[0].chunks[0].reason must be one of stop')
    const messages = [{ role: 'user', content: [{ type: 'video' }] }]
    expect(() => parseRecording(withExchange({ request: { model: 'm', messages } }))).toThrow(
      'messages[0].content[0].type must be text, tool-call, tool-result, image or thinking',
    )
  })

  it('refuses a request with no model', () => {
    const bad = {
      ...recording,
      exchanges: [{ provider: 'p', request: { messages: [] }, chunks: [] }],
    }
    expect(() => parseRecording(bad)).toThrow('exchanges[0].request.model')
  })

  it('checks each session event with parseEvent', () => {
    const bad = { ...recording, events: [{ v: 1, type: 'token.delta' }] }
    expect(() => parseRecording(bad)).toThrow(/^parseRecording: events\[0\]/)
  })

  it('refuses text that is not JSON', () => {
    expect(() => parseRecording('{')).toThrow('parseRecording: the text is not JSON')
  })
})

describe('ReplayProvider', () => {
  const two: Recording = {
    format: RECORDING_FORMAT,
    version: 1,
    name: 'two',
    recordedAt: at.toISOString(),
    exchanges: [
      { provider: 'anthropic', request: request('one'), chunks: FakeProvider.text('first') },
      { provider: 'anthropic', request: request('two'), chunks: FakeProvider.text('second') },
    ],
    events: [],
  }

  it('gives the recorded chunks in order, with the name of the recorded provider', async () => {
    const replay = new ReplayProvider(two)
    expect(replay.name).toBe('anthropic')
    expect(await chunksOf(replay.stream(request('anything')))).toEqual(FakeProvider.text('first'))
    expect(replay.remaining).toBe(1)
    expect(await chunksOf(replay.stream(request('else')))).toEqual(FakeProvider.text('second'))
    expect(replay.requests.map(sent => sent.messages[0]?.content[0])).toEqual([
      { type: 'text', text: 'anything' },
      { type: 'text', text: 'else' },
    ])
  })

  it('gives an error chunk when the recording has no more exchanges', async () => {
    const replay = new ReplayProvider({ ...two, exchanges: [] })
    expect(await chunksOf(replay.stream(request('x')))).toEqual([
      {
        type: 'error',
        message: 'ReplayProvider: the recording "two" has no exchange for request 1.',
      },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('finds the exchange of an equal request in the request mode', async () => {
    const replay = new ReplayProvider(two, { match: 'request' })
    expect(await chunksOf(replay.stream(request('two')))).toEqual(FakeProvider.text('second'))
    expect(await chunksOf(replay.stream(request('one')))).toEqual(FakeProvider.text('first'))
    expect(await chunksOf(replay.stream(request('one')))).toEqual([
      {
        type: 'error',
        message: 'ReplayProvider: the recording "two" has no exchange for request 3.',
      },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('compares the requests with no regard to the order of the keys', async () => {
    const replay = new ReplayProvider(two, { match: 'request' })
    const sent = { messages: request('two').messages, model: 'm' }
    expect(await chunksOf(replay.stream(sent))).toEqual(FakeProvider.text('second'))
  })

  it('stops with an AbortError when the signal aborts', async () => {
    const controller = new AbortController()
    controller.abort()
    const replay = new ReplayProvider(two)
    await expect(
      chunksOf(replay.stream(request('x'), { signal: controller.signal })),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('stops before the first request and between two chunks when the signal aborts', async () => {
    const controller = new AbortController()
    const sleeps: number[] = []
    const provider = new ReplayProvider(two, {
      chunkDelayMs: 5,
      sleep: async ms => {
        sleeps.push(ms)
        controller.abort()
      },
    })
    const read = async () => {
      for await (const chunk of provider.stream(request('one'), { signal: controller.signal }))
        throw new Error(`a chunk came: ${chunk.type}`)
    }
    await expect(read()).rejects.toMatchObject({ name: 'AbortError' })
    expect(sleeps).toEqual([5])
    expect(provider.remaining).toBe(1)
    // The signal is aborted now: the request takes no exchange.
    await expect(read()).rejects.toMatchObject({ name: 'AbortError' })
    expect(provider.remaining).toBe(1)
  })

  it('throws an AbortError after the chunks of a stopped exchange', async () => {
    const replay = new ReplayProvider({
      ...two,
      exchanges: [
        {
          provider: 'p',
          request: request('x'),
          chunks: [{ type: 'text-delta', text: 'a' }],
          aborted: true,
        },
      ],
    })
    const seen: ProviderChunk[] = []
    await expect(
      (async () => {
        for await (const chunk of replay.stream(request('x'))) seen.push(chunk)
      })(),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen).toEqual([{ type: 'text-delta', text: 'a' }])
  })

  it('waits between the chunks when the recording plays at a pace', async () => {
    const waits: number[] = []
    const replay = new ReplayProvider(two, {
      chunkDelayMs: 20,
      sleep: async ms => {
        waits.push(ms)
      },
    })
    await chunksOf(replay.stream(request('x')))
    expect(waits).toEqual([20, 20])
  })
})

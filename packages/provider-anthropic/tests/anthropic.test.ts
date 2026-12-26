import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { ProviderChunk, ProviderRequest } from '@foreman-ts/protocol'
import type { Provider, TurnResult } from '@foreman-ts/core'
import { LoopAgent } from '@foreman-ts/core'
import { RecordedFetch } from '@foreman-ts/test-support'
import { AnthropicProvider, parseAnthropicStream, toAnthropicBody } from '../src/index.ts'

const recording = (name: string) =>
  readFileSync(new URL(`../recordings/${name}`, import.meta.url), 'utf8')

async function collect(stream: AsyncIterable<ProviderChunk>): Promise<ProviderChunk[]> {
  const chunks: ProviderChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const request: ProviderRequest = {
  model: 'claude-sonnet-4-5',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
}

function provider(file: string, extra: { status?: number; headers?: Record<string, string> } = {}) {
  const recorded = new RecordedFetch([{ body: recording(file), chunkSize: 17, ...extra }])
  return {
    recorded,
    provider: new AnthropicProvider({ apiKey: 'sk-test', fetch: recorded.fetch }),
  }
}

describe('toAnthropicBody', () => {
  it('maps the request, with the cache breakpoints, the tools and each kind of part', () => {
    const body = toAnthropicBody(
      {
        model: 'claude-sonnet-4-5',
        system: [{ text: 'You help.' }, { text: '# Skills', cache: true }],
        tools: [{ name: 'weather', description: 'Weather.', inputSchema: { type: 'object' } }],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Look' },
              { type: 'image', mediaType: 'image/png', data: 'iVBOR' },
            ],
          },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: '' },
              { type: 'tool-call', id: 'toolu_1', name: 'weather', arguments: { city: 'Halifax' } },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool-result', id: 'toolu_1', result: 'Cold', isError: true }],
            cache: true,
          },
        ],
        temperature: 0.5,
      },
      { maxTokens: 2048 },
    )
    expect(body).toEqual({
      model: 'claude-sonnet-4-5',
      max_tokens: 2048,
      stream: true,
      temperature: 0.5,
      system: [
        { type: 'text', text: 'You help.' },
        { type: 'text', text: '# Skills', cache_control: { type: 'ephemeral' } },
      ],
      tools: [{ name: 'weather', description: 'Weather.', input_schema: { type: 'object' } }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Halifax' } },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: 'Cold',
              is_error: true,
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      ],
    })
  })

  it('sends a thinking part back as a thinking block with its signature', () => {
    const body = toAnthropicBody({
      ...request,
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', text: 'The user wants the weather.', signature: 'EqQB' },
            { type: 'tool-call', id: 'toolu_1', name: 'weather', arguments: {} },
          ],
        },
      ],
    })
    expect(body.messages[0]?.content).toEqual([
      { type: 'thinking', thinking: 'The user wants the weather.', signature: 'EqQB' },
      { type: 'tool_use', id: 'toolu_1', name: 'weather', input: {} },
    ])
  })

  it('puts the cache breakpoint before a thinking block at the end', () => {
    const text = { type: 'text' as const, text: 'Hi' }
    const thinking = { type: 'thinking' as const, text: 'Hm.', signature: 'EqQB' }
    const body = toAnthropicBody({
      ...request,
      messages: [
        { role: 'assistant', content: [text, thinking], cache: true },
        { role: 'assistant', content: [thinking], cache: true },
      ],
    })
    const block = { type: 'thinking', thinking: 'Hm.', signature: 'EqQB' }
    expect(body.messages.map(message => message.content)).toEqual([
      [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }, block],
      [block],
    ])
  })

  it('leaves out a message that has no content', () => {
    const empty = { role: 'assistant' as const, content: [{ type: 'text' as const, text: '' }] }
    const body = toAnthropicBody({
      ...request,
      messages: [...request.messages, { ...empty, cache: true }, { ...empty, content: [] }],
    })
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }])
  })

  it('leaves out each field that the request does not have', () => {
    const result = { type: 'tool-result' as const, id: 't1', result: 'ok' }
    expect(
      toAnthropicBody({
        model: 'm',
        system: [],
        tools: [],
        messages: [{ role: 'user', content: [result] }],
      }),
    ).toStrictEqual({
      model: 'm',
      max_tokens: 4096,
      stream: true,
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
      ],
    })
  })

  it('uses the max tokens of the request and the time to live of the cache', () => {
    const body = toAnthropicBody(
      { ...request, maxTokens: 99, system: [{ text: 'x', cache: true }] },
      { maxTokens: 2048, cacheTtl: '1h' },
    )
    expect(body.max_tokens).toBe(99)
    expect(body.system).toEqual([
      { type: 'text', text: 'x', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ])
  })
})

describe('AnthropicProvider', () => {
  it('is a Provider', () => {
    const value: Provider = new AnthropicProvider({ apiKey: 'k' })
    expect(value.name).toBe('anthropic')
  })

  it('sends the request to the Messages API with the key and the version', async () => {
    const { recorded, provider: anthropic } = provider('text.sse')
    await collect(anthropic.stream(request))
    expect(recorded.requests[0]).toMatchObject({
      url: 'https://api.anthropic.com/v1/messages',
      method: 'POST',
      headers: {
        'x-api-key': 'sk-test',
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: { model: 'claude-sonnet-4-5', stream: true, max_tokens: 4096 },
    })
  })

  it('streams text and the usage, with the cache reads and writes in the input', async () => {
    const { provider: anthropic } = provider('text.sse')
    expect(await collect(anthropic.stream(request))).toEqual([
      { type: 'text-delta', text: 'Hello' },
      { type: 'text-delta', text: ' there, Montréal.' },
      {
        type: 'usage',
        inputTokens: 7012,
        outputTokens: 7,
        cacheReadTokens: 5000,
        cacheWriteTokens: 2000,
      },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('gives the thinking with its signature, and each tool call when its block stops', async () => {
    const { provider: anthropic } = provider('tool-use.sse')
    expect(await collect(anthropic.stream(request))).toEqual([
      { type: 'thinking-delta', text: 'The user wants the weather.' },
      { type: 'thinking-signature', signature: 'EqQBCgIYAhIM' },
      { type: 'text-delta', text: 'I will check.' },
      {
        type: 'tool-call',
        id: 'toolu_01A',
        name: 'weather',
        arguments: { city: 'Halifax', units: ['c'] },
      },
      { type: 'tool-call', id: 'toolu_01B', name: 'time', arguments: {} },
      {
        type: 'usage',
        inputTokens: 400,
        outputTokens: 89,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      { type: 'finish', reason: 'tool-use' },
    ])
  })

  it('maps the stop at the token limit', async () => {
    const chunks = await collect(provider('max-tokens.sse').provider.stream(request))
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'max-tokens' })
  })

  it('gives an error event as an error that the runner can try again', async () => {
    const chunks = await collect(provider('overloaded.sse').provider.stream(request))
    expect(chunks).toEqual([
      { type: 'text-delta', text: 'Par' },
      { type: 'error', message: 'overloaded_error: Overloaded', retryAfterMs: 0 },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('gives a rate limit with the wait of the answer', async () => {
    const chunks = await collect(
      provider('rate-limit.json', {
        status: 429,
        headers: { 'retry-after': '20' },
      }).provider.stream(request),
    )
    expect(chunks).toEqual([
      {
        type: 'error',
        message: 'HTTP 429: Number of request tokens has exceeded your per-minute rate limit',
        retryAfterMs: 20000,
      },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('gives an error when the stream stops before message_stop', async () => {
    const text = recording('text.sse')
    const cut = text.slice(0, text.indexOf('event: message_delta'))
    const recorded = new RecordedFetch([{ body: cut }])
    const anthropic = new AnthropicProvider({ apiKey: 'k', fetch: recorded.fetch })
    expect((await collect(anthropic.stream(request))).slice(-2)).toEqual([
      {
        type: 'error',
        message: 'The stream stopped before the end of the message.',
        retryAfterMs: 0,
      },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('uses a base URL and more headers, for a proxy or a gateway', async () => {
    const recorded = new RecordedFetch([{ body: recording('text.sse') }])
    const anthropic = new AnthropicProvider({
      apiKey: 'k',
      baseURL: 'https://gateway.example.com/anthropic/',
      headers: { 'anthropic-beta': 'extended-cache-ttl-2025-04-11' },
      fetch: recorded.fetch,
    })
    await collect(anthropic.stream(request))
    expect(recorded.requests[0].url).toBe('https://gateway.example.com/anthropic/v1/messages')
    expect(recorded.requests[0].headers['anthropic-beta']).toBe('extended-cache-ttl-2025-04-11')
  })

  it('throws an AbortError when the signal aborts', async () => {
    const { provider: anthropic } = provider('text.sse')
    const controller = new AbortController()
    controller.abort()
    await expect(
      collect(anthropic.stream(request, { signal: controller.signal })),
    ).rejects.toMatchObject({
      name: 'AbortError',
    })
  })
})

describe('AnthropicProvider in the loop', () => {
  it('runs a turn with a tool call, sends the thinking back, and puts the cache breakpoints in the request', async () => {
    const recorded = new RecordedFetch([
      { body: recording('tool-use.sse') },
      { body: recording('text.sse') },
    ])
    const agent = new LoopAgent({
      name: 'helper',
      provider: new AnthropicProvider({ apiKey: 'k', fetch: recorded.fetch }),
      model: 'claude-sonnet-4-5',
      instructions: 'You help.',
      tools: [
        {
          name: 'weather',
          description: 'Weather.',
          inputSchema: { type: 'object' },
          run: () => 'Cold',
        },
        { name: 'time', description: 'Time.', inputSchema: { type: 'object' }, run: () => '10:00' },
      ],
    })
    let result: TurnResult | null = null
    for await (const event of agent.run({ turnId: 't1', history: [request.messages[0]] }))
      if (event.type === 'done') result = event.result
    expect(result).toMatchObject({ state: 'done', steps: 2 })
    const second = recorded.requests[1].body
    expect(second).toMatchObject({
      system: [{ type: 'text', cache_control: { type: 'ephemeral' } }],
      tools: [{ name: 'time' }, { name: 'weather' }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'thinking',
              thinking: 'The user wants the weather.',
              signature: 'EqQBCgIYAhIM',
            },
            { type: 'text', text: 'I will check.' },
            { type: 'tool_use', id: 'toolu_01A', name: 'weather' },
            { type: 'tool_use', id: 'toolu_01B', name: 'time' },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_01A', content: 'Cold' },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_01B',
              content: '10:00',
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      ],
    })
  })
})

describe('extended thinking', () => {
  it('sends a thinking budget, leaves the temperature out, and streams the thinking', async () => {
    const recorded = new RecordedFetch([{ body: recording('thinking.sse'), chunkSize: 17 }])
    const thinker = new AnthropicProvider({
      apiKey: 'sk-test',
      fetch: recorded.fetch,
      maxTokens: 8000,
      thinking: { budgetTokens: 2048 },
    })
    const chunks = await collect(thinker.stream({ ...request, temperature: 0.5 }))
    const body = recorded.requests[0]?.body as Record<string, unknown>
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 })
    expect(body.max_tokens).toBe(8000)
    expect(body).not.toHaveProperty('temperature')
    expect(chunks.slice(0, 3)).toEqual([
      { type: 'thinking-delta', text: 'Two and two is four.' },
      { type: 'thinking-signature', signature: 'EqQBCgIYAhIMthink' },
      { type: 'text-delta', text: '4' },
    ])
  })

  it('sends adaptive thinking', () => {
    expect(toAnthropicBody(request, { thinking: 'adaptive' }).thinking).toEqual({
      type: 'adaptive',
    })
  })

  it('refuses a budget that is not below the max tokens', () => {
    expect(() =>
      toAnthropicBody(request, { maxTokens: 2048, thinking: { budgetTokens: 2048 } }),
    ).toThrow(/budget/)
  })
})

describe('parseAnthropicStream', () => {
  const sse = (...events: unknown[]) =>
    new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
      .body as ReadableStream<Uint8Array>
  const toolStart = {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id: 't1', name: 'run' },
  }
  const textStart = { type: 'content_block_start', index: 0, content_block: { type: 'text' } }
  const toolStop = { type: 'content_block_stop', index: 0 }
  const stopFor = (reason: string | null) => ({
    type: 'message_delta',
    delta: { stop_reason: reason },
  })
  const jsonDelta = (partial: string, index = 0) => ({
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json: partial },
  })

  it('gives empty arguments to a tool call with no input', async () => {
    const chunks = await collect(
      parseAnthropicStream(sse(toolStart, toolStop, stopFor('tool_use'), { type: 'message_stop' })),
    )
    expect(chunks[0]).toEqual({ type: 'tool-call', id: 't1', name: 'run', arguments: {} })
  })

  // Each stop reason that can cut the answer, a reason that the API can add, and no reason.
  it.each([
    'max_tokens',
    'model_context_window_exceeded',
    'refusal',
    'stop_sequence',
    'server_timeout',
    'schema_enforcement_failed',
    'a_new_reason',
    null,
  ])('runs no tool call that stopped before its input with the stop reason %s', async reason => {
    for (const input of [[], [jsonDelta('')], [jsonDelta(' '), jsonDelta('\n')]])
      for (const end of [[stopFor(reason)], [stopFor(reason), stopFor(null)]]) {
        const events = [
          textStart,
          toolStop,
          toolStart,
          ...input,
          toolStop,
          { type: 'ping' },
          ...end,
        ]
        const chunks = await collect(parseAnthropicStream(sse(...events, { type: 'message_stop' })))
        expect(chunks).toEqual([
          {
            type: 'usage',
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          { type: 'error', message: 'The answer stopped before the input of the tool run.' },
          { type: 'finish', reason: 'error' },
        ])
      }
  })

  it.each(['tool_use', 'end_turn', 'pause_turn'])(
    'runs a tool call with no input with the stop reason %s',
    async reason => {
      const events = [toolStart, toolStop, stopFor(reason), { type: 'message_stop' }]
      const chunks = await collect(parseAnthropicStream(sse(...events)))
      expect(chunks.map(chunk => chunk.type)).toEqual(['tool-call', 'usage', 'finish'])
    },
  )

  it('keeps a complete input, and a call that has a block after it, with a cut answer', async () => {
    const whole = await collect(
      parseAnthropicStream(
        sse(toolStart, jsonDelta('{"a":1}'), toolStop, stopFor('max_tokens'), {
          type: 'message_stop',
        }),
      ),
    )
    expect(whole[0]).toMatchObject({ type: 'tool-call', arguments: { a: 1 } })
    const textDelta = {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: 'b' },
    }
    const before = await collect(
      parseAnthropicStream(
        sse(toolStart, toolStop, { ...textStart, index: 1 }, textDelta, stopFor('max_tokens'), {
          type: 'message_stop',
        }),
      ),
    )
    expect(before.map(chunk => chunk.type)).toEqual(['tool-call', 'text-delta', 'usage', 'finish'])
  })

  it('throws when the input of a tool is not an object', async () => {
    await expect(
      collect(parseAnthropicStream(sse(toolStart, jsonDelta('[1]'), toolStop))),
    ).rejects.toThrow('The input of the tool run is not an object.')
    await expect(
      collect(parseAnthropicStream(sse(toolStart, jsonDelta('null'), toolStop))),
    ).rejects.toThrow('The input of the tool run is not an object.')
  })

  it('ignores an event that is not an object, and a delta of an unknown block', async () => {
    const chunks = await collect(
      parseAnthropicStream(sse(null, jsonDelta('{}', 9), toolStop, { type: 'message_stop' })),
    )
    expect(chunks.map(chunk => chunk.type)).toEqual(['usage', 'finish'])
  })

  it('takes the usage and the stop reason of the message delta, and maps an unknown reason to stop', async () => {
    const chunks = await collect(
      parseAnthropicStream(
        sse(
          { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 1 } } },
          {
            type: 'message_delta',
            delta: { stop_reason: 'unheard_of' },
            usage: { output_tokens: 8 },
          },
          { type: 'message_stop' },
        ),
      ),
    )
    expect(chunks).toEqual([
      { type: 'usage', inputTokens: 3, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('gives an error that the runner cannot try again, with no wait', async () => {
    const chunks = await collect(
      parseAnthropicStream(
        sse({ type: 'error', error: { type: 'invalid_request_error', message: 'Bad.' } }),
      ),
    )
    expect(chunks).toEqual([
      { type: 'error', message: 'invalid_request_error: Bad.' },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('reads events that miss a part', async () => {
    const chunks = await collect(
      parseAnthropicStream(
        sse(
          { type: 'message_start' },
          { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0 },
          { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
          toolStop,
          { type: 'ping' },
          { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
          { type: 'message_delta', delta: { stop_reason: null }, usage: { input_tokens: 4 } },
          { type: 'message_delta' },
          { type: 'message_stop' },
        ),
      ),
    )
    expect(chunks).toEqual([
      { type: 'usage', inputTokens: 4, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { type: 'finish', reason: 'max-tokens' },
    ])
  })

  it('gives an error event with no error, and skips the events after it', async () => {
    const chunks = await collect(
      parseAnthropicStream(sse({ type: 'error' }, { type: 'message_stop' })),
    )
    expect(chunks).toEqual([
      { type: 'error', message: 'error: ' },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('ignores a delta event that has no delta', async () => {
    const chunks = await collect(
      parseAnthropicStream(
        sse({ type: 'content_block_delta', index: 0 }, { type: 'message_stop' }),
      ),
    )
    expect(chunks.map(chunk => chunk.type)).toEqual(['usage', 'finish'])
  })

  it('ignores an empty text delta and sends the other kinds of delta', async () => {
    const delta = (value: Record<string, unknown>) => ({
      type: 'content_block_delta',
      index: 0,
      delta: value,
    })
    const chunks = await collect(
      parseAnthropicStream(
        sse(
          delta({ type: 'text_delta', text: '' }),
          delta({ type: 'thinking_delta', thinking: '' }),
          delta({ type: 'text_delta', text: 'a' }),
          delta({ type: 'signature_delta', signature: 's' }),
          { type: 'message_stop' },
        ),
      ),
    )
    expect(chunks.slice(0, 2)).toEqual([
      { type: 'text-delta', text: 'a' },
      { type: 'thinking-signature', signature: 's' },
    ])
  })
})

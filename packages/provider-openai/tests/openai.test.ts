import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { ProviderChunk, ProviderRequest } from '@foreman-ts/protocol'
import type { Provider } from '@foreman-ts/core'
import { RecordedFetch } from '@foreman-ts/test-support'
import { OPENAI_COMPATIBLE_BASE_URLS, OpenAIProvider, toOpenAIBody } from '../src/index.ts'

const recording = (name: string) =>
  readFileSync(new URL(`../recordings/${name}`, import.meta.url), 'utf8')

async function collect(stream: AsyncIterable<ProviderChunk>): Promise<ProviderChunk[]> {
  const chunks: ProviderChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const tools = [
  { name: 'weather', description: 'Weather.', inputSchema: { type: 'object' } },
  { name: 'time', description: 'Time.', inputSchema: { type: 'object' } },
]
const request: ProviderRequest = {
  model: 'gpt-4.1',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
  tools,
}

function provider(file: string, extra: { status?: number; headers?: Record<string, string> } = {}) {
  const recorded = new RecordedFetch([{ body: recording(file), chunkSize: 13, ...extra }])
  let count = 0
  const newToolCallId = () => `call_${count++}`
  return {
    recorded,
    provider: new OpenAIProvider({ apiKey: 'sk-test', fetch: recorded.fetch, newToolCallId }),
  }
}

describe('toOpenAIBody', () => {
  it('maps the system blocks, each kind of part and the tools', () => {
    const body = toOpenAIBody(
      {
        model: 'gpt-4.1',
        system: [{ text: 'You help.' }, { text: '# Skills', cache: true }],
        tools: [tools[0]],
        maxTokens: 500,
        temperature: 0,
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
              { type: 'text', text: 'Checking.' },
              { type: 'tool-call', id: 'call_1', name: 'weather', arguments: { city: 'X' } },
              { type: 'tool-call', id: 'call_2', name: 'weather', arguments: { city: 'Y' } },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool-result', id: 'call_1', result: 'Cold' },
              { type: 'tool-result', id: 'call_2', result: 'No city Y', isError: true },
              { type: 'text', text: 'And now?' },
            ],
            cache: true,
          },
        ],
      },
      {},
    )
    expect(body).toEqual({
      model: 'gpt-4.1',
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 500,
      temperature: 0,
      tools: [
        {
          type: 'function',
          function: { name: 'weather', description: 'Weather.', parameters: { type: 'object' } },
        },
      ],
      messages: [
        { role: 'system', content: 'You help.\n\n# Skills' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBOR' } },
          ],
        },
        {
          role: 'assistant',
          content: 'Checking.',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'weather', arguments: '{"city":"X"}' },
            },
            {
              id: 'call_2',
              type: 'function',
              function: { name: 'weather', arguments: '{"city":"Y"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'Cold' },
        { role: 'tool', tool_call_id: 'call_2', content: 'Error: No city Y' },
        { role: 'user', content: 'And now?' },
      ],
    })
  })

  it('leaves out an assistant message with no text and no call', () => {
    const thinking = { type: 'thinking' as const, text: 'Hm.', signature: 's' }
    const { messages } = toOpenAIBody({
      model: 'm',
      messages: [{ role: 'assistant', content: [thinking] }, ...request.messages],
    })
    expect(messages).toEqual([{ role: 'user', content: 'Hi' }])
  })

  it('leaves out each field that the request does not have', () => {
    expect(
      toOpenAIBody({
        model: 'm',
        system: [],
        tools: [],
        messages: [
          { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
          {
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'c1', name: 'a', arguments: {} }],
          },
          { role: 'user', content: [{ type: 'tool-result', id: 'c1', result: 'ok' }] },
        ],
      }),
    ).toStrictEqual({
      model: 'm',
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: 'assistant', content: 'Hi' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      ],
    })
  })

  it('uses max_completion_tokens, no usage option, and extra fields when asked', () => {
    const body = toOpenAIBody(
      { ...request, maxTokens: 10, tools: [] },
      {
        maxTokensField: 'max_completion_tokens',
        streamUsage: false,
        extraBody: { provider: { order: ['groq'] } },
      },
    )
    expect(body).toEqual({
      model: 'gpt-4.1',
      stream: true,
      max_completion_tokens: 10,
      messages: [{ role: 'user', content: 'Hi' }],
      provider: { order: ['groq'] },
    })
  })
})

describe('OpenAIProvider', () => {
  it('is a Provider, and knows the base URLs of the compatible endpoints', () => {
    const value: Provider = new OpenAIProvider({ apiKey: 'k' })
    expect(value.name).toBe('openai')
    expect(
      new OpenAIProvider({ name: 'groq', baseURL: OPENAI_COMPATIBLE_BASE_URLS.groq }).name,
    ).toBe('groq')
    expect(OPENAI_COMPATIBLE_BASE_URLS).toEqual({
      openai: 'https://api.openai.com/v1',
      openrouter: 'https://openrouter.ai/api/v1',
      ollama: 'http://localhost:11434/v1',
      vllm: 'http://localhost:8000/v1',
      llamacpp: 'http://localhost:8080/v1',
      groq: 'https://api.groq.com/openai/v1',
      together: 'https://api.together.xyz/v1',
      fireworks: 'https://api.fireworks.ai/inference/v1',
    })
  })

  it('sends the request with the key as a bearer token', async () => {
    const { recorded, provider: openai } = provider('text.sse')
    await collect(openai.stream(request))
    expect(recorded.requests[0]).toMatchObject({
      url: 'https://api.openai.com/v1/chat/completions',
      method: 'POST',
      headers: { authorization: 'Bearer sk-test', 'content-type': 'application/json' },
      body: { model: 'gpt-4.1', stream: true },
    })
  })

  it('gives the signal of the options to the fetch of a stream and of the vectors', async () => {
    const inits: RequestInit[] = []
    const openai = new OpenAIProvider({
      fetch: async (_url, init = {}) => {
        inits.push(init)
        return new Response('{"data":[{"index":0,"embedding":[1]}]}')
      },
    })
    const { signal } = new AbortController()
    await openai.embed({ model: 'm', input: ['a'] }, { signal })
    await collect(openai.stream(request, { signal }))
    await openai.embed({ model: 'm', input: ['a'] })
    await collect(openai.stream(request))
    expect(inits.map(init => init.signal)).toEqual([signal, signal, undefined, undefined])
    expect(inits.map(init => 'signal' in init)).toEqual([true, true, false, false])
  })

  it('gives an error for an answer with no body', async () => {
    const openai = new OpenAIProvider({ fetch: async () => new Response(null) })
    expect(await collect(openai.stream(request))).toEqual([
      { type: 'error', message: 'The answer has no body.' },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('sends no authorization header with no key, for a local server', async () => {
    const recorded = new RecordedFetch([{ body: recording('text.sse') }])
    const local = new OpenAIProvider({
      baseURL: 'http://localhost:8000/v1/',
      headers: { 'HTTP-Referer': 'https://example.com' },
      fetch: recorded.fetch,
    })
    await collect(local.stream(request))
    expect(recorded.requests[0].url).toBe('http://localhost:8000/v1/chat/completions')
    expect(recorded.requests[0].headers.authorization).toBeUndefined()
    expect(recorded.requests[0].headers['http-referer']).toBe('https://example.com')
  })

  it('streams text and the usage, with the cached tokens', async () => {
    expect(await collect(provider('text.sse').provider.stream(request))).toEqual([
      { type: 'text-delta', text: 'Hello' },
      { type: 'text-delta', text: ' from Montréal.' },
      { type: 'usage', inputTokens: 1200, outputTokens: 6, cacheReadTokens: 1024 },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('joins the pieces of each tool call', async () => {
    expect(await collect(provider('tool-calls.sse').provider.stream(request))).toEqual([
      { type: 'tool-call', id: 'call_abc', name: 'weather', arguments: { city: 'Halifax' } },
      { type: 'tool-call', id: 'call_def', name: 'time', arguments: {} },
      { type: 'usage', inputTokens: 300, outputTokens: 40, cacheReadTokens: 0 },
      { type: 'finish', reason: 'tool-use' },
    ])
  })

  it('repairs <tool_call> tags in the text of an open model', async () => {
    expect(await collect(provider('hermes-tags.sse').provider.stream(request))).toEqual([
      { type: 'text-delta', text: 'I will look.' },
      { type: 'text-delta', text: '\n' },
      { type: 'tool-call', id: 'call_0', name: 'weather', arguments: { city: 'Halifax' } },
      { type: 'tool-call', id: 'call_1', name: 'time', arguments: {} },
      { type: 'usage', inputTokens: 210, outputTokens: 44, cacheReadTokens: 0 },
      { type: 'finish', reason: 'tool-use' },
    ])
  })

  it('repairs a call that an open model writes as fenced JSON', async () => {
    expect(await collect(provider('fenced-json.sse').provider.stream(request))).toEqual([
      {
        type: 'tool-call',
        id: 'call_0',
        name: 'weather',
        arguments: { city: 'Halifax', metric: true },
      },
      { type: 'finish', reason: 'tool-use' },
    ])
  })

  it('does not repair text when the repair is off or the request has no tools', async () => {
    const recorded = new RecordedFetch([{ body: recording('fenced-json.sse') }])
    const strict = new OpenAIProvider({ repairToolCalls: false, fetch: recorded.fetch })
    const chunks = await collect(strict.stream(request))
    expect(chunks.filter(chunk => chunk.type === 'tool-call')).toEqual([])
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' })
    const chunksWithoutTools = await collect(
      provider('fenced-json.sse').provider.stream({ ...request, tools: [] }),
    )
    expect(chunksWithoutTools.filter(chunk => chunk.type === 'tool-call')).toEqual([])
  })

  it('repairs broken arguments, and gives ids to calls that have none', async () => {
    expect(await collect(provider('broken-arguments.sse').provider.stream(request))).toEqual([
      {
        type: 'tool-call',
        id: 'call_0',
        name: 'weather',
        arguments: { city: 'Halifax', days: [1, 2] },
      },
      { type: 'tool-call', id: 'call_1', name: 'time', arguments: { zone: 'UTC' } },
      { type: 'finish', reason: 'tool-use' },
    ])
  })

  it('gives an error for arguments that it cannot repair', async () => {
    const body = [
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"time","arguments":"zone=UTC"}}]},"finish_reason":"tool_calls"}]}',
      'data: [DONE]',
      '',
    ].join('\n\n')
    const recorded = new RecordedFetch([{ body }])
    const openai = new OpenAIProvider({ fetch: recorded.fetch })
    expect(await collect(openai.stream(request))).toEqual([
      { type: 'error', message: 'The arguments of the tool call time are not JSON: zone=UTC' },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('makes a unique id for a call that has none', async () => {
    const recorded = new RecordedFetch([
      { body: recording('broken-arguments.sse') },
      { body: recording('broken-arguments.sse') },
    ])
    const openai = new OpenAIProvider({ fetch: recorded.fetch })
    const ids = [
      ...(await collect(openai.stream(request))),
      ...(await collect(openai.stream(request))),
    ].flatMap(chunk => (chunk.type === 'tool-call' ? [chunk.id] : []))
    expect(ids).toHaveLength(4)
    expect(new Set(ids).size).toBe(4)
    for (const id of ids) expect(id).toMatch(/^call_[0-9a-f]{24}$/)
  })

  it('gives an error in the stream as an error chunk', async () => {
    expect(await collect(provider('error-midstream.sse').provider.stream(request))).toEqual([
      { type: 'text-delta', text: 'Par' },
      { type: 'error', message: 'Provider returned error', retryAfterMs: 0 },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('gives a rate limit with the wait of the answer', async () => {
    const chunks = await collect(
      provider('rate-limit.json', {
        status: 429,
        headers: { 'retry-after-ms': '1500' },
      }).provider.stream(request),
    )
    expect(chunks).toEqual([
      {
        type: 'error',
        message:
          'HTTP 429: Rate limit reached for gpt-4.1 in organization org-x on tokens per min (TPM).',
        retryAfterMs: 1500,
      },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('gives an error when the stream stops before the end', async () => {
    const text = recording('text.sse')
    const recorded = new RecordedFetch([
      { body: text.slice(0, text.indexOf('"finish_reason":"stop"') - 60) },
    ])
    const openai = new OpenAIProvider({ fetch: recorded.fetch })
    expect((await collect(openai.stream(request))).slice(-2)).toEqual([
      {
        type: 'error',
        message: 'The stream stopped before the end of the message.',
        retryAfterMs: 0,
      },
      { type: 'finish', reason: 'error' },
    ])
  })
})

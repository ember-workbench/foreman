import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { ProviderRequest } from '@foreman-ts/protocol'
import type { Provider } from '@foreman-ts/core'
import { RecordedFetch } from '@foreman-ts/test-support'
import type { PullProgress } from '../src/index.ts'
import { OllamaProvider, parseOllamaStream, toOllamaBody } from '../src/index.ts'

const recording = (name: string) =>
  readFileSync(new URL(`../recordings/${name}`, import.meta.url), 'utf8')

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = []
  for await (const item of stream) items.push(item)
  return items
}

const request: ProviderRequest = {
  model: 'llama3.2',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
}

function ollama(
  files: (string | { file: string; status: number })[],
  options: { keepAlive?: string } = {},
) {
  const recorded = new RecordedFetch(
    files.map(item =>
      typeof item === 'string'
        ? { body: recording(item), chunkSize: 11 }
        : { body: recording(item.file), status: item.status },
    ),
  )
  let count = 0
  const provider = new OllamaProvider({
    fetch: recorded.fetch,
    newToolCallId: () => `call_${count++}`,
    ...options,
  })
  return { recorded, provider }
}

describe('toOllamaBody', () => {
  it('maps the messages, the images, the tool calls and the tool results', () => {
    const body = toOllamaBody(
      {
        model: 'qwen3',
        system: [{ text: 'You help.' }, { text: '# Skills', cache: true }],
        tools: [{ name: 'weather', description: 'Weather.', inputSchema: { type: 'object' } }],
        maxTokens: 300,
        temperature: 0.1,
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
              { type: 'tool-call', id: 'c1', name: 'weather', arguments: { city: 'X' } },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool-result', id: 'c1', result: 'Cold' },
              { type: 'tool-result', id: 'c9', result: 'Lost', isError: true },
            ],
          },
        ],
      },
      { keepAlive: '10m', options: { num_ctx: 8192 } },
    )
    expect(body).toStrictEqual({
      model: 'qwen3',
      stream: true,
      keep_alive: '10m',
      options: { num_ctx: 8192, num_predict: 300, temperature: 0.1 },
      tools: [
        {
          type: 'function',
          function: { name: 'weather', description: 'Weather.', parameters: { type: 'object' } },
        },
      ],
      messages: [
        { role: 'system', content: 'You help.\n\n# Skills' },
        { role: 'user', content: 'Look', images: ['iVBOR'] },
        {
          role: 'assistant',
          content: 'Checking.',
          tool_calls: [{ function: { name: 'weather', arguments: { city: 'X' } } }],
        },
        { role: 'tool', content: 'Cold', tool_name: 'weather' },
        { role: 'tool', content: 'Error: Lost' },
      ],
    })
  })

  it('leaves out the options, the tools and keep-alive when there are none', () => {
    expect(toOllamaBody(request, {})).toStrictEqual({
      model: 'llama3.2',
      stream: true,
      messages: [{ role: 'user', content: 'Hi' }],
    })
  })
})

describe('toOllamaBody, for one message', () => {
  const messagesOf = (message: ProviderRequest['messages'][number]) =>
    toOllamaBody({ model: 'm', messages: [message] }, {}).messages

  it('gives an assistant message with no calls, and an image with no text', () => {
    expect(
      messagesOf({ role: 'assistant', content: [{ type: 'text', text: 'Hi' }] }),
    ).toStrictEqual([{ role: 'assistant', content: 'Hi' }])
    expect(
      messagesOf({
        role: 'user',
        content: [{ type: 'image', mediaType: 'image/png', data: 'iVBOR' }],
      }),
    ).toStrictEqual([{ role: 'user', content: '', images: ['iVBOR'] }])
  })
})

describe('OllamaProvider.stream', () => {
  it('is a Provider that posts to /api/chat on the local server', async () => {
    const { recorded, provider } = ollama(['chat-text.ndjson'], { keepAlive: '5m' })
    const value: Provider = provider
    expect(value.name).toBe('ollama')
    await collect(provider.stream(request))
    expect(recorded.requests[0]).toMatchObject({
      url: 'http://localhost:11434/api/chat',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { model: 'llama3.2', stream: true, keep_alive: '5m' },
    })
  })

  it('streams text and the counts of the last line', async () => {
    expect(await collect(ollama(['chat-text.ndjson']).provider.stream(request))).toEqual([
      { type: 'text-delta', text: 'Hello' },
      { type: 'text-delta', text: ' from Montréal.' },
      { type: 'usage', inputTokens: 26, outputTokens: 8 },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('gives the tool calls, with an id for a call that has none, and finishes with tool-use', async () => {
    expect(await collect(ollama(['chat-tools.ndjson']).provider.stream(request))).toEqual([
      { type: 'tool-call', id: 'call_0', name: 'weather', arguments: { city: 'Halifax' } },
      { type: 'tool-call', id: 'call_q1', name: 'time', arguments: {} },
      { type: 'usage', inputTokens: 180, outputTokens: 30 },
      { type: 'finish', reason: 'tool-use' },
    ])
  })

  it('maps the stop at the token limit', async () => {
    const chunks = await collect(ollama(['chat-length.ndjson']).provider.stream(request))
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'max-tokens' })
  })

  it('gives an error line and an HTTP error as error chunks', async () => {
    expect(await collect(ollama(['chat-error.ndjson']).provider.stream(request))).toEqual([
      { type: 'text-delta', text: 'Par' },
      {
        type: 'error',
        message: 'an error was encountered while running the model: unexpected EOF',
      },
      { type: 'finish', reason: 'error' },
    ])
    const missing = ollama([{ file: 'model-not-found.json', status: 404 }])
    expect(await collect(missing.provider.stream(request))).toEqual([
      { type: 'error', message: 'HTTP 404: model "llama9" not found, try pulling it first' },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('gives an error when the stream stops before the last line', async () => {
    const text = recording('chat-text.ndjson')
    const recorded = new RecordedFetch([{ body: text.slice(0, text.lastIndexOf('{"model"')) }])
    const provider = new OllamaProvider({ fetch: recorded.fetch })
    expect((await collect(provider.stream(request))).slice(-2)).toEqual([
      {
        type: 'error',
        message: 'The stream stopped before the end of the message.',
        retryAfterMs: 0,
      },
      { type: 'finish', reason: 'error' },
    ])
  })
})

describe('parseOllamaStream', () => {
  const streamOf = (...lines: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(lines.join('\n') + '\n'))
        controller.close()
      },
    })
  const parse = (...lines: string[]) => collect(parseOllamaStream(streamOf(...lines), () => 'new'))
  const toolLine = (args: string) =>
    `{"message":{"tool_calls":[{"function":{"name":"time","arguments":${args}}}]},"done":false}`

  it('reads the arguments of a tool call that is a JSON string', async () => {
    const chunks = await parse(toolLine('"{\\"a\\":1}"'), '{"done":true}')
    expect(chunks[0]).toEqual({ type: 'tool-call', id: 'new', name: 'time', arguments: { a: 1 } })
  })

  it('reads empty arguments of a tool call as an empty object', async () => {
    const none = '{"message":{"tool_calls":[{"function":{"name":"time"}}]},"done":false}'
    for (const line of [toolLine('""'), toolLine('null'), none])
      expect((await parse(line, '{"done":true}'))[0]).toEqual({
        type: 'tool-call',
        id: 'new',
        name: 'time',
        arguments: {},
      })
  })

  it('gives an error when the arguments of a tool call are not JSON', async () => {
    const message = 'The arguments of the tool call time are not JSON.'
    for (const args of ['"nope"', '"[1]"', '5'])
      expect(await parse(toolLine(args), '{"done":true}')).toEqual([
        { type: 'error', message },
        { type: 'finish', reason: 'error' },
      ])
  })

  it('stops at the first bad call, and gives the calls before it', async () => {
    const calls =
      '[{"function":{"name":"a","arguments":{}}},{"function":{"name":"b","arguments":5}}'
    const line = `{"message":{"tool_calls":${calls},{"function":{"name":"c"}}]},"done":false}`
    expect(await parse(line, '{"done":true}')).toEqual([
      { type: 'tool-call', id: 'new', name: 'a', arguments: {} },
      { type: 'error', message: 'The arguments of the tool call b are not JSON.' },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('skips a null line', async () => {
    expect((await parse('null', '{"done":true}')).at(-1)).toEqual({
      type: 'finish',
      reason: 'stop',
    })
  })

  it('skips a line that is not an object, and an item that is not an object', async () => {
    const lines = ['1', '{"message":{"tool_calls":[3]},"done":false}', '{"done":true}']
    expect(await parse(...lines)).toEqual([
      { type: 'usage', inputTokens: 0, outputTokens: 0 },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('gives an error line that is not a string as JSON', async () => {
    expect((await parse('{"error":{"code":1}}'))[0]).toEqual({
      type: 'error',
      message: '{"code":1}',
    })
  })
})

describe('OllamaProvider models', () => {
  it('pulls a model and gives the progress', async () => {
    const { recorded, provider } = ollama(['pull.ndjson'])
    const progress: PullProgress[] = await collect(provider.pull('llama3.2'))
    expect(recorded.requests[0]).toMatchObject({
      url: 'http://localhost:11434/api/pull',
      method: 'POST',
      body: { model: 'llama3.2', stream: true },
    })
    expect(progress.map(item => item.status)).toEqual([
      'pulling manifest',
      'pulling dde5aa3fc5ff',
      'pulling dde5aa3fc5ff',
      'pulling dde5aa3fc5ff',
      'verifying sha256 digest',
      'writing manifest',
      'success',
    ])
    expect(progress[2]).toEqual({
      status: 'pulling dde5aa3fc5ff',
      digest: 'sha256:dde5aa3fc5ffc17176b5e8bdc82f587b24b2678c6c66101bf7da77af9f7ccdff',
      total: 2019377376,
      completed: 1009688688,
    })
  })

  it('skips a line of a pull that is not an object, and gives only the known fields', async () => {
    const recorded = new RecordedFetch([
      { body: 'null\n{"status":"a","total":"x"}\n{"status":"success"}\n' },
      { body: '{"error":{"code":1}}\n' },
    ])
    const provider = new OllamaProvider({ fetch: recorded.fetch })
    expect(await collect(provider.pull('m'))).toStrictEqual([
      { status: 'a' },
      { status: 'success' },
    ])
    await expect(collect(provider.pull('m'))).rejects.toThrow('{"code":1}')
  })

  it('throws when the server ends a pull before its last line', async () => {
    const recorded = new RecordedFetch([{ body: '{"status":"pulling manifest"}\n' }])
    const provider = new OllamaProvider({ fetch: recorded.fetch })
    const seen: string[] = []
    await expect(
      (async () => {
        for await (const progress of provider.pull('m')) seen.push(progress.status)
      })(),
    ).rejects.toThrow('The pull of m stopped before the end.')
    expect(seen).toEqual(['pulling manifest'])
    const noBody = new OllamaProvider({ fetch: async () => new Response(null) })
    await expect(collect(noBody.pull('m'))).rejects.toThrow('The pull of m stopped before the end.')
  })

  it('throws when a pull fails', async () => {
    await expect(collect(ollama(['pull-error.ndjson']).provider.pull('nope'))).rejects.toThrow(
      'pull model manifest: file does not exist',
    )
    await expect(
      collect(ollama([{ file: 'model-not-found.json', status: 404 }]).provider.pull('nope')),
    ).rejects.toThrow('HTTP 404: model "llama9" not found, try pulling it first')
  })

  it('lists the local models', async () => {
    const { recorded, provider } = ollama(['tags.json'])
    expect(await provider.list()).toEqual([
      {
        name: 'llama3.2:latest',
        size: 2019393189,
        digest: 'a80c4f17acd55265feec403c7aef86be0c25983ab279d83f3bcd3abbcb5b8b72',
        modifiedAt: '2026-11-30T09:00:00.000000Z',
        family: 'llama',
        parameterSize: '3.2B',
        quantization: 'Q4_K_M',
      },
      {
        name: 'qwen3:8b',
        size: 5225388164,
        digest: '500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41',
        modifiedAt: '2026-12-01T09:00:00.000000Z',
        family: 'qwen3',
        parameterSize: '8.2B',
        quantization: 'Q4_K_M',
      },
    ])
    expect(recorded.requests[0]).toMatchObject({
      url: 'http://localhost:11434/api/tags',
      method: 'GET',
    })
  })

  it('loads a model and keeps it in memory, and unloads it', async () => {
    const recorded = new RecordedFetch([
      { body: '{"model":"llama3.2","done":true,"done_reason":"load"}' },
      { body: '{"model":"llama3.2","done":true,"done_reason":"unload"}' },
    ])
    const provider = new OllamaProvider({
      baseURL: 'http://gpu-box:11434/',
      fetch: recorded.fetch,
    })
    await provider.keepAlive('llama3.2', '30m')
    await provider.unload('llama3.2')
    expect(recorded.requests.map(item => [item.url, item.body])).toEqual([
      [
        'http://gpu-box:11434/api/generate',
        { model: 'llama3.2', keep_alive: '30m', stream: false },
      ],
      ['http://gpu-box:11434/api/generate', { model: 'llama3.2', keep_alive: 0, stream: false }],
    ])
  })
})

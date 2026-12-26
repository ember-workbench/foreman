import { describe, expect, it } from 'vitest'
import type { ProviderChunk, ProviderRequest } from '@foreman-ts/protocol'
import { RecordedFetch } from '@foreman-ts/test-support'
import { OpenAIProvider, parseOpenAIStream } from '../src/index.ts'
import type { ParseOptions } from '../src/openai.ts'

const request: ProviderRequest = {
  model: 'm',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
}

async function run(
  events: unknown[],
  tail = 'data: [DONE]\n\n',
  asked: ProviderRequest = request,
): Promise<ProviderChunk[]> {
  const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + tail
  const recorded = new RecordedFetch([{ body }])
  const openai = new OpenAIProvider({
    fetch: recorded.fetch,
    newToolCallId: () => 'call_new',
  })
  const chunks: ProviderChunk[] = []
  for await (const chunk of openai.stream(asked)) chunks.push(chunk)
  return chunks
}

const choice = (delta: object, finish: string | null = null) => ({
  choices: [{ delta, finish_reason: finish }],
})

describe('the edges of the stream parser', () => {
  it('reads the usage of a Groq event', async () => {
    const chunks = await run([
      choice({ content: 'a' }, 'stop'),
      { x_groq: { usage: { prompt_tokens: 5, completion_tokens: 2 } } },
    ])
    expect(chunks).toEqual([
      { type: 'text-delta', text: 'a' },
      { type: 'usage', inputTokens: 5, outputTokens: 2, cacheReadTokens: 0 },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('gives the whole error object when it has no message', async () => {
    expect(await run([{ error: { code: 7 } }])).toEqual([
      { type: 'error', message: '{"code":7}', retryAfterMs: 0 },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('skips an event that is not an object, has no choice or has a bad choice', async () => {
    const chunks = await run([[1], { choices: [] }, { choices: ['x'] }, choice({ content: 'b' })])
    expect(chunks).toEqual([
      { type: 'text-delta', text: 'b' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  const withTools: ProviderRequest = {
    ...request,
    tools: [{ name: 'write', description: 'Writes.', inputSchema: { type: 'object' } }],
  }
  const write = (args: string) =>
    choice({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'write', arguments: args } }] })

  it('does not repair arguments that the token limit cut', async () => {
    const cut = '{"path":"a.txt","text":"The first ha'
    expect(await run([write(cut), choice({}, 'length')], undefined, withTools)).toEqual([
      { type: 'error', message: `The arguments of the tool call write are not JSON: ${cut}` },
      { type: 'finish', reason: 'error' },
    ])
    const whole = await run([write('{"path":"a"}'), choice({}, 'length')], undefined, withTools)
    expect(whole[0]).toMatchObject({ type: 'tool-call', arguments: { path: 'a' } })
    const almost = await run([write("{'path':'a'}"), choice({}, 'stop')], undefined, withTools)
    expect(almost[0]).toMatchObject({ type: 'tool-call', arguments: { path: 'a' } })
  })

  it('runs no call when the token limit came before its arguments', async () => {
    for (const asked of [withTools, request])
      expect(await run([write(''), choice({}, 'length')], undefined, asked)).toEqual([
        { type: 'error', message: 'The arguments of the tool call write are not JSON: ' },
        { type: 'finish', reason: 'error' },
      ])
    const none = await run([write(''), choice({}, 'tool_calls')], undefined, withTools)
    expect(none[0]).toMatchObject({ type: 'tool-call', arguments: {} })
  })

  // Each reason that is not a normal end, and no reason (the stream ends with [DONE]).
  const cutReasons = [
    'length',
    'content_filter',
    'error',
    'abort',
    'repetition',
    'insufficient_system_resource',
    'a_new_reason',
    'constructor',
    null,
  ]
  const wholeReasons = ['stop', 'tool_calls', 'function_call', 'eos']

  it.each(cutReasons)('runs no call that can be cut with the finish reason %s', async finish => {
    for (const asked of [withTools, request])
      for (const args of ['{"path":"a","text":"hal', '{"path":"a"', '{', ' ', ''])
        expect(await run([write(args), choice({}, finish)], undefined, asked)).toEqual([
          { type: 'error', message: `The arguments of the tool call write are not JSON: ${args}` },
          { type: 'finish', reason: 'error' },
        ])
    const whole = await run([write('{"path":"a"}'), choice({}, finish)], undefined, withTools)
    expect(whole[0]).toMatchObject({ type: 'tool-call', arguments: { path: 'a' } })
  })

  const cutTexts = [
    '<tool_call>{"name":"write","arguments":{"path":"a","text":"hal',
    '<tool_call>{"name":"write","arguments":{}}</tool_call><tool_call>{"name":"write"',
    '[TOOL_CALLS][{"name":"write","arguments":{"path":"a"',
    '<|python_tag|>{"name":"write","parameters":{"path":"a',
    '```json\n{"name":"write","input":{"path":"a',
    '[{"name":"write","arguments":{"path":"a',
    '{"name":"write"',
  ]

  it.each(cutReasons)(
    'runs no call in the text that can be cut with the finish reason %s',
    async finish => {
      for (const content of cutTexts)
        expect(await run([choice({ content }), choice({}, finish)], undefined, withTools)).toEqual([
          { type: 'error', message: 'The answer can be cut in the tool call write of its text.' },
          { type: 'finish', reason: 'error' },
        ])
    },
  )

  it.each(wholeReasons)('repairs the calls with the finish reason %s', async finish => {
    const almost = await run([write("{'path':'a'"), choice({}, finish)], undefined, withTools)
    expect(almost[0]).toMatchObject({ type: 'tool-call', arguments: { path: 'a' } })
    for (const content of cutTexts) {
      const chunks = await run([choice({ content }), choice({}, finish)], undefined, withTools)
      expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool-use' })
    }
  })

  it('reads an event with an empty error text', async () => {
    expect(await run([{ ...choice({ content: 'a' }, 'stop'), error: '' }])).toEqual([
      { type: 'text-delta', text: 'a' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('gives the text of an error that is a string', async () => {
    expect(await run([choice({ content: 'a' }), { error: 'model runner stopped' }])).toEqual([
      { type: 'text-delta', text: 'a' },
      { type: 'error', message: 'model runner stopped', retryAfterMs: 0 },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('reads an event with no delta and parts of a wrong type', async () => {
    const chunks = await run([
      { choices: [{ finish_reason: 3 }], usage: null, x_groq: {}, error: null },
      choice({ content: null, tool_calls: [{ index: 0, id: 'c1', function: null }] }),
      { choices: [], usage: { prompt_tokens: 'x', completion_tokens: 2 } },
      choice({}, 'stop'),
    ])
    expect(chunks).toEqual([
      { type: 'tool-call', id: 'c1', name: '', arguments: {} },
      { type: 'usage', inputTokens: 0, outputTokens: 2, cacheReadTokens: 0 },
      { type: 'finish', reason: 'tool-use' },
    ])
  })

  it('gives the text that the scanner held at the end', async () => {
    const chunks = await run([choice({ content: 'See <tool' }, 'stop')], undefined, withTools)
    expect(chunks).toEqual([
      { type: 'text-delta', text: 'See ' },
      { type: 'text-delta', text: '<tool' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('uses the position of a call that has no index, and skips a bad item', async () => {
    const chunks = await run([
      choice({ tool_calls: [{ id: 'c1', function: { name: 'a', arguments: '{"k":' } }, 'x'] }),
      choice({ tool_calls: [{ function: { arguments: '1}' } }] }),
      choice({}, 'tool_calls'),
    ])
    expect(chunks).toEqual([
      { type: 'tool-call', id: 'c1', name: 'a', arguments: { k: 1 } },
      { type: 'finish', reason: 'tool-use' },
    ])
  })

  it('joins the pieces of a name, and does not repeat a name that is the same as the whole name', async () => {
    const piece = (name: string) =>
      choice({ tool_calls: [{ index: 0, id: 'c', function: { name } }] })
    const chunks = await run([piece('get_'), piece('time'), piece('get_time'), choice({}, 'stop')])
    expect(chunks).toEqual([
      { type: 'tool-call', id: 'c', name: 'get_time', arguments: {} },
      { type: 'finish', reason: 'tool-use' },
    ])
  })

  it('takes arguments that are an object, and makes an id for a call that has none', async () => {
    const chunks = await run([
      choice({ tool_calls: [{ index: 0, function: { name: 'a', arguments: { q: 1 } } }] }),
      choice({}, 'stop'),
    ])
    expect(chunks).toEqual([
      { type: 'tool-call', id: 'call_new', name: 'a', arguments: { q: 1 } },
      { type: 'finish', reason: 'tool-use' },
    ])
  })

  it('maps the finish reasons, and a tool_calls finish with no call is a stop', async () => {
    expect((await run([choice({ content: 'a' }, 'length')])).at(-1)).toEqual({
      type: 'finish',
      reason: 'max-tokens',
    })
    expect((await run([choice({ content: 'a' }, 'tool_calls')])).at(-1)).toEqual({
      type: 'finish',
      reason: 'stop',
    })
    expect((await run([choice({ content: 'a' }, 'other')])).at(-1)).toEqual({
      type: 'finish',
      reason: 'stop',
    })
  })

  it('ends with no [DONE] when the stream has a finish reason', async () => {
    expect(await run([choice({ content: 'a' }, 'stop')], '')).toEqual([
      { type: 'text-delta', text: 'a' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it.each([undefined, false, null])(
    'refuses the arguments that are not JSON when repairTools is %s',
    async repairTools => {
      const event = choice({
        tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{"a":1}x' } }],
      })
      const body = `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`
      const stream = new Response(body).body as ReadableStream<Uint8Array>
      const options = { repairTools, newToolCallId: () => 'call_new' } as unknown as ParseOptions
      const chunks: ProviderChunk[] = []
      for await (const chunk of parseOpenAIStream(stream, options)) chunks.push(chunk)
      expect(chunks.map(chunk => chunk.type)).toEqual(['error', 'finish'])
      expect(chunks[0]).toMatchObject({
        message: 'The arguments of the tool call f are not JSON: {"a":1}x',
      })
    },
  )
})

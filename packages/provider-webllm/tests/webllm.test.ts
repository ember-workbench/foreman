import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { ChatCompletionChunk, ChatCompletionRequestStreaming } from '@mlc-ai/web-llm'
import type { ProviderChunk, ProviderRequest } from '@foreman-ts/protocol'
import { LoopAgent } from '@foreman-ts/core'
import type { ContractContext } from '@foreman-ts/core/contract'
import { agentContract } from '@foreman-ts/core/contract'
import { WebLLMProvider, toWebLLMRequest } from '../src/index.ts'
import type { WebLLMEngine } from '../src/index.ts'

/** The chunks of a recording: one JSON chunk on each line. */
function recording(name: string): ChatCompletionChunk[] {
  return readFileSync(new URL(`../recordings/${name}.jsonl`, import.meta.url), 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as ChatCompletionChunk)
}

type Answer = string | 'error' | 'hold'

/** A fake engine that plays one recording for each request, and keeps each request. */
class FakeEngine implements WebLLMEngine {
  readonly requests: ChatCompletionRequestStreaming[] = []
  interrupted = 0
  #answers: Answer[]
  #release: (() => void) | null = null

  constructor(answers: Answer[]) {
    this.#answers = answers
  }

  interruptGenerate(): void {
    this.interrupted += 1
    this.#release?.()
  }

  readonly chat = {
    completions: {
      create: async (request: ChatCompletionRequestStreaming) => {
        this.requests.push(request)
        const answer = this.#answers.shift()
        if (answer === undefined) throw new Error('FakeEngine: no answer')
        if (answer === 'error') throw new Error('The remote agent failed.')
        const chunks = recording(answer === 'hold' ? 'cancel' : answer)
        const hold = answer === 'hold'
        const wait = () =>
          this.interrupted > 0
            ? Promise.resolve()
            : new Promise<void>(resolve => (this.#release = resolve))
        return (async function* () {
          for (const chunk of chunks) {
            await Promise.resolve()
            yield chunk
          }
          // WebLLM ends the stream after interruptGenerate().
          if (hold) await wait()
        })()
      },
    },
  }
}

/** A fake engine that plays the given chunks for each request. */
function scripted(chunks: unknown[]): WebLLMEngine {
  return {
    interruptGenerate: () => undefined,
    chat: {
      completions: {
        create: async () =>
          (async function* () {
            for (const chunk of chunks) yield chunk as ChatCompletionChunk
          })(),
      },
    },
  }
}

const SCENARIOS: Record<string, Answer[]> = {
  text: ['text'],
  history: ['history'],
  tool: ['tool-call', 'after-tool'],
  approval: ['tool-call', 'after-denial'],
  error: ['error'],
  cancel: ['hold'],
}

function loopAgent(context: ContractContext) {
  const engine = new FakeEngine(SCENARIOS[context.scenario])
  return {
    agent: new LoopAgent({
      name: 'webllm',
      model: 'Llama-3.1-8B-Instruct-q4f16_1-MLC',
      provider: new WebLLMProvider({ engine }),
      tools: context.tools,
    }),
    received: () =>
      engine.requests.flatMap(request =>
        request.messages.flatMap(message =>
          message.role === 'user' && typeof message.content === 'string' ? [message.content] : [],
        ),
      ),
  }
}

async function collect(stream: AsyncIterable<ProviderChunk>): Promise<ProviderChunk[]> {
  const chunks: ProviderChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const request: ProviderRequest = {
  model: 'Llama-3.1-8B-Instruct-q4f16_1-MLC',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
}

describe('WebLLMProvider', () => {
  describe('the agent contract suite, through a LoopAgent', () => {
    for (const c of agentContract({
      create: loopAgent,
      scenarios: ['text', 'history', 'tool', 'error', 'cancel', 'approval'],
    }))
      it(c.name, c.run)
  })

  it('streams text, the usage and the finish reason', async () => {
    const provider = new WebLLMProvider({ engine: new FakeEngine(['text']) })
    expect(await collect(provider.stream(request))).toEqual([
      { type: 'text-delta', text: 'Hello ' },
      { type: 'text-delta', text: 'from ' },
      { type: 'text-delta', text: 'the agent.' },
      { type: 'usage', inputTokens: 20, outputTokens: 6 },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('joins the pieces of a tool call', async () => {
    const provider = new WebLLMProvider({ engine: new FakeEngine(['tool-call']) })
    const chunks = await collect(provider.stream(request))
    expect(chunks).toContainEqual({
      type: 'tool-call',
      id: 'call-1',
      name: 'lookup',
      arguments: { query: 'foreman' },
    })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool-use' })
  })

  const toolRequest: ProviderRequest = {
    ...request,
    tools: [{ name: 'lookup', description: 'Finds.', inputSchema: { type: 'object' } }],
  }

  it('repairs a tool call that the model wrote in its text', async () => {
    const provider = new WebLLMProvider({ engine: new FakeEngine(['text-call']) })
    const chunks = await collect(provider.stream(toolRequest))
    expect(chunks.filter(chunk => chunk.type === 'text-delta')).toEqual([])
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'tool-call',
        name: 'lookup',
        arguments: { query: 'foreman' },
      }),
    )
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool-use' })
  })

  it('repairs arguments that are almost JSON', async () => {
    const provider = new WebLLMProvider({ engine: new FakeEngine(['broken-args']) })
    expect(await collect(provider.stream(toolRequest))).toContainEqual({
      type: 'tool-call',
      id: 'call-1',
      name: 'lookup',
      arguments: { query: 'foreman', exact: true },
    })
  })

  it('does not repair when repairToolCalls is false', async () => {
    const provider = new WebLLMProvider({
      engine: new FakeEngine(['text-call']),
      repairToolCalls: false,
    })
    const chunks = await collect(provider.stream(toolRequest))
    expect(chunks.some(chunk => chunk.type === 'tool-call')).toBe(false)
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' })
  })

  it('maps the length finish to max-tokens', async () => {
    const provider = new WebLLMProvider({ engine: new FakeEngine(['length']) })
    expect((await collect(provider.stream(request))).at(-1)).toEqual({
      type: 'finish',
      reason: 'max-tokens',
    })
  })

  it('gives an error of the engine as an error chunk', async () => {
    const provider = new WebLLMProvider({ engine: new FakeEngine(['error']) })
    expect(await collect(provider.stream(request))).toEqual([
      { type: 'error', message: 'The remote agent failed.' },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('stops the generation and throws an AbortError when the signal aborts', async () => {
    const engine = new FakeEngine(['hold'])
    const provider = new WebLLMProvider({ engine })
    const controller = new AbortController()
    const stream = provider.stream(request, { signal: controller.signal })
    const seen: ProviderChunk[] = []
    await expect(
      (async () => {
        for await (const chunk of stream) {
          seen.push(chunk)
          if (chunk.type === 'text-delta') controller.abort()
        }
      })(),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(engine.interrupted).toBe(1)
  })

  it('gives an error when strict arguments are not a JSON object', async () => {
    const provider = new WebLLMProvider({
      engine: scripted([
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: 'c1', function: { name: 'lookup', arguments: '[1]' } },
                ],
              },
              finish_reason: null,
            },
          ],
        },
      ]),
      repairToolCalls: false,
    })
    expect(await collect(provider.stream(toolRequest))).toEqual([
      { type: 'error', message: 'The model gave arguments for lookup that are not a JSON object.' },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('reads empty strict arguments as an empty object, and makes an id when it has none', async () => {
    const provider = new WebLLMProvider({
      engine: scripted([
        {
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { name: 'lookup', arguments: ' ' } }] },
              finish_reason: 'tool_calls',
            },
          ],
        },
      ]),
      repairToolCalls: false,
    })
    const chunks = await collect(provider.stream(toolRequest))
    expect(chunks[0]).toMatchObject({ type: 'tool-call', name: 'lookup', arguments: {} })
    expect((chunks[0] as { id: string }).id).toMatch(/^call_[0-9a-f]{24}$/)
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'tool-use' })
  })

  it('maps an unknown finish reason to stop, and an abort reason to cancelled', async () => {
    const finishOf = async (reason: string) =>
      (
        await collect(
          new WebLLMProvider({
            engine: scripted([
              { choices: [{ index: 0, delta: { content: 'x' }, finish_reason: reason }] },
            ]),
          }).stream(request),
        )
      ).at(-1)
    expect(await finishOf('content_filter')).toEqual({ type: 'finish', reason: 'stop' })
    expect(await finishOf('abort')).toEqual({ type: 'finish', reason: 'cancelled' })
  })

  it('throws an AbortError at once when the signal is already aborted', async () => {
    const engine = new FakeEngine(['text'])
    const provider = new WebLLMProvider({ engine })
    await expect(
      collect(provider.stream(request, { signal: AbortSignal.abort() })),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(engine.requests).toHaveLength(0)
  })

  it('loads the engine one time, from a loader', async () => {
    let loads = 0
    const provider = new WebLLMProvider({
      engine: async () => {
        loads += 1
        return new FakeEngine(['text', 'text'])
      },
    })
    await collect(provider.stream(request))
    await collect(provider.stream(request))
    expect(loads).toBe(1)
  })

  it('runs the loader again after a load that failed', async () => {
    let loads = 0
    const provider = new WebLLMProvider({
      engine: async () => {
        loads += 1
        if (loads === 1) throw new Error('The download failed.')
        return new FakeEngine(['text'])
      },
    })
    expect(await collect(provider.stream(request))).toEqual([
      { type: 'error', message: 'The download failed.' },
      { type: 'finish', reason: 'error' },
    ])
    expect((await collect(provider.stream(request))).at(-1)).toEqual({
      type: 'finish',
      reason: 'stop',
    })
  })

  it('starts no generation when the signal aborts while the engine loads', async () => {
    const engine = new FakeEngine(['text'])
    const controller = new AbortController()
    const provider = new WebLLMProvider({
      engine: async () => {
        controller.abort()
        return engine
      },
    })
    await expect(
      collect(provider.stream(request, { signal: controller.signal })),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(engine.requests).toHaveLength(0)
  })

  const choice = (delta: object, finish_reason: string | null = null) => ({
    choices: [{ index: 0, delta, finish_reason }],
  })

  it('joins the pieces of each call by its index, and uses the finish reason stop with none', async () => {
    const piece = (index: number, call: object) => choice({ tool_calls: [{ index, ...call }] })
    const provider = new WebLLMProvider({
      engine: scripted([
        piece(0, { id: 'c1', function: { name: 'one' } }),
        piece(1, { id: 'c2', function: { name: 'two', arguments: '{"a":' } }),
        piece(0, {}),
        piece(1, { function: { arguments: '[1,null,true,"x",{"b":2}]}' } }),
        choice({}, 'stop'),
      ]),
    })
    expect(await collect(provider.stream(request))).toEqual([
      { type: 'tool-call', id: 'c1', name: 'one', arguments: {} },
      {
        type: 'tool-call',
        id: 'c2',
        name: 'two',
        arguments: { a: [1, null, true, 'x', { b: 2 }] },
      },
      { type: 'finish', reason: 'tool-use' },
    ])
    const empty = new WebLLMProvider({ engine: scripted([choice({ content: '' })]) })
    expect(await collect(empty.stream(request))).toEqual([{ type: 'finish', reason: 'stop' }])
  })

  it('gives an error for strict arguments that are not JSON', async () => {
    const call = { index: 0, id: 'c1', function: { name: 'lookup', arguments: '{"a"' } }
    const provider = new WebLLMProvider({ engine: scripted([choice({ tool_calls: [call] })]) })
    expect(await collect(provider.stream(request))).toEqual([
      { type: 'error', message: 'The model gave arguments for lookup that are not a JSON object.' },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('does not repair arguments that the token limit cut', async () => {
    const call = { index: 0, id: 'c1', function: { name: 'lookup', arguments: '{"query":"for' } }
    const chunks = [choice({ tool_calls: [call] }), choice({}, 'length')]
    const provider = new WebLLMProvider({ engine: scripted(chunks) })
    expect(await collect(provider.stream(toolRequest))).toEqual([
      { type: 'error', message: 'The model gave arguments for lookup that are not a JSON object.' },
      { type: 'finish', reason: 'error' },
    ])
  })

  it('runs no call when the token limit came before its arguments', async () => {
    const call = { index: 0, id: 'c1', function: { name: 'lookup' } }
    const chunks = [choice({ tool_calls: [call] }), choice({}, 'length')]
    for (const repairToolCalls of [true, false]) {
      const provider = new WebLLMProvider({ engine: scripted(chunks), repairToolCalls })
      expect(await collect(provider.stream(toolRequest))).toEqual([
        {
          type: 'error',
          message: 'The model gave arguments for lookup that are not a JSON object.',
        },
        { type: 'finish', reason: 'error' },
      ])
    }
  })

  it('runs a call with complete arguments when the token limit came after them', async () => {
    const call = { index: 0, id: 'c1', function: { name: 'lookup', arguments: '{"query":"a"}' } }
    const chunks = [choice({ tool_calls: [call] }), choice({}, 'length')]
    const provider = new WebLLMProvider({ engine: scripted(chunks) })
    expect(await collect(provider.stream(toolRequest))).toEqual([
      { type: 'tool-call', id: 'c1', name: 'lookup', arguments: { query: 'a' } },
      { type: 'finish', reason: 'tool-use' },
    ])
  })

  // Each reason of WebLLM that is not a normal end, a reason that WebLLM can add, and no reason.
  const cutReasons = ['length', 'abort', 'content_filter', 'constructor', null]
  const cutTexts = [
    '[{"name":"lookup","arguments":{"query":"for',
    '[{"name":"lookup"',
    '[{"name":"lookup","arguments":{}},{"name":"lookup","arguments":{"query":"for',
    '{"name":"lookup","parameters":{"query":"for',
    '<tool_call>{"name":"lookup","arguments":{"query":"for',
    '[TOOL_CALLS][{"name":"lookup","arguments":{"query":"for',
    '<|python_tag|>{"name":"lookup","arguments":{"query":"for',
    '```json\n{"name":"lookup","arguments":{"query":"for',
  ]
  const kindsOf = async (chunks: object[], repairToolCalls: boolean) => {
    const provider = new WebLLMProvider({ engine: scripted(chunks), repairToolCalls })
    return (await collect(provider.stream(toolRequest))).map(chunk => chunk.type)
  }

  it.each(cutReasons)('runs no call that can be cut with the finish reason %s', async finish => {
    for (const args of ['{"query":"for', '{"query":"a"', '{', ' ', '', undefined]) {
      const call = { index: 0, id: 'c1', function: { name: 'lookup', arguments: args } }
      const chunks = [choice({ tool_calls: [call] }), choice({}, finish)]
      for (const repair of [true, false])
        expect(await kindsOf(chunks, repair)).toEqual(['error', 'finish'])
    }
    for (const content of cutTexts)
      expect(await kindsOf([choice({ content }), choice({}, finish)], true)).toEqual([
        'error',
        'finish',
      ])
  })

  it('runs no call, also a complete one, when the app interrupts the engine', async () => {
    const call = { index: 0, id: 'c1', function: { name: 'lookup', arguments: '{"query":"a"}' } }
    const chunks = [choice({ tool_calls: [call] }), choice({}, 'abort')]
    expect(await kindsOf(chunks, true)).toEqual(['error', 'finish'])
  })

  it.each(['stop', 'tool_calls'])('repairs the calls with the finish reason %s', async finish => {
    for (const content of cutTexts)
      expect(await kindsOf([choice({ content }), choice({}, finish)], true)).toContain('tool-call')
  })

  it('takes an engine from a loader that gives no promise', async () => {
    const loader = (() => new FakeEngine(['text'])) as unknown as () => Promise<WebLLMEngine>
    const chunks = await collect(new WebLLMProvider({ engine: loader }).stream(request))
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' })
  })

  it('gives the text that the scanner held when the stream ends', async () => {
    const provider = new WebLLMProvider({
      engine: scripted([choice({ content: 'See <tool' }), choice({}, 'stop')]),
    })
    const chunks = await collect(provider.stream(toolRequest))
    const text = chunks.flatMap(chunk => (chunk.type === 'text-delta' ? [chunk.text] : []))
    expect(text.join('')).toBe('See <tool')
    expect(text.length).toBeGreaterThan(1)
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' })
  })

  it('does not repair when the request has no tools', async () => {
    const provider = new WebLLMProvider({ engine: new FakeEngine(['text-call']) })
    const chunks = await collect(provider.stream({ ...request, tools: [] }))
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' })
  })

  it('has the name webllm, or the name of the config', () => {
    const engine = new FakeEngine([])
    expect(new WebLLMProvider({ engine }).name).toBe('webllm')
    expect(new WebLLMProvider({ engine, name: 'local' }).name).toBe('local')
  })
})

describe('toWebLLMRequest', () => {
  it('maps the system blocks, the messages, the tools and the settings', () => {
    expect(
      toWebLLMRequest({
        model: 'm',
        system: [{ text: 'Be brief.' }, { text: 'Use tools.', cache: true }],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Look.' },
              { type: 'tool-call', id: 'c1', name: 'lookup', arguments: { q: 1 } },
            ],
          },
          { role: 'user', content: [{ type: 'tool-result', id: 'c1', result: 'ok' }] },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'See.' },
              { type: 'image', mediaType: 'image/png', data: 'AAAA' },
            ],
          },
        ],
        tools: [{ name: 'lookup', description: 'Finds.', inputSchema: { type: 'object' } }],
        maxTokens: 100,
        temperature: 0.2,
      }),
    ).toEqual({
      model: 'm',
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: 'Be brief.\n\nUse tools.' },
        { role: 'user', content: 'Hi' },
        {
          role: 'assistant',
          content: 'Look.',
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":1}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'See.' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
      ],
      tools: [
        {
          type: 'function',
          function: { name: 'lookup', description: 'Finds.', parameters: { type: 'object' } },
        },
      ],
      max_tokens: 100,
      temperature: 0.2,
    })
  })

  it('leaves out the system message, the tools and the settings when there are none', () => {
    const expected = {
      model: 'm',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'assistant', content: 'Hi' }],
    }
    const messages = [
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Hi' }] },
    ]
    expect(toWebLLMRequest({ model: 'm', messages })).toStrictEqual(expected)
    expect(toWebLLMRequest({ model: 'm', messages, system: [], tools: [] })).toEqual(expected)
  })

  it('marks the result of a tool call that failed', () => {
    const { messages } = toWebLLMRequest({
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [{ type: 'tool-result', id: 'c1', result: 'No network.', isError: true }],
        },
      ],
    })
    expect(messages).toEqual([{ role: 'tool', tool_call_id: 'c1', content: 'Error: No network.' }])
  })
})

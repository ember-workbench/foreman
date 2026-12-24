import { describe, expect, it } from 'vitest'
import { ToolLoopAgent, jsonSchema, tool } from 'ai'
import type { TextStreamPart, ToolSet } from 'ai'
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test'
import type { ProviderMessage } from '@foreman-ts/protocol'
import type { AgentEvent, TurnResult } from '@foreman-ts/core'
import type { ContractContext, ContractSubject } from '@foreman-ts/core/contract'
import { CONTRACT, agentContract, contractTool } from '@foreman-ts/core/contract'
import { AiSdkAgent, toModelMessages } from '../src/ai.ts'

type MockOptions = ConstructorParameters<typeof MockLanguageModelV4>[0]
type StreamResult = Exclude<
  NonNullable<MockOptions>['doStream'],
  ((...args: never[]) => unknown) | unknown[] | undefined
>
type StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never

const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input - 2, cacheRead: 2, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
})

/** The stream parts of a text answer, in the documented order of the provider spec V4. */
function textParts(text: string): StreamPart[] {
  const words = text.match(/\s*\S+/g) ?? []
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't1' },
    ...words.map((delta): StreamPart => ({ type: 'text-delta', id: 't1', delta })),
    { type: 'text-end', id: 't1' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: usage(12, 5) },
  ]
}

const callParts: StreamPart[] = [
  { type: 'stream-start', warnings: [] },
  {
    type: 'tool-call',
    toolCallId: 'call-1',
    toolName: CONTRACT.toolName,
    input: JSON.stringify(CONTRACT.toolArguments),
  },
  {
    type: 'finish',
    finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
    usage: usage(10, 3),
  },
]

const stream = (parts: StreamPart[]): StreamResult => ({
  stream: convertArrayToReadableStream(parts),
})

/** A model that streams some text, then waits until the call aborts. */
function heldModel(): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doStream: async options => ({
      stream: new ReadableStream<StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] })
          controller.enqueue({ type: 'text-start', id: 't1' })
          controller.enqueue({ type: 'text-delta', id: 't1', delta: CONTRACT.cancelText })
          options.abortSignal?.addEventListener('abort', () =>
            controller.error(options.abortSignal?.reason),
          )
        },
      }),
    }),
  })
}

function model(context: ContractContext): MockLanguageModelV4 {
  switch (context.scenario) {
    case 'text':
      return new MockLanguageModelV4({ doStream: stream(textParts(CONTRACT.text)) })
    case 'history':
      return new MockLanguageModelV4({ doStream: stream(textParts(CONTRACT.historyText)) })
    case 'tool':
      return new MockLanguageModelV4({
        doStream: [stream(callParts), stream(textParts(CONTRACT.toolText))],
      })
    case 'error':
      return new MockLanguageModelV4({
        doStream: async () => {
          throw new Error(CONTRACT.error)
        },
      })
    default:
      return heldModel()
  }
}

const lookup = tool({
  description: 'Finds a fact about a subject.',
  inputSchema: jsonSchema<{ query: string }>({
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
  }),
  execute: async () => CONTRACT.toolResult,
})

/** The user texts of the prompts that the model got. */
function promptTexts(mock: MockLanguageModelV4): string[] {
  return mock.doStreamCalls.flatMap(call =>
    call.prompt.flatMap(message =>
      message.role === 'user'
        ? message.content.flatMap(part => (part.type === 'text' ? [part.text] : []))
        : [],
    ),
  )
}

function subject(context: ContractContext): ContractSubject {
  const mock = model(context)
  const agent = new AiSdkAgent({
    name: 'ai',
    agent: new ToolLoopAgent({ model: mock, tools: { lookup } }),
  })
  return { agent, received: () => promptTexts(mock) }
}

async function collect(events: AsyncIterable<AgentEvent>) {
  const all: AgentEvent[] = []
  for await (const event of events) all.push(event)
  const last = all.at(-1)
  if (last?.type !== 'done') throw new Error('no done')
  return { events: all, result: last.result as TurnResult }
}

const user = (text: string): ProviderMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
})

/** An AI SDK agent that gets the Foreman tools of the scenario from the adapter. */
function foremanSubject(context: ContractContext): ContractSubject {
  const mock =
    context.scenario === 'approval'
      ? new MockLanguageModelV4({
          doStream: [stream(callParts), stream(textParts(CONTRACT.deniedText))],
        })
      : model(context)
  const agent = new AiSdkAgent({
    name: 'ai',
    agent: tools => new ToolLoopAgent({ model: mock, tools }),
    tools: context.tools,
  })
  return { agent, received: () => promptTexts(mock) }
}

describe('AiSdkAgent', () => {
  describe('the agent contract suite', () => {
    for (const c of agentContract({ create: subject })) it(c.name, c.run)
  })

  describe('the agent contract suite, with Foreman tools', () => {
    for (const c of agentContract({
      create: foremanSubject,
      scenarios: ['text', 'tool', 'approval', 'cancel'],
    }))
      it(c.name, c.run)
  })

  it('runs a Foreman tool through the tool router, and the model gets its result', async () => {
    const mock = new MockLanguageModelV4({
      doStream: [stream(callParts), stream(textParts('Done.'))],
    })
    const ran: unknown[] = []
    const agent = new AiSdkAgent({
      name: 'ai',
      agent: tools => new ToolLoopAgent({ model: mock, tools }),
      tools: [{ ...contractTool(), run: args => (ran.push(args), 'From Foreman.') }],
    })
    const { events } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(ran).toEqual([CONTRACT.toolArguments])
    expect(events.filter(e => e.type === 'tool-call')).toHaveLength(1)
    const second = JSON.stringify(mock.doStreamCalls[1].prompt)
    expect(second).toContain('From Foreman.')
  })

  it('refuses Foreman tools with an agent that cannot take them', () => {
    const agent = new ToolLoopAgent({ model: new MockLanguageModelV4({}), tools: { lookup } })
    expect(() => new AiSdkAgent({ name: 'ai', agent, tools: [contractTool()] })).toThrow(/function/)
  })

  it('stops the SDK agent when the turn stops during an approval', async () => {
    const mock = new MockLanguageModelV4({
      doStream: [stream(callParts), stream(textParts('Never.'))],
    })
    const agent = new AiSdkAgent({
      name: 'ai',
      agent: tools => new ToolLoopAgent({ model: mock, tools }),
      tools: [contractTool('ask')],
    })
    const controller = new AbortController()
    const { result } = await collect(
      agent.run(
        { turnId: 't1', history: [user('Hi')] },
        { signal: controller.signal, approve: () => new Promise(() => controller.abort()) },
      ),
    )
    expect(result.state).toBe('cancelled')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(mock.doStreamCalls).toHaveLength(1)
  })

  it('gives the usage of each step', async () => {
    const mock = new MockLanguageModelV4({
      doStream: [stream(callParts), stream(textParts('Done.'))],
    })
    const agent = new AiSdkAgent({
      name: 'ai',
      agent: new ToolLoopAgent({ model: mock, tools: { lookup } }),
    })
    const { result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(result.usage).toEqual({
      inputTokens: 22,
      outputTokens: 8,
      cacheReadTokens: 4,
      cacheWriteTokens: 0,
    })
  })

  it('gives a failed tool as a failed tool call', async () => {
    const broken = tool({
      description: 'Fails.',
      inputSchema: jsonSchema<{ query: string }>({ type: 'object' }),
      execute: async (): Promise<string> => {
        throw new Error('No index.')
      },
    })
    const mock = new MockLanguageModelV4({
      doStream: [stream(callParts), stream(textParts('Sorry.'))],
    })
    const agent = new AiSdkAgent({
      name: 'ai',
      agent: new ToolLoopAgent({ model: mock, tools: { lookup: broken } }),
    })
    const { events, result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(result.state).toBe('done')
    expect(
      events.some(e => e.type === 'machine' && e.machine === 'tool-call' && e.event === 'fail'),
    ).toBe(true)
  })
})

describe('the parts of the stream', () => {
  /** Runs one turn on an agent that streams these parts. */
  async function play(...parts: object[]) {
    const agent = new AiSdkAgent({
      name: 'ai',
      agent: {
        stream: async () => ({
          fullStream: (async function* () {
            for (const part of parts) yield part as TextStreamPart<ToolSet>
          })(),
        }),
      },
    })
    return collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
  }
  const call = { type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: { q: 1 } }
  const outcomes = (events: AgentEvent[]) =>
    events.flatMap(e => (e.type === 'tool-result' ? [e.outcome] : []))

  it('gives the last result of a tool that streams its results', async () => {
    const result = { type: 'tool-result', toolCallId: 'c1' }
    const { events } = await play(
      call,
      { ...result, output: 'Half', preliminary: true },
      { ...result, output: 'Whole' },
    )
    expect(outcomes(events)).toMatchObject([{ ok: true, value: 'Whole' }])
  })

  it('gives a denied call as a failed call, and an input that is not an object as {}', async () => {
    const { events } = await play(
      { ...call, input: 'q' },
      { type: 'tool-output-denied', toolCallId: 'c1' },
      { type: 'start-step' },
    )
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-call', arguments: {} }))
    expect(outcomes(events)).toEqual([{ ok: false, error: 'The call was denied.' }])
  })

  it('fails the turn for an error part', async () => {
    const { result } = await play({ type: 'error', error: 'Down.' })
    expect(result).toMatchObject({ state: 'error', error: 'Down.' })
  })
})

describe('toModelMessages', () => {
  it('maps an image, a failed result and a result of an unknown call', () => {
    expect(
      toModelMessages([
        {
          role: 'user',
          content: [
            { type: 'image', mediaType: 'image/png', data: 'AA' },
            { type: 'tool-result', id: 'c9', result: 'No.', isError: true },
          ],
        },
      ]),
    ).toEqual([
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c9',
            toolName: 'unknown',
            output: { type: 'error-text', value: 'No.' },
          },
        ],
      },
      { role: 'user', content: [{ type: 'file', data: 'AA', mediaType: 'image/png' }] },
    ])
  })

  it('leaves out an assistant message with no text and no call', () => {
    const thinking = { type: 'thinking' as const, text: 'Hm.', signature: 's' }
    expect(toModelMessages([{ role: 'assistant', content: [thinking] }, user('Hi')])).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
    ])
  })

  it('maps text, tool calls and tool results', () => {
    expect(
      toModelMessages([
        user('Hi'),
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Look.' },
            { type: 'tool-call', id: 'c1', name: 'lookup', arguments: { q: 1 } },
          ],
        },
        { role: 'user', content: [{ type: 'tool-result', id: 'c1', result: 'ok' }] },
      ]),
    ).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Look.' },
          { type: 'tool-call', toolCallId: 'c1', toolName: 'lookup', input: { q: 1 } },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'lookup',
            output: { type: 'text', value: 'ok' },
          },
        ],
      },
    ])
  })
})

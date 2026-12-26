// The limits of the parts of a turn: each test takes a branch that the other tests do not take.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JsonObject, ProviderChunk, ProviderMessage } from '@foreman-ts/protocol'
import { FakeProvider } from '@foreman-ts/test-support'
import type {
  Agent,
  AgentEvent,
  AgentTurn,
  ApprovalAnswer,
  ApprovalRequest,
  LoopAgentConfig,
  Provider,
  RunOptions,
  Tool,
  TurnInput,
  TurnResult,
} from '../src/index.ts'
import {
  buildRequest,
  compactHistory,
  decideApproval,
  modelHistory,
  priceOf,
  readLines,
  retryAfterMs,
  runAgentTurn,
  runTurn,
  storedMessage,
  streamHttp,
  transcript,
} from '../src/index.ts'
import { CONTRACT, ScriptedAgent, agentContract, contractScript } from '../src/contract.ts'

const user = (text: string): ProviderMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
})
const input: TurnInput = { turnId: 't1', history: [user('x')] }

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = []
  for await (const item of items) all.push(item)
  return all
}
function resultOf(events: AgentEvent[]): TurnResult {
  const last = events.at(-1)
  if (last?.type !== 'done') throw new Error('the last event is not done')
  return last.result
}

const ask: Tool = {
  name: 'ask',
  description: 'Asks.',
  inputSchema: { type: 'object' },
  approval: { policy: 'ask', rules: [{ argument: 'n', equals: 1, policy: 'ask' }] },
  run: () => 'asked',
}

/** A loop agent and an agent turn, with one call of `ask`. Each one gives the same events. */
const RUNS: [string, (args: JsonObject, options: RunOptions) => AsyncIterable<AgentEvent>][] = [
  [
    'the loop agent',
    (args, options) =>
      runTurn(
        {
          name: 'a',
          model: 'm',
          tools: [ask],
          provider: new FakeProvider([
            FakeProvider.toolCall('ask', args, 'c1'),
            FakeProvider.text('ok'),
          ]),
        },
        input,
        options,
      ),
  ],
  [
    'an agent turn',
    (args, options) =>
      runAgentTurn(input, options, { tools: [ask] }, async function* (turn) {
        yield* turn.toolCall('c1', 'ask', args, { local: true })
        yield* turn.runTools()
      }),
  ],
]

describe.each(RUNS)('the approval of a call in %s', (_name, run) => {
  const decide = async (args: JsonObject, answer: ApprovalAnswer) => {
    const asked: ApprovalRequest[] = []
    const events = await collect(
      run(args, { approve: async request => (asked.push(request), answer) }),
    )
    const denials = events.flatMap(event =>
      event.type === 'machine' && event.event === 'deny' ? [event.args[0]] : [],
    )
    return { asked, denials }
  }

  it('gives the index of the rule, or null for the policy of the tool', async () => {
    const byRule = await decide({ n: 1 }, { approved: true })
    expect(byRule.asked).toEqual([
      { turnId: 't1', toolCall: 'c1', name: 'ask', arguments: { n: 1 }, rule: 0 },
    ])
    expect(byRule.denials).toEqual([])
    expect((await decide({}, { approved: true })).asked[0]?.rule).toBe(null)
  })

  it('gives a short reason for a denial, and `user` for no reason', async () => {
    expect((await decide({}, { approved: false })).denials).toEqual(['user'])
    expect((await decide({}, { approved: false, reason: ' ' })).denials).toEqual(['user'])
    const long = await decide({}, { approved: false, reason: ` ${'x'.repeat(300)}` })
    expect(long.denials).toEqual(['x'.repeat(256)])
  })

  it('keeps the summary of the input in the result', async () => {
    const without = resultOf(await collect(run({}, {})))
    expect(without.summary).toBe(null)
  })
})

describe('runAgentTurn at its limits', () => {
  const play = async (
    body: (turn: AgentTurn) => AsyncIterable<AgentEvent>,
    options: RunOptions = {},
    from: TurnInput = input,
  ) => resultOf(await collect(runAgentTurn(from, options, { tools: [ask] }, body)))

  it('keeps the summary, counts usage with no cache, and takes an error that is a text', async () => {
    const summary = { text: 'before', covers: 0 }
    const result = await play(
      async function* (turn) {
        yield* turn.usage({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3 })
        yield* turn.usage({ inputTokens: 1, outputTokens: 2, cacheWriteTokens: 4 })
        throw 'gone'
      },
      {},
      { ...input, summary },
    )
    expect(result.summary).toEqual(summary)
    expect(result.usage).toEqual({
      inputTokens: 2,
      outputTokens: 4,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
    })
    expect(result.error).toBe('gone')
  })

  it.each([
    ['no properties', {}, []],
    ['null', { properties: null }, []],
    ['a list', { properties: ['a'] }, []],
    ['a text', { properties: 'ab' }, []],
    ['two fields', { properties: { a: {}, b: {} } }, ['a', 'b']],
  ])('gives the fields of a form schema with %s', async (_name, schema, fields) => {
    const seen: string[][] = []
    await play(
      async function* (turn) {
        yield* turn.askForm('f1', 'Fill it.', schema)
      },
      { form: async request => (seen.push(request.fields), { submitted: false }) },
    )
    expect(seen).toEqual([fields])
  })

  it('approves only a call that waits, and runs no tools when no call waits', async () => {
    const approved: boolean[] = []
    let parts: unknown
    const result = await play(
      async function* (turn) {
        parts = yield* turn.runTools()
        approved.push(yield* turn.approveCall('unknown'))
        yield* turn.toolCall('c1', 'remote', {})
        approved.push(yield* turn.approveCall('c1'))
        yield* turn.toolResult('c1', { ok: true, value: 'done' })
        yield* turn.toolCall('c2', 'remote', {}, { defer: true })
        yield* turn.fail('Stop')
        approved.push(yield* turn.approveCall('c2'))
      },
      { approve: async () => ({ approved: true }) },
    )
    expect(parts).toEqual([])
    expect(approved).toEqual([false, false, false])
    expect(result.error).toBe('Stop')
  })

  it('takes a body that has no way to close, on a stop and when the caller leaves', async () => {
    const endless = (turn: AgentTurn): AsyncIterable<AgentEvent> => {
      const first = turn.text('Hi')
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            const value = first.shift()
            return value ? Promise.resolve({ done: false, value }) : new Promise(() => {})
          },
        }),
      }
    }
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 5)
    expect((await play(endless, { signal: controller.signal })).state).toBe('cancelled')
    for await (const event of runAgentTurn(input, {}, {}, endless))
      if (event.type === 'text-delta') break
  })

  it('cancels a turn whose body throws because of the stop', async () => {
    const controller = new AbortController()
    const result = await play(
      async function* (turn) {
        yield* turn.text('Hi')
        controller.abort()
        throw new Error('The connection closed')
      },
      { signal: controller.signal },
    )
    expect(result).toMatchObject({ state: 'cancelled', error: null })
  })
})

describe('runTurn at its limits', () => {
  afterEach(() => void vi.useRealTimers())

  const config = (provider: Provider, extra: Partial<LoopAgentConfig> = {}): LoopAgentConfig => ({
    name: 'a',
    model: 'm',
    provider,
    ...extra,
  })
  const scripted = (script: ProviderChunk[]): Provider => ({
    name: 'scripted',
    async *stream() {
      yield* script
    },
  })
  const noWait = { sleep: async () => {} }

  it('stops after the last retry, and does not try again after some output', async () => {
    const limited = new FakeProvider([
      FakeProvider.error('one', 1),
      FakeProvider.error('two', 1),
      FakeProvider.error('three', 1),
    ])
    const events = await collect(runTurn(config(limited, noWait), input))
    expect(events.filter(event => event.type === 'retry')).toHaveLength(2)
    expect(resultOf(events).error).toBe('three')

    const cut = scripted([
      { type: 'text-delta', text: 'Hi' },
      { type: 'error', message: 'cut', retryAfterMs: 1 },
      { type: 'finish', reason: 'error' },
    ])
    const after = await collect(runTurn(config(cut, noWait), input))
    expect(after.filter(event => event.type === 'retry')).toEqual([])
    expect(resultOf(after).error).toBe('cut')
  })

  it('waits with a timer when the config has no sleep, and a stop ends the wait', async () => {
    vi.useFakeTimers()
    const provider = new FakeProvider([FakeProvider.error('busy', 5), FakeProvider.text('ok')])
    const running = collect(runTurn(config(provider), input))
    await vi.advanceTimersByTimeAsync(999)
    expect(provider.requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(resultOf(await running).state).toBe('done')

    const controller = new AbortController()
    const busy = new FakeProvider([FakeProvider.error('busy', 5)])
    const stopped = collect(runTurn(config(busy), input, { signal: controller.signal }))
    await vi.advanceTimersByTimeAsync(10)
    controller.abort()
    expect(resultOf(await stopped).state).toBe('cancelled')
  })

  it('cancels when the provider ends its stream with no error after a stop', async () => {
    const controller = new AbortController()
    const quiet: Provider = {
      name: 'quiet',
      async *stream() {
        yield { type: 'text-delta', text: 'Hi' }
        controller.abort()
      },
    }
    const events = await collect(runTurn(config(quiet), input, { signal: controller.signal }))
    expect(resultOf(events)).toMatchObject({ state: 'cancelled', messages: [] })
  })

  it('finishes an answer with no content, and adds no message', async () => {
    const events = await collect(
      runTurn(config(scripted([{ type: 'finish', reason: 'stop' }])), input),
    )
    expect(events.map(event => (event.type === 'machine' ? event.event : event.type))).toEqual([
      'stream',
      'finish',
      'done',
    ])
  })
})

describe('the readers of a stream at their limits', () => {
  const body = (text: string) => new Response(text).body ?? new ReadableStream<Uint8Array>()

  it('gives no last line when the text ends with a line end', async () => {
    expect(await collect(readLines(body('a\n')))).toEqual(['a'])
    expect(await collect(readLines(body('a\nb\r')))).toEqual(['a', 'b'])
  })

  it('takes a wait of zero, and no wait that is negative or not a number', () => {
    expect(retryAfterMs(new Headers({ 'retry-after-ms': '0', 'retry-after': '9' }))).toBe(0)
    expect(retryAfterMs(new Headers({ 'retry-after-ms': '-1', 'retry-after': '9' }))).toBe(9000)
    expect(retryAfterMs(new Headers({ 'retry-after-ms': 'x', 'retry-after': '0' }))).toBe(0)
    expect(retryAfterMs(new Headers({ 'retry-after': 'soon' }))).toBe(undefined)
  })

  it('throws an abort of the parser', async () => {
    const abort = Object.assign(new Error('stop'), { name: 'AbortError' })
    const chunks = streamHttp(
      async () => new Response('x'),
      'http://test',
      {},
      () => ({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(abort) }),
      }),
    )
    await expect(collect(chunks)).rejects.toBe(abort)
  })
})

describe('the texts and the tables at their limits', () => {
  it('leaves out a tool message with no call before it, a user message with no text, an image', () => {
    const history = modelHistory(
      [
        { role: 'tool', parts: [{ type: 'tool-result', toolCall: 'a', result: 'x' }] },
        { role: 'user', parts: [{ type: 'text', text: '' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'Hi' }] },
      ],
      () => undefined,
    )
    expect(history).toEqual([{ role: 'assistant', content: [{ type: 'text', text: 'Hi' }] }])
    const image = { type: 'image' as const, mediaType: 'image/png', data: 'AA==' }
    expect(storedMessage({ role: 'user', content: [image] }, id => id).parts).toEqual([])
    expect(transcript([{ role: 'user', content: [image] }])).toBe('User: [image image/png]')
  })

  it('writes an error result, and cuts a long text', () => {
    const messages: ProviderMessage[] = [
      { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(2000) }] },
      { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(2001) }] },
      {
        role: 'user',
        content: [{ type: 'tool-result', id: 'c1', result: 'bad', isError: true }],
      },
    ]
    expect(transcript(messages)).toBe(
      `Assistant: ${'x'.repeat(2000)}\nAssistant: ${'y'.repeat(2000)} [...]\nTool result c1 (error): bad`,
    )
  })

  it('summarizes only above the threshold, keeps half of it, and gives the signal', async () => {
    const ten = 'x'.repeat(40)
    const signals: (AbortSignal | undefined)[] = []
    const summarize = async (from: { signal?: AbortSignal }) => {
      signals.push('signal' in from ? from.signal : undefined)
      return 'short'
    }
    const history = [user(ten), user(ten), user(ten), user(ten)]
    const same = await compactHistory(history, null, { thresholdTokens: 40, summarize })
    expect(same.changed).toBe(false)
    const { signal } = new AbortController()
    const cut = await compactHistory(history, null, { thresholdTokens: 39, summarize }, signal)
    expect(cut.summary).toEqual({ text: 'short', covers: 3 })
    const keep = { thresholdTokens: 39, keepTokens: 20, summarize }
    expect((await compactHistory(history, null, keep)).summary?.covers).toBe(2)
    expect(signals).toEqual([signal, undefined])
  })

  it('keeps the first of two rules with the same strictness', () => {
    const rule = { argument: 'n', equals: 1, policy: 'ask' as const }
    const approval = { policy: 'auto' as const, rules: [rule, rule] }
    expect(decideApproval(approval, { n: 1 })).toEqual({ policy: 'ask', rule: 0 })
  })

  it('leaves out the limits that the input does not set', () => {
    const request = buildRequest({ model: 'm', history: [user('x')] })
    expect(Object.keys(request)).toEqual(['model', 'system', 'messages'])
    const zero = buildRequest({ model: 'm', history: [], maxTokens: 0, temperature: 0 })
    expect(zero).toMatchObject({ maxTokens: 0, temperature: 0 })
  })

  it('takes the longest id in any order, and the first of two with the same length', () => {
    const price = (input: number) => ({ input, output: 0 })
    const table = { 'a-b': price(1), a: price(2), 'b-c': price(3) }
    expect(priceOf('x/a-b-c', table)).toEqual(price(1))
  })
})

describe('agentContract at its limits', () => {
  it('sends the prompt, and the history only in its own scenario', async () => {
    const sent: number[] = []
    for (const scenario of ['text', 'history'] as const) {
      const agent = new ScriptedAgent('scripted', [contractScript(scenario)])
      for (const c of agentContract({ create: () => agent, scenarios: [scenario] })) await c.run()
      sent.push(agent.inputs[0].history.length)
    }
    expect(sent).toEqual([1, CONTRACT.history.length])
  })

  it('fails an agent with no name, and an event that the protocol does not have', async () => {
    const check = async (agent: Agent) => {
      for (const c of agentContract({ create: () => agent, scenarios: ['text'] })) await c.run()
    }
    const nameless = new ScriptedAgent('', [contractScript('text')])
    await expect(check(nameless)).rejects.toThrow('the agent has no name')
    const wrong: Agent = {
      name: 'wrong',
      async *run(from, options) {
        yield { type: 'machine', machine: 'turn', id: from.turnId, event: 'requestTool', args: [] }
        yield* new ScriptedAgent('scripted', [contractScript('text')]).run(from, options)
      },
    }
    await expect(check(wrong)).rejects.toThrow('does not pass the protocol')
  })
})

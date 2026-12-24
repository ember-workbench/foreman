import { describe, expect, it } from 'vitest'
import type { ProviderChunk, ProviderMessage, ProviderRequest } from '@foreman-ts/protocol'
import { checkMachineEvent } from '@foreman-ts/protocol'
import { TurnMachine, TurnStates } from '@foreman-ts/machines'
import { FakeProvider } from '@foreman-ts/test-support'
import type {
  AgentEvent,
  ApprovalRequest,
  LoopAgentConfig,
  Provider,
  Tool,
  TurnResult,
} from '../src/index.ts'
import {
  Budget,
  DATA_NOTE,
  LoopAgent,
  MemoryOutputStore,
  TurnRunner,
  runTurn,
} from '../src/index.ts'

const user = (text: string): ProviderMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
})

const echo: Tool = {
  name: 'echo',
  description: 'Gives back the text.',
  inputSchema: { type: 'object' },
  run: args => `echo: ${String(args.text)}`,
}
const remove: Tool = {
  name: 'remove',
  description: 'Removes a file.',
  inputSchema: { type: 'object' },
  approval: { policy: 'ask', rules: [{ argument: 'path', prefix: '/etc/', policy: 'deny' }] },
  run: args => `removed ${String(args.path)}`,
}

async function collect(
  events: AsyncIterable<AgentEvent>,
): Promise<{ events: AgentEvent[]; result: TurnResult }> {
  const all: AgentEvent[] = []
  for await (const event of events) all.push(event)
  const last = all.at(-1)
  if (last?.type !== 'done') throw new Error('the last event is not done')
  return { events: all, result: last.result }
}

/** The machine events, as `machine id event(args)`, to read the order of the transitions. */
const transitions = (events: AgentEvent[]) =>
  events.flatMap(event =>
    event.type === 'machine'
      ? [`${event.machine} ${event.id} ${event.event}(${event.args.join(',')})`]
      : [],
  )

const config = (provider: Provider, extra: Partial<LoopAgentConfig> = {}): LoopAgentConfig => ({
  name: 'helper',
  provider,
  model: 'test-model',
  instructions: 'You help.',
  tools: [echo, remove],
  ...extra,
})

describe('runTurn', () => {
  it('streams a text answer and finishes the turn', async () => {
    const provider = new FakeProvider([
      FakeProvider.text('Hello there', { usage: { inputTokens: 10, outputTokens: 2 } }),
    ])
    const { events, result } = await collect(
      runTurn(config(provider), { turnId: 't1', history: [user('Hi')] }),
    )
    expect(transitions(events)).toEqual(['turn t1 stream()', 'turn t1 finish()'])
    expect(events.filter(event => event.type === 'text-delta')).toEqual([
      { type: 'text-delta', message: 't1-m1', text: 'Hello' },
      { type: 'text-delta', message: 't1-m1', text: ' there' },
    ])
    expect(result).toMatchObject({
      state: 'done',
      finishReason: 'stop',
      error: null,
      steps: 1,
      usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      messages: [
        {
          id: 't1-m1',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Hello there' }] },
        },
      ],
    })
    const request = provider.requests[0]
    expect(request.model).toBe('test-model')
    expect(request.system?.[0].text).toBe(`You help.\n\n${DATA_NOTE}`)
    expect(request.tools?.map(tool => tool.name)).toEqual(['echo', 'remove'])
    expect(request.messages).toEqual([{ ...user('Hi'), cache: true }])
  })

  it('keeps each thinking block first in the assistant message, for the next request', async () => {
    const provider = new FakeProvider([
      [
        { type: 'thinking-delta', text: 'First ' },
        { type: 'thinking-delta', text: 'idea.' },
        { type: 'thinking-signature', signature: 'sig-1' },
        { type: 'thinking-delta', text: 'Second idea.' },
        { type: 'thinking-signature', signature: 'sig-2' },
        { type: 'text-delta', text: 'I will echo.' },
        { type: 'tool-call', id: 'c1', name: 'echo', arguments: { text: 'a' } },
        { type: 'finish', reason: 'tool-use' },
      ],
      FakeProvider.text('Done'),
    ])
    const { result } = await collect(
      runTurn(config(provider), { turnId: 't1', history: [user('Hi')] }),
    )
    const assistant: ProviderMessage = {
      role: 'assistant',
      content: [
        { type: 'thinking', text: 'First idea.', signature: 'sig-1' },
        { type: 'thinking', text: 'Second idea.', signature: 'sig-2' },
        { type: 'text', text: 'I will echo.' },
        { type: 'tool-call', id: 'c1', name: 'echo', arguments: { text: 'a' } },
      ],
    }
    expect(result.messages[0]?.message).toEqual(assistant)
    expect(provider.requests[1]?.messages[1]).toEqual(assistant)
  })

  it('sends only machine events that the protocol accepts', async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall('echo', { text: 'a' }, 'c1'),
      FakeProvider.text('Done'),
    ])
    const { events } = await collect(
      runTurn(config(provider), { turnId: 't1', history: [user('Hi')] }),
    )
    for (const event of events)
      if (event.type === 'machine')
        expect(checkMachineEvent(event.machine, event.event, event.args)).toBeNull()
  })

  it('runs an auto tool call, gives the result to the model, and continues', async () => {
    const provider = new FakeProvider([
      [
        { type: 'text-delta', text: 'Let me check.' },
        { type: 'tool-call', id: 'c1', name: 'echo', arguments: { text: 'a' } },
        { type: 'tool-call', id: 'c2', name: 'echo', arguments: { text: 'b' } },
        { type: 'finish', reason: 'tool-use' },
      ],
      FakeProvider.text('Both done.'),
    ])
    const runner = new TurnRunner(config(provider), { turnId: 't1', history: [user('Hi')] })
    const { events, result } = await collect(runner.run())
    expect(transitions(events)).toEqual([
      'turn t1 stream()',
      'turn t1 requestTool(c1)',
      'turn t1 requestTool(c2)',
      'tool-call c1 run()',
      'tool-call c2 run()',
      'tool-call c1 succeed()',
      'turn t1 receiveToolResult(c1)',
      'tool-call c2 succeed()',
      'turn t1 receiveToolResult(c2)',
      'turn t1 finish()',
    ])
    expect(runner.turn.matches(TurnStates.Done)).toBe(true)
    expect(runner.toolCalls.get('c1')?.state.value).toBe('succeeded')
    expect(events.filter(event => event.type === 'tool-result')).toEqual([
      {
        type: 'tool-result',
        toolCall: 'c1',
        outcome: { ok: true, value: 'echo: a', text: 'echo: a', trimmed: false, handle: null },
      },
      {
        type: 'tool-result',
        toolCall: 'c2',
        outcome: { ok: true, value: 'echo: b', text: 'echo: b', trimmed: false, handle: null },
      },
    ])
    expect(provider.requests[1].messages).toEqual([
      user('Hi'),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me check.' },
          { type: 'tool-call', id: 'c1', name: 'echo', arguments: { text: 'a' } },
          { type: 'tool-call', id: 'c2', name: 'echo', arguments: { text: 'b' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool-result', id: 'c1', result: 'echo: a' },
          { type: 'tool-result', id: 'c2', result: 'echo: b' },
        ],
        cache: true,
      },
    ])
    expect(result.messages.map(entry => entry.id)).toEqual(['t1-m1', 't1-m2', 't1-m3'])
    expect(result.steps).toBe(2)
  })

  it('asks a person for an ask call, and runs it when the person approves', async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall('remove', { path: '/tmp/a' }, 'c1'),
      FakeProvider.text('Removed.'),
    ])
    const asked: ApprovalRequest[] = []
    const { events, result } = await collect(
      runTurn(
        config(provider),
        { turnId: 't1', history: [user('Remove it')] },
        {
          approve: async request => {
            asked.push(request)
            return { approved: true }
          },
        },
      ),
    )
    expect(asked).toEqual([
      { turnId: 't1', toolCall: 'c1', name: 'remove', arguments: { path: '/tmp/a' }, rule: null },
    ])
    expect(transitions(events)).toEqual([
      'turn t1 stream()',
      'turn t1 requestTool(c1)',
      'tool-call c1 requestApproval()',
      'turn t1 requestHuman(approval)',
      'turn t1 answerHuman()',
      'tool-call c1 approve()',
      'tool-call c1 succeed()',
      'turn t1 receiveToolResult(c1)',
      'turn t1 finish()',
    ])
    expect(events.find(event => event.type === 'approval')).toEqual({
      type: 'approval',
      request: asked[0],
    })
    expect(result.state).toBe('done')
  })

  it('gives a denial to the model when the person denies the call', async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall('remove', { path: '/tmp/a' }, 'c1'),
      FakeProvider.text('I did not remove it.'),
    ])
    const { events } = await collect(
      runTurn(
        config(provider),
        { turnId: 't1', history: [user('Remove it')] },
        { approve: async () => ({ approved: false, reason: 'not-now' }) },
      ),
    )
    expect(transitions(events)).toContain('tool-call c1 deny(not-now)')
    expect(provider.requests[1].messages[2].content).toEqual([
      {
        type: 'tool-result',
        id: 'c1',
        result: 'The user denied this call (not-now).',
        isError: true,
      },
    ])
  })

  it('denies a call when an argument rule denies it, and when nobody can approve it', async () => {
    const provider = new FakeProvider([
      [
        { type: 'tool-call', id: 'c1', name: 'remove', arguments: { path: '/etc/passwd' } },
        { type: 'tool-call', id: 'c2', name: 'remove', arguments: { path: '/tmp/a' } },
        { type: 'finish', reason: 'tool-use' },
      ],
      FakeProvider.text('No.'),
    ])
    const { events } = await collect(
      runTurn(config(provider), { turnId: 't1', history: [user('x')] }),
    )
    expect(transitions(events)).toEqual([
      'turn t1 stream()',
      'turn t1 requestTool(c1)',
      'turn t1 requestTool(c2)',
      'tool-call c1 deny(policy)',
      'tool-call c2 deny(no-approver)',
      'turn t1 receiveToolResult(c1)',
      'turn t1 receiveToolResult(c2)',
      'turn t1 finish()',
    ])
    expect(provider.requests[1].messages[2].content).toEqual([
      { type: 'tool-result', id: 'c1', result: 'The policy denies this call.', isError: true },
      {
        type: 'tool-result',
        id: 'c2',
        result: 'This call needs an approval, and nobody can approve it.',
        isError: true,
      },
    ])
  })

  it('fails the tool call when the tool fails, and the model gets the error', async () => {
    const broken: Tool = {
      ...echo,
      name: 'broken',
      run: () => Promise.reject(new Error('Disk full')),
    }
    const provider = new FakeProvider([
      FakeProvider.toolCall('broken', {}, 'c1'),
      FakeProvider.text('Sorry.'),
    ])
    const { events } = await collect(
      runTurn(config(provider, { tools: [broken] }), { turnId: 't1', history: [user('x')] }),
    )
    expect(transitions(events)).toContain('tool-call c1 fail(Disk full)')
    expect(provider.requests[1].messages[2].content).toEqual([
      { type: 'tool-result', id: 'c1', result: 'Disk full', isError: true },
    ])
  })

  it('trims a long tool output and gives the handle', async () => {
    const big: Tool = { ...echo, name: 'big', run: () => 'y'.repeat(50) }
    const provider = new FakeProvider([
      FakeProvider.toolCall('big', {}, 'c1'),
      FakeProvider.text('Ok.'),
    ])
    const { events } = await collect(
      runTurn(
        config(provider, { tools: [big], trim: { limit: 10, store: new MemoryOutputStore() } }),
        {
          turnId: 't1',
          history: [user('x')],
        },
      ),
    )
    expect(events.find(event => event.type === 'tool-result')).toMatchObject({
      outcome: { ok: true, trimmed: true, handle: 'out-1', value: 'y'.repeat(50) },
    })
    const part = provider.requests[1].messages[2].content[0]
    expect(
      part.type === 'tool-result' && part.result.startsWith(`${'y'.repeat(10)}\n[Trimmed:`),
    ).toBe(true)
    expect(provider.requests[0].tools?.map(tool => tool.name)).toEqual(['big', 'fetch_output'])
  })

  it('stops with an error when a budget reaches its limit of steps', async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall('echo', {}, 'c1'),
      FakeProvider.toolCall('echo', {}, 'c2'),
      FakeProvider.text('never'),
    ])
    const budget = new Budget({ maxSteps: 2 })
    const { events, result } = await collect(
      runTurn(config(provider, { budgets: [budget] }), { turnId: 't1', history: [user('x')] }),
    )
    expect(transitions(events).at(-1)).toBe('turn t1 fail(The budget is exceeded: maxSteps.)')
    expect(result).toMatchObject({
      state: 'error',
      error: 'The budget is exceeded: maxSteps.',
      steps: 2,
    })
    expect(budget.used.steps).toBe(2)
    expect(provider.remaining).toBe(1)
  })

  it('adds the usage and the cost to each budget', async () => {
    const provider = new FakeProvider([
      [
        { type: 'text-delta', text: 'Hi' },
        { type: 'usage', inputTokens: 1000, outputTokens: 100, cacheReadTokens: 400 },
        { type: 'finish', reason: 'stop' },
      ],
    ])
    const session = new Budget({ maxCostUsd: 1 })
    const userBudget = new Budget({ scope: 'user' })
    const { events, result } = await collect(
      runTurn(
        config(provider, {
          budgets: [session, userBudget],
          price: { input: 1, output: 10, cacheRead: 0.1 },
        }),
        { turnId: 't1', history: [user('x')] },
      ),
    )
    const cost = (600 * 1 + 400 * 0.1 + 100 * 10) / 1e6
    expect(events.find(event => event.type === 'usage')).toEqual({
      type: 'usage',
      usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 400 },
      costUsd: cost,
    })
    expect(result.costUsd).toBeCloseTo(cost, 12)
    expect(session.used.costUsd).toBeCloseTo(cost, 12)
    expect(userBudget.used).toMatchObject({ inputTokens: 1000, cacheReadTokens: 400, steps: 1 })
  })

  it('waits and tries again when the provider is rate limited before the first token', async () => {
    const provider = new FakeProvider([
      FakeProvider.error('HTTP 429: slow down', 1500),
      FakeProvider.error('HTTP 529: overloaded', 0),
      FakeProvider.text('Ok'),
    ])
    const waits: number[] = []
    const { events, result } = await collect(
      runTurn(
        config(provider, {
          retry: { maxRetries: 2, baseDelayMs: 100, maxDelayMs: 10_000 },
          sleep: async ms => {
            waits.push(ms)
          },
        }),
        { turnId: 't1', history: [user('x')] },
      ),
    )
    expect(waits).toEqual([1500, 200])
    expect(events.filter(event => event.type === 'retry')).toEqual([
      { type: 'retry', attempt: 1, waitMs: 1500, message: 'HTTP 429: slow down' },
      { type: 'retry', attempt: 2, waitMs: 200, message: 'HTTP 529: overloaded' },
    ])
    expect(result.state).toBe('done')
    expect(result.steps).toBe(1)
  })

  it('fails the turn on an error that it cannot try again', async () => {
    const provider = new FakeProvider([FakeProvider.error('HTTP 401: bad key')])
    const { events, result } = await collect(
      runTurn(config(provider), { turnId: 't1', history: [user('x')] }),
    )
    expect(transitions(events)).toEqual(['turn t1 fail(HTTP 401: bad key)'])
    expect(result).toMatchObject({
      state: 'error',
      error: 'HTTP 401: bad key',
      finishReason: 'error',
    })
  })

  it('cancels the turn and its tool calls when the signal aborts during an approval', async () => {
    const provider = new FakeProvider([FakeProvider.toolCall('remove', { path: '/tmp/a' }, 'c1')])
    const controller = new AbortController()
    const { events, result } = await collect(
      runTurn(
        config(provider),
        { turnId: 't1', history: [user('x')] },
        {
          signal: controller.signal,
          approve: () => {
            controller.abort()
            return new Promise(() => {})
          },
        },
      ),
    )
    expect(transitions(events).slice(-2)).toEqual(['tool-call c1 cancel()', 'turn t1 cancel()'])
    expect(result.state).toBe('cancelled')
  })

  it('fails the turn when the time limit of a budget passes', async () => {
    const hanging: Provider = {
      name: 'hanging',
      async *stream(_request: ProviderRequest, options = {}): AsyncGenerator<ProviderChunk> {
        yield { type: 'text-delta', text: 'Thinking' }
        await new Promise((_resolve, reject) =>
          options.signal?.addEventListener('abort', () => reject(options.signal?.reason)),
        )
      },
    }
    const { events, result } = await collect(
      runTurn(config(hanging, { budgets: [new Budget({ timeoutMs: 5 })] }), {
        turnId: 't1',
        history: [user('x')],
      }),
    )
    expect(transitions(events)).toEqual(['turn t1 stream()', 'turn t1 fail(The turn timed out.)'])
    expect(result.state).toBe('error')
  })

  it('does not time out at once with a limit that is longer than a timer can wait', async () => {
    const slow: Provider = {
      name: 'slow',
      async *stream(): AsyncGenerator<ProviderChunk> {
        await new Promise(resolve => setTimeout(resolve, 20))
        yield { type: 'text-delta', text: 'Hi' }
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const month = 30 * 24 * 60 * 60 * 1000
    const { result } = await collect(
      runTurn(config(slow, { budgets: [new Budget({ timeoutMs: month })] }), {
        turnId: 't1',
        history: [user('x')],
      }),
    )
    expect(result).toMatchObject({ state: 'done', error: null })
  })

  it('uses the turn machine of the caller', async () => {
    const turn = new TurnMachine()
    const provider = new FakeProvider([FakeProvider.text('Hi')])
    await collect(runTurn(config(provider), { turnId: 't1', history: [user('x')] }, { turn }))
    expect(turn.matches(TurnStates.Done)).toBe(true)
  })

  it('makes a rolling summary before the first step when the thread is long', async () => {
    const provider = new FakeProvider([FakeProvider.text('Ok')])
    const history = [
      user('a'.repeat(400)),
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'b'.repeat(400) }] },
      user('Now?'),
    ]
    const { events, result } = await collect(
      runTurn(
        config(provider, {
          summary: {
            thresholdTokens: 100,
            keepTokens: 10,
            summarize: async () => 'They said a and b.',
          },
        }),
        { turnId: 't1', history },
      ),
    )
    const summary = { text: 'They said a and b.', covers: 2 }
    expect(events.find(event => event.type === 'summary')).toEqual({ type: 'summary', summary })
    expect(result.summary).toEqual(summary)
    const request = provider.requests[0]
    expect(request.system?.at(-1)?.text).toBe(
      '# Summary of the earlier conversation\n\nThey said a and b.',
    )
    expect(request.messages).toEqual([{ ...user('Now?'), cache: true }])
  })

  it('uses the summary that it gets, with the messages after it', async () => {
    const provider = new FakeProvider([FakeProvider.text('Ok')])
    await collect(
      runTurn(config(provider), {
        turnId: 't1',
        history: [user('old'), user('new')],
        summary: { text: 'Old talk.', covers: 1 },
      }),
    )
    expect(provider.requests[0].messages).toEqual([{ ...user('new'), cache: true }])
  })
})

describe('LoopAgent', () => {
  it('is an Agent that runs turns with the loop', async () => {
    const provider = new FakeProvider([FakeProvider.text('Hi')])
    const agent = new LoopAgent(config(provider))
    expect(agent.name).toBe('helper')
    const { result } = await collect(agent.run({ turnId: 't9', history: [user('x')] }))
    expect(result.state).toBe('done')
  })
})

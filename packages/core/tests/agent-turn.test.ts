import { describe, expect, it } from 'vitest'
import type { ProviderMessage } from '@foreman-ts/protocol'
import { checkMachineEvent } from '@foreman-ts/protocol'
import { TurnMachine } from '@foreman-ts/machines'
import type { AgentEvent, AgentTurn, FormRequest, Tool, TurnResult } from '../src/index.ts'
import { runAgentTurn } from '../src/index.ts'

const input = {
  turnId: 't1',
  history: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] as ProviderMessage[],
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

const transitions = (events: AgentEvent[]) =>
  events.flatMap(event =>
    event.type === 'machine'
      ? [`${event.machine} ${event.id} ${event.event}(${event.args.join(',')})`]
      : [],
  )

const lookup: Tool = {
  name: 'lookup',
  description: 'Finds a fact.',
  inputSchema: { type: 'object' },
  run: args => `found ${String(args.query)}`,
}

describe('runAgentTurn', () => {
  it('streams text, adds the message and finishes the turn', async () => {
    const turn = new TurnMachine()
    const { events, result } = await collect(
      runAgentTurn(input, { turn }, {}, async function* (t: AgentTurn) {
        yield* t.text('Hello')
        yield* t.text(' there.')
        yield* t.usage({ inputTokens: 3, outputTokens: 2 })
      }),
    )
    expect(transitions(events)).toEqual(['turn t1 stream()', 'turn t1 finish()'])
    expect(events.filter(e => e.type === 'text-delta')).toEqual([
      { type: 'text-delta', message: 't1-m1', text: 'Hello' },
      { type: 'text-delta', message: 't1-m1', text: ' there.' },
    ])
    expect(turn.state.value).toBe('done')
    expect(result.state).toBe('done')
    expect(result.finishReason).toBe('stop')
    expect(result.steps).toBe(1)
    expect(result.usage).toEqual({
      inputTokens: 3,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
    expect(result.messages).toEqual([
      {
        id: 't1-m1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Hello there.' }] },
      },
    ])
  })

  it('takes a cost that the agent reports, or the price', async () => {
    const reported = await collect(
      runAgentTurn(input, {}, {}, async function* (t) {
        yield* t.usage({ inputTokens: 1, outputTokens: 1 }, 0.25)
      }),
    )
    expect(reported.result.costUsd).toBe(0.25)
    const priced = await collect(
      runAgentTurn(input, {}, { price: { input: 1_000_000, output: 0 } }, async function* (t) {
        yield* t.usage({ inputTokens: 2, outputTokens: 1 })
      }),
    )
    expect(priced.result.costUsd).toBe(2)
  })

  it('finishes a turn with no output', async () => {
    const { events, result } = await collect(
      runAgentTurn(input, {}, {}, async function* () {
        yield* []
      }),
    )
    expect(transitions(events)).toEqual(['turn t1 stream()', 'turn t1 finish()'])
    expect(result.messages).toEqual([])
  })

  it('reports a call that the remote agent runs, with its result', async () => {
    const { events, result } = await collect(
      runAgentTurn(input, {}, {}, async function* (t) {
        yield* t.text('Let me look.')
        yield* t.toolCall('c1', 'search', { q: 'x' })
        yield* t.toolResult('c1', { ok: true, value: { hits: 1 } })
        yield* t.text('Found it.')
      }),
    )
    expect(transitions(events)).toEqual([
      'turn t1 stream()',
      'turn t1 requestTool(c1)',
      'tool-call c1 run()',
      'tool-call c1 succeed()',
      'turn t1 receiveToolResult(c1)',
      'turn t1 finish()',
    ])
    const types = events.map(e => e.type)
    expect(types.indexOf('tool-call')).toBeLessThan(types.indexOf('machine', 2))
    expect(events.find(e => e.type === 'tool-result')).toEqual({
      type: 'tool-result',
      toolCall: 'c1',
      outcome: { ok: true, value: { hits: 1 }, text: '{"hits":1}', trimmed: false, handle: null },
    })
    expect(events.filter(e => e.type === 'text-delta').map(e => e.message)).toEqual([
      't1-m1',
      't1-m3',
    ])
    expect(result.messages).toEqual([
      {
        id: 't1-m1',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Let me look.' },
            { type: 'tool-call', id: 'c1', name: 'search', arguments: { q: 'x' } },
          ],
        },
      },
      {
        id: 't1-m2',
        message: {
          role: 'user',
          content: [{ type: 'tool-result', id: 'c1', result: '{"hits":1}' }],
        },
      },
      {
        id: 't1-m3',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Found it.' }] },
      },
    ])
    expect(result.steps).toBe(2)
  })

  it('gives a failed remote call to the tool-call machine', async () => {
    const { events } = await collect(
      runAgentTurn(input, {}, {}, async function* (t) {
        yield* t.toolCall('c1', 'search', {})
        yield* t.toolResult('c1', { ok: false, error: 'No index.' })
      }),
    )
    expect(transitions(events)).toContain('tool-call c1 fail(No index.)')
  })

  it('runs local tools with the approval policy', async () => {
    const ask: Tool = { ...lookup, name: 'remove', approval: 'ask' }
    const asked: string[] = []
    const { events, result } = await collect(
      runAgentTurn(
        input,
        {
          approve: async request => {
            asked.push(request.name)
            return { approved: false, reason: 'not-now' }
          },
        },
        { tools: [lookup, ask] },
        async function* (t) {
          expect(t.isLocalTool('lookup')).toBe(true)
          expect(t.isLocalTool('other')).toBe(false)
          expect(t.definitions.map(d => d.name)).toEqual(['lookup', 'remove'])
          yield* t.toolCall('c1', 'lookup', { query: 'a' }, { local: true })
          yield* t.toolCall('c2', 'remove', {}, { local: true })
          const parts = yield* t.runTools()
          expect(parts).toEqual([
            { type: 'tool-result', id: 'c1', result: 'found a' },
            {
              type: 'tool-result',
              id: 'c2',
              result: 'The user denied this call (not-now).',
              isError: true,
            },
          ])
          yield* t.text('Done.')
        },
      ),
    )
    expect(asked).toEqual(['remove'])
    expect(transitions(events)).toEqual([
      'turn t1 stream()',
      'turn t1 requestTool(c1)',
      'turn t1 requestTool(c2)',
      'tool-call c1 run()',
      'tool-call c2 requestApproval()',
      'turn t1 requestHuman(approval)',
      'turn t1 answerHuman()',
      'tool-call c2 deny(not-now)',
      'tool-call c1 succeed()',
      'turn t1 receiveToolResult(c1)',
      'turn t1 receiveToolResult(c2)',
      'turn t1 finish()',
    ])
    expect(result.state).toBe('done')
  })

  it('asks for an approval of a remote call, then runs it', async () => {
    const { events, result } = await collect(
      runAgentTurn(input, { approve: async () => ({ approved: true }) }, {}, async function* (t) {
        yield* t.toolCall('c1', 'edit', { path: 'a' }, { defer: true })
        const approved = yield* t.approveCall('c1')
        expect(approved).toBe(true)
        yield* t.startCall('c1')
        yield* t.toolResult('c1', { ok: true, value: 'edited' })
        yield* t.text('Done.')
      }),
    )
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
    expect(events.find(e => e.type === 'approval')).toMatchObject({
      request: { toolCall: 'c1', name: 'edit', arguments: { path: 'a' } },
    })
    expect(result.state).toBe('done')
  })

  it('ends a denied remote call with an error result', async () => {
    const { events } = await collect(
      runAgentTurn(input, {}, {}, async function* (t) {
        yield* t.toolCall('c1', 'edit', {}, { defer: true })
        const approved = yield* t.approveCall('c1')
        expect(approved).toBe(false)
        yield* t.toolResult('c1', { ok: false, error: 'late' })
      }),
    )
    expect(transitions(events)).toEqual([
      'turn t1 stream()',
      'turn t1 requestTool(c1)',
      'tool-call c1 deny(no-approver)',
      'turn t1 receiveToolResult(c1)',
      'turn t1 finish()',
    ])
    expect(events.find(e => e.type === 'tool-result')).toMatchObject({
      outcome: { ok: false, error: 'This call needs an approval, and nobody can approve it.' },
    })
  })

  const citySchema = {
    type: 'object',
    properties: { city: { type: 'string' }, days: { type: 'integer' } },
    required: ['city'],
  }

  it('asks a person to fill a form, and gives the values', async () => {
    const asked: FormRequest[] = []
    const { events, result } = await collect(
      runAgentTurn(
        input,
        {
          form: async request => {
            asked.push(request)
            return { submitted: true, values: { city: 'Paris' } }
          },
        },
        {},
        async function* (t) {
          yield* t.text('I need a city.')
          const answer = yield* t.askForm('f1', 'Which city?', citySchema)
          expect(answer).toEqual({ submitted: true, values: { city: 'Paris' } })
          yield* t.text(' Thanks.')
        },
      ),
    )
    expect(transitions(events)).toEqual([
      'turn t1 stream()',
      'turn t1 requestHuman(form)',
      'turn t1 answerHuman()',
      'turn t1 finish()',
    ])
    for (const event of events)
      if (event.type === 'machine')
        expect(checkMachineEvent(event.machine, event.event, event.args)).toBeNull()
    expect(asked).toEqual([
      {
        turnId: 't1',
        id: 'f1',
        prompt: 'Which city?',
        fields: ['city', 'days'],
        schema: citySchema,
      },
    ])
    expect(events.find(e => e.type === 'form')).toEqual({ type: 'form', request: asked[0] })
    expect(result.state).toBe('done')
  })

  it('gives no values when nobody can fill the form', async () => {
    const { events, result } = await collect(
      runAgentTurn(input, {}, {}, async function* (t) {
        const answer = yield* t.askForm('f1', 'Which city?', citySchema)
        expect(answer).toEqual({ submitted: false })
        yield* t.text('No city.')
      }),
    )
    expect(result.state).toBe('done')
    expect(transitions(events)).not.toContain('turn t1 requestHuman(form)')
  })

  it('cancels the turn when it stops while a form waits', async () => {
    const controller = new AbortController()
    const { result } = await collect(
      runAgentTurn(
        input,
        { signal: controller.signal, form: () => new Promise(() => controller.abort()) },
        {},
        async function* (t) {
          yield* t.askForm('f1', 'Which city?', citySchema)
        },
      ),
    )
    expect(result.state).toBe('cancelled')
  })

  it('runs a deferred call when its result comes', async () => {
    const { events } = await collect(
      runAgentTurn(input, {}, {}, async function* (t) {
        yield* t.toolCall('c1', 'read', {}, { defer: true })
        yield* t.toolResult('c1', { ok: true, value: 'x' })
      }),
    )
    expect(transitions(events)).toContain('tool-call c1 run()')
  })

  it('fails the turn when the body throws', async () => {
    const turn = new TurnMachine()
    const { events, result } = await collect(
      runAgentTurn(input, { turn }, {}, async function* (t) {
        yield* t.toolCall('c1', 'search', {})
        throw new Error('The remote agent failed.')
      }),
    )
    expect(transitions(events)).toEqual([
      'turn t1 stream()',
      'turn t1 requestTool(c1)',
      'tool-call c1 run()',
      'tool-call c1 cancel()',
      'turn t1 fail(The remote agent failed.)',
    ])
    expect(result).toMatchObject({
      state: 'error',
      finishReason: 'error',
      error: 'The remote agent failed.',
    })
    expect(turn.state.value).toBe('error')
  })

  it('fails the turn when the body calls fail', async () => {
    const { result } = await collect(
      runAgentTurn(input, {}, {}, async function* (t) {
        yield* t.text('Part')
        yield* t.fail('Out of credits.')
      }),
    )
    expect(result).toMatchObject({ state: 'error', error: 'Out of credits.' })
    expect(result.messages).toHaveLength(1)
  })

  it('cancels the turn when the signal aborts, also when the body waits', async () => {
    const controller = new AbortController()
    const turn = new TurnMachine()
    const events: AgentEvent[] = []
    for await (const event of runAgentTurn(
      input,
      { signal: controller.signal, turn },
      {},
      async function* (t) {
        yield* t.text('Hel')
        await new Promise(() => {})
      },
    )) {
      events.push(event)
      if (event.type === 'text-delta') controller.abort()
    }
    expect(transitions(events)).toEqual(['turn t1 stream()', 'turn t1 cancel()'])
    const last = events.at(-1)
    expect(last?.type === 'done' && last.result.finishReason).toBe('cancelled')
    expect(turn.state.value).toBe('cancelled')
  })

  it('closes the body when the caller stops reading', async () => {
    let closed = false
    for await (const event of runAgentTurn(input, {}, {}, async function* (t) {
      try {
        yield* t.text('One')
        yield* t.text('Two')
      } finally {
        closed = true
      }
    })) {
      if (event.type === 'text-delta') break
    }
    expect(closed).toBe(true)
  })

  it('adds no call to the messages after the stop, because it has no event', async () => {
    const controller = new AbortController()
    const { signal } = controller
    const events: AgentEvent[] = []
    for await (const event of runAgentTurn(input, { signal }, {}, async function* (t) {
      yield* t.text('One')
      await Promise.resolve()
      yield* t.toolCall('c1', 'look', {})
    })) {
      events.push(event)
      if (event.type === 'text-delta') controller.abort()
    }
    expect(events.filter(event => event.type === 'message')).toEqual([
      {
        type: 'message',
        id: 't1-m1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'One' }] },
      },
    ])
    expect(transitions(events)).toEqual(['turn t1 stream()', 'turn t1 cancel()'])
  })

  it('gives the body a signal that aborts with the caller', async () => {
    const controller = new AbortController()
    let inner: AbortSignal | undefined
    const run = runAgentTurn(input, { signal: controller.signal }, {}, async function* (t) {
      inner = t.signal
      yield* t.text('x')
    })
    await run.next()
    controller.abort()
    expect(inner?.aborted).toBe(true)
    await collect(run).catch(() => undefined)
  })

  it('cancels at once when the signal aborted before the run', async () => {
    const controller = new AbortController()
    controller.abort()
    let ran = false
    const { result } = await collect(
      runAgentTurn(input, { signal: controller.signal }, {}, async function* (t) {
        ran = true
        yield* t.text('x')
      }),
    )
    expect(ran).toBe(false)
    expect(result.state).toBe('cancelled')
  })

  it('sends only valid machine events', async () => {
    const { events } = await collect(
      runAgentTurn(input, {}, { tools: [lookup] }, async function* (t) {
        yield* t.toolCall('c1', 'lookup', { query: 'a' }, { local: true })
        yield* t.runTools()
        yield* t.text('ok')
      }),
    )
    for (const event of events)
      if (event.type === 'machine')
        expect(checkMachineEvent(event.machine, event.event, event.args)).toBeNull()
  })
})

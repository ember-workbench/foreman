import { describe, expect, it } from 'vitest'
import type { ProviderChunk } from '@foreman-ts/protocol'
import { FakeProvider } from '@foreman-ts/test-support'
import type { Agent, AgentEvent, RunOptions, TurnInput } from '../src/index.ts'
import { LoopAgent, runAgentTurn } from '../src/index.ts'
import type { ContractContext } from '../src/contract.ts'
import { CONTRACT, ScriptedAgent, agentContract, contractScript } from '../src/contract.ts'

/** The answers of the model for each scenario, for the loop agent. */
function loopScript(context: ContractContext): (ProviderChunk[] | (() => ProviderChunk[]))[] {
  switch (context.scenario) {
    case 'text':
      return [FakeProvider.text(CONTRACT.text)]
    case 'history':
      return [FakeProvider.text(CONTRACT.historyText)]
    case 'tool':
      return [
        FakeProvider.toolCall(CONTRACT.toolName, CONTRACT.toolArguments, 'call-1'),
        FakeProvider.text(CONTRACT.toolText),
      ]
    case 'approval':
      return [
        FakeProvider.toolCall(CONTRACT.toolName, CONTRACT.toolArguments, 'call-1'),
        FakeProvider.text(CONTRACT.deniedText),
      ]
    case 'error':
      return [FakeProvider.error(CONTRACT.error)]
    case 'cancel':
      return [[{ type: 'text-delta', text: 'Wait' }]]
  }
}

/** A provider that hangs after its chunks until the signal aborts (the cancel scenario). */
function loopAgent(context: ContractContext): Agent {
  const fake = new FakeProvider(loopScript(context))
  return new LoopAgent({
    name: 'loop',
    model: 'fake',
    tools: context.tools,
    provider: {
      name: 'fake',
      async *stream(request, options = {}) {
        yield* fake.stream(request, options)
        if (context.scenario === 'cancel')
          await new Promise((_resolve, reject) =>
            options.signal?.addEventListener('abort', () => reject(options.signal?.reason)),
          )
      },
    },
  })
}

describe('agentContract', () => {
  describe('LoopAgent with FakeProvider', () => {
    for (const c of agentContract({
      create: loopAgent,
      scenarios: ['text', 'history', 'tool', 'error', 'cancel', 'approval'],
    }))
      it(c.name, c.run)
  })

  describe('ScriptedAgent', () => {
    for (const c of agentContract({
      create: context => {
        const agent = new ScriptedAgent('scripted', [contractScript(context.scenario)], {
          tools: context.tools,
        })
        return { agent, received: () => agent.received }
      },
      scenarios: ['text', 'history', 'tool', 'error', 'cancel', 'approval'],
    }))
      it(c.name, c.run)
  })

  describe('ScriptedAgent steps with unusual keys', () => {
    const play = async (step: object, abortAfterMs?: number) => {
      const agent = new ScriptedAgent('scripted', [[step as never]])
      const controller = new AbortController()
      const events: AgentEvent[] = []
      let finished = false
      const running = (async () => {
        for await (const event of agent.run(
          { turnId: 't1', history: [] },
          { signal: controller.signal },
        ))
          events.push(event)
        finished = true
      })()
      if (abortAfterMs !== undefined) {
        await new Promise(resolve => setTimeout(resolve, abortAfterMs))
        const before = finished
        controller.abort()
        await running
        return { events, before }
      }
      await running
      return { events, before: finished }
    }

    it('hangs on a step with no known key, as on a hang step', async () => {
      const { before } = await play({ wait: true }, 30)
      expect(before).toBe(false)
    })

    it('plays the local call of a step that has a local call and an error', async () => {
      const step = { localCall: { id: 'call-1', name: 'search', arguments: {} }, error: 'Broken.' }
      const { events } = await play(step)
      const types = events.map(event => event.type)
      expect(types).toContain('tool-call')
      expect(JSON.stringify(events)).not.toContain('Broken.')
    })

    it('plays the tool call of a step that has a tool call and a usage', async () => {
      const call = { id: 'call-1', name: 'search', arguments: {} }
      const step = {
        toolCall: call,
        result: { ok: true, value: 'found' },
        usage: { inputTokens: 1, outputTokens: 1 },
      }
      const { events } = await play(step)
      const types = events.map(event => event.type)
      expect(types).toContain('tool-call')
      expect(types).not.toContain('usage')
    })
  })

  it.each(['nope', '__proto__', 'constructor', 'toString'])(
    'checks only the run for the unknown scenario %s',
    async name => {
      const create = (context: ContractContext) =>
        new ScriptedAgent('any', [[{ text: CONTRACT.text }]], { tools: context.tools })
      const found = agentContract({ create, scenarios: [name as never] })[0]
      await expect(found.run()).resolves.toBeUndefined()
    },
  )

  it('runs the required scenarios by default', () => {
    const names = agentContract({ create: loopAgent }).map(c => c.name)
    expect(names).toHaveLength(5)
    expect(names.some(name => name.includes('approval'))).toBe(false)
  })

  const caseOf = (create: (context: ContractContext) => Agent, scenario: string) => {
    const found = agentContract({ create, timeoutMs: 200 }).find(c => c.name.startsWith(scenario))
    if (!found) throw new Error(`no case ${scenario}`)
    return found
  }

  it('fails an agent that does not drive the turn machine of the caller', async () => {
    const agent: Agent = {
      name: 'own-machine',
      run: (input: TurnInput, options: RunOptions = {}) =>
        runAgentTurn(input, { ...options, turn: undefined }, {}, async function* (t) {
          yield* t.text(CONTRACT.text)
        }),
    }
    await expect(caseOf(() => agent, 'text').run()).rejects.toThrow(/turn machine of the caller/)
  })

  it('fails an agent that does not end with done', async () => {
    const agent: Agent = {
      name: 'no-done',
      async *run(): AsyncGenerator<AgentEvent> {
        yield { type: 'text-delta', message: 't-m1', text: CONTRACT.text }
      },
    }
    await expect(caseOf(() => agent, 'text').run()).rejects.toThrow(/done/)
  })

  it('fails an agent that throws on a remote error', async () => {
    const agent: Agent = {
      name: 'throws',
      async *run(): AsyncGenerator<AgentEvent> {
        yield* []
        throw new Error(CONTRACT.error)
      },
    }
    await expect(caseOf(() => agent, 'error').run()).rejects.toThrow(/threw/)
  })

  it('fails an agent that does not stop when the signal aborts', async () => {
    const agent: Agent = {
      name: 'deaf',
      async *run(input: TurnInput): AsyncGenerator<AgentEvent> {
        yield { type: 'text-delta', message: `${input.turnId}-m1`, text: 'Wait' }
        await new Promise(resolve => setTimeout(resolve, 1000))
      },
    }
    await expect(caseOf(() => agent, 'cancel').run()).rejects.toThrow(/did not stop/)
  })

  it('fails an agent whose text does not match its message', async () => {
    const agent: Agent = {
      name: 'lost-text',
      run: (input, options) =>
        runAgentTurn(input, options ?? {}, {}, async function* (t) {
          yield* t.text('Hello from')
          yield { type: 'text-delta', message: `${input.turnId}-m1`, text: ' nowhere.' }
        }),
    }
    await expect(caseOf(() => agent, 'text').run()).rejects.toThrow(/text-delta/)
  })

  describe('checks of the events of a run', () => {
    /** A scripted agent for the scenario, with its events changed by `change`. */
    const tampered = (
      scenario: Parameters<typeof contractScript>[0],
      change: (event: AgentEvent) => AgentEvent[],
      script = contractScript(scenario),
    ): ((context: ContractContext) => Agent) => {
      return context => {
        const inner = new ScriptedAgent('tampered', [script], { tools: context.tools })
        return {
          name: 'tampered',
          async *run(input, options) {
            const events = inner.run(input, options)
            for (;;) {
              const next = await events.next()
              if (next.done) return next.value
              yield* change(next.value)
            }
          },
        }
      }
    }

    it('fails a tool call that comes two times', async () => {
      const create = tampered('tool', event =>
        event.type === 'tool-call' ? [event, event] : [event],
      )
      await expect(caseOf(create, 'tool').run()).rejects.toThrow(/came two times/)
    })

    it('fails a machine event of a call with no tool-call event before it', async () => {
      const create = tampered('tool', event => (event.type === 'tool-call' ? [] : [event]))
      await expect(caseOf(create, 'tool').run()).rejects.toThrow(/has no tool-call event/)
    })

    it('fails a turn event with the id of another turn', async () => {
      const create = tampered('text', event =>
        event.type === 'machine' && event.machine === 'turn'
          ? [{ ...event, id: 'other' }]
          : [event],
      )
      await expect(caseOf(create, 'text').run()).rejects.toThrow(/has the turn id other/)
    })

    it('fails a turn event that the machine cannot take', async () => {
      const create = tampered('text', event =>
        event.type === 'machine' && event.machine === 'turn' ? [event, event] : [event],
      )
      await expect(caseOf(create, 'text').run()).rejects.toThrow(/the turn cannot take/)
    })

    it('fails a tool call event that the machine of the call cannot take', async () => {
      const create = tampered('tool', event =>
        event.type === 'machine' && event.machine === 'tool-call' ? [event, event] : [event],
      )
      await expect(caseOf(create, 'tool').run()).rejects.toThrow(/the tool call cannot take/)
    })

    it('fails a tool call that ends with no tool-result event', async () => {
      const create = tampered('tool', event => (event.type === 'tool-result' ? [] : [event]))
      await expect(caseOf(create, 'tool').run()).rejects.toThrow(/ended with no tool-result/)
    })

    it('fails a text-delta event with an id that is not valid', async () => {
      const create = tampered('text', event =>
        event.type === 'text-delta' ? [{ ...event, message: 'bad-id' }] : [event],
      )
      await expect(caseOf(create, 'text').run()).rejects.toThrow(/the text-delta id bad-id/)
    })

    it('fails a message event that differs from the messages of the result', async () => {
      const create = tampered('text', event =>
        event.type === 'message' ? [{ ...event, id: `${CONTRACT.turnId}-m2` }] : [event],
      )
      await expect(caseOf(create, 'text').run()).rejects.toThrow(
        /the message events and the messages/,
      )
    })
  })

  describe('checks of the scenarios', () => {
    it('fails a tool call with other arguments', async () => {
      const call = { id: 'call-1', name: CONTRACT.toolName, arguments: { query: 'other' } }
      const script = [
        { toolCall: call, result: { ok: true as const, value: CONTRACT.toolResult } },
        { text: CONTRACT.toolText },
      ]
      const create = (context: ContractContext) =>
        new ScriptedAgent('other', [script], { tools: context.tools })
      await expect(caseOf(create, 'tool').run()).rejects.toThrow(/the arguments of the tool call/)
    })

    it('fails a remote side that did not get the last user message', async () => {
      const found = agentContract({
        create: context => {
          const agent = new ScriptedAgent('blind', [contractScript(context.scenario)], {
            tools: context.tools,
          })
          return { agent, received: () => [] }
        },
        scenarios: ['history'],
      })[0]
      await expect(found.run()).rejects.toThrow(/did not get the last user message/)
    })

    it('fails an approval that nobody asked for', async () => {
      const create = (context: ContractContext) =>
        new ScriptedAgent('quiet', [[{ text: CONTRACT.deniedText }]], { tools: context.tools })
      const found = agentContract({ create, scenarios: ['approval'] })[0]
      await expect(found.run()).rejects.toThrow(/expected one tool call|approvals/)
    })
  })
})

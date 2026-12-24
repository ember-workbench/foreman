import { describe, expect, it, vi } from 'vitest'
import { runAgentTurn } from '@foreman-ts/core'
import type { Agent, AgentTurnConfig, Tool } from '@foreman-ts/core'
import { ScriptedAgent } from '@foreman-ts/core/contract'
import type { ScriptStep } from '@foreman-ts/core/contract'
import { LocalConnection } from '../../src/chat/local-connection.ts'
import type { ChatCommand, ChatSink } from '../../src/chat/connection.ts'

/** A sink that keeps what the connection gives. */
function recorder() {
  const got = {
    events: [] as Record<string, unknown>[],
    resources: [] as Record<string, unknown>[],
  }
  const sink: ChatSink = {
    event: raw => got.events.push(raw as Record<string, unknown>),
    resource: raw => got.resources.push(raw as Record<string, unknown>),
    online: () => undefined,
  }
  return { got, sink }
}

const clock = () => new Date('2026-12-04T00:00:00.000Z')

describe('LocalConnection', () => {
  it('runs the agent in the page and gives the session events and resources', async () => {
    const agent = new ScriptedAgent('helper', [[{ text: 'Hi there.' }]])
    const connection = new LocalConnection({
      session: 's1',
      agent: 'helper',
      user: 'ana',
      agentFor: () => agent,
      clock,
    })
    const { got, sink } = recorder()
    connection.connect(sink)
    await connection.send({
      type: 'message',
      text: 'Hello',
      parent: null,
      agents: ['helper'],
      attachments: [],
    })
    await connection.settled()
    expect(connection.lastAnswer).toBe('Hi there.')
    expect(got.resources.map(resource => resource['type'])).toContain('turn')
    const types = got.events.map(event => event['type'])
    expect(types).toContain('token.delta')
    expect(types.at(-1)).toBe('notification')
    expect(agent.received).toEqual(['Hello'])
  })

  it('refuses a command that it cannot do', async () => {
    const connection = new LocalConnection({
      session: 's1',
      agent: 'helper',
      user: 'ana',
      agentFor: () => new ScriptedAgent('helper', []),
    })
    await expect(
      connection.send({
        type: 'skill',
        skill: 'x',
        enabled: true,
        skills: { enabled: [], disabled: [] },
      }),
    ).rejects.toThrow(/cannot do/)
  })
})

/** A connection on scripted agents, one script for each agent id. */
function scripted(scripts: Record<string, ScriptStep[][]>, config: AgentTurnConfig = {}) {
  const agents = new Map(
    Object.entries(scripts).map(([id, script]) => [id, new ScriptedAgent(id, script, config)]),
  )
  const connection = new LocalConnection({
    session: 's1',
    agent: 'helper',
    user: 'ana',
    agentFor: (_text, id) => {
      const agent = agents.get(id)
      if (agent === undefined) throw new Error(`no agent ${id}`)
      return agent
    },
    clock,
  })
  const { got, sink } = recorder()
  connection.connect(sink)
  return { connection, got, agents }
}

const message = (
  text: string,
  parent: string | null,
  agents = ['helper'],
): Extract<ChatCommand, { type: 'message' }> => ({
  type: 'message',
  text,
  parent,
  agents,
  attachments: [],
})

/** The resources of a type, by id: the last version of each. */
function resourcesOf(got: ReturnType<typeof recorder>['got'], type: string) {
  const byId = new Map<string, Record<string, unknown>>()
  for (const resource of got.resources)
    if (resource['type'] === type) byId.set(String(resource['id']), resource)
  return [...byId.values()]
}

const attributes = (resource: Record<string, unknown> | undefined) =>
  (resource?.['attributes'] ?? {}) as Record<string, unknown>

const parentOf = (resource: Record<string, unknown> | undefined) =>
  (resource?.['relationships'] as Record<string, { data: { id: string } | null }>)['parent']?.data
    ?.id ?? null

/** The session machine events, as `event(args)`. */
const sessionEvents = (got: ReturnType<typeof recorder>['got']) =>
  got.events
    .filter(event => event['machine'] === 'session')
    .map(event => `${String(event['event'])}${JSON.stringify(event['args'])}`)

describe('LocalConnection: the history', () => {
  it('puts a new user turn at the parent of the command, and gives the path as history', async () => {
    const { connection, got, agents } = scripted({
      helper: [[{ text: 'One.' }], [{ text: 'Two.' }], [{ text: 'Other.' }]],
    })
    await connection.send(message('First', null))
    await connection.settled()
    await connection.send(message('Second', 'turn-2'))
    await connection.settled()
    await connection.send(message('Again', null))
    await connection.settled()
    const turns = resourcesOf(got, 'turn')
    expect(turns.map(turn => [turn['id'], parentOf(turn)])).toEqual([
      ['turn-1', null],
      ['turn-2', 'turn-1'],
      ['turn-3', 'turn-2'],
      ['turn-4', 'turn-3'],
      ['turn-5', null],
      ['turn-6', 'turn-5'],
    ])
    const inputs = agents.get('helper')?.inputs.map(input => input.history.length)
    expect(inputs).toEqual([1, 3, 1])
  })

  it('edits a user turn: a new user turn at the parent of the turn', async () => {
    const { connection, got, agents } = scripted({
      helper: [[{ text: 'Blue.' }], [{ text: 'A pear.' }]],
    })
    await connection.send(message('Name a color.', null))
    await connection.settled()
    await connection.send({
      type: 'edit',
      turn: 'turn-1',
      text: 'Name a fruit.',
      parent: null,
      agents: ['helper'],
    })
    await connection.settled()
    const turns = resourcesOf(got, 'turn')
    expect(parentOf(turns.find(turn => turn['id'] === 'turn-3'))).toBeNull()
    expect(agents.get('helper')?.received).toEqual(['Name a fruit.'])
  })

  it('regenerates an agent turn: a new agent turn at the parent of the turn', async () => {
    const { connection, got, agents } = scripted({
      helper: [[{ text: 'Blue.' }], [{ text: 'Green.' }]],
    })
    await connection.send(message('Name a color.', null))
    await connection.settled()
    await connection.send({ type: 'regenerate', turn: 'turn-2', parent: 'turn-1', agent: 'helper' })
    await connection.settled()
    const turns = resourcesOf(got, 'turn')
    expect(parentOf(turns.find(turn => turn['id'] === 'turn-3'))).toBe('turn-1')
    expect(agents.get('helper')?.inputs[1]?.history.length).toBe(1)
    expect(connection.lastAnswer).toBe('Green.')
  })
})

describe('LocalConnection: multi-agent turns', () => {
  it('runs each agent in order; each turn has the turn before it as parent', async () => {
    const { connection, got, agents } = scripted({
      planner: [[{ text: 'A plan.' }, { usage: { inputTokens: 3, outputTokens: 2 } }]],
      critic: [[{ text: 'A problem.' }, { usage: { inputTokens: 5, outputTokens: 1 } }]],
    })
    await connection.send({
      ...message('Plan it.', null, ['planner', 'critic']),
      mode: 'round-robin',
    })
    await connection.settled()
    expect(sessionEvents(got)).toEqual([
      'setMode["round-robin"]',
      'submit[["planner","critic"]]',
      'agentDone[]',
      'agentDone[]',
    ])
    const turns = resourcesOf(got, 'turn')
    expect(turns.map(turn => [attributes(turn)['authorId'], parentOf(turn)])).toEqual([
      ['ana', null],
      ['planner', 'turn-1'],
      ['critic', 'turn-2'],
    ])
    expect(agents.get('critic')?.inputs[0]?.history.length).toBe(2)
  })

  it('starts no more agents after a stop', async () => {
    const { connection, got } = scripted({
      planner: [[{ hang: true }]],
      critic: [[{ text: 'No.' }]],
    })
    await connection.send(message('Plan it.', null, ['planner', 'critic']))
    await new Promise(resolve => setTimeout(resolve, 0))
    await connection.send({ type: 'stop' })
    await connection.settled()
    expect(sessionEvents(got)).toEqual(['submit[["planner","critic"]]', 'stop[]'])
    expect(resourcesOf(got, 'turn')).toHaveLength(2)
  })

  it('changes the mode only when the session is idle', async () => {
    const { connection, got } = scripted({ helper: [[{ hang: true }]] })
    await connection.send({ type: 'mode', mode: 'moderator' })
    expect(sessionEvents(got)).toEqual(['setMode["moderator"]'])
    await connection.send(message('Wait.', null))
    await expect(connection.send({ type: 'mode', mode: 'strict' })).rejects.toThrow(/idle/)
    await connection.send({ type: 'stop' })
    await connection.settled()
  })
})

describe('LocalConnection: message parts', () => {
  it('keeps every part: thinking, tool calls, tool results and files', async () => {
    const { connection, got } = scripted({
      helper: [
        [
          { thinking: 'Look it up.', signature: 'sig' },
          {
            toolCall: { id: 'c1', name: 'weather', arguments: {} },
            result: { ok: true, value: 4 },
          },
          { text: 'It is 4 °C.' },
        ],
      ],
    })
    await connection.send({
      ...message('Weather?', null),
      attachments: [{ name: 'a.txt', mediaType: 'text/plain', url: 'blob:a' }],
    })
    await connection.settled()
    const parts = resourcesOf(got, 'message').flatMap(
      resource => attributes(resource)['parts'] as { type: string }[],
    )
    expect(parts.map(part => part.type)).toEqual([
      'text',
      'file',
      'thinking',
      'tool-call',
      'tool-result',
      'text',
    ])
    const calls = got.resources.filter(resource => resource['type'] === 'tool-call')
    expect(calls.map(call => [call['id'], attributes(call)])).toEqual([
      ['turn-2-c1', { name: 'weather', arguments: {} }],
      ['turn-2-c1', { result: 4, trimmed: false, outputHandle: null }],
    ])
  })
})

describe('LocalConnection: human steps', () => {
  const book: Tool = {
    name: 'book_room',
    description: 'Books a room.',
    inputSchema: { type: 'object' },
    approval: 'ask',
    run: () => ({ held: true }),
  }

  it('denies a tool call with the answer as the reason', async () => {
    const { connection, got } = scripted(
      { helper: [[{ localCall: { id: 'c1', name: 'book_room', arguments: {} } }]] },
      { tools: [book] },
    )
    await connection.send(message('Book it.', null))
    await vi.waitFor(() => expect(resourcesOf(got, 'approval')).toHaveLength(1))
    await connection.send({ type: 'answer', approval: 'approval-turn-2-c1', answer: 'not-now' })
    await connection.settled()
    expect(attributes(resourcesOf(got, 'approval')[0])).toMatchObject({
      state: 'answered',
      answer: 'not-now',
    })
    const deny = got.events.find(
      event => event['machine'] === 'tool-call' && event['event'] === 'deny',
    )
    expect(String((deny?.['args'] as string[])[0])).toMatch(/not-now/)
  })

  it('asks for a form, and gives the values to the agent', async () => {
    let values: unknown = null
    const formAgent: Agent = {
      name: 'helper',
      run: (input, options) =>
        runAgentTurn(input, options ?? {}, {}, async function* (turn) {
          const answer = yield* turn.askForm('f1', 'Who is it for?', {
            type: 'object',
            properties: { Name: { type: 'string' } },
          })
          values = answer
          yield* turn.text('Done.')
        }),
    }
    const connection = new LocalConnection({
      session: 's1',
      agent: 'helper',
      user: 'ana',
      agentFor: () => formAgent,
      clock,
    })
    const { got, sink } = recorder()
    connection.connect(sink)
    await connection.send(message('Book it.', null))
    await vi.waitFor(() => expect(resourcesOf(got, 'approval')).toHaveLength(1))
    const form = resourcesOf(got, 'approval')[0]
    expect(attributes(form)).toMatchObject({
      kind: 'form',
      prompt: 'Who is it for?',
      options: ['Name'],
    })
    await connection.send({
      type: 'answer',
      approval: String(form?.['id']),
      answer: { Name: 'Ana' },
    })
    await connection.settled()
    expect(values).toEqual({ submitted: true, values: { Name: 'Ana' } })
    expect(connection.lastAnswer).toBe('Done.')
  })
})

describe('LocalConnection: turn ends', () => {
  const turnAttributes = (got: ReturnType<typeof recorder>['got']) =>
    attributes(resourcesOf(got, 'turn').find(turn => attributes(turn)['author'] === 'agent'))

  it('adds the usage of each step to the agent turn', async () => {
    const { connection, got } = scripted({
      helper: [
        [
          { usage: { inputTokens: 3, outputTokens: 4, cacheReadTokens: 5, cacheWriteTokens: 6 } },
          { usage: { inputTokens: 1, outputTokens: 2 } },
          { text: 'Done.' },
        ],
      ],
    })
    await connection.send(message('Go.', null))
    await connection.settled()
    expect(turnAttributes(got)['usage']).toEqual({
      inputTokens: 4,
      outputTokens: 6,
      cacheReadTokens: 5,
      cacheWriteTokens: 6,
    })
    const notice = got.events.find(event => event['type'] === 'notification')
    expect(notice).toMatchObject({ kind: 'run-done', title: 'The answer is done.' })
  })

  it('ends the turn with an error when the agent fails a step', async () => {
    const { connection, got } = scripted({ helper: [[{ error: 'Broken.' }]] })
    await connection.send(message('Go.', null))
    await connection.settled()
    const notice = got.events.find(event => event['type'] === 'notification')
    expect(notice).toMatchObject({ kind: 'error', title: 'The turn failed.' })
  })

  it('fails the turn when the agent throws', async () => {
    const connection = new LocalConnection({
      session: 's1',
      agent: 'helper',
      user: 'ana',
      agentFor: () => {
        throw new Error('No agent.')
      },
      clock,
    })
    const { got, sink } = recorder()
    connection.connect(sink)
    await connection.send(message('Go.', null))
    await connection.settled()
    const fail = got.events.find(event => event['machine'] === 'turn' && event['event'] === 'fail')
    expect(fail?.['args']).toEqual(['No agent.'])
    const notice = got.events.find(event => event['type'] === 'notification')
    expect(notice).toMatchObject({ kind: 'error' })
  })

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'ignores a turn event named %s and fails the turn when the agent throws',
    async name => {
      const agent = {
        id: 'helper',
        async *run() {
          yield { type: 'machine', machine: 'turn', id: 't', event: name, args: [] }
          throw new Error('Broken.')
        },
      } as unknown as Agent
      const connection = new LocalConnection({
        session: 's1',
        agent: 'helper',
        user: 'ana',
        agentFor: () => agent,
        clock,
      })
      const { got, sink } = recorder()
      connection.connect(sink)
      await connection.send(message('Go.', null))
      await connection.settled()
      const fail = got.events.find(
        event => event['machine'] === 'turn' && event['event'] === 'fail',
      )
      expect(fail?.['args']).toEqual(['Broken.'])
      const notice = got.events.find(event => event['type'] === 'notification')
      expect(notice).toMatchObject({ kind: 'error' })
    },
  )

  it('cancels the turn on a stop', async () => {
    const { connection, got } = scripted({ helper: [[{ hang: true }]] })
    await connection.send(message('Wait.', null))
    await new Promise(resolve => setTimeout(resolve, 0))
    await connection.send({ type: 'stop' })
    await connection.settled()
    const turnEvents = got.events
      .filter(event => event['machine'] === 'turn')
      .map(event => event['event'])
    expect(turnEvents).toContain('cancel')
  })

  it('gives the error of a tool result that failed', async () => {
    const { connection, got } = scripted({
      helper: [
        [
          {
            toolCall: { id: 'c1', name: 'weather', arguments: {} },
            result: { ok: false, error: 'No data.' },
          },
          { text: 'Sorry.' },
        ],
      ],
    })
    await connection.send(message('Weather?', null))
    await connection.settled()
    const call = resourcesOf(got, 'tool-call').find(resource => 'error' in attributes(resource))
    expect(attributes(call)).toMatchObject({ result: null, error: 'No data.' })
  })

  it('gives the last user text of the path to the agent, or no text', async () => {
    const asked: string[] = []
    const connection = new LocalConnection({
      session: 's1',
      agent: 'helper',
      user: 'ana',
      agentFor: text => {
        asked.push(text)
        return new ScriptedAgent('helper', [[{ text: 'Ok.' }]])
      },
    })
    await connection.send(message('First', null))
    await connection.settled()
    await connection.send(message('Second', 'turn-2'))
    await connection.settled()
    await connection.send({ type: 'regenerate', turn: 'turn-4', parent: null, agent: 'helper' })
    await connection.settled()
    expect(asked).toEqual(['First', 'Second', ''])
    await connection.send({ type: 'stop' })
  })

  it('refuses the answer of a step that is not open', async () => {
    const { connection } = scripted({ helper: [] })
    await expect(
      connection.send({ type: 'answer', approval: 'x', answer: 'approve' }),
    ).rejects.toThrow('This step has no open question.')
  })

  it('cancels a turn whose agent throws after a stop', async () => {
    const { got, sink } = recorder()
    const connection = new LocalConnection({
      session: 's1',
      agent: 'helper',
      user: 'ana',
      agentFor: () => {
        void connection.send({ type: 'stop' })
        throw new Error('Stopped.')
      },
    })
    connection.connect(sink)
    await connection.send(message('Hi', null))
    await connection.settled()
    const turns = got.events.filter(event => event['machine'] === 'turn')
    expect(turns).toEqual([expect.objectContaining({ event: 'cancel', args: [] })])
    expect(got.events.at(-1)).toMatchObject({ machine: 'session', event: 'stop' })
  })
})

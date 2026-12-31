// Memory in the server (ADR 0072, ADR 0125): when the host gives a memory store, each core
// Agent recalls and writes memories in the scope of its session and user.
import { describe, expect, it } from 'vitest'
import { LoopAgent } from '@foreman-ts/core'
import { HashEmbedder, InMemoryMemoryStore } from '@foreman-ts/memory'
import { FakeProvider } from '@foreman-ts/test-support'
import { idOf, send, testServer } from './helpers.ts'
import type { TestServer } from './helpers.ts'

async function userTurn(server: TestServer, session: string, text: string) {
  const turn = idOf(
    await send(server, 'POST', '/foreman/turns', {
      body: {
        data: {
          type: 'turn',
          attributes: { author: 'user', authorId: 'alice' },
          relationships: { session: { data: { type: 'session', id: session } } },
        },
      },
    }),
  )
  await send(server, 'POST', '/foreman/messages', {
    body: {
      data: {
        type: 'message',
        attributes: { role: 'user', parts: [{ type: 'text', text }] },
        relationships: { turn: { data: { type: 'turn', id: turn } } },
      },
    },
  })
}

async function agentTurnIn(server: TestServer, session: string, agent: string) {
  const turn = idOf(
    await send(server, 'POST', '/foreman/turns', {
      body: {
        data: {
          type: 'turn',
          attributes: { author: 'agent', authorId: agent },
          relationships: { session: { data: { type: 'session', id: session } } },
        },
      },
    }),
  )
  await server.runtime.settled(turn)
}

async function setup(
  config: Record<string, unknown> = {},
  answers = [FakeProvider.text('Hello, Ada.'), FakeProvider.text('Ada.')],
) {
  const memory = new InMemoryMemoryStore({ embedder: new HashEmbedder() })
  const provider = new FakeProvider(answers)
  const server = testServer({
    memory,
    agents: (agent, { tools }) =>
      new LoopAgent({ name: agent.attributes.name, provider, model: 'fake', tools }),
  })
  const agent = idOf(
    await send(server, 'POST', '/foreman/agents', {
      body: { data: { type: 'agent', attributes: { name: 'Helper', kind: 'loop', config } } },
    }),
  )
  const session = idOf(
    await send(server, 'POST', '/foreman/sessions', {
      body: { data: { type: 'session', attributes: { mode: 'strict' } } },
    }),
  )
  return { memory, provider, server, agent, session }
}

describe('memory in the server', () => {
  it('writes each turn into the memory store, and recalls it in the next turn', async () => {
    const { memory, provider, server, agent, session } = await setup()
    await userTurn(server, session, 'My name is Ada.')
    await agentTurnIn(server, session, agent)
    const hits = await memory.search('Ada', { scope: { session, user: 'alice' } })
    expect(hits.map(hit => hit.memory.text)).toContain('My name is Ada.')

    await userTurn(server, session, 'What is my name, Ada?')
    await agentTurnIn(server, session, agent)
    const last = provider.requests[1]?.messages.at(-1)
    const text = last?.content.map(part => (part.type === 'text' ? part.text : '')).join('\n')
    expect(text).toContain('# Memories')
    expect(text).toContain('- My name is Ada.')
  })

  it('does not use memory for an agent with config.memory false', async () => {
    const { memory, server, agent, session } = await setup({ memory: false })
    await userTurn(server, session, 'My name is Ada.')
    await agentTurnIn(server, session, agent)
    expect(await memory.search('Ada', { scope: { session } })).toEqual([])
  })

  it('gives the agent the recall and remember tools in the scope of the session and user', async () => {
    const { memory, provider, server, agent, session } = await setup({}, [
      FakeProvider.toolCall('remember', { text: 'Ada likes tea.' }),
      FakeProvider.text('Noted.'),
    ])
    await userTurn(server, session, 'I like tea.')
    await agentTurnIn(server, session, agent)
    expect(provider.requests[0]?.tools?.map(tool => tool.name)).toEqual(
      expect.arrayContaining(['recall', 'remember']),
    )
    const hits = await memory.search('tea', { scope: { session, user: 'alice' } })
    expect(hits.map(hit => hit.memory.text)).toContain('Ada likes tea.')
  })

  it('gives no memory tools to an agent with config.memory false', async () => {
    const { provider, server, agent, session } = await setup({ memory: false })
    await userTurn(server, session, 'Hi.')
    await agentTurnIn(server, session, agent)
    const names = provider.requests[0]?.tools?.map(tool => tool.name) ?? []
    expect(names.filter(name => name === 'recall' || name === 'remember')).toEqual([])
  })

  // ADR 0107: a registry tool with the name of a memory tool wins, and the server reports it.
  it('gives the registry tool recall, not two tools with one name, and reports it', async () => {
    const memory = new InMemoryMemoryStore({ embedder: new HashEmbedder() })
    const provider = new FakeProvider([
      FakeProvider.toolCall('recall', { query: 'tea' }),
      FakeProvider.text('Done.'),
    ])
    const errors: unknown[] = []
    const server = testServer({
      memory,
      onError: error => errors.push(error),
      tools: { recall: () => 'from the host' },
      agents: (agent, { tools }) =>
        new LoopAgent({ name: agent.attributes.name, provider, model: 'fake', tools }),
    })
    await send(server, 'POST', '/foreman/tools', {
      body: {
        data: {
          type: 'tool',
          attributes: { name: 'recall', approval: 'auto', execution: 'server' },
        },
      },
    })
    const agent = idOf(
      await send(server, 'POST', '/foreman/agents', {
        body: { data: { type: 'agent', attributes: { name: 'Helper', kind: 'loop', config: {} } } },
      }),
    )
    const session = idOf(
      await send(server, 'POST', '/foreman/sessions', {
        body: { data: { type: 'session', attributes: { mode: 'strict' } } },
      }),
    )
    await userTurn(server, session, 'Hi.')
    await agentTurnIn(server, session, agent)
    const names = provider.requests[0]?.tools?.map(tool => tool.name) ?? []
    expect(names.filter(name => name === 'recall')).toEqual(['recall'])
    expect(names).toContain('remember')
    const result = provider.requests[1]?.messages.at(-1)?.content[0]
    expect(result).toMatchObject({ type: 'tool-result', result: 'from the host' })
    expect(errors.map(error => String(error))).toEqual([
      expect.stringContaining('The registry tool recall hides the memory tool recall.'),
    ])
  })
})

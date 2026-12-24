// The refusals and the limits of the HTTP handlers, the runtime and the webhook settings. Each
// test takes a branch that the other tests do not take.
import { describe, expect, it } from 'vitest'
import { FakeHub } from '@dovetail-ts/test-support'
import type { ServerMessage } from '@dovetail-ts/protocol'
import { LoopAgent } from '@foreman-ts/core'
import { MemoryRecordStore } from '@foreman-ts/registry'
import { FakeProvider } from '@foreman-ts/test-support'
import {
  EVENT_TYPE,
  MemorySnapshotStore,
  Vault,
  callConfiguredWebhook,
  loopAgents,
  sessionRoom,
} from '../src/index.ts'
import type { ToolOutcome } from '../src/index.ts'
import { agentTurn, idOf, send, testServer, until } from './helpers.ts'
import type { Sent, TestServer } from './helpers.ts'

type Attributes = Record<string, unknown>

const attributesOf = (sent: Sent) =>
  (sent.body as { data: { attributes: Attributes } }).data.attributes
const listOf = async (server: TestServer, path: string) =>
  ((await send(server, 'GET', path)).body as { data: { id: string; attributes: Attributes }[] })
    .data
const errorOf = (sent: Sent) => {
  const [error] = (sent.body as { errors: { detail: string; source?: { pointer?: string } }[] })
    .errors
  return [sent.status, error?.detail, error?.source?.pointer]
}

const body = (type: string, attributes: Attributes, relationships: Attributes = {}) => ({
  body: { data: { type, attributes, relationships } },
})
const to = (type: string, id: string) => ({ data: { type, id } })

async function newSession(server: TestServer) {
  return idOf(await send(server, 'POST', '/foreman/sessions', body('session', { mode: 'strict' })))
}
async function userTurn(server: TestServer, session: string, token = 'alice') {
  const sent = await send(server, 'POST', '/foreman/turns', {
    ...body('turn', { author: 'user', authorId: token }, { session: to('session', session) }),
    token,
  })
  return idOf(sent)
}

describe('the handlers of the resources', () => {
  it('refuses a new mode while an agent runs, and takes the same mode', async () => {
    let end = () => {}
    let runs = false
    const server = testServer({
      runTurn: () => new Promise<void>(resolve => ((end = resolve), (runs = true))),
    })
    const { session, turn } = await agentTurn(server)
    await until(() => runs)
    const patch = (attributes: Attributes) =>
      send(server, 'PATCH', `/foreman/sessions/${session}`, {
        body: { data: { type: 'session', id: session, attributes } },
      })
    expect(errorOf(await patch({ mode: 'handoff' }))).toEqual([
      422,
      'The mode can change only when the session is idle.',
      '/data/attributes/mode',
    ])
    expect((await patch({ mode: 'strict' })).status).toBe(200)
    expect((await patch({ title: 'New' })).status).toBe(200)
    end()
    await server.runtime.settled(turn)
    expect(attributesOf(await patch({ mode: 'handoff' }))).toMatchObject({ mode: 'handoff' })
    expect((await server.runtime.machineOf(session)).mode).toBe('handoff')
  })

  it('answers 404 for the delete of a session that does not exist', async () => {
    const server = testServer()
    expect((await send(server, 'DELETE', '/foreman/sessions/none')).status).toBe(404)
    const session = await newSession(server)
    expect((await send(server, 'DELETE', `/foreman/sessions/${session}`)).status).toBe(204)
  })

  it('adds a user message only to the own user turn of the client', async () => {
    const server = testServer()
    const session = await newSession(server)
    const own = await userTurn(server, session)
    const other = await userTurn(server, session, 'bob')
    const post = (role: string, turn?: string) =>
      send(
        server,
        'POST',
        '/foreman/messages',
        body(
          'message',
          { role, parts: [{ type: 'text', text: 'Hi' }] },
          turn === undefined ? {} : { turn: to('turn', turn) },
        ),
      )
    const relationship = '/data/relationships/turn'
    const notOwn = [422, 'A client adds a message only to its own user turn.', relationship]
    expect(errorOf(await post('user'))).toEqual([422, 'A message needs a turn.', relationship])
    expect(errorOf(await post('user', 'none'))).toEqual(notOwn)
    expect(errorOf(await post('user', other))).toEqual(notOwn)
    expect(errorOf(await post('assistant', own))).toEqual([
      422,
      'A client adds only user messages.',
      '/data/attributes/role',
    ])
    expect((await post('user', own)).status).toBe(201)
  })

  it('refuses a message in the turn of an agent, and a change of a message or a turn', async () => {
    const server = testServer({ runTurn: async run => run.text('Hi') })
    const { turn } = await agentTurn(server)
    await server.runtime.settled(turn)
    const inAgentTurn = await send(
      server,
      'POST',
      '/foreman/messages',
      body('message', { role: 'user', parts: [] }, { turn: to('turn', turn) }),
    )
    expect(errorOf(inAgentTurn)[1]).toBe('A client adds a message only to its own user turn.')
    const [message] = await listOf(server, '/foreman/messages')
    const patch = (type: string, id: string) =>
      send(server, 'PATCH', `/foreman/${type}s/${id}`, {
        body: { data: { type, id, attributes: {} } },
      })
    expect(errorOf(await patch('message', message?.id ?? ''))).toEqual([
      422,
      'A message does not change. Edit makes a new turn.',
      '/data/attributes',
    ])
    expect(errorOf(await patch('turn', turn))).toEqual([
      422,
      'A turn does not change.',
      '/data/attributes',
    ])
  })

  it('refuses an approval with another id, and takes no answer as a denial', async () => {
    const server = testServer()
    const approval = await server.resources.insert('approval', {
      attributes: { kind: 'approval', prompt: 'Run?', options: [] },
    })
    const patch = (data: Attributes) =>
      send(server, 'PATCH', `/foreman/approvals/${approval.id}`, { body: { data } })
    expect(errorOf(await patch({ type: 'approval', id: 'other' }))).toEqual([
      409,
      `The id must be ${approval.id}.`,
      '/data/id',
    ])
    expect(attributesOf(await patch({ type: 'approval', id: approval.id }))).toMatchObject({
      answer: null,
      state: 'answered',
    })
  })

  it('takes a page size from 1 to 1000', async () => {
    const server = testServer()
    const statuses: number[] = []
    for (const size of ['0', '1', '1000', '1001', 'x'])
      statuses.push((await send(server, 'GET', `/foreman/sessions?page[size]=${size}`)).status)
    expect(statuses).toEqual([400, 200, 200, 400, 400])
  })

  it('ends a user turn at once, and gives no agents to a turn with one agent', async () => {
    const server = testServer({ runTurn: async () => {} })
    const session = await newSession(server)
    const turn = await userTurn(server, session)
    expect(attributesOf(await send(server, 'GET', `/foreman/turns/${turn}`)).state).toBe('done')
    const agent = idOf(
      await send(server, 'POST', '/foreman/agents', body('agent', { name: 'A', kind: 'loop' })),
    )
    const holders: unknown[] = []
    server.bridge.onEvent(event => {
      if (event.type === 'machine' && event.event === 'submit') holders.push(event.args)
    })
    for (const agents of [undefined, { data: [] }]) {
      const sent = await send(
        server,
        'POST',
        '/foreman/turns',
        body(
          'turn',
          { author: 'agent', authorId: agent, mode: null },
          { session: to('session', session), ...(agents && { agents }) },
        ),
      )
      expect(sent.status).toBe(201)
      await server.runtime.settled(idOf(sent))
    }
    expect(holders).toEqual([[[agent]], [[agent]]])
  })
})

describe('the runtime at its limits', () => {
  it('counts a partial usage, and takes the price of the table', async () => {
    const server = testServer({
      prices: { fake: { input: 1_000_000, output: 0 } },
      runTurn: async run => {
        await run.addUsage({})
        await run.addUsage({ inputTokens: 1, cacheReadTokens: 1 })
        await run.addUsage({ outputTokens: 2, cacheWriteTokens: 3 }, 5)
      },
    })
    const agent = idOf(
      await send(
        server,
        'POST',
        '/foreman/agents',
        body('agent', { name: 'A', kind: 'loop', model: 'fake' }),
      ),
    )
    const { turn, session } = await agentTurn(server, { agent })
    await server.runtime.settled(turn)
    const totals = {
      usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 3 },
      costUsd: 6,
    }
    expect(attributesOf(await send(server, 'GET', `/foreman/turns/${turn}`))).toMatchObject(totals)
    expect(attributesOf(await send(server, 'GET', `/foreman/sessions/${session}`))).toMatchObject(
      totals,
    )
  })

  it('stops a turn of another process that has no snapshots, and frees the session', async () => {
    const store = new MemoryRecordStore()
    const snapshots = new MemorySnapshotStore()
    const outcomes: ToolOutcome[] = []
    let runs = false
    const first = testServer({
      store,
      snapshots,
      tools: { wait: () => new Promise(() => (runs = true)) },
      runTurn: async run => {
        outcomes.push(await run.callTool({ name: 'none', arguments: {} }))
        await run.callTool({ name: 'wait', arguments: {} })
      },
    })
    const { turn, session } = await agentTurn(first, {
      tools: [{ name: 'wait', approval: 'auto' }],
    })
    await until(() => runs)
    const calls = await listOf(first, '/foreman/tool-calls')
    const second = testServer({ store, snapshots })
    const sent: string[] = []
    second.bridge.onEvent(event => {
      if (event.type === 'machine') sent.push(`${event.machine} ${event.event}`)
    })
    await snapshots.delete(`turn:${turn}`)
    await second.runtime.stopTurn(turn)
    expect(calls.map(call => call.attributes['state'])).toEqual(['denied', 'running'])
    expect(sent).toEqual(['tool-call cancel', 'session stop'])
    expect(await second.runtime.isBusy(session)).toBe(false)
    await snapshots.delete(`tool-call:${calls[1]?.id}`)
    await second.runtime.stopTurn(turn)
    expect(sent).toHaveLength(2)
  })

  it('keeps no state of a session that is gone', async () => {
    let end = () => {}
    let runs = false
    const server = testServer({
      runTurn: () => new Promise<void>(resolve => ((end = resolve), (runs = true))),
    })
    const { turn, session } = await agentTurn(server)
    await until(() => runs)
    await server.resources.delete('session', session)
    end()
    await server.runtime.settled(turn)
    expect(await server.runtime.isBusy(session)).toBe(false)
    expect((await send(server, 'GET', `/foreman/sessions/${session}`)).status).toBe(404)
  })
})

describe('the settings of a webhook', () => {
  const settings = { allow: ['a.test'], secretRef: 'vault:hook' }
  const call = (...args: [typeof settings | undefined, Vault | undefined]) =>
    callConfiguredWebhook(...args, 'https://a.test/x', {})

  it('must be there, with a secret', async () => {
    const empty = new Vault({ key: new Uint8Array(32) })
    await expect(call(undefined, empty)).rejects.toThrow('no webhook settings')
    await expect(call(settings, undefined)).rejects.toThrow('no secret for webhook signatures')
    await expect(call(settings, empty)).rejects.toThrow('no secret for webhook signatures')
  })
})

describe('the secret of a provider', () => {
  it('is null with no reference and with no vault', async () => {
    const secrets: (string | null)[] = []
    const factory = loopAgents({
      createProvider: ({ secret }) => (secrets.push(secret), new FakeProvider([])),
    })
    const server = testServer()
    const session = await server.resources.insert('session', { attributes: { mode: 'strict' } })
    for (const credentialRef of [null, 'vault:none']) {
      const provider = await server.resources.insert('provider', {
        attributes: { name: `p-${credentialRef}`, kind: 'openai', credentialRef },
      })
      const agent = await server.resources.insert('agent', {
        attributes: { name: `a-${credentialRef}`, kind: 'loop' },
        relationships: { provider: { data: { type: 'provider', id: provider.id } } },
      })
      const made = await factory(agent, { tools: [], session, registry: server.registry })
      expect(made).toBeInstanceOf(LoopAgent)
    }
    expect(secrets).toEqual([null, null])
  })
})

describe('a write to a room', () => {
  it('must be one event resource with attributes', async () => {
    const server = testServer()
    const session = await newSession(server)
    const hub = new FakeHub()
    hub.onConnection(peer => server.dovetail.accept(peer))
    const transport = hub.connect()
    const messages: ServerMessage[] = []
    transport.onMessage(message => messages.push(message))
    await transport.open()
    transport.send({ type: 'hello', versions: [1], token: 'alice' })
    await until(() => messages.length > 0)
    const answerTo = async (id: string) => {
      const answer = () => messages.find(m => 'ref' in m && m.ref === id)
      await until(() => answer() !== undefined)
      return JSON.stringify(answer())
    }
    const room = sessionRoom(session)
    transport.send({ type: 'join', id: 'j1', room })
    await answerTo('j1')
    const write = (id: string, data: unknown) => {
      transport.send({ type: 'write', id, room, op: { op: 'upsert', document: { data } } } as never)
      return answerTo(id)
    }
    const refusal = `A write must be one ${EVENT_TYPE} resource.`
    expect(await write('w1', { type: 'message', id: 'x', attributes: {} })).toContain(refusal)
    expect(await write('w2', { type: EVENT_TYPE, id: 'x' })).toContain(refusal)
    expect(await write('w3', { type: EVENT_TYPE, id: 'x', attributes: {} })).toContain(
      'The event is not valid',
    )
  })
})

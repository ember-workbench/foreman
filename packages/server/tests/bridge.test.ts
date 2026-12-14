import { describe, expect, it } from 'vitest'
import type { ClientTransport, ServerMessage } from '@dovetail-ts/protocol'
import { FakeHub } from '@dovetail-ts/test-support'
import { parseEvent } from '@foreman-ts/protocol'
import type { SessionEvent } from '@foreman-ts/protocol'
import { EVENT_TYPE, sessionOfRoom, sessionRoom } from '../src/index.ts'
import type { ToolOutcome } from '../src/index.ts'
import { agentTurn, idOf, send, testServer, until } from './helpers.ts'
import type { TestServer } from './helpers.ts'

/** A Dovetail client of the server, on a fake hub: no socket and no network. */
async function client(server: TestServer, token: string) {
  const hub = new FakeHub()
  hub.onConnection(peer => server.dovetail.accept(peer))
  const transport: ClientTransport = hub.connect()
  const messages: ServerMessage[] = []
  transport.onMessage(message => messages.push(message))
  await transport.open()
  transport.send({ type: 'hello', versions: [1], token })
  await until(() => messages.length > 0)
  /** The session events of the store feed, each checked with parseEvent. */
  const events = (): SessionEvent[] =>
    messages.flatMap(message =>
      message.type === 'feed'
        ? message.ops.flatMap(op => {
            const data = op.op === 'upsert' ? op.document.data : null
            if (data === null || Array.isArray(data) || data.type !== EVENT_TYPE) return []
            const parsed = parseEvent(data.attributes?.['event'], { from: 'server' })
            return parsed.ok ? [parsed.event] : []
          })
        : [],
    )
  const answer = async (ref: string) => {
    await until(() => messages.some(m => 'ref' in m && m.ref === ref))
    return messages.find(m => 'ref' in m && m.ref === ref)
  }
  return { transport, messages, events, answer }
}

describe('the Dovetail bridge', () => {
  it('names the room of a session', () => {
    expect(sessionRoom('s1')).toBe('session:s1')
    expect(sessionOfRoom('session:s1')).toBe('s1')
    expect(sessionOfRoom('user:u1')).toBeNull()
  })

  it('refuses a hello with a token that the server refuses', async () => {
    const { messages } = await client(testServer(), 'nobody')
    expect(messages[0]).toMatchObject({ type: 'error', code: 'unauthorized' })
  })

  it('sends the events of a session to the clients in its room', async () => {
    let release = () => {}
    const server = testServer({
      runTurn: async run => {
        await new Promise<void>(resolve => {
          release = resolve
        })
        await run.text('Hello')
      },
    })
    const session = idOf(
      await send(server, 'POST', '/foreman/sessions', {
        body: { data: { type: 'session', attributes: { mode: 'strict' } } },
      }),
    )
    const alice = await client(server, 'alice')
    alice.transport.send({ type: 'join', id: 'j1', room: sessionRoom(session) })
    expect(await alice.answer('j1')).toMatchObject({ type: 'ack' })
    const agent = idOf(
      await send(server, 'POST', '/foreman/agents', {
        body: { data: { type: 'agent', attributes: { name: 'Helper', kind: 'loop' } } },
      }),
    )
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
    await until(() => alice.events().length >= 2)
    release()
    await server.runtime.settled(turn)
    await until(() => alice.events().some(event => event.type === 'notification'))
    // The join of alice comes first, as a presence event (ADR 0126).
    expect(alice.events().map(event => event.type)).toEqual([
      'presence',
      'machine',
      'machine',
      'token.delta',
      'machine',
      'machine',
      'notification',
    ])
    expect(alice.events().find(event => event.type === 'token.delta')).toMatchObject({
      session,
      turn,
      text: 'Hello',
    })
    // The store feed also carries the changed resources (ADR 0010).
    const types = alice.messages.flatMap(message =>
      message.type === 'feed'
        ? message.ops.flatMap(op =>
            op.op === 'upsert' && !Array.isArray(op.document.data) && op.document.data !== null
              ? [op.document.data.type]
              : [],
          )
        : [],
    )
    expect(types).toEqual(expect.arrayContaining(['session', 'turn', 'message']))
  })

  it('refuses to join a session that does not exist, or that authorize refuses', async () => {
    const server = testServer({
      authorize: (principal, action) => !(principal.id === 'bob' && action === 'join'),
    })
    const session = idOf(
      await send(server, 'POST', '/foreman/sessions', {
        body: { data: { type: 'session', attributes: { mode: 'strict' } } },
      }),
    )
    const alice = await client(server, 'alice')
    alice.transport.send({ type: 'join', id: 'j1', room: sessionRoom('missing') })
    expect(await alice.answer('j1')).toMatchObject({ type: 'error', code: 'forbidden' })
    alice.transport.send({ type: 'join', id: 'j2', room: 'other-room' })
    expect(await alice.answer('j2')).toMatchObject({ type: 'error', code: 'forbidden' })
    const bob = await client(server, 'bob')
    bob.transport.send({ type: 'join', id: 'j3', room: sessionRoom(session) })
    expect(await bob.answer('j3')).toMatchObject({ type: 'error', code: 'forbidden' })
  })

  it('runs a client tool: a tool.call goes to the room, and a client sends the tool.result', async () => {
    const outcomes: ToolOutcome[] = []
    let ready = () => {}
    const joined = new Promise<void>(resolve => {
      ready = resolve
    })
    const server = testServer({
      runTurn: async run => {
        await joined
        outcomes.push(await run.callTool({ name: 'pick_color', arguments: { from: ['red'] } }))
      },
    })
    const { session, turn } = await agentTurn(server, {
      tools: [{ name: 'pick_color', execution: 'client', approval: 'auto' }],
    })
    const alice = await client(server, 'alice')
    alice.transport.send({ type: 'join', id: 'j1', room: sessionRoom(session) })
    await alice.answer('j1')
    ready()
    await until(() => alice.events().some(event => event.type === 'tool.call'))
    const call = alice.events().find(event => event.type === 'tool.call')
    if (call?.type !== 'tool.call') throw new Error('no tool.call')
    expect(call).toMatchObject({ turn, name: 'pick_color', arguments: { from: ['red'] } })

    const result = {
      v: 1,
      session,
      seq: 0,
      at: new Date().toISOString(),
      type: 'tool.result',
      toolCall: call.toolCall,
      ok: true,
      result: 'red',
    }
    alice.transport.send({
      type: 'write',
      id: 'w1',
      room: sessionRoom(session),
      op: {
        op: 'upsert',
        document: { data: { type: EVENT_TYPE, id: 'r1', attributes: { event: result } } },
      },
    })
    expect(await alice.answer('w1')).toMatchObject({ type: 'ack' })
    await server.runtime.settled(turn)
    expect(outcomes).toEqual([{ toolCall: call.toolCall, ok: true, result: 'red' }])
    expect(server.bridge.pendingToolCalls).toBe(0)

    // A second result for the same call has no tool call that waits for it.
    alice.transport.send({
      type: 'write',
      id: 'w2',
      room: sessionRoom(session),
      op: {
        op: 'upsert',
        document: { data: { type: EVENT_TYPE, id: 'r2', attributes: { event: result } } },
      },
    })
    expect(await alice.answer('w2')).toMatchObject({ type: 'reject', status: 409 })
  })

  it('refuses a write that is not a valid client event', async () => {
    const server = testServer()
    const session = idOf(
      await send(server, 'POST', '/foreman/sessions', {
        body: { data: { type: 'session', attributes: { mode: 'strict' } } },
      }),
    )
    const alice = await client(server, 'alice')
    alice.transport.send({ type: 'join', id: 'j1', room: sessionRoom(session) })
    await alice.answer('j1')
    const write = (id: string, event: unknown) =>
      alice.transport.send({
        type: 'write',
        id,
        room: sessionRoom(session),
        op: {
          op: 'upsert',
          document: {
            data: {
              type: EVENT_TYPE,
              id,
              attributes: { event: JSON.parse(JSON.stringify(event ?? null)) },
            },
          },
        },
      })
    const envelope = { v: 1, session, seq: 0, at: '2026-12-04T10:00:00Z' }
    // A client cannot send a server event.
    write('w1', { ...envelope, type: 'token.delta', turn: 't', message: 'm', text: 'x' })
    expect(await alice.answer('w1')).toMatchObject({ type: 'reject', status: 422 })
    // A tool.result of another session.
    write('w2', {
      ...envelope,
      session: 'other',
      type: 'tool.result',
      toolCall: 'c',
      ok: true,
      result: 1,
    })
    expect(await alice.answer('w2')).toMatchObject({ type: 'reject', status: 422 })
    // A resource of another type.
    alice.transport.send({
      type: 'write',
      id: 'w3',
      room: sessionRoom(session),
      op: { op: 'upsert', document: { data: { type: 'session', id: session } } },
    })
    expect(await alice.answer('w3')).toMatchObject({ type: 'reject', status: 422 })
  })

  it('gives an error result when no client runs the tool in time', async () => {
    const outcomes: ToolOutcome[] = []
    const server = testServer({
      clientToolTimeoutMs: 5,
      runTurn: async run => {
        outcomes.push(await run.callTool({ name: 'ask_user', arguments: {} }))
      },
    })
    const { turn } = await agentTurn(server, {
      tools: [{ name: 'ask_user', execution: 'client', approval: 'auto' }],
    })
    await server.runtime.settled(turn)
    expect(outcomes).toEqual([
      { toolCall: expect.any(String), ok: false, error: 'No client ran the tool in time.' },
    ])
  })
})

/** The type and id of each resource that the store feed of `messages` upserts, in order. */
function upserts(messages: ServerMessage[]): { type: string; id: string }[] {
  return messages.flatMap(message =>
    message.type === 'feed'
      ? message.ops.flatMap(op =>
          op.op === 'upsert' && !Array.isArray(op.document.data) && op.document.data !== null
            ? [{ type: op.document.data.type, id: op.document.data.id }]
            : [],
        )
      : [],
  )
}

/** The user turn, the user message and the agent turn of a browser client (the JSON:API). */
async function userThenAgent(server: TestServer, session: string, agent: string) {
  const userTurn = idOf(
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
  const message = idOf(
    await send(server, 'POST', '/foreman/messages', {
      body: {
        data: {
          type: 'message',
          attributes: { role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
          relationships: { turn: { data: { type: 'turn', id: userTurn } } },
        },
      },
    }),
  )
  const agentTurnId = idOf(
    await send(server, 'POST', '/foreman/turns', {
      body: {
        data: {
          type: 'turn',
          attributes: { author: 'agent', authorId: agent },
          relationships: {
            session: { data: { type: 'session', id: session } },
            parent: { data: { type: 'turn', id: userTurn } },
          },
        },
      },
    }),
  )
  await server.runtime.settled(agentTurnId)
  return { userTurn, message, agentTurn: agentTurnId }
}

describe('the resources that the JSON:API creates', () => {
  async function setUp(server: TestServer) {
    const session = idOf(
      await send(server, 'POST', '/foreman/sessions', {
        body: { data: { type: 'session', attributes: { mode: 'strict' } } },
      }),
    )
    const agent = idOf(
      await send(server, 'POST', '/foreman/agents', {
        body: { data: { type: 'agent', attributes: { name: 'Helper', kind: 'loop' } } },
      }),
    )
    const alice = await client(server, 'alice')
    alice.transport.send({ type: 'join', id: 'j1', room: sessionRoom(session) })
    expect(await alice.answer('j1')).toMatchObject({ type: 'ack' })
    return { session, agent, alice }
  }

  it('go to the feed of the session: the user turn and the user message come before the agent turn', async () => {
    const server = testServer({ runTurn: async run => run.text('Hello') })
    const { session, agent, alice } = await setUp(server)
    const ids = await userThenAgent(server, session, agent)
    await until(() => upserts(alice.messages).some(item => item.id === ids.agentTurn))
    const seen = upserts(alice.messages)
    const at = (type: string, id: string) =>
      seen.findIndex(item => item.type === type && item.id === id)
    expect(at('turn', ids.userTurn)).toBeGreaterThanOrEqual(0)
    expect(at('message', ids.message)).toBeGreaterThan(at('turn', ids.userTurn))
    expect(at('turn', ids.agentTurn)).toBeGreaterThan(at('message', ids.message))
  })

  it('do not go to the feed of a session that the principal cannot read', async () => {
    const server = testServer({
      runTurn: async run => run.text('Hello'),
      authorize: (_principal, action, resource) =>
        !(action === 'read' && resource.type === 'session'),
    })
    const { session, agent, alice } = await setUp(server)
    const ids = await userThenAgent(server, session, agent)
    await until(() => upserts(alice.messages).some(item => item.id === ids.agentTurn))
    const seen = upserts(alice.messages).map(item => item.id)
    expect(seen).not.toContain(ids.userTurn)
    expect(seen).not.toContain(ids.message)
  })
})

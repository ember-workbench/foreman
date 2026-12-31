// Tests of the branches of the helpers that split the HTTP middleware, the runtime, the bridge
// write and the webhook call. Each test checks the behavior of one branch.
import { describe, expect, it } from 'vitest'
import { SpanStatusCode } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import type { Agent, AgentEvent } from '@foreman-ts/core'
import type { SessionEvent } from '@foreman-ts/protocol'
import { MemoryRecordStore } from '@foreman-ts/registry'
import { FakeHub } from '@dovetail-ts/test-support'
import type { ClientTransport, ServerMessage } from '@dovetail-ts/protocol'
import { EVENT_TYPE, MemorySnapshotStore, callWebhook, sessionRoom } from '../src/index.ts'
import type { AgentFactory, WebhookFetch } from '../src/index.ts'
import { agentTurn, idOf, send, testServer, until } from './helpers.ts'
import type { TestServer } from './helpers.ts'

type Attributes = Record<string, unknown>

async function attributesOf(server: TestServer, path: string): Promise<Attributes> {
  const sent = await send(server, 'GET', path)
  return (sent.body as { data: { attributes: Attributes } }).data.attributes
}

async function listOf(server: TestServer, path: string) {
  const sent = await send(server, 'GET', path)
  return (sent.body as { data: { id: string; attributes: Attributes }[] }).data
}

function machineLines(server: TestServer) {
  const events: SessionEvent[] = []
  server.bridge.onEvent(event => events.push(event))
  return () =>
    events.flatMap(event =>
      event.type === 'machine' ? [`${event.machine} ${event.event}`] : [event.type],
    )
}

/** The arguments of each `fail` event of a turn machine. */
function turnFailures(server: TestServer) {
  const events: SessionEvent[] = []
  server.bridge.onEvent(event => events.push(event))
  return () =>
    events.flatMap(event =>
      event.type === 'machine' && event.machine === 'turn' && event.event === 'fail'
        ? [event.args]
        : [],
    )
}

const sessionBody = { data: { type: 'session', attributes: { mode: 'strict' } } }

function turnBody(session: string, attributes: Attributes) {
  return {
    data: {
      type: 'turn',
      attributes,
      relationships: { session: { data: { type: 'session', id: session } } },
    },
  }
}

describe('the HTTP checks', () => {
  it('refuses a version that the server does not support', async () => {
    const sent = await send(testServer(), 'GET', '/foreman/sessions', {
      headers: { 'foreman-version': '9' },
    })
    expect(sent.status).toBe(400)
    expect(sent.body).toMatchObject({
      errors: [{ code: 'unsupported-version', source: { header: 'Foreman-Version' } }],
    })
  })

  it('gives a different detail for a refused token and for no token', async () => {
    const none = await send(testServer(), 'GET', '/foreman/tools', { token: null })
    const refused = await send(testServer(), 'GET', '/foreman/tools', { token: 'nobody' })
    expect(none.body).toMatchObject({ errors: [{ detail: 'The request has no bearer token.' }] })
    expect(refused.body).toMatchObject({ errors: [{ detail: 'The server refuses the token.' }] })
  })

  it('refuses a PATCH with a body of another media type', async () => {
    const server = testServer()
    const id = idOf(await send(server, 'POST', '/foreman/sessions', { body: sessionBody }))
    const sent = await send(server, 'PATCH', `/foreman/sessions/${id}`, {
      body: '{}',
      headers: { 'content-type': 'application/json' },
    })
    expect(sent.status).toBe(415)
  })

  it('refuses a user turn with the id of another user', async () => {
    const server = testServer()
    const session = idOf(await send(server, 'POST', '/foreman/sessions', { body: sessionBody }))
    const sent = await send(server, 'POST', '/foreman/turns', {
      body: turnBody(session, { author: 'user', authorId: 'bob' }),
    })
    expect(sent.status).toBe(422)
    expect(sent.body).toMatchObject({
      errors: [{ source: { pointer: '/data/attributes/authorId' } }],
    })
  })

  it('refuses a turn with no session, and a turn of a session that does not exist', async () => {
    const server = testServer()
    const none = await send(server, 'POST', '/foreman/turns', {
      body: { data: { type: 'turn', attributes: { author: 'user', authorId: 'alice' } } },
    })
    expect(none.body).toMatchObject({ errors: [{ detail: 'A turn needs a session.' }] })
    const missing = await send(server, 'POST', '/foreman/turns', {
      body: turnBody('nothing', { author: 'user', authorId: 'alice' }),
    })
    expect(missing.body).toMatchObject({
      errors: [{ detail: 'No session has the id nothing.' }],
    })
  })

  it('makes no turn for an agent that does not exist', async () => {
    const server = testServer()
    const session = idOf(await send(server, 'POST', '/foreman/sessions', { body: sessionBody }))
    const sent = await send(server, 'POST', '/foreman/turns', {
      body: turnBody(session, { author: 'agent', authorId: 'ghost' }),
    })
    expect(sent.status).toBe(422)
    expect(await listOf(server, '/foreman/turns')).toEqual([])
  })

  it('changes the mode of the session with the mode of an agent turn', async () => {
    const server = testServer({ runTurn: async () => {} })
    const agent = idOf(
      await send(server, 'POST', '/foreman/agents', {
        body: { data: { type: 'agent', attributes: { name: 'Helper', kind: 'loop' } } },
      }),
    )
    const session = idOf(await send(server, 'POST', '/foreman/sessions', { body: sessionBody }))
    const sent = await send(server, 'POST', '/foreman/turns', {
      body: turnBody(session, { author: 'agent', authorId: agent, mode: 'round-robin' }),
    })
    expect(sent.status).toBe(201)
    await server.runtime.settled(idOf(sent))
    expect((await server.runtime.machineOf(session)).mode).toBe('round-robin')
  })

  it('lists the related resources of a read-only relationship, and null for a missing one', async () => {
    const server = testServer({
      tools: { add: () => 1 },
      runTurn: async run => {
        await run.text('Hi')
        await run.callTool({ name: 'add', arguments: {} })
      },
    })
    const { turn } = await agentTurn(server, { tools: [{ name: 'add', approval: 'auto' }] })
    await server.runtime.settled(turn)
    const messages = await send(server, 'GET', `/foreman/turns/${turn}/messages`)
    expect(messages.body).toMatchObject({ data: [{ type: 'message' }] })
    const [call] = await listOf(server, '/foreman/tool-calls')
    const [tool] = await listOf(server, '/foreman/tools')
    await send(server, 'DELETE', `/foreman/tools/${tool?.id}`)
    const related = await send(server, 'GET', `/foreman/tool-calls/${call?.id}/tool`)
    expect(related.body).toEqual({ data: null })
  })

  it('calls onError for an error that is not a resource error, and answers 500', async () => {
    const errors: unknown[] = []
    const server = testServer({
      authenticate: () => {
        throw new Error('broken')
      },
      onError: error => errors.push(error),
    })
    const sent = await send(server, 'GET', '/foreman/tools')
    expect(sent.status).toBe(500)
    expect(errors).toMatchObject([{ message: 'broken' }])
  })
})

describe('a tool call that the runtime checks', () => {
  it('marks the call of an unknown tool as denied', async () => {
    const server = testServer({
      runTurn: async run => {
        await run.callTool({ name: 'nothing', arguments: {} })
      },
    })
    const { turn } = await agentTurn(server)
    await server.runtime.settled(turn)
    expect(await listOf(server, '/foreman/tool-calls')).toMatchObject([
      { attributes: { state: 'denied', error: 'No tool has the name nothing.' } },
    ])
  })

  it('marks the span of a tool that fails', async () => {
    const exporter = new InMemorySpanExporter()
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
    const server = testServer({
      tracer: provider.getTracer('test'),
      tools: {
        broken: () => {
          throw new Error('disk full')
        },
      },
      runTurn: async run => {
        await run.callTool({ name: 'broken', arguments: {} })
      },
    })
    const { turn } = await agentTurn(server, { tools: [{ name: 'broken', approval: 'auto' }] })
    await server.runtime.settled(turn)
    const span = exporter.getFinishedSpans().find(item => item.name === 'execute_tool broken')
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
  })

  it('cancels the tool call that waits for an approval when the turn stops', async () => {
    const server = testServer({
      tools: { search: () => 'found' },
      runTurn: async run => {
        await run.callTool({ name: 'search', arguments: {} })
      },
    })
    const { turn } = await agentTurn(server, { tools: [{ name: 'search', approval: 'ask' }] })
    for (let i = 0; i < 100 && (await listOf(server, '/foreman/approvals')).length === 0; i++)
      await new Promise(resolve => setTimeout(resolve, 1))
    await send(server, 'POST', `/foreman/turns/${turn}/stop`)
    expect(await listOf(server, '/foreman/tool-calls')).toMatchObject([
      { attributes: { state: 'cancelled' } },
    ])
  })

  it('tells onError when the run of the model throws', async () => {
    const errors: unknown[] = []
    const server = testServer({
      onError: error => errors.push(error),
      runTurn: async () => {
        throw new Error('boom')
      },
    })
    const { turn } = await agentTurn(server)
    await server.runtime.settled(turn)
    expect(errors).toMatchObject([{ message: 'boom' }])
  })

  it('does not stream text or thinking after the turn stopped', async () => {
    let release = () => {}
    let armed = false
    const server = testServer({
      runTurn: async run => {
        await new Promise<void>(resolve => {
          release = resolve
          armed = true
        })
        await run.text('late')
        await run.thinking('late', null)
      },
    })
    const lines = machineLines(server)
    const { turn } = await agentTurn(server)
    await until(() => armed)
    const stopping = send(server, 'POST', `/foreman/turns/${turn}/stop`)
    await new Promise(resolve => setTimeout(resolve, 20))
    release()
    await stopping
    await server.runtime.settled(turn)
    expect(lines()).toContain('turn cancel')
    expect(lines()).not.toContain('token.delta')
    expect(await listOf(server, '/foreman/messages')).toEqual([])
  })
})

/** A core agent that gives the events and then ends. */
function agentOf(events: AgentEvent[], error?: Error): AgentFactory {
  return (): Agent => ({
    name: 'fake',
    async *run() {
      for (const event of events) yield event
      if (error !== undefined) throw error
    },
  })
}

const streaming: AgentEvent = {
  type: 'machine',
  machine: 'turn',
  id: 'turn',
  event: 'stream',
  args: [],
}

describe('a turn of a core agent', () => {
  it('fails the turn when the agent ends with no done event', async () => {
    const errors: unknown[] = []
    const server = testServer({
      onError: error => errors.push(error),
      agents: agentOf([streaming, { type: 'text-delta', message: 'm1', text: 'Hi' }]),
    })
    const failures = turnFailures(server)
    const { turn } = await agentTurn(server)
    await server.runtime.settled(turn)
    expect(failures()).toEqual([['The agent stopped.']])
    expect(await attributesOf(server, `/foreman/turns/${turn}`)).toMatchObject({ state: 'error' })
    expect(await listOf(server, '/foreman/messages')).toMatchObject([{ id: 'm1' }])
    expect(errors).toEqual([])
  })

  it('fails the turn and tells onError when the agent throws', async () => {
    const errors: unknown[] = []
    const server = testServer({
      onError: error => errors.push(error),
      agents: agentOf([streaming], new Error('agent broke')),
    })
    const failures = turnFailures(server)
    const { turn } = await agentTurn(server)
    await server.runtime.settled(turn)
    expect(errors).toMatchObject([{ message: 'agent broke' }])
    expect(failures()).toEqual([['agent broke']])
    expect(await attributesOf(server, `/foreman/turns/${turn}`)).toMatchObject({ state: 'error' })
  })

  it('keeps the text of a trimmed tool result', async () => {
    const server = testServer({
      agents: agentOf([
        streaming,
        { type: 'tool-call', toolCall: 'c1', name: 'big', arguments: {} },
        {
          type: 'tool-result',
          toolCall: 'c1',
          outcome: { ok: true, value: 'full', text: 'short', trimmed: true, handle: 'h1' },
        },
      ]),
    })
    const { turn } = await agentTurn(server)
    await server.runtime.settled(turn)
    expect(await listOf(server, '/foreman/tool-calls')).toMatchObject([
      { attributes: { result: 'short', trimmed: true, outputHandle: 'h1' } },
    ])
  })
})

/** A server with a turn that waits for the approval of the tool `search`, and its stores. */
async function waitingTurn() {
  const store = new MemoryRecordStore()
  const snapshots = new MemorySnapshotStore()
  const first = testServer({
    store,
    snapshots,
    runTurn: async run => {
      await run.callTool({ name: 'search', arguments: { q: 'x' } })
    },
  })
  const ids = await agentTurn(first, { tools: [{ name: 'search', approval: 'ask' }] })
  let approval = ''
  for (let i = 0; i < 100 && approval === ''; i++) {
    await new Promise(resolve => setTimeout(resolve, 1))
    approval = (await listOf(first, '/foreman/approvals'))[0]?.id ?? ''
  }
  first.close()
  return { store, snapshots, approval, ...ids }
}

const answerBody = (approval: string, answer: string) => ({
  data: { type: 'approval', id: approval, attributes: { answer } },
})

describe('the resume of a tool call after a restart', () => {
  it('fails the tool call when the tool throws', async () => {
    const { store, snapshots, approval } = await waitingTurn()
    const second = testServer({
      store,
      snapshots,
      tools: {
        search: () => {
          throw new Error('disk full')
        },
      },
    })
    const lines = machineLines(second)
    await send(second, 'PATCH', `/foreman/approvals/${approval}`, {
      body: answerBody(approval, 'approve'),
    })
    expect(await listOf(second, '/foreman/tool-calls')).toMatchObject([
      { attributes: { state: 'failed', error: 'disk full', result: null } },
    ])
    expect(lines()).toEqual(
      expect.arrayContaining([
        'turn answerHuman',
        'tool-call approve',
        'tool-call fail',
        'turn receiveToolResult',
        'turn fail',
      ]),
    )
  })

  it('denies the tool call with the reason of the user', async () => {
    const { store, snapshots, approval } = await waitingTurn()
    const second = testServer({ store, snapshots })
    await send(second, 'PATCH', `/foreman/approvals/${approval}`, {
      body: answerBody(approval, 'deny'),
    })
    expect(await listOf(second, '/foreman/tool-calls')).toMatchObject([
      { attributes: { state: 'denied', error: 'The user denied the tool call.' } },
    ])
  })

  it('changes nothing when the snapshot of the tool call is missing', async () => {
    const { store, snapshots, approval, turn } = await waitingTurn()
    const call = (await listOf(testServer({ store, snapshots }), '/foreman/tool-calls'))[0]
    await snapshots.delete(`tool-call:${call?.id}`)
    const second = testServer({ store, snapshots })
    const answered = await send(second, 'PATCH', `/foreman/approvals/${approval}`, {
      body: answerBody(approval, 'approve'),
    })
    expect(answered.status).toBe(200)
    expect(await attributesOf(second, `/foreman/turns/${turn}`)).toMatchObject({
      state: 'awaitingHuman',
    })
  })
})

describe('an approval with no turn', () => {
  it('takes the answer and changes nothing else', async () => {
    const server = testServer()
    const approval = await server.resources.insert('approval', {
      attributes: { kind: 'approval', prompt: 'Run?', options: ['approve', 'deny'] },
    })
    const lines = machineLines(server)
    const sent = await send(server, 'PATCH', `/foreman/approvals/${approval.id}`, {
      body: answerBody(approval.id, 'approve'),
    })
    expect(sent.body).toMatchObject({
      data: { attributes: { state: 'answered', answer: 'approve' } },
    })
    expect(lines()).toEqual([])
    for (const type of ['sessions', 'turns', 'tool-calls', 'messages'])
      expect(await listOf(server, `/foreman/${type}`), type).toEqual([])
  })
})

async function client(server: TestServer, token: string) {
  const hub = new FakeHub()
  hub.onConnection(peer => server.dovetail.accept(peer))
  const transport: ClientTransport = hub.connect()
  const messages: ServerMessage[] = []
  transport.onMessage(message => messages.push(message))
  await transport.open()
  transport.send({ type: 'hello', versions: [1], token })
  await until(() => messages.length > 0)
  const answer = async (ref: string) => {
    await until(() => messages.some(m => 'ref' in m && m.ref === ref))
    return messages.find(m => 'ref' in m && m.ref === ref)
  }
  return { transport, answer }
}

describe('a write to a session room', () => {
  it('refuses a delete, and a result for a call of another session', async () => {
    let release = () => {}
    const server = testServer({
      runTurn: async run => {
        await new Promise<void>(resolve => {
          release = resolve
        })
        await run.callTool({ name: 'pick', arguments: {} })
      },
    })
    const first = await agentTurn(server, {
      tools: [{ name: 'pick', execution: 'client', approval: 'auto' }],
    })
    const other = idOf(await send(server, 'POST', '/foreman/sessions', { body: sessionBody }))
    const alice = await client(server, 'alice')
    alice.transport.send({ type: 'join', id: 'j1', room: sessionRoom(other) })
    await alice.answer('j1')
    alice.transport.send({
      type: 'write',
      id: 'w1',
      room: sessionRoom(other),
      op: { op: 'delete', ref: { type: EVENT_TYPE, id: 'x' } },
    })
    expect(await alice.answer('w1')).toMatchObject({ type: 'reject', status: 422 })

    const events: SessionEvent[] = []
    server.bridge.onEvent(event => events.push(event))
    release()
    await until(() => server.bridge.pendingToolCalls === 1)
    const [call] = await listOf(server, '/foreman/tool-calls')
    const result = {
      v: 1,
      session: other,
      seq: 0,
      at: new Date().toISOString(),
      type: 'tool.result',
      toolCall: call?.id,
      ok: true,
      result: 'red',
    }
    alice.transport.send({
      type: 'write',
      id: 'w2',
      room: sessionRoom(other),
      op: {
        op: 'upsert',
        document: { data: { type: EVENT_TYPE, id: 'r1', attributes: { event: result } } },
      },
    })
    expect(await alice.answer('w2')).toMatchObject({ type: 'reject', status: 409 })
    expect(server.bridge.pendingToolCalls).toBe(1)

    alice.transport.send({ type: 'join', id: 'j2', room: sessionRoom(first.session) })
    await alice.answer('j2')
    alice.transport.send({
      type: 'write',
      id: 'w3',
      room: sessionRoom(first.session),
      op: {
        op: 'upsert',
        document: {
          data: {
            type: EVENT_TYPE,
            id: 'r2',
            attributes: { event: { ...result, session: first.session } },
          },
        },
      },
    })
    expect(await alice.answer('w3')).toMatchObject({ type: 'ack' })
    expect(events.map(event => event.type)).toContain('tool.result')
    await server.runtime.settled(first.turn)
  })
})

describe('callWebhook', () => {
  const options = {
    url: 'https://a.example.com/x',
    body: {},
    secret: 's',
    allow: ['a.example.com'],
    lookup: async () => ['93.184.216.34'],
  }

  it('says the text of a failure that is not an Error', async () => {
    const fetch: WebhookFetch = () => Promise.reject('offline')
    await expect(callWebhook({ ...options, fetch })).rejects.toThrow(
      'The webhook call failed: offline',
    )
  })

  it('stops the call at the time limit of the call', async () => {
    const fetch: WebhookFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('timed out')))
      })
    await expect(callWebhook({ ...options, fetch, timeoutMs: 5 })).rejects.toThrow(/timed out/)
  })
})

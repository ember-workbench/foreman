import { describe, expect, it } from 'vitest'
import { ForemanFeed } from '../../src/chat/dovetail.ts'
import type { FeedOp, SyncClientLike, SyncStateLike } from '../../src/chat/dovetail.ts'
import { MessageKeptError } from '../../src/chat/connection.ts'
import type { ChatSink } from '../../src/chat/connection.ts'

/** A sink that keeps what the feed gives to one session. */
function recorder() {
  const got = { events: [] as unknown[], resources: [] as unknown[], online: [] as boolean[] }
  const sink: ChatSink = {
    event: raw => got.events.push(raw),
    resource: raw => got.resources.push(raw),
    online: open => got.online.push(open),
  }
  return { got, sink }
}

/** A fake of the parts of a Dovetail SyncClient that the feed uses. */
interface FakeClient extends SyncClientLike {
  state: SyncStateLike
  rooms: string[]
  writes: { room: string; op: FeedOp }[]
  change(state: SyncStateLike): void
}

function fakeClient(): FakeClient {
  const listeners = new Set<(state: SyncStateLike) => void>()
  const client: FakeClient = {
    state: { online: true, connection: 'open' },
    rooms: [],
    writes: [],
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    subscribe(room) {
      client.rooms.push(room)
      return () => {
        client.rooms = client.rooms.filter(other => other !== room)
      }
    },
    async write(room, op) {
      client.writes.push({ room, op })
      return `w${client.writes.length}`
    },
    change(state) {
      client.state = state
      for (const listener of listeners) listener(state)
    },
  }
  return client
}

/** A fetch that answers each request with a JSON:API resource, and keeps the requests. */
function fakeFetch(status = 201) {
  const requests: { method: string; url: string; body: unknown; headers: Headers }[] = []
  let n = 0
  const fetch = async (url: string, init: RequestInit = {}) => {
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : null
    requests.push({ method: init.method ?? 'GET', url, body, headers: new Headers(init.headers) })
    n += 1
    if (status >= 400) {
      return new Response(JSON.stringify({ errors: [{ status: String(status), detail: 'No.' }] }), {
        status,
      })
    }
    const type = url.split('/').at(-1)?.replace(/s$/, '') ?? 'x'
    return new Response(JSON.stringify({ data: { type, id: `${type}-${n}`, attributes: {} } }), {
      status,
    })
  }
  return { fetch, requests }
}

const upsert = (data: unknown, included: unknown[] = []): FeedOp => ({
  op: 'upsert',
  document: { data, included },
})

describe('ForemanFeed.sink', () => {
  it('gives the events of the feed to the session of the event, and each op to the inner sink', () => {
    const feed = new ForemanFeed()
    const inner: FeedOp[] = []
    const sink = feed.sink({ apply: (op: FeedOp) => inner.push(op) })
    const a = recorder()
    const b = recorder()
    feed.attach('s1', a.sink)
    feed.attach('s2', b.sink)
    const event = {
      v: 1,
      session: 's1',
      seq: 0,
      at: 'x',
      type: 'presence',
      members: [],
      holder: null,
    }
    const op = upsert({ type: 'foreman-event', id: 's1:0', attributes: { event } })
    sink.apply(op)
    expect(a.got.events).toEqual([event])
    expect(b.got.events).toEqual([])
    expect(inner).toEqual([op])
  })

  it('gives each resource to the session of its turn, and waits for a turn that it does not know', () => {
    const feed = new ForemanFeed()
    const sink = feed.sink()
    const a = recorder()
    feed.attach('s1', a.sink)
    const message = {
      type: 'message',
      id: 'm1',
      attributes: { role: 'user', parts: [] },
      relationships: { turn: { data: { type: 'turn', id: 't1' } } },
    }
    sink.apply(upsert(message))
    expect(a.got.resources).toEqual([])
    const turn = {
      type: 'turn',
      id: 't1',
      attributes: { author: 'user', authorId: 'ana' },
      relationships: { session: { data: { type: 'session', id: 's1' } } },
    }
    sink.apply(upsert([turn], [{ type: 'session', id: 's1', attributes: { mode: 'strict' } }]))
    expect(a.got.resources.map(r => (r as { type: string }).type)).toEqual([
      'turn',
      'message',
      'session',
    ])
  })

  it('ignores a resource that it cannot give to a session', () => {
    const feed = new ForemanFeed()
    const sink = feed.sink()
    const a = recorder()
    feed.attach('s1', a.sink)
    const noSession = { type: 'foreman-event', id: 'x', attributes: { event: { session: 1 } } }
    const noEvent = { type: 'foreman-event', id: 'y', attributes: null }
    const unknown = { type: 'other', id: 'o1', attributes: {} }
    const lonelyTurn = { type: 'turn', id: 't9', attributes: {} }
    const noTurn = { type: 'message', id: 'm9', attributes: {} }
    const noId = { type: 'session', attributes: {} }
    sink.apply(upsert([noSession, noEvent, unknown, lonelyTurn, noTurn, noId, 'text']))
    sink.apply({ op: 'delete' } as unknown as FeedOp)
    expect(a.got.events).toEqual([])
    expect(a.got.resources).toEqual([])
  })

  it('gives a turn with no session to the session that it had before', () => {
    const feed = new ForemanFeed()
    const sink = feed.sink()
    const a = recorder()
    feed.attach('s1', a.sink)
    const relationships = { session: { data: { type: 'session', id: 's1' } } }
    sink.apply(upsert({ type: 'turn', id: 't1', attributes: {}, relationships }))
    sink.apply(upsert({ type: 'turn', id: 't1', attributes: { author: 'user' } }))
    expect(a.got.resources).toHaveLength(2)
  })

  it('keeps the properties of the inner sink', () => {
    const feed = new ForemanFeed()
    const inner = { apply: (_op: FeedOp) => undefined, peek: () => 'cached' }
    expect(feed.sink(inner).peek()).toBe('cached')
  })
})

describe('ForemanFeed.connection', () => {
  it('joins the room of the session and reports the connection state', () => {
    const feed = new ForemanFeed()
    const client = fakeClient()
    const { fetch } = fakeFetch()
    const connection = feed.connection({ session: 's1', user: 'ana', client, fetch })
    const a = recorder()
    const stop = connection.connect(a.sink)
    expect(client.rooms).toEqual(['session:s1'])
    client.change({ online: false, connection: 'offline' })
    client.change({ online: true, connection: 'open' })
    expect(a.got.online).toEqual([true, false, true])
    stop()
    expect(client.rooms).toEqual([])
  })

  it('sends a message as a user turn, its message and an agent turn (ADR 0027)', async () => {
    const feed = new ForemanFeed()
    const { fetch, requests } = fakeFetch()
    const connection = feed.connection({
      session: 's1',
      user: 'ana',
      client: fakeClient(),
      fetch,
      baseUrl: 'https://api.example.com',
      getToken: () => 'secret',
    })
    await connection.send({
      type: 'message',
      text: 'Hello',
      parent: 't0',
      agents: ['planner'],
      attachments: [
        { name: 'a.csv', mediaType: 'text/csv', url: 'https://files.example.com/a.csv' },
      ],
    })
    expect(requests.map(r => `${r.method} ${r.url}`)).toEqual([
      'POST https://api.example.com/foreman/turns',
      'POST https://api.example.com/foreman/messages',
      'POST https://api.example.com/foreman/turns',
    ])
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer secret')
    expect(requests[0]?.headers.get('content-type')).toBe('application/vnd.api+json')
    expect(requests[0]?.body).toEqual({
      data: {
        type: 'turn',
        attributes: { author: 'user', authorId: 'ana' },
        relationships: {
          session: { data: { type: 'session', id: 's1' } },
          parent: { data: { type: 'turn', id: 't0' } },
        },
      },
    })
    expect(requests[1]?.body).toEqual({
      data: {
        type: 'message',
        attributes: {
          role: 'user',
          parts: [
            { type: 'text', text: 'Hello' },
            {
              type: 'file',
              name: 'a.csv',
              mediaType: 'text/csv',
              url: 'https://files.example.com/a.csv',
            },
          ],
        },
        relationships: { turn: { data: { type: 'turn', id: 'turn-1' } } },
      },
    })
    expect(requests[2]?.body).toEqual({
      data: {
        type: 'turn',
        attributes: { author: 'agent', authorId: 'planner' },
        relationships: {
          session: { data: { type: 'session', id: 's1' } },
          parent: { data: { type: 'turn', id: 'turn-1' } },
        },
      },
    })
  })

  it('regenerates, answers and changes the mode over HTTP', async () => {
    const feed = new ForemanFeed()
    const { fetch, requests } = fakeFetch(200)
    const connection = feed.connection({ session: 's1', user: 'ana', client: fakeClient(), fetch })
    await connection.send({ type: 'regenerate', turn: 'a1', parent: 'u1', agent: 'coder' })
    await connection.send({ type: 'answer', approval: 'p1', answer: 'approve' })
    await connection.send({ type: 'mode', mode: 'handoff' })
    expect(requests.map(r => `${r.method} ${r.url}`)).toEqual([
      'POST /foreman/turns',
      'PATCH /foreman/approvals/p1',
      'PATCH /foreman/sessions/s1',
    ])
    expect(requests[1]?.body).toEqual({
      data: { type: 'approval', id: 'p1', attributes: { answer: 'approve' } },
    })
    expect(requests[2]?.body).toEqual({
      data: { type: 'session', id: 's1', attributes: { mode: 'handoff' } },
    })
  })

  it('sends a tool result as a Dovetail write of a foreman-event (ADR 0026)', async () => {
    const feed = new ForemanFeed()
    const client = fakeClient()
    const connection = feed.connection({
      session: 's1',
      user: 'ana',
      client,
      fetch: fakeFetch().fetch,
    })
    await connection.send({ type: 'tool-result', toolCall: 'c1', ok: true, result: { n: 1 } })
    const write = client.writes[0]
    expect(write?.room).toBe('session:s1')
    expect(write?.op).toMatchObject({
      op: 'upsert',
      document: {
        data: {
          type: 'foreman-event',
          attributes: {
            event: {
              v: 1,
              session: 's1',
              seq: 0,
              type: 'tool.result',
              toolCall: 'c1',
              ok: true,
              result: { n: 1 },
            },
          },
        },
      },
    })
  })

  it('rejects with the detail of a JSON:API error', async () => {
    const feed = new ForemanFeed()
    const connection = feed.connection({
      session: 's1',
      user: 'ana',
      client: fakeClient(),
      fetch: fakeFetch(422).fetch,
    })
    await expect(connection.send({ type: 'mode', mode: 'strict' })).rejects.toThrow('No.')
  })

  it('tells that the session has the message when only the agent turn is refused', async () => {
    const send = async (refused: number) => {
      let count = 0
      const connection = new ForemanFeed().connection({
        session: 's1',
        user: 'ana',
        client: fakeClient(),
        fetch: (url, init) => fakeFetch(++count === refused ? 429 : 201).fetch(String(url), init),
      })
      const command = { text: 'Hi', parent: null, agents: ['planner'], attachments: [] }
      return connection.send({ type: 'message', ...command }).catch((error: unknown) => error)
    }
    for (const step of [1, 2]) {
      const error = await send(step)
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(MessageKeptError)
    }
    expect(await send(3)).toBeInstanceOf(MessageKeptError)
    expect(await send(3)).toMatchObject({ message: 'No.' })
  })

  it('stops the running agent turn with POST /foreman/turns/{id}/stop', async () => {
    const feed = new ForemanFeed()
    const { fetch, requests } = fakeFetch(200)
    const connection = feed.connection({ session: 's1', user: 'ana', client: fakeClient(), fetch })
    await connection.send({ type: 'stop', turn: 'a1' })
    expect(requests.map(r => `${r.method} ${r.url}`)).toEqual(['POST /foreman/turns/a1/stop'])
    expect(requests[0]?.body).toBe(null)
    await expect(connection.send({ type: 'stop' })).rejects.toThrow(/No agent turn runs/)
  })

  it('sends a multi-agent turn with the agents in order and the mode', async () => {
    const feed = new ForemanFeed()
    const { fetch, requests } = fakeFetch()
    const connection = feed.connection({ session: 's1', user: 'ana', client: fakeClient(), fetch })
    await connection.send({
      type: 'message',
      text: 'Plan it',
      parent: null,
      agents: ['planner', 'coder'],
      mode: 'round-robin',
      attachments: [],
    })
    await connection.send({
      type: 'edit',
      turn: 'u1',
      text: 'Plan it again',
      parent: null,
      agents: ['planner', 'coder'],
      mode: 'round-robin',
    })
    const agentTurn = (n: number) => ({
      data: {
        type: 'turn',
        attributes: { author: 'agent', authorId: 'planner', mode: 'round-robin' },
        relationships: {
          session: { data: { type: 'session', id: 's1' } },
          parent: { data: { type: 'turn', id: `turn-${n}` } },
          agents: {
            data: [
              { type: 'agent', id: 'planner' },
              { type: 'agent', id: 'coder' },
            ],
          },
        },
      },
    })
    expect(requests[2]?.body).toEqual(agentTurn(1))
    // The edit is a new user turn at the parent of the old one: a new branch (ADR 0003).
    expect(requests[3]?.body).toMatchObject({
      data: { attributes: { author: 'user' }, relationships: { parent: { data: null } } },
    })
    expect(requests[5]?.body).toEqual(agentTurn(4))
  })

  it('turns skills on and off for the session with a PATCH of session.skills', async () => {
    const feed = new ForemanFeed()
    const { fetch, requests } = fakeFetch(200)
    const connection = feed.connection({ session: 's1', user: 'ana', client: fakeClient(), fetch })
    await connection.send({
      type: 'skill',
      skill: 'sql',
      enabled: true,
      skills: { enabled: ['SQL helper'], disabled: ['Ember expert'] },
    })
    expect(requests.map(r => `${r.method} ${r.url}`)).toEqual(['PATCH /foreman/sessions/s1'])
    expect(requests[0]?.body).toEqual({
      data: {
        type: 'session',
        id: 's1',
        attributes: { skills: { enabled: ['SQL helper'], disabled: ['Ember expert'] } },
      },
    })
  })

  it('uploads a file as an attachment, and sends the URL of the server in the file part', async () => {
    const feed = new ForemanFeed()
    const requests: { method: string; url: string; body: unknown; type: string | null }[] = []
    const fetch = async (url: string, init: RequestInit = {}) => {
      const type = new Headers(init.headers).get('content-type')
      const body =
        type === 'text/csv' ? await new Response(init.body).text() : JSON.parse(String(init.body))
      requests.push({ method: init.method ?? 'GET', url, body, type })
      const [, kind = 'x', id, content] =
        /\/foreman\/(\w+?)s(?:\/([\w-]+))?(\/content)?$/.exec(url) ?? []
      const attributes = content === undefined ? {} : { size: 3, url: '/files/at-1' }
      return new Response(
        JSON.stringify({ data: { type: kind, id: id ?? `${kind}-1`, attributes } }),
        {
          status: 201,
        },
      )
    }
    const connection = feed.connection({ session: 's1', user: 'ana', client: fakeClient(), fetch })
    await connection.send({
      type: 'message',
      text: 'See the file',
      parent: null,
      agents: [],
      attachments: [
        {
          name: 'a.csv',
          mediaType: 'text/csv',
          url: 'blob:local',
          file: new Blob(['a,b'], { type: 'text/csv' }),
        },
      ],
    })
    expect(requests.map(r => `${r.method} ${r.url}`)).toEqual([
      'POST /foreman/attachments',
      'POST /foreman/attachments/attachment-1/content',
      'POST /foreman/turns',
      'POST /foreman/messages',
    ])
    expect(requests[0]?.body).toEqual({
      data: {
        type: 'attachment',
        attributes: { name: 'a.csv', mediaType: 'text/csv' },
        relationships: { session: { data: { type: 'session', id: 's1' } } },
      },
    })
    expect(requests[1]).toMatchObject({ type: 'text/csv', body: 'a,b' })
    expect(requests[3]?.body).toMatchObject({
      data: {
        attributes: {
          parts: [
            { type: 'text', text: 'See the file' },
            { type: 'file', name: 'a.csv', mediaType: 'text/csv', url: '/files/at-1' },
          ],
        },
      },
    })
  })

  it('gives the status of an answer that is not JSON', async () => {
    const answers: [string, number, string][] = [
      ['<h1>Bad gateway</h1>', 502, 'The server answered 502.'],
      ['<h1>Hello</h1>', 200, 'The server answered 200 with no JSON.'],
      ['', 503, 'The server answered 503.'],
      ['{"errors":[{"title":"Busy"}]}', 409, 'Busy'],
      ['{"errors":[{"title":4}]}', 409, 'The server answered 409.'],
      ['{"errors":[]}', 409, 'The server answered 409.'],
    ]
    for (const [body, status, message] of answers) {
      const connection = new ForemanFeed().connection({
        session: 's1',
        user: 'ana',
        client: fakeClient(),
        fetch: async () => new Response(body, { status }),
      })
      await expect(connection.send({ type: 'mode', mode: 'strict' })).rejects.toThrow(message)
    }
  })

  it('sends no token header when there is no token, and no content type with no body', async () => {
    const { fetch, requests } = fakeFetch(200)
    const connection = new ForemanFeed().connection({
      session: 's1',
      user: 'ana',
      client: fakeClient(),
      fetch,
      getToken: () => undefined,
    })
    await connection.send({ type: 'stop', turn: 'a/1' })
    expect(requests[0]).toMatchObject({ method: 'POST', url: '/foreman/turns/a%2F1/stop' })
    expect(requests[0]?.headers.has('authorization')).toBe(false)
    expect(requests[0]?.headers.has('content-type')).toBe(false)
    expect(requests[0]?.headers.get('foreman-version')).toBe('1')
    await expect(connection.send({ type: 'stop' })).rejects.toThrow('No agent turn runs')
  })
})

/**
 * A fetch like the JSON:API of the server: it gives back the resource of each POST with an id
 * and its relationships. A user turn is `done`, and an agent turn is `pending`.
 */
function echoFetch() {
  let n = 0
  return async (_url: string, init: RequestInit = {}) => {
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : null
    const data = (body as { data: Record<string, unknown> }).data
    n += 1
    const type = String(data['type'])
    const attributes = { ...(data['attributes'] as Record<string, unknown>) }
    if (type === 'turn') attributes['state'] = attributes['author'] === 'user' ? 'done' : 'pending'
    const resource = { ...data, id: `${type}-${n}`, attributes }
    return new Response(JSON.stringify({ data: resource }), { status: 201 })
  }
}

describe('ForemanConnection and the documents of a create', () => {
  it('gives the document of each create to the sink of the session, with no wait for the feed', async () => {
    const feed = new ForemanFeed()
    const a = recorder()
    const b = recorder()
    const connection = feed.connection({
      session: 's1',
      user: 'ana',
      client: fakeClient(),
      fetch: echoFetch(),
    })
    const stop = connection.connect(a.sink)
    feed.attach('s2', b.sink)
    await connection.send({
      type: 'message',
      text: 'Hello',
      parent: null,
      agents: ['planner'],
      attachments: [],
    })
    expect(a.got.resources.map(r => (r as { type: string; id: string }).id)).toEqual([
      'turn-1',
      'message-2',
      'turn-3',
    ])
    expect(b.got.resources).toEqual([])
    stop()
  })

  it('gives nothing to the sink when the server refuses the create', async () => {
    const feed = new ForemanFeed()
    const a = recorder()
    const { fetch } = fakeFetch(422)
    const connection = feed.connection({ session: 's1', user: 'ana', client: fakeClient(), fetch })
    const stop = connection.connect(a.sink)
    await expect(
      connection.send({ type: 'message', text: 'Hi', parent: null, agents: [], attachments: [] }),
    ).rejects.toThrow('No.')
    expect(a.got.resources).toEqual([])
    stop()
  })
})

describe('ForemanFeed.deliver and the feed', () => {
  it('does not put back an old state of a turn that the feed gave first', async () => {
    const feed = new ForemanFeed()
    const route = feed.sink()
    const a = recorder()
    const echo = echoFetch()
    // The agent turn runs to its end, and the feed gives the `done` turn before the answer of
    // the POST comes back with the `pending` turn.
    const fetch = async (url: string, init: RequestInit = {}) => {
      const response = await echo(url, init)
      const document = (await response.clone().json()) as { data: Record<string, unknown> }
      const attributes = document.data['attributes'] as Record<string, unknown>
      if (attributes['author'] === 'agent')
        route.apply(upsert({ ...document.data, attributes: { ...attributes, state: 'done' } }))
      return response
    }
    const connection = feed.connection({ session: 's1', user: 'ana', client: fakeClient(), fetch })
    const stop = connection.connect(a.sink)
    await connection.send({
      type: 'message',
      text: 'Hello',
      parent: null,
      agents: ['planner'],
      attachments: [],
    })
    const agentTurn = a.got.resources.filter(r => (r as { id: string }).id === 'turn-3')
    expect(agentTurn.at(-1)).toMatchObject({ attributes: { state: 'done' } })
    stop()
  })
})

import { describe, expect, it } from 'vitest'
import { MemoryRecordStore, ResourceError, Resources } from '../src/index.ts'

const clock = () => new Date('2026-12-04T10:00:00.000Z')
let next = 0
const ids = () => `id-${++next}`

function resources() {
  return new Resources({ store: new MemoryRecordStore(), clock, ids })
}

async function failure(promise: Promise<unknown>): Promise<ResourceError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ResourceError) return error
    throw error
  }
  throw new Error('expected a ResourceError')
}

describe('Resources', () => {
  it('creates a session with the server fields and the defaults', async () => {
    const session = await resources().create('session', {
      data: { type: 'session', attributes: { mode: 'strict' } },
    })
    expect(session).toEqual({
      type: 'session',
      id: expect.stringMatching(/^id-/),
      attributes: {
        title: null,
        mode: 'strict',
        state: 'idle',
        createdAt: '2026-12-04T10:00:00.000Z',
        updatedAt: '2026-12-04T10:00:00.000Z',
        skills: { enabled: [], disabled: [] },
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        costUsd: 0,
      },
      relationships: {},
    })
  })

  it('creates an attachment with no content yet', async () => {
    const service = resources()
    const session = await service.create('session', {
      data: { type: 'session', attributes: { mode: 'strict' } },
    })
    const attachment = await service.create('attachment', {
      data: {
        type: 'attachment',
        attributes: { name: 'note.txt', mediaType: 'text/plain' },
        relationships: { session: { data: { type: 'session', id: session.id } } },
      },
    })
    expect(attachment.attributes).toEqual({
      name: 'note.txt',
      mediaType: 'text/plain',
      size: null,
      url: null,
      createdAt: '2026-12-04T10:00:00.000Z',
    })
  })

  it('sets startedAt when a turn leaves pending, and endedAt at a final state', async () => {
    const service = resources()
    const session = await service.create('session', {
      data: { type: 'session', attributes: { mode: 'strict' } },
    })
    const turn = await service.create('turn', {
      data: {
        type: 'turn',
        attributes: { author: 'user', authorId: 'alice' },
        relationships: { session: { data: { type: 'session', id: session.id } } },
      },
    })
    expect([turn.attributes.startedAt, turn.attributes.endedAt, turn.attributes.mode]).toEqual([
      null,
      null,
      null,
    ])
    const streaming = await service.patch('turn', turn.id, { state: 'streaming' })
    expect([streaming.attributes.startedAt, streaming.attributes.endedAt]).toEqual([
      '2026-12-04T10:00:00.000Z',
      null,
    ])
    const done = await service.patch('turn', turn.id, { state: 'done' })
    expect([done.attributes.startedAt, done.attributes.endedAt]).toEqual([
      '2026-12-04T10:00:00.000Z',
      '2026-12-04T10:00:00.000Z',
    ])
  })

  it('refuses an attribute that is not valid, with a pointer', async () => {
    const error = await failure(
      resources().create('session', {
        data: { type: 'session', attributes: { mode: 'chaos' } },
      }),
    )
    expect(error.code).toBe('invalid')
    expect(error.pointer).toBe('/data/attributes/mode')
  })

  it('refuses a read-only attribute', async () => {
    const error = await failure(
      resources().create('session', {
        data: { type: 'session', attributes: { mode: 'strict', state: 'closed' } },
      }),
    )
    expect(error.code).toBe('invalid')
    expect(error.pointer).toBe('/data/attributes/state')
  })

  it('refuses a read-only relationship', async () => {
    const error = await failure(
      resources().create('session', {
        data: {
          type: 'session',
          attributes: { mode: 'strict' },
          relationships: { turns: { data: [] } },
        },
      }),
    )
    expect(error.pointer).toBe('/data/relationships/turns')
  })

  it('refuses a relationship that the type does not have, also with the name of an object property', async () => {
    for (const name of ['crew', 'constructor', 'toString']) {
      const error = await failure(
        resources().create('session', {
          data: {
            type: 'session',
            attributes: { mode: 'strict' },
            relationships: { [name]: { data: null } },
          },
        }),
      )
      expect(error.message).toBe(`${name} is not a relationship`)
      expect(error.pointer).toBe(`/data/relationships/${name}`)
    }
  })

  it('refuses a missing attribute that has no default', async () => {
    const error = await failure(
      resources().create('session', { data: { type: 'session', attributes: {} } }),
    )
    expect(error.code).toBe('invalid')
    expect(error.pointer).toBe('/data/attributes/mode')
  })

  it('refuses a body with no data as a bad request', async () => {
    const error = await failure(resources().create('session', { session: {} }))
    expect(error.code).toBe('bad-request')
  })

  it('refuses a body of another type as a conflict', async () => {
    const error = await failure(
      resources().create('session', { data: { type: 'tool', attributes: {} } }),
    )
    expect(error.code).toBe('conflict')
    expect(error.pointer).toBe('/data/type')
  })

  it('keeps a client id, and refuses an id that exists', async () => {
    const r = resources()
    const body = { data: { type: 'session', id: 's1', attributes: { mode: 'strict' } } }
    expect((await r.create('session', body)).id).toBe('s1')
    expect((await failure(r.create('session', body))).code).toBe('conflict')
  })

  it('reads, lists, updates and deletes', async () => {
    const r = resources()
    const created = await r.create('session', {
      data: { type: 'session', attributes: { mode: 'strict', title: 'One' } },
    })
    expect(await r.get('session', created.id)).toEqual(created)
    expect(await r.list('session')).toEqual([created])
    const updated = await r.update('session', created.id, {
      data: { type: 'session', id: created.id, attributes: { title: 'Two' } },
    })
    expect(updated.attributes.title).toBe('Two')
    expect(updated.attributes.mode).toBe('strict')
    expect(await r.delete('session', created.id)).toBe(true)
    expect(await r.get('session', created.id)).toBeNull()
    expect(await r.delete('session', created.id)).toBe(false)
  })

  it('gives not-found for an update of a missing resource', async () => {
    const error = await failure(
      resources().update('session', 'missing', {
        data: { type: 'session', attributes: { title: 'x' } },
      }),
    )
    expect(error.code).toBe('not-found')
  })

  it('refuses an update with another id', async () => {
    const r = resources()
    const created = await r.create('session', {
      data: { type: 'session', attributes: { mode: 'strict' } },
    })
    const error = await failure(
      r.update('session', created.id, {
        data: { type: 'session', id: 'other', attributes: {} },
      }),
    )
    expect(error.code).toBe('conflict')
    expect(error.pointer).toBe('/data/id')
  })

  it('lists the resources of one relationship', async () => {
    const r = resources()
    const session = await r.create('session', {
      data: { type: 'session', attributes: { mode: 'strict' } },
    })
    const turn = await r.create('turn', {
      data: {
        type: 'turn',
        attributes: { author: 'user', authorId: 'u1' },
        relationships: { session: { data: { type: 'session', id: session.id } } },
      },
    })
    expect(turn.attributes).toMatchObject({
      state: 'pending',
      humanKind: null,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsd: 0,
    })
    expect(await r.list('turn', { session: session.id })).toEqual([turn])
    expect(await r.list('turn', { session: 'other' })).toEqual([])
  })

  it('lets the server set a read-only field', async () => {
    const r = resources()
    const session = await r.create('session', {
      data: { type: 'session', attributes: { mode: 'strict' } },
    })
    const changed = await r.patch('session', session.id, { state: 'agentTurn' })
    expect(changed.attributes.state).toBe('agentTurn')
  })

  const sessionBody = { data: { type: 'session', attributes: { mode: 'strict' } } }

  it('keeps the defaults when a caller changes the record that it got', async () => {
    const r = resources()
    const first = await r.create('session', sessionBody)
    first.attributes.skills?.enabled.push('pdf')
    const second = await r.create('session', sessionBody)
    expect(second.attributes.skills).toEqual({ enabled: [], disabled: [] })
  })

  it('keeps each of two changes that come at the same time', async () => {
    const r = resources()
    const { id } = await r.create('session', sessionBody)
    await Promise.all([
      r.patch('session', id, { title: 'Plan' }),
      r.patch('session', id, { costUsd: 2 }),
      r.patch('session', id, { state: 'agentTurn' }),
    ])
    expect((await r.find('session', id)).attributes).toMatchObject({
      title: 'Plan',
      costUsd: 2,
      state: 'agentTurn',
    })
  })

  it('does not bring back a resource that is deleted during a change', async () => {
    const r = resources()
    const { id } = await r.create('session', sessionBody)
    const change = r.patch('session', id, { title: 'Plan' })
    expect(await r.delete('session', id)).toBe(true)
    await change
    expect(await r.get('session', id)).toBeNull()
    expect((await failure(r.patch('session', id, {}))).code).toBe('not-found')
  })

  it('creates one of two resources with the same id at the same time', async () => {
    const r = resources()
    const body = { data: { ...sessionBody.data, id: 's1' } }
    const results = await Promise.allSettled([r.create('session', body), r.create('session', body)])
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
  })

  it('goes on after a change that fails', async () => {
    const r = resources()
    const { id } = await r.create('session', sessionBody)
    const bad = r.patch('session', id, { costUsd: -1 })
    const good = r.patch('session', id, { title: 'Plan' })
    expect((await failure(bad)).pointer).toBe('/data/attributes/costUsd')
    expect((await good).attributes).toMatchObject({ title: 'Plan', costUsd: 0 })
  })

  it('escapes the name of a field in the pointer', async () => {
    const attributes = { mode: 'strict', 'a/b~c': 1 }
    const error = await failure(
      resources().create('session', { data: { type: 'session', attributes } }),
    )
    expect(error.pointer).toBe('/data/attributes/a~1b~0c')
    expect(error.message).toBe('a/b~c is not writable')
  })

  it('names the field and the reason of an error', async () => {
    const errorOf = async (data: object) =>
      failure(resources().create('session', { data: { type: 'session', ...data } }))
    expect(await errorOf({ attributes: { mode: 'chaos' } })).toMatchObject({
      message: 'mode must be equal to one of the allowed values',
    })
    expect(await errorOf({ attributes: { mode: 'strict', title: 1 } })).toMatchObject({
      pointer: '/data/attributes/title',
      message: 'title must be string,null',
    })
    const relationships = { crew: { data: null } }
    expect(await errorOf({ attributes: { mode: 'strict' }, relationships })).toMatchObject({
      pointer: '/data/relationships/crew',
    })
    expect((await failure(resources().create('session', null))).code).toBe('bad-request')
  })

  it('changes a resource whose related resource is gone, and refuses a new one that is gone', async () => {
    const all = resources()
    const link = (id: string) => ({ data: { type: 'tool' as const, id } })
    const tool = await all.insert('tool', { attributes: { name: 'search' } })
    const call = await all.insert('tool-call', {
      attributes: { name: 'search', arguments: {} },
      relationships: { tool: link(tool.id) },
    })
    await all.delete('tool', tool.id)
    const changed = await all.patch('tool-call', call.id, { state: 'denied' })
    expect(changed.attributes.state).toBe('denied')
    expect(changed.relationships?.tool).toEqual(link(tool.id))
    const other = await failure(all.patch('tool-call', call.id, {}, { tool: link('none') }))
    expect([other.code, other.pointer]).toEqual(['invalid', '/data/relationships/tool'])
  })

  it('changes only the relationships of an update with no attributes', async () => {
    const r = resources()
    const { id } = await r.create('session', sessionBody)
    const changed = await r.update('session', id, { data: { type: 'session', id } })
    expect(changed.attributes.mode).toBe('strict')
  })
})

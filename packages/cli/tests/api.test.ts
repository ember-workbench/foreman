import { describe, expect, it } from 'vitest'
import { ApiError, ForemanApi } from '../src/index.ts'
import { BASE_URL, TOKEN, fetchOf, testServer } from './helpers.ts'

function apiOf(server = testServer(), token = TOKEN) {
  return new ForemanApi({ baseUrl: BASE_URL, token, fetch: fetchOf(server) })
}

describe('ForemanApi', () => {
  it('creates, lists, reads and deletes a resource over the JSON:API', async () => {
    const api = apiOf()
    const tool = await api.create('tool', { name: 'read_file', description: 'Reads a file.' })
    expect(tool).toMatchObject({ type: 'tool', attributes: { name: 'read_file' } })
    expect((await api.list('tool')).map(record => record.attributes['name'])).toEqual(['read_file'])
    expect(await api.get('tool', tool.id)).toMatchObject({ id: tool.id })
    await api.remove('tool', tool.id)
    expect(await api.get('tool', tool.id)).toBeNull()
  })

  it('updates the attributes of a resource', async () => {
    const api = apiOf()
    const tool = await api.create('tool', { name: 'read_file' })
    const changed = await api.update('tool', tool.id, { description: 'New.' })
    expect(changed.attributes['description']).toBe('New.')
  })

  it('sends relationships', async () => {
    const api = apiOf()
    const provider = await api.create('provider', { name: 'local', kind: 'ollama' })
    const agent = await api.create(
      'agent',
      { name: 'Helper', kind: 'loop' },
      { provider: { data: { type: 'provider', id: provider.id } } },
    )
    expect(agent.relationships?.['provider']).toEqual({
      data: { type: 'provider', id: provider.id },
    })
  })

  it('finds a resource by its id or by its name', async () => {
    const api = apiOf()
    const tool = await api.create('tool', { name: 'read_file' })
    expect((await api.find('tool', tool.id))?.id).toBe(tool.id)
    expect((await api.find('tool', 'read_file'))?.id).toBe(tool.id)
    expect(await api.find('tool', 'missing')).toBeNull()
  })

  it('gives an ApiError with the JSON:API errors of the server', async () => {
    const api = apiOf(testServer(), 'wrong')
    const error = await api.list('tool').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 401, code: 'unauthenticated' })
  })

  it('gives the pointer of an invalid attribute in the message', async () => {
    const api = apiOf()
    const error = await api
      .create('tool', { name: 'read_file', execution: 'nowhere' })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({ status: 422, code: 'invalid' })
    expect(String(error)).toContain('/data/attributes/execution')
  })

  it('names the server when no answer comes', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4000'), {
      code: 'ECONNREFUSED',
    })
    const failures: [unknown, string][] = [
      [new TypeError('fetch failed', { cause }), 'connect ECONNREFUSED 127.0.0.1:4000'],
      [new TypeError('Failed to parse URL'), 'Failed to parse URL'],
      ['gone', 'gone'],
      // `localhost` with two addresses, as on most computers.
      [
        new TypeError('fetch failed', {
          cause: new AggregateError([
            new Error('connect ECONNREFUSED ::1:4000'),
            new Error('connect ECONNREFUSED 127.0.0.1:4000'),
          ]),
        }),
        'connect ECONNREFUSED ::1:4000, connect ECONNREFUSED 127.0.0.1:4000',
      ],
    ]
    for (const [failure, reason] of failures) {
      const api = new ForemanApi({
        baseUrl: 'http://localhost:4000',
        fetch: () => Promise.reject(failure),
      })
      await expect(api.list('tool')).rejects.toThrow(
        `The CLI cannot reach the server http://localhost:4000: ${reason}`,
      )
    }
  })

  /** An API whose server gives this one answer. The calls keep each request. */
  function answering(body: string | null, status = 200) {
    const calls: { url: string; init: RequestInit | undefined }[] = []
    const api = new ForemanApi({
      baseUrl: BASE_URL,
      fetch: async (url, init) => {
        calls.push({ url, init })
        return new Response(body, { status })
      },
    })
    return { api, calls }
  }

  it('keeps each JSON value of a resource, and only the relationships that have data', async () => {
    const ref = { type: 'tool', id: 't1' }
    const attributes = { a: null, b: 'x', c: true, d: 1.5, e: [1, { f: [] }], g: { h: null } }
    const relationships = {
      one: { data: ref, links: {} },
      none: { data: null },
      many: { data: [ref, { type: 'tool' }, { id: 't2' }, 3] },
      bad: { data: 'x' },
      links: { links: { related: '/x' } },
      text: 'x',
    }
    const { api } = answering(
      JSON.stringify({
        data: [
          { type: 'agent', id: 'a1', attributes, relationships },
          { type: 'agent', id: 'a2', attributes: [1], relationships: [2] },
          { type: 'agent' },
          { id: 'a3' },
          { type: 1, id: 'a4' },
          null,
          'x',
        ],
      }),
    )
    expect(await api.list('agent')).toEqual([
      {
        type: 'agent',
        id: 'a1',
        attributes,
        relationships: {
          one: { data: ref },
          none: { data: null },
          many: { data: [ref] },
          bad: { data: null },
        },
      },
      { type: 'agent', id: 'a2', attributes: {} },
    ])
  })

  it('refuses an answer that has no resource, no list or no id', async () => {
    for (const body of ['', 'not JSON', '[]', '{}', '{"data":{"type":"tool"}}']) {
      const { api } = answering(body)
      await expect(api.get('tool', 't1')).rejects.toThrow(/has no resource\.$/)
      await expect(api.list('tool')).rejects.toThrow(/has no list\.$/)
      await expect(api.whoami()).rejects.toThrow('The answer to GET /foreman/whoami has no id.')
    }
  })

  it('makes the text of an error from what the server sends', async () => {
    const messages: [unknown, string, string][] = [
      ['not an object', 'The server answered 500 to GET /foreman/tools', 'error'],
      [{ errors: 'x' }, 'The server answered 500 to GET /foreman/tools', 'error'],
      [{ errors: [7] }, 'The server answered 500 to GET /foreman/tools', 'error'],
      [{ errors: [{ code: 'c', title: 'T', detail: 'D' }] }, 'D', 'c'],
      [{ errors: [{ title: 'T', detail: 4 }] }, 'T', 'error'],
      [{ errors: [{}] }, 'Error', 'error'],
      [{ errors: [{ detail: 'D', source: { pointer: '/p', header: 'H' } }] }, 'D (/p)', 'error'],
      [{ errors: [{ detail: 'D', source: { header: 'H', pointer: 1 } }] }, 'D (H)', 'error'],
      [{ errors: [{ detail: 'D', source: 'x' }] }, 'D', 'error'],
    ]
    for (const [body, message, code] of messages) {
      const { api } = answering(JSON.stringify(body), 500)
      const error = await api.list('tool').catch((caught: unknown) => caught)
      if (!(error instanceof ApiError)) throw new Error('not an ApiError')
      expect(error.message.startsWith(message)).toBe(true)
      expect(error.toString()).toBe(`500 ${code}: ${error.message}`)
    }
  })

  it('sends the token and the body only when there is one', async () => {
    const { api, calls } = answering('{"data":[]}')
    await api.list('tool')
    const headers = new Headers(calls[0]?.init?.headers)
    expect(headers.has('authorization')).toBe(false)
    expect(headers.has('content-type')).toBe(false)
    expect(calls[0]?.init).not.toHaveProperty('body')
  })
})
